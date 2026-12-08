/**
 * The pure checks the rebase run's verify step runs beside `vp run ready`: the rebased branch
 * may change only what the pull request itself changed, and its conflict resolution may write
 * nothing the factory's floors or the repository's policy forbid. The agent that resolves the
 * conflicts runs the pull request's own code in its sandbox, so the checks bound what its
 * resolution can carry to the branch. Pure, so they are unit-tested; the rebase workflow reads
 * the diffs and the contents and calls them.
 */
import { inlineCode } from "../markdown.ts";
import type { RepoPolicy } from "../policy.ts";
import { triageForbidden } from "../protected.ts";

/** Up to five paths as inline code, then the count of the rest, as a comment shows them. */
function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).map((path) => inlineCode(path, { comment: true }));
  return paths.length > 5 ? `${shown.join(", ")} and ${paths.length - 5} more` : shown.join(", ");
}

/**
 * The paths one diff changes, and whether GitHub's list of them is whole: it caps the file
 * lists it returns and omits them entirely when a comparison is too large, so a list it may
 * have cut short is marked incomplete rather than checked against its part.
 */
export interface DiffPaths {
  /**
   * Every path the diff touches, renames' old paths included (`changedPaths()`): a rename out of
   * a directory still changes the old path.
   */
  paths: readonly string[];
  /** Whether `paths` is known to be every path the diff touches. */
  complete: boolean;
}

/**
 * Why the rebased branch fails the subset check, or null if it passes: every path it changes
 * against the default head must be a path the pull request's own diff touched, renames' old
 * paths included, so the rebase cannot carry a change the author never made and no reviewer
 * read as theirs.
 *
 * `original` is the pull request's own diff as GitHub lists it, and a list that may be capped
 * or incomplete is refused, since the paths it cut short could be exactly the ones to check.
 * `rebased` is what the sandbox's diff against the default head shows, which nothing caps.
 */
export function subsetViolation(original: DiffPaths, rebased: readonly string[]): string | null {
  if (!original.complete) {
    return "GitHub may not have listed every path this pull request's diff touches, so the factory cannot check the rebased branch against them";
  }
  const touched = new Set(original.paths);
  const outside = rebased.filter((path) => !touched.has(path));
  if (outside.length > 0) {
    return `the rebase changed ${listPaths(outside)}, which the pull request's diff does not touch`;
  }
  return null;
}

/**
 * The paths whose content the rebase's resolution changed: every path either map holds whose
 * content in `rebased` differs from its content in `original` — a file against no file (`null`)
 * counts, and so does a path one map holds and the other does not.
 *
 * The caller loads the maps for the paths to check, which are the paths the rebased branch
 * changes against the default head: each file's text in the rebased tree, and its text in the
 * original head, where a file the original head does not hold reads `null`. A path only the
 * pull request changed then replays with the text its head already had and is not named, while
 * one the resolution rewrote is — and those are the paths the forbidden check
 * (`forbiddenResolution`) applies to. Sorted, so what a caller shows is deterministic.
 */
export function resolutionChanged(
  original: ReadonlyMap<string, string | null>,
  rebased: ReadonlyMap<string, string | null>,
): string[] {
  const paths = new Set<string>([...rebased.keys(), ...original.keys()]);
  return [...paths].filter((path) => original.get(path) !== rebased.get(path)).sort();
}

/**
 * The paths the rebase's resolution wrote that it may not have: those in `changed`
 * (`resolutionChanged()`'s) under the factory's floors (`TRIAGE_FORBIDDEN_PREFIXES`) or the
 * repository's policy (`triageForbidden`, read at the default head). A pull request's own diff
 * may still change them — a person's change, reviewed as such — but the factory's rebase
 * resolves conflicts in code, and never into a workflow, a skill, a hook or a path the
 * repository's policy forbids. Case-insensitive, as `triageForbidden` is.
 */
export function forbiddenResolution(policy: RepoPolicy, changed: readonly string[]): string[] {
  const forbidden = triageForbidden(policy);
  return changed.filter((path) => forbidden({ path, link: false }));
}
