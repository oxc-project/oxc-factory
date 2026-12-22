/**
 * One agent turn, as every Workflow's prompt step runs it: the turn ends when it finishes or when
 * its own limit passes, never because the Workflow waiting on it was put to sleep.
 *
 * Think's `step.prompt()` waits for the turn's event with `step.waitForEvent(..., { timeout })`,
 * and `_waitForPromptEvent()` treats every error from that wait as a timeout: unless
 * `cancelOnTimeout` is `false` it cancels the live submission with `Workflow prompt wait timed
 * out` and throws `ThinkPromptTimeoutError`. The Workflows engine shuts an instance down after
 * five minutes of pure waiting and restarts it on the event, so a long turn fails its wait for a
 * reason that is not its limit, and the prompt cancels a turn that was working normally. So:
 *
 * - the turn's start is recorded in a step of its own, `<name>-turn-start`, and cached there, so a
 *   replay after the engine restarts still reads the turn's real start (`plan-started` already
 *   exists in the plan's Workflow, hence the suffix);
 * - the wait never cancels (`cancelOnTimeout: false`), and the prompt step keeps the name it was
 *   given, so runs in progress during a deploy carry on;
 * - a `ThinkPromptTimeoutError` is compared with the recorded start, outside any step: under the
 *   limit it is rethrown as it came and no step runs, since a step recording "not cancelled" would
 *   be replayed from its cache at the real timeout and the turn would never be cancelled;
 * - at or past the limit one step, `<name>-turn-cancel`, stops the turn, and a step that fails
 *   there (the engine may be going down: `RPC stub used after being disposed`) is swallowed;
 * - the error is always rethrown as the same object: `rejectedStep()` finds the failed step by
 *   identity, and the build's, the plan's and the captain's own checks match it by name.
 *
 * `timeout` is a plain number of milliseconds or a `"<n> second(s)"`, `"<n> minute(s)"`,
 * `"<n> hour(s)"` or `"<n> day(s)"` string, which the helper reads in milliseconds before the
 * prompt. Any other form (`WorkflowSleepDuration` allows `week`, `month` and `year` too) is refused
 * before the prompt, and so is no timeout at all: without one the helper could not tell a real
 * timeout from a broken wait, which is the failure it exists to end.
 */
import type { ThinkPromptOptions, ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { z, ZodObject } from "zod";

/** How long one millisecond of each unit the helper reads is worth. */
const UNIT_MS: Readonly<Record<string, number>> = {
  second: 1_000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
};

/** A duration the helper reads: a count, a space, and one of `UNIT_MS`'s units, plural or not. */
const DURATION = /^(\d+(?:\.\d+)?) (second|minute|hour|day)s?$/;

/** Think's name for the error a prompt's wait throws, whatever ended the wait. */
const PROMPT_TIMEOUT = "ThinkPromptTimeoutError";

/** The reason the helper gives a turn it stops: Think's own sentence for a cancelled submission. */
const CANCEL_REASON = "Workflow prompt wait timed out";

/** The cancel step's settings: retried a little, and done before the engine can take the instance. */
const CANCEL_STEP = {
  retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
  timeout: "2 minutes",
} as const;

/**
 * The agent method the helper calls to stop a turn: Think's own `cancelSubmission()`, which every
 * agent of the factory has.
 */
export interface TurnPromptAgent {
  cancelSubmission(submissionId: string, reason?: unknown): Promise<unknown>;
}

/** A turn's limit in milliseconds, from the number or the string form the helper reads. */
function timeoutMsOf(timeout: unknown): number {
  if (typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0) return timeout;
  const match = typeof timeout === "string" ? DURATION.exec(timeout) : null;
  if (match) {
    const unit = UNIT_MS[match[2]];
    if (unit !== undefined) return Math.round(Number(match[1]) * unit);
  }
  throw new Error(
    `promptTurn: the timeout ${String(timeout)} is not a number of milliseconds or a ` +
      `"<n> second(s)", "<n> minute(s)", "<n> hour(s)" or "<n> day(s)" duration`,
  );
}

/**
 * One agent turn, `step.prompt` step `name`: its report, parsed by `options.output`. A wait that
 * failed before the turn's own limit is rethrown as it came, and the turn is left alone; one that
 * failed at or past the limit stops the turn first, and the same error is rethrown.
 */
export async function promptTurn<Schema extends ZodObject>(
  step: ThinkWorkflowStep,
  agent: TurnPromptAgent,
  name: string,
  options: ThinkPromptOptions<Schema>,
): Promise<z.infer<Schema>> {
  const startedAt = await step.do(`${name}-turn-start`, async () => Date.now());
  const timeoutMs = timeoutMsOf(options.timeout);
  try {
    return await step.prompt(name, { ...options, cancelOnTimeout: false });
  } catch (error) {
    const { name: errorName, submissionId } = (error ?? {}) as {
      name?: unknown;
      submissionId?: unknown;
    };
    if (errorName !== PROMPT_TIMEOUT || typeof submissionId !== "string") throw error;
    // Outside any step: a step here would be replayed from its cache at the real timeout.
    if (Date.now() - startedAt < timeoutMs) throw error;
    await cancelTurn(step, agent, name, submissionId);
    throw error;
  }
}

/**
 * Stops the turn `submissionId`, in one step named `<name>-turn-cancel`. A step that fails, or a
 * cancel that fails, is swallowed: the engine may be going down, and the turn's own error stands.
 */
async function cancelTurn(
  step: ThinkWorkflowStep,
  agent: TurnPromptAgent,
  name: string,
  submissionId: string,
): Promise<void> {
  try {
    await step.do(`${name}-turn-cancel`, CANCEL_STEP, async () => {
      await agent.cancelSubmission(submissionId, CANCEL_REASON);
    });
  } catch {
    // The turn is cancelled or the instance is going down: either way the turn's error stands.
  }
}
