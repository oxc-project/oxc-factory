/**
 * What a build run ended as, and how the scheduler reads it (`Builder.outcome()`). Pure, so it is
 * unit-tested; the build agent records each run's result in its Durable Object storage before it
 * hands the task back to the scheduler, and reads the Workflow's live status only for a run that
 * recorded nothing.
 */
import type { RunOutcome } from "../plan/schedule.ts";

/**
 * What the build's request-review step did with the pull request it opened or pushed to: the review
 * agent started a review, queued one behind its own run, found the run it already had (a retried
 * step), dropped the trigger, or the step gave up; or the repository turns the review agent off.
 * `handed` is an answer the build cannot read, which counts as handed over and never as a failure
 * (a mocked step, a changed queue). The scheduler keeps it with the run's outcome, so a later task
 * re-asks a review that never started (t07).
 */
export type ReviewHandover =
  | "started"
  | "queued"
  | "duplicate"
  | "dropped"
  | "failed"
  | "off"
  | "handed";

/**
 * The handover the review agent's `enqueue()` answered, as the build reads it: its disposition
 * when it is one the build knows, and `handed` for any other answer, which is never a failure.
 */
export function handoverOf(answer: unknown): ReviewHandover {
  const disposition = (answer as { disposition?: unknown } | null | undefined)?.disposition;
  switch (disposition) {
    case "started":
    case "queued":
    case "duplicate":
    case "dropped":
      return disposition;
    default:
      return "handed";
  }
}

/** A run's own record of how it ended. `ms` is its sandbox time, from prepare to its end. */
export type BuildResult =
  | {
      status: "pr-opened";
      pr: number;
      url: string;
      ms: number;
      /** What the request-review step did, once the pull request was open. Absent before it ran. */
      reviewRequest?: ReviewHandover;
    }
  /** A draft task's diff, posted as comment `comment` on the issue; nothing was committed. */
  | { status: "drafted"; comment: number; url: string; ms: number }
  /**
   * The task's change is already on the default branch, so the run opened no pull request.
   * `by` is how the factory found it: `exact`, when the run's own change leaves the default
   * branch's tree as it is, or `reported`, when the implementer said so (`already_done`) and the
   * factory's check of that claim passed (`checkAlreadyDone()`). `paths` are the paths that show
   * it, and `commits` the commits since the board's base that touched them.
   */
  | {
      status: "already-on-main";
      by: "exact" | "reported";
      paths: string[];
      commits: string[];
      ms: number;
    }
  /**
   * `retry`: whether another attempt from a newer head could change it. `unchecked_done`: the
   * implementer claimed the task was already done, and the factory's check of the claim failed, so
   * the scheduler sends the task to a person rather than retry it.
   */
  | { status: "failed"; retry: boolean; reason: string; ms: number; unchecked_done?: true }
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
 * request or a task the default branch already covers counts as built. `none` makes the scheduler
 * send the trigger again; a repeat of one that is queued starts nothing new.
 */
export function runOutcome(recorded: BuildResult | null, live: LiveRun): RunOutcome {
  if (recorded) {
    if (recorded.status === "pr-opened") {
      return {
        kind: "succeeded",
        ms: recorded.ms,
        ...(recorded.reviewRequest === undefined ? {} : { reviewRequest: recorded.reviewRequest }),
      };
    }
    if (recorded.status === "drafted") {
      return { kind: "succeeded", ms: recorded.ms, drafted: true };
    }
    if (recorded.status === "already-on-main") {
      // A task the default branch already covers is done: the scheduler closes it, no pull
      // request and no retry.
      return {
        kind: "succeeded",
        ms: recorded.ms,
        alreadyOnMain: { commits: recorded.commits },
      };
    }
    return {
      kind: "failed",
      ms: recorded.ms,
      retry: recorded.status === "superseded" || recorded.retry,
      ...(recorded.status === "failed" && recorded.unchecked_done === true
        ? { uncheckedDone: true }
        : {}),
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

/** What the build agent holds of one run id: its recorded result and the Workflow's live view. */
export interface RunRecord {
  recorded: BuildResult | null;
  live: LiveRun;
}

/**
 * The outcome of the task's current run on its board revision, across the deploy that named runs
 * by revision (`LegacyBuildTrigger`): `current` is the run under its new id, `legacy` under the
 * id the same attempt or round had before. The new id wins whenever it has a record or an
 * instance. Else a legacy run that is still active counts as running, whichever board it builds,
 * so nothing starts beside it: a replaced board's run is superseded at load-task or at its push,
 * and only then is the attempt sent again. A legacy run that ended counts only when `proven`:
 * the task's progress record shows it ran on this revision. Otherwise its record may be a
 * replaced board's (the reused attempt numbers a re-plan restarts), and the attempt reads as
 * `none`, so the scheduler sends it again under its new id. A legacy run that recorded
 * `superseded` reads as `none` too: a legacy trigger that starts after the deploy is always
 * superseded at load-task, and that must send the attempt again, not count a failure.
 */
export function legacyOutcome(current: RunRecord, legacy: RunRecord, proven: boolean): RunOutcome {
  if (current.recorded || current.live.status !== "missing") {
    return runOutcome(current.recorded, current.live);
  }
  if (!legacy.recorded && ACTIVE.has(legacy.live.status)) return { kind: "running" };
  if (!proven || legacy.recorded?.status === "superseded") return { kind: "none" };
  return runOutcome(legacy.recorded, legacy.live);
}
