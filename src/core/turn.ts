/**
 * One model turn inside a Workflow. The Workflows engine puts an instance to sleep after a few
 * minutes of waiting, and `step.prompt()` takes any broken wait for a timeout and cancels a turn
 * that was working. So the turn's start is recorded, and only a wait that outlived the real limit
 * cancels it. Any earlier error goes out unchanged, for the engine to replay the instance.
 *
 * Models miscount, so a report that breaks its schema's limits is asked for again in the same
 * conversation, with what was wrong, instead of losing the work behind it.
 */
import type { ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { z, ZodObject } from "zod";

/** Thrown when the engine, not the agent, ended the wait. No step may run after it. */
export function interrupted(error: unknown): boolean {
  return (error as { interrupted?: boolean } | null)?.interrupted === true;
}

const FORMAT_RETRIES = 2;

/** What broke the schema, or null when the error is another one. */
function formatProblem(error: unknown): string | null {
  const { name, cause } = (error ?? {}) as { name?: string; cause?: z.ZodError };
  if (name !== "ThinkPromptValidationError") return null;
  return (cause?.issues ?? [])
    .slice(0, 10)
    .map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`)
    .join("\n");
}

export async function turn<S extends ZodObject>(
  step: ThinkWorkflowStep,
  agent: { cancelSubmission(id: string, reason?: unknown): Promise<unknown> },
  name: string,
  options: { prompt: string; output: S; minutes: number },
): Promise<z.infer<S>> {
  let prompt = options.prompt;
  for (let retry = 0; ; retry++) {
    try {
      const id = retry === 0 ? name : `${name}-format-${retry}`;
      return await once(step, agent, id, { ...options, prompt });
    } catch (error) {
      const problem = formatProblem(error);
      if (problem === null) throw error;
      if (retry === FORMAT_RETRIES) throw new Error(`The report broke its format. ${problem}`);
      prompt = `Your report was not accepted, because it broke the format:\n\n${problem}\n\nYour work still stands. Hand in the whole report again with only that corrected.`;
    }
  }
}

async function once<S extends ZodObject>(
  step: ThinkWorkflowStep,
  agent: { cancelSubmission(id: string, reason?: unknown): Promise<unknown> },
  name: string,
  options: { prompt: string; output: S; minutes: number },
): Promise<z.infer<S>> {
  const startedAt = await step.do(`${name}-start`, async () => Date.now());
  try {
    return await step.prompt(name, {
      prompt: options.prompt,
      output: options.output,
      timeout: `${options.minutes} minutes`,
      cancelOnTimeout: false,
    });
  } catch (error) {
    const { name: kind, submissionId } = (error ?? {}) as { name?: string; submissionId?: string };
    if (kind !== "ThinkPromptTimeoutError" || submissionId === undefined) throw error;
    if (Date.now() - startedAt < options.minutes * 60_000) {
      // The same object: the engine recognizes its own error by identity.
      throw Object.assign(error as Error, { interrupted: true });
    }
    await step
      .do(`${name}-cancel`, async () => {
        await agent.cancelSubmission(submissionId, "The turn reached its time limit");
      })
      .catch(() => {});
    throw new Error(`The model did not finish within ${options.minutes} minutes.`);
  }
}
