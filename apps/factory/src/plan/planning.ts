/**
 * When the issue's plan runs ran, as the plan agent records them, and whether one was in
 * progress when `plan: approved` was added. Pure, so it is unit-tested.
 */

/** The issue's latest plan run: when it started, and when it ended (absent while it runs). */
export interface Planning {
  runId: string;
  startedAt: string;
  endedAt?: string;
}

/**
 * The plan run in progress at `at` (an ISO time), or null. A run that has not recorded its end
 * counts as in progress from its start on; the plan agent then asks the Workflows API whether
 * it still runs (`runEnded()`), since a terminated run never records its end.
 */
export function inProgressAt(planning: Planning | undefined, at: string): string | null {
  if (!planning) return null;
  const time = Date.parse(at);
  if (!(Date.parse(planning.startedAt) <= time)) return null;
  if (planning.endedAt !== undefined && Date.parse(planning.endedAt) <= time) return null;
  return planning.runId;
}

/**
 * Whether a commit made at `committed` (an ISO time) came before a label added at `labeled`.
 * GitHub records both to the second, so the same second counts as after: the approver may not
 * have seen that revision.
 */
export function committedBefore(committed: string, labeled: string): boolean {
  return Date.parse(committed) < Date.parse(labeled);
}

/** The Workflows statuses a run never leaves. */
const ENDED_STATUSES: ReadonlySet<string> = new Set(["complete", "errored", "terminated"]);

/**
 * Whether a run with Workflows status `status` has ended for good. Any other status, including
 * one this code does not know, counts as still running.
 */
export function runEnded(status: string): boolean {
  return ENDED_STATUSES.has(status);
}
