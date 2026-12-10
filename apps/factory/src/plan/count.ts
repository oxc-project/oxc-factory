/**
 * A task's size proxy: how many files its area matches at the commit the planner read. The plan
 * run counts them in its own `count-files` step, from the trees API read recursively at
 * `headSha`, and `validatePlan()` refuses a task over `MAX_TASK_FILES` when it is given the
 * counts. Like `rootError()`, this is a planning check and not a safety one: a board that passes
 * without counts (every board `checkBoard()` reads) still builds, held to its area whether or not
 * that area exists. Pure, so it is unit-tested.
 */
import { withinPattern } from "../policy.ts";

/** One entry of a tree listing, as the GitHub trees API gives it. */
export interface TreeEntry {
  path?: string | undefined;
  type?: string | undefined;
}

/** A tree listing as `git.getTree` returns it. */
export interface TreeListing {
  truncated?: boolean | undefined;
  tree: readonly TreeEntry[];
}

/**
 * Every regular file's path in `listing`, a tree read recursively, for counting. A truncated
 * listing throws, so the step retries and then fails: a count from part of the tree is no count,
 * and a plan must not pass a check the factory could not make. Only a blob is a file: a symbolic
 * link or a submodule is nothing the task's area holds a file of.
 */
export function treePaths(listing: TreeListing): string[] {
  if (listing.truncated === true) {
    throw new Error("The tree is too large to list, so the plan's task areas cannot be counted.");
  }
  return listing.tree.flatMap((entry) => (entry.type === "blob" && entry.path ? [entry.path] : []));
}

/** How many of `paths` the task's `area` matches: a file inside it (`withinPattern()`). */
export function countAreaFiles(paths: readonly string[], area: readonly string[]): number {
  return paths.filter((path) => area.some((pattern) => withinPattern(path, pattern))).length;
}

/**
 * Each task's count, keyed by its id, from the plan the planner returned. A task whose id or
 * `files` `validatePlan()` will refuse anyway is left out: the step counts what it can rather
 * than throwing before the check that reports it.
 */
export function areaCounts(paths: readonly string[], tasks: unknown): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!Array.isArray(tasks)) return counts;
  for (const task of tasks as unknown[]) {
    if (typeof task !== "object" || task === null) continue;
    const { id, files } = task as { id?: unknown; files?: unknown };
    if (typeof id !== "string" || !Array.isArray(files)) continue;
    const area = (files as unknown[]).filter((file): file is string => typeof file === "string");
    counts[id] = countAreaFiles(paths, area);
  }
  return counts;
}
