/**
 * The captain's own limits (`docs/design/captain-agent.md` §5): how long one answer turn may work,
 * how many tool steps it has, how much of the thread the factory reads and keeps, and how much
 * sandbox and git history one request may ask for. No per-person or per-day caps: only a maintainer
 * or a member of the repository's organization can ask.
 */

/** Tool steps one answer turn has, counted as the build's per-turn budget is. */
export const CAPTAIN_STEP_BUDGET = 60;

/** How long one answer turn may take, as the Workflow's sleep durations are written. */
export const CAPTAIN_STEP_MS = "30 minutes";

/**
 * Continuations one request may get after a report the factory cannot use: a turn that ended
 * without a report, with arguments the schema refused, or out of its time.
 */
export const MAX_CONTINUATIONS = 2;

/**
 * Sandbox and history continuations one request may get: a turn that asks for a sandbox or more
 * history gets it, in a step of its own, at most this many times. After that it answers with what
 * it has.
 */
export const MAX_NEEDS_CONTINUATIONS = 3;

/**
 * Most commits a deepen step fetches: a repository's recent past, which is what a regression
 * bisect needs. A turn cannot ask for more, and a fetch of this size fits in the deepen step.
 */
export const MAX_CAPTAIN_HISTORY_COMMITS = 5000;

/**
 * The commits a deepen step fetches for the `commits` a turn asked for, bounded by
 * `MAX_CAPTAIN_HISTORY_COMMITS` and at least one: what the fetch asks git for.
 */
export function captainHistoryDepth(commits: number): number {
  const wanted = Number.isFinite(commits) ? Math.floor(commits) : MAX_CAPTAIN_HISTORY_COMMITS;
  return Math.min(Math.max(wanted, 1), MAX_CAPTAIN_HISTORY_COMMITS);
}

/** Most comments of the thread the run reads, the newest ones: the oldest are the least likely. */
export const MAX_CONTEXT_COMMENTS = 50;

/** Most issues or pull requests the thread links that the run reads. */
export const MAX_LINKED = 20;

/** Most files of a pull request the run reads. */
export const MAX_CONTEXT_FILES = 100;

/** Most review comments of a pull request the run reads. */
export const MAX_CONTEXT_REVIEW_COMMENTS = 50;

/** Most earlier requests the factory keeps on one thread: the newest ones, oldest dropped. */
export const MAX_RECORD_ENTRIES = 10;

/** Most requests the factory notes it could not take at once, per thread. */
export const MAX_NOT_TAKEN = 5;
