/**
 * The captain's own limits (`docs/design/captain-agent.md` §5): how long one answer turn may work,
 * how many tool steps it has, and how much of the thread the factory reads and keeps. No per-person
 * or per-day caps: only a maintainer or a member of the repository's organization can ask.
 */

/** Tool steps one answer turn has, counted as the build's per-turn budget is. */
export const CAPTAIN_STEP_BUDGET = 60;

/** How long one answer turn may take, as the Workflow's sleep durations are written. */
export const CAPTAIN_STEP_MS = "30 minutes";

/**
 * Continuations one request may get: one after a report the factory cannot use, and one telling a
 * turn that asked for a sandbox to answer without it (until the sandbox steps exist).
 */
export const MAX_CONTINUATIONS = 2;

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
