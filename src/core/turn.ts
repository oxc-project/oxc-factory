/**
 * One model turn inside a Workflow. The Workflows engine puts an instance to sleep after a few
 * minutes of waiting, and `step.prompt()` takes any broken wait for a timeout and cancels a turn
 * that was working. So the turn's start is recorded, and only a wait that outlived the real limit
 * cancels it. Any earlier error goes out unchanged, for the engine to replay the instance.
 */
import type { ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { z, ZodObject } from "zod";

/** Thrown when the engine, not the agent, ended the wait. No step may run after it. */
export function interrupted(error: unknown): boolean {
  return (error as { interrupted?: boolean } | null)?.interrupted === true;
}

export async function turn<S extends ZodObject>(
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
