/**
 * What merged into the default branch since the board was planned, in one task's area: the
 * compare of the board's `base_sha` with the commit the run cloned, shaped once here, and the
 * per-task view the build prompt shows. Pure, so it is unit-tested; the build workflow makes the
 * GitHub calls (`repos.compareCommitsWithBasehead`, one `pulls.listFiles` per sibling pull
 * request) and passes what they returned.
 *
 * A task built long after its board was planned must not redo work another task already merged.
 * The implementer reads the view before it builds, and reports the task `already_done` when the
 * done conditions already hold. The list is never trusted when it may be incomplete: it could
 * hide a merged part of the task, so the prompt says so and shows none.
 */
import { COMPARE_FILE_CAP } from "../review/merge.ts";
import { LIST_FILES_LIMIT } from "../review/report.ts";
import { resolveChangePaths } from "../plan/count.ts";
import type { FixCause } from "../plan/schedule.ts";
import { inArea } from "./area.ts";

/** Most changed paths the per-task view lists: more than this in one area is not one read. */
export const MAX_BASE_DIFF_PATHS = 50;

/** One file of a compare or of `pulls.listFiles`, as this module reads it. */
export interface ListedFile {
  filename: string;
  /** For a rename, the old path. */
  previous_filename?: string;
}

/** What GitHub's compare returned, as this module reads it. */
export interface CompareResponse {
  /** GitHub's status: `ahead`, `behind`, `diverged` or `identical`. */
  status: string;
  /** The commits it lists, in its order. */
  commits: readonly { sha: string }[];
  /**
   * The files it lists, absent when GitHub omits them: it does not list the files of a
   * comparison that changes `COMPARE_FILE_CAP` files or more.
   */
  files?: readonly ListedFile[] | undefined;
}

/** The compare of the board's base with the cloned head, shaped once for every reader. */
export interface BaseCompare {
  /** GitHub's status of the compare, or null when it refused it (404 or 422). */
  status: string | null;
  /**
   * Whether `paths` is known to be every path the compare changes: false when GitHub refused the
   * compare, when it cut the file list, and for every status but `ahead` and `identical`.
   */
  complete: boolean;
  /**
   * The commit shas the compare lists, whatever its status and whether or not it is complete, so
   * a later step can filter by them rather than by their count.
   */
  commits: string[];
  /**
   * The changed paths it lists, renames' old paths included. They are all of them only when
   * `complete`.
   */
  paths: string[];
}

/**
 * The paths of a file list from the compare or from `pulls.listFiles`, in its order and without
 * a repeat: a renamed file counts at its old path and at its new one.
 */
export function listPaths(files: readonly ListedFile[]): string[] {
  return [
    ...new Set(
      files.flatMap((file) =>
        file.previous_filename ? [file.previous_filename, file.filename] : [file.filename],
      ),
    ),
  ];
}

/**
 * `response` shaped for the readers here, or the refusal of a compare GitHub would not make:
 * `response` is null for a 404 or a 422 (a base commit that is gone, or a head with no history in
 * common with it). Only `ahead` describes what reached the default branch after the base;
 * `identical` is complete with no path, since nothing changed between the two commits. A compare
 * whose file list GitHub cut at `COMPARE_FILE_CAP` may change more, so it is incomplete too, and
 * its commit shas are kept all the same.
 */
export function shapeCompare(response: CompareResponse | null): BaseCompare {
  if (response === null) return { status: null, complete: false, commits: [], paths: [] };
  const commits = response.commits.map((commit) => commit.sha);
  const status = response.status;
  const paths = response.files ? listPaths(response.files) : [];
  if (status === "identical") return { status, complete: true, commits, paths: [] };
  const complete =
    status === "ahead" && response.files !== undefined && response.files.length < COMPARE_FILE_CAP;
  return { status, complete, commits, paths };
}

/** A sibling task's pull request, as the base diff reads it. */
export interface SiblingPull {
  /** The pull request's number, as `status.json` names it. */
  pr: number;
  /**
   * The paths it changes, renames' old paths included, or null when GitHub's list is cut at
   * `LIST_FILES_LIMIT`: a cut list may miss a path, so the base diff is incomplete.
   */
  paths: readonly string[] | null;
}

/**
 * The sibling pull request `pr` from its `pulls.listFiles` list: its paths, or null when the list
 * is cut at `LIST_FILES_LIMIT`, where GitHub stops listing and a path may be missing.
 */
export function siblingPull(pr: number, listed: readonly ListedFile[]): SiblingPull {
  return { pr, paths: listed.length >= LIST_FILES_LIMIT ? null : listPaths(listed) };
}

/** A path of the diff this board's own earlier tasks changed, and the pull requests that did. */
export interface SiblingMark {
  path: string;
  /** The numbers of this board's pull requests that changed the path, ascending. */
  prs: number[];
}

/** The diff since the board's base, as the build prompt shows it to one task. */
export interface TaskBaseDiff {
  /** The board's `base_sha`: the default branch's head the planner read. */
  base: string;
  /** The commit this run cloned: the default branch's head, or for a conflict round its newer head. */
  head: string;
  /** The compare's status, or null when GitHub refused it. */
  status: string | null;
  /** Whether `paths` is the whole of what changed in the task's area since the base. */
  complete: boolean;
  /** How many commits the compare lists; none when it refused the compare. */
  commits: number;
  /**
   * The shas of the commits the compare lists, from the base to the head: a commit that touched a
   * cited path covers the task only when it is one of them (`coveringCommits()`), since
   * `listCommits` also returns the history from before the base.
   */
  shas: string[];
  /**
   * The changed paths in the task's area, at most `MAX_BASE_DIFF_PATHS` of them, in the compare's
   * order. None when `complete` is false: a partial list is not shown at all.
   */
  paths: string[];
  /** Which of `paths` this board's own earlier tasks changed, in the order of `paths`. */
  siblings: SiblingMark[];
}

/**
 * The diff since the board's base for one task: the paths of `compare` within the task's area
 * (`files`), at most `MAX_BASE_DIFF_PATHS` of them, and which of those a sibling task's pull
 * request changed. The list is incomplete, and there is none, when the compare is incomplete,
 * when the area holds more than the cap, or when a sibling's file list was cut at
 * `LIST_FILES_LIMIT`.
 */
export function taskBaseDiff(input: {
  base: string;
  head: string;
  compare: BaseCompare;
  /** The task's area patterns, as its `files` on the board. */
  files: readonly string[];
  siblings: readonly SiblingPull[];
}): TaskBaseDiff {
  const { compare, files, siblings } = input;
  const inAreaPaths = [
    ...new Set(compare.paths.filter((path) => files.some((pattern) => inArea(path, pattern)))),
  ];
  const cut = siblings.some((sibling) => sibling.paths === null);
  const complete = compare.complete && !cut && inAreaPaths.length <= MAX_BASE_DIFF_PATHS;
  const paths = complete ? inAreaPaths : [];
  const kept = new Set(paths);
  const changedBy = new Map<string, number[]>();
  for (const sibling of siblings) {
    for (const path of sibling.paths ?? []) {
      if (!kept.has(path)) continue;
      const prs = changedBy.get(path) ?? [];
      if (!prs.includes(sibling.pr)) prs.push(sibling.pr);
      changedBy.set(path, prs);
    }
  }
  const marks = paths.flatMap((path) => {
    const prs = changedBy.get(path);
    return prs === undefined ? [] : [{ path, prs: [...prs].sort((a, b) => a - b) }];
  });
  return {
    base: input.base,
    head: input.head,
    status: compare.status,
    complete,
    commits: compare.commits.length,
    shas: compare.commits,
    paths,
    siblings: marks,
  };
}

/** Most covering commits a run names: one comment line's worth. */
export const MAX_COVERING_COMMITS = 10;

/**
 * Why an `already_done` claim does not show the task is done, as `checkAlreadyDone()` found it:
 * a fixed phrase each in the builds comment (`failurePhrase()`).
 */
export type DoneProblem =
  /** The compare is incomplete, or the run read none: the list may miss a merged part. */
  | "incomplete"
  /** The board is a shortcut's (`source`): no planner named the task's `changes`. */
  | "source"
  /** The task's `changes` is empty, or absent: nothing names what the task changes. */
  | "empty-changes"
  /** The claim cites no path. */
  | "uncited"
  /** A cited path is not in the list. */
  | "unlisted"
  /** A cited path was changed by this board's own task, not by the merged work alone. */
  | "sibling"
  /** An entry of the task's `changes` matches no path in the list. */
  | "uncovered";

/** What `checkAlreadyDone()` found: the cited paths, and whether they show the task is done. */
export type DoneCheck =
  | { ok: true; paths: string[] }
  | { ok: false; problem: DoneProblem; paths: string[] };

/**
 * The factory's check of an implementer's `already_done` claim (`BuildReport.already_done`): the
 * task's done conditions already hold on the default branch, so the run ends with no pull request
 * (`BuildResult` `already-on-main`). The claim alone is never trusted, so every check must hold:
 *
 * - the diff since the board's base is complete (`TaskBaseDiff.complete`), so the list misses no
 *   merged part of the task;
 * - the board is a planned one: a shortcut's board (`source`) has no planner's `changes` to check;
 * - the task's `changes` is not empty, and every entry is in the list, matched as
 *   `resolveChangePaths()` matches it (the entry as written, or a path ending `/<entry>`): a file
 *   the task creates is not on the default branch, so the task is not done;
 * - the claim cites at least one path, each is in the list, and none was changed by this board's
 *   own earlier tasks (`TaskBaseDiff.siblings`): a sibling's work is not this task's.
 *
 * The paths a pass returns are the cited ones, deduplicated in the claim's order: what the run
 * looks up the covering commits for. Pure, so it is unit-tested; the workflow makes the calls.
 */
export function checkAlreadyDone(input: {
  /** The diff since the board's base, or null when the run read none. */
  diff: TaskBaseDiff | null;
  /** The paths the claim cites (`already_done.paths`). */
  cited: readonly string[];
  /** The task's `changes` on the approved board, or an empty list when it names none. */
  changes: readonly string[];
  /** Which shortcut wrote the board, or null for a planned one. */
  source: string | null;
}): DoneCheck {
  const paths = [...new Set(input.cited)];
  const fail = (problem: DoneProblem): DoneCheck => ({ ok: false, problem, paths });
  const { diff } = input;
  if (diff === null || !diff.complete) return fail("incomplete");
  if (input.source !== null) return fail("source");
  if (input.changes.length === 0) return fail("empty-changes");
  if (paths.length === 0) return fail("uncited");
  const listed = new Set(diff.paths);
  if (paths.some((path) => !listed.has(path))) return fail("unlisted");
  const siblings = new Set(diff.siblings.map((mark) => mark.path));
  if (paths.some((path) => siblings.has(path))) return fail("sibling");
  if (input.changes.some((change) => resolveChangePaths(diff.paths, change).length === 0)) {
    return fail("uncovered");
  }
  return { ok: true, paths };
}

/**
 * The commits that cover the task, from what `repos.listCommits({ path, sha: head })` returned for
 * each cited path (`perPath`, in the claim's order): only those the compare lists
 * (`TaskBaseDiff.shas`), since `listCommits` also returns the history from before the base,
 * deduplicated in the order GitHub gave them, at most `MAX_COVERING_COMMITS`. Pure, so it is
 * unit-tested.
 */
export function coveringCommits(
  perPath: readonly (readonly string[])[],
  listed: readonly string[],
): string[] {
  const known = new Set(listed);
  const found = new Set<string>();
  for (const shas of perPath) {
    for (const sha of shas) {
      if (!known.has(sha) || found.has(sha)) continue;
      found.add(sha);
      if (found.size === MAX_COVERING_COMMITS) return [...found];
    }
  }
  return [...found];
}

/**
 * Whether a run reads the diff since the board's base: a first attempt and a conflict rebuild
 * build the task on the default branch's head, so they read it; a review's or a writer's fix round
 * works on the task's pull request, whose prompt is unchanged. `cause` is the round's cause
 * (`FixCause`), null for a first attempt.
 */
export function readsBaseDiff(cause: FixCause | null): boolean {
  return cause !== "review" && cause !== "writer";
}
