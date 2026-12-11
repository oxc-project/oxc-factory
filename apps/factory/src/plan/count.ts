/**
 * A task's size proxy: how many files its area matches at the commit the planner read. The plan
 * run counts them in its own `count-files` step, from the trees API read recursively at
 * `headSha`, and `validatePlan()` refuses a task over `MAX_TASK_FILES` when it is given the
 * counts. Like `rootError()`, this is a planning check and not a safety one: a board that passes
 * without counts (every board `checkBoard()` reads) still builds, held to its area whether or not
 * that area exists. The same tree resolves each task's `changes`, for `validatePlan()`'s check
 * that a file the build edits lies in its area (#124). Pure, so it is unit-tested.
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

/**
 * The files at the commit that a task's `changes` entry names: the path as written, when the tree
 * holds it, or a tree path that ends at it — `build/builder.ts` names
 * `apps/factory/src/build/builder.ts`, the relative form a brief uses. In the tree's order. Empty
 * when the tree holds no such file: a file the task creates, which is no error.
 */
export function resolveChangePaths(paths: readonly string[], change: string): string[] {
  const written = change.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (written === "") return [];
  return paths.filter((path) => path === written || path.endsWith(`/${written}`));
}

/**
 * The `changes` entries that name a file at the commit outside the task's `area`, each with that
 * file, in the order the task lists them: what `validatePlan()` refuses, since a build may only
 * edit files its area matches (#124's first board held a task whose widened types were read
 * outside its area). An entry that matches one of the area's patterns as written passes, as does
 * one that names no file at the commit (a file the task creates); an entry that names several
 * files outside the area is named by the first. Nothing here reads a task's brief.
 */
export function changesOutsideArea(
  paths: readonly string[],
  changes: readonly string[],
  area: readonly string[],
): { change: string; file: string }[] {
  const outside: { change: string; file: string }[] = [];
  for (const change of changes) {
    if (area.some((pattern) => withinPattern(change, pattern))) continue;
    const file = resolveChangePaths(paths, change).find(
      (path) => !area.some((pattern) => withinPattern(path, pattern)),
    );
    if (file !== undefined) outside.push({ change, file });
  }
  return outside;
}

/**
 * What the plan run reads of the tree at the commit the planner read, in its counting steps: each
 * task's area count (`areaCounts()`), and every file's path (`treePaths()`), which
 * `validatePlan()` resolves a task's `changes` against.
 */
export interface TreeRead {
  counts: Record<string, number>;
  paths: string[];
}
