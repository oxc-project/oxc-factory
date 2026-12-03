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

/** Whether `branch` is a `triageFixBranch()`. */
export function isTriageFixBranch(branch: string): boolean {
  return /^factory\/triage-\d+$/.test(branch);
}
