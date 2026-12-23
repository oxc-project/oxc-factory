/**
 * The branches the factory pushes to. The review agent tells the factory's own pull requests
 * apart by them, so the agents that push and the one that reviews share these names.
 */

/**
 * The branch of the old bump-deps pull requests. Review still reads it, and reviews and merges one
 * like a planned task's, under the factory's rules.
 */
export const BUMP_DEPS_BRANCH = "factory/bump-deps";

/**
 * The branch an approved feature request for `issue` was pushed to, before triage stopped
 * implementing features. Review never merges one: its code owner does.
 */
export function featureBranch(issue: number): string {
  return `factory/feature-${issue}`;
}

/** Whether `branch` is a `featureBranch()`. */
export function isFeatureBranch(branch: string): boolean {
  return /^factory\/feature-\d+$/.test(branch);
}

/**
 * The branch a planned task is built on, `factory/build-<n>-<task id>`. The scheduler finds the
 * task's pull request by it, and a closed one reaches the scheduler by it (`parseBuildBranch()`).
 */
export function buildBranch(issue: number, task: string): string {
  return `factory/build-${issue}-${task}`;
}

/** The issue and task of a build branch (`buildBranch()`), or null. */
export function parseBuildBranch(ref: string): { issue: number; task: string } | null {
  const match = /^factory\/build-([1-9]\d{0,9})-(t\d{2})$/.exec(ref);
  return match ? { issue: Number(match[1]), task: match[2]! } : null;
}
