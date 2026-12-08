/**
 * The branches the factory pushes to. The review agent tells the factory's own pull requests
 * apart by them, so the agents that push and the one that reviews share these names.
 */

/** bump-deps' branch. Its pull request merges on its own once the required checks pass. */
export const BUMP_DEPS_BRANCH = "factory/bump-deps";

/** The branch a triage fix for `issue` is pushed to. */
export function triageFixBranch(issue: number): string {
  return `factory/triage-${issue}`;
}

/**
 * The branch an approved feature request for `issue` is pushed to. Not a `triageFixBranch()`:
 * review never merges a feature, its code owner does.
 */
export function featureBranch(issue: number): string {
  return `factory/feature-${issue}`;
}

/** Whether `branch` is a `featureBranch()`. */
export function isFeatureBranch(branch: string): boolean {
  return /^factory\/feature-\d+$/.test(branch);
}

/** Whether `branch` is a `triageFixBranch()`. */
export function isTriageFixBranch(branch: string): boolean {
  return /^factory\/triage-\d+$/.test(branch);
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
