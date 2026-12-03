/**
 * The merge gate's pure helpers: the files a comparison changes, when a merge check stops, and
 * what GitHub's mergeable state means. No I/O, so they are unit-tested; the review workflow
 * calls them with what it reads from GitHub.
 */
import { inlineCode } from "../markdown.ts";
import { hasLabel } from "../webhook.ts";
import { SKIP_LABEL } from "./webhook.ts";

export interface ChangedFile {
  path: string;
  /** added, removed, modified, renamed, ... */
  status: string;
  additions: number;
  deletions: number;
  /** For a rename, the old path. */
  previousPath?: string;
}

/** A file from the list-files API, without its patch. */
export function toChangedFile(file: {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  previous_filename?: string;
}): ChangedFile {
  return {
    path: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
  };
}

/** Every path a pull request touches, renames' old paths included. */
export function changedPaths(files: readonly ChangedFile[]): string[] {
  return files.flatMap((file) =>
    file.previousPath ? [file.previousPath, file.path] : [file.path],
  );
}

/**
 * Most files the compare API lists for one comparison. A comparison that returns this many
 * may change more, which the merge decision would not see.
 */
export const COMPARE_FILE_CAP = 300;

/**
 * The files a comparison changes (`files` from the compare API, absent when GitHub omits them),
 * and whether that list is known to be all of them.
 */
export function comparedFiles(files: Parameters<typeof toChangedFile>[0][] | undefined): {
  files: ChangedFile[];
  complete: boolean;
} {
  if (!files) return { files: [], complete: false };
  return { files: files.map(toChangedFile), complete: files.length < COMPARE_FILE_CAP };
}

/** The pull request as a merge check reads it. */
export interface MergeState {
  open: boolean;
  headSha: string;
  /** The branch it merges into. */
  baseRef: string;
  draft: boolean;
  labels: readonly string[];
}

/**
 * How a merge check ends before merging: `stopped` when another run or a person takes over
 * (a push starts its own run; a close, a draft or `review: skip` is a person's choice), and
 * `not-merged` when nothing else will act, so the run says why on the pull request.
 */
export type MergeStop = { status: "stopped" | "not-merged"; reason: string };

/**
 * Why the run must not merge the reviewed commit any more, or null: someone closed the pull
 * request, pushed to it (the push's own run reviews the new head), made it a draft, labeled
 * it `review: skip`, or retargeted it to another base branch. The review read the old base's
 * skill and diff, and no run starts for a retarget, so that one ends as `not-merged`.
 */
export function stopReason(
  current: MergeState,
  reviewed: { headSha: string; baseRef: string },
): MergeStop | null {
  const stopped = (reason: string): MergeStop => ({ status: "stopped", reason });
  if (!current.open) return stopped("it was closed");
  if (current.headSha !== reviewed.headSha) return stopped("someone pushed to it");
  if (current.baseRef !== reviewed.baseRef) {
    return { status: "not-merged", reason: retargetedReason(current.baseRef) };
  }
  if (current.draft) return stopped("it became a draft");
  if (hasLabel(current.labels, SKIP_LABEL)) return stopped(`it was labeled ${SKIP_LABEL}`);
  return null;
}

/** Why a pull request retargeted to `baseRef` after the review read its base is not merged. */
export function retargetedReason(baseRef: string): string {
  return `its base branch changed to ${inlineCode(baseRef)} after the review read the old one`;
}

export type Readiness =
  | { state: "ready" }
  | { state: "wait" }
  | { state: "refused"; reason: string };

/**
 * What GitHub's `mergeable_state` means for a run that waits for the required checks only:
 *
 * - clean: mergeable, every check passed;
 * - unstable: mergeable, the required checks passed, and an optional one failed or is pending;
 * - has_hooks: mergeable, with pre-receive hooks;
 * - dirty: merge conflicts, which waiting does not fix;
 * - behind: the branch rules require the branch to be up to date, and updating it is a push;
 * - blocked (a required check or another branch rule is unmet), unknown (still computing):
 *   wait.
 */
export function mergeReadiness(mergeableState: string): Readiness {
  switch (mergeableState) {
    case "clean":
    case "unstable":
    case "has_hooks":
      return { state: "ready" };
    case "dirty":
      return { state: "refused", reason: "it has merge conflicts" };
    case "behind":
      return {
        state: "refused",
        reason: "its branch is behind the base branch, and the branch rules require it up to date",
      };
    default:
      return { state: "wait" };
  }
}

/** Why the run gave up after waiting `minutes`, from the last `mergeable_state` it read. */
export function waitedReason(mergeableState: string | null, minutes: number): string {
  switch (mergeableState) {
    case "blocked":
      return `GitHub still blocked the merge after ${minutes} minutes: a required check had not passed, or another branch rule was not met`;
    case "unknown":
    case null:
      return `GitHub had not worked out whether it can be merged after ${minutes} minutes`;
    default:
      return `GitHub still reported it as \`${mergeableState}\` after ${minutes} minutes`;
  }
}
