/**
 * What a build run ended as, and how the scheduler reads it (`Builder.outcome()`). Pure, so it is
 * unit-tested; the build agent records each run's result in its Durable Object storage before it
 * hands the task back to the scheduler, and reads the Workflow's live status only for a run that
 * recorded nothing.
 */
import type { RunOutcome } from "../plan/schedule.ts";

/** A run's own record of how it ended. `ms` is its sandbox time, from prepare to its end. */
export type BuildResult =
  | { status: "pr-opened"; pr: number; url: string; ms: number }
  /** `retry`: whether another attempt from a newer head could change it. */
  | { status: "failed"; retry: boolean; reason: string; ms: number }
  /** The status no longer names this attempt or round, or names no approved board now. */
  | { status: "superseded"; reason: string; ms: number };

/**
 * The sandbox time counted for a run that failed without recording it (it errored, or was
 * terminated) and whose start and end the agent's tracking does not show: the implement step's
 * timeout and verify's, so an unknown run uses up budget rather than none.
 */
export const UNKNOWN_RUN_MS = (2 * 60 + 40) * 60 * 1000;

/** The Workflow's live view of a run that recorded no result. */
export type LiveRun =
  /** No instance by that id: the trigger is still queued, or never arrived. */
  { status: "missing" } | { status: string; elapsedMs: number | null };

// `unknown` counts as running: a run whose state cannot be read is never taken as ended.
const ACTIVE = new Set(["queued", "running", "paused", "waiting", "waitingForPause", "unknown"]);

/**
 * The scheduler's `RunOutcome` of a run: its recorded result when it has one, else what the
 * Workflow shows. A recorded `superseded` run counts as a failure a retry may change, so the
 * scheduler never waits on it. A run that ended without a record failed in a way a retry may
 * change; one that completed without a record is read the same way, since only a recorded pull
 * request counts as built. `none` makes the scheduler send the trigger again; a repeat of one
 * that is queued starts nothing new.
 */
export function runOutcome(recorded: BuildResult | null, live: LiveRun): RunOutcome {
  if (recorded) {
    if (recorded.status === "pr-opened") return { kind: "succeeded", ms: recorded.ms };
    return {
      kind: "failed",
      ms: recorded.ms,
      retry: recorded.status === "superseded" || recorded.retry,
    };
  }
  if (live.status === "missing") return { kind: "none" };
  if (ACTIVE.has(live.status)) return { kind: "running" };
  const ms = "elapsedMs" in live && live.elapsedMs !== null ? live.elapsedMs : UNKNOWN_RUN_MS;
  return { kind: "failed", ms, retry: true };
}

/**
 * A run's sandbox time: from the prepare-start step, just before prepare, to its end. None for a
 * run that never reached prepare; never negative, whatever the clocks say.
 */
export function sandboxMs(startedAt: number | null, now: number): number {
  return startedAt === null ? 0 : Math.max(0, now - startedAt);
}

/**
 * Whether another attempt could change a run that threw `error`: not when a step gave up with a
 * `NonRetryableError` (a missing skill, a change the factory does not commit), which fails the
 * same way from any head. Read by name, since the class comes from `cloudflare:workflows`; any
 * other error may be transient.
 */
export function retryAfterError(error: unknown): boolean {
  return !(error instanceof Error && error.name === "NonRetryableError");
}
