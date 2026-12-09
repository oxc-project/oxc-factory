/**
 * The merge gate's pure helpers: the files a comparison changes, when a merge check stops, and
 * what GitHub's mergeable state means. No I/O, so they are unit-tested; the review workflow
 * calls them with what it reads from GitHub.
 */
import { inlineCode } from "../markdown.ts";
import type { EntryOutcome } from "../rebase/queue-decision.ts";
import { MERGE_LABEL } from "../rebase/webhook.ts";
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
 * How a merge check ends before merging: `superseded` when someone pushed (the push's own run
 * reviews the new head), `stopped` when a person's choice takes over (a close, a draft or
 * `review: skip`), and `not-merged` when nothing else will act, so the run says why on the
 * pull request.
 */
export type MergeStop = { status: "stopped" | "not-merged" | "superseded"; reason: string };

/**
 * How the merge came about, for the checks only a person's instruction adds: `queued` when the
 * rebase queue (`src/rebase/`) handed the pull request over, so the run reports its end to the
 * queue, and `byLabel` when a writer's merge label (`merge: run`) is the instruction, so that
 * withdrawing the label withdraws the merge. A writer's `/merge` comment is `queued` with its
 * id as `command`: deleting or editing it withdraws the merge, which the run reads live beside
 * `stopReason()` (`mergeCommandProblem()`), since the pull request does not show it.
 */
export interface MergeOrder {
  queued: boolean;
  byLabel: boolean;
  command?: number;
}

/**
 * Why the run must not merge the reviewed commit any more, or null: someone closed the pull
 * request, pushed to it (the push's own run reviews the new head), made it a draft, labeled
 * it `review: skip`, retargeted it to another base branch, or, for a merge a person ordered
 * with the merge label, took that label off. The review read the old base's skill and diff, and
 * no run starts for a retarget, so that one ends as `not-merged`.
 */
export function stopReason(
  current: MergeState,
  reviewed: { headSha: string; baseRef: string },
  order: MergeOrder = { queued: false, byLabel: false },
): MergeStop | null {
  const stopped = (reason: string): MergeStop => ({ status: "stopped", reason });
  if (!current.open) return stopped("it was closed");
  // Their push starts its own run, so this one is superseded — as a push during the review
  // is, and as the rebase queue words a branch that moved under its run.
  if (current.headSha !== reviewed.headSha) {
    return { status: "superseded", reason: "someone pushed to it" };
  }
  if (current.baseRef !== reviewed.baseRef) {
    return { status: "not-merged", reason: retargetedReason(current.baseRef) };
  }
  if (current.draft) return stopped("it became a draft");
  if (hasLabel(current.labels, SKIP_LABEL)) return stopped(`it was labeled ${SKIP_LABEL}`);
  // The writer withdrew the instruction the run merges under: a person's choice, like
  // `review: skip`, so the run stays silent.
  if (order.byLabel && !hasLabel(current.labels, MERGE_LABEL)) {
    return stopped(`it is no longer labeled ${MERGE_LABEL}`);
  }
  return null;
}

/** Why a pull request retargeted to `baseRef` after the review read its base is not merged. */
export function retargetedReason(baseRef: string): string {
  return `its base branch changed to ${inlineCode(baseRef, { comment: true })} after the review read the old one`;
}

export type Readiness =
  | { state: "ready" }
  /**
   * `check` is the check the merge waits for, on a base branch that requires none. `noChecks`
   * marks a wait for a first check, which counts toward `NO_CHECKS_GRACE_CHECKS`.
   */
  | { state: "wait"; check?: WaitedCheck; noChecks?: true }
  | { state: "refused"; reason: string };

/** A check that has not passed yet: still running, or failed and waiting for a re-run. */
export interface WaitedCheck {
  name: string;
  failed: boolean;
}

/**
 * How many merge checks must see no check on the commit before a base branch that requires
 * none takes that as all passed, so CI that registers its first check late is still waited
 * for. Only merge checks that read the checks count; those that see `blocked` or `unknown`,
 * or are rate-limited, do not.
 */
export const NO_CHECKS_GRACE_CHECKS = 3;

/** One check run or commit status on the reviewed commit. */
export interface CheckResult {
  name: string;
  completed: boolean;
  /** Completed with success, or as neutral or skipped. */
  passed: boolean;
}

/**
 * What the merge waits for besides `mergeable_state`. With required status checks on the base
 * branch, GitHub blocks the merge until they pass, so nothing more. Without them, GitHub calls
 * a commit with a pending or failing check `unstable` too, so the merge waits for `checks`,
 * every check run and commit status on the reviewed commit; null when the App cannot read
 * them.
 */
export type CheckGate =
  | { required: true }
  | { required: false; checks: readonly CheckResult[] | null };

/** A check run as the checks API lists it. */
export function checkRunResult(run: {
  name: string;
  status: string;
  conclusion: string | null;
}): CheckResult {
  const completed = run.status === "completed";
  const passed = completed && ["success", "neutral", "skipped"].includes(run.conclusion ?? "");
  return { name: run.name, completed, passed };
}

/**
 * The commit statuses as the statuses API lists them, newest first: the latest status of each
 * context. The combined status already holds only those.
 */
export function commitStatusResults(
  statuses: readonly { context: string; state: string }[],
): CheckResult[] {
  const latest = new Map<string, CheckResult>();
  for (const { context, state } of statuses) {
    if (latest.has(context)) continue;
    latest.set(context, {
      name: context,
      completed: state !== "pending",
      passed: state === "success",
    });
  }
  return [...latest.values()];
}

/**
 * Whether the base branch requires status checks, from its classic branch protection (the
 * branch API's `protection`) and the rulesets that apply to it (the branch-rules API).
 */
export function hasRequiredChecks(
  protection:
    | {
        required_status_checks?: {
          enforcement_level?: string;
          contexts?: readonly string[];
          checks?: readonly unknown[];
        };
      }
    | null
    | undefined,
  rules: readonly { type: string; parameters?: unknown }[],
): boolean {
  const classic = protection?.required_status_checks;
  if (
    classic &&
    classic.enforcement_level !== "off" &&
    ((classic.contexts?.length ?? 0) > 0 || (classic.checks?.length ?? 0) > 0)
  ) {
    return true;
  }
  return rules.some((rule) => {
    if (rule.type !== "required_status_checks") return false;
    const params = rule.parameters as { required_status_checks?: readonly unknown[] } | undefined;
    return (params?.required_status_checks?.length ?? 0) > 0;
  });
}

/** Whether `mergeableState` lets the merge go ahead once the checks allow it. */
export function needsCheckGate(mergeableState: string): boolean {
  return ["clean", "unstable", "has_hooks"].includes(mergeableState);
}

/**
 * What GitHub's `mergeable_state`, and the checks the base branch does not require, mean for
 * the merge:
 *
 * - clean: mergeable, every check passed;
 * - unstable: mergeable, and a check that is not required failed or is pending. Ready only
 *   when the base branch requires checks, which then passed; without required checks, the
 *   merge waits until every check on the commit has passed, and waits out a failed one in
 *   case it is re-run;
 * - has_hooks: mergeable, with pre-receive hooks;
 * - dirty: merge conflicts, which waiting does not fix;
 * - behind: the branch rules require the branch to be up to date, and updating it is a push;
 * - blocked (a required check or another branch rule is unmet), unknown (still computing):
 *   wait.
 *
 * `gate` is read only for the states `needsCheckGate()` names. `noChecksBefore` counts the
 * earlier merge checks that waited with `noChecks`.
 */
export function mergeReadiness(
  mergeableState: string,
  gate: CheckGate | undefined,
  noChecksBefore: number,
): Readiness {
  switch (mergeableState) {
    case "clean":
    case "unstable":
    case "has_hooks":
      if (!gate) return { state: "wait" };
      return gate.required
        ? { state: "ready" }
        : checksReadiness(mergeableState, gate.checks, noChecksBefore);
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

/**
 * Why a commit whose checks the App cannot read never merges. It fails closed: an install
 * without these permissions gets no auto-merge until it grants them.
 */
export const UNREADABLE_CHECKS_REASON =
  "the base branch requires no status checks, and the factory cannot read the commit's checks to wait for them: the GitHub App needs read access to Checks and Commit statuses";

/**
 * Whether every check passed, for a base branch that requires none. A commit whose checks the
 * App cannot read never merges, whatever its state, since a check it cannot see may be failing
 * or not registered yet.
 */
function checksReadiness(
  mergeableState: string,
  checks: readonly CheckResult[] | null,
  noChecksBefore: number,
): Readiness {
  if (!checks) return { state: "refused", reason: UNREADABLE_CHECKS_REASON };
  if (checks.length > 0) {
    const failed = checks.find((check) => check.completed && !check.passed);
    if (failed) return { state: "wait", check: { name: failed.name, failed: true } };
    const pending = checks.find((check) => !check.completed);
    if (pending) return { state: "wait", check: { name: pending.name, failed: false } };
    return { state: "ready" };
  }
  // Something has not passed that the checks do not list yet.
  if (mergeableState === "unstable") return { state: "wait" };
  // No check seen: CI may not have registered one yet.
  return noChecksBefore >= NO_CHECKS_GRACE_CHECKS
    ? { state: "ready" }
    : { state: "wait", noChecks: true };
}

/**
 * Why the run gave up after waiting `minutes`, from the last `mergeable_state` it read (null
 * when every read was rate-limited), or the check it last waited for on a base branch that
 * requires none.
 */
export function waitedReason(
  mergeableState: string | null,
  minutes: number,
  check?: WaitedCheck,
): string {
  if (check?.failed) {
    return `the check ${inlineCode(check.name, { comment: true })} failed and had not passed on a re-run after ${minutes} minutes, and the base branch requires no status checks`;
  }
  if (check) {
    return `the check ${inlineCode(check.name, { comment: true })} had not completed after ${minutes} minutes, and the base branch requires no status checks`;
  }
  switch (mergeableState) {
    case "blocked":
      return `GitHub still blocked the merge after ${minutes} minutes: a required check had not passed, or another branch rule was not met`;
    case "unknown":
      return `GitHub had not worked out whether it can be merged after ${minutes} minutes`;
    case null:
      return `GitHub's rate limit kept the factory from reading the pull request and its checks for ${minutes} minutes`;
    default:
      return `GitHub still reported it as \`${mergeableState}\` after ${minutes} minutes`;
  }
}

/**
 * Whether the base branch requires a merge queue, from the rules that apply to it (the
 * branch-rules API). A direct merge of such a branch is refused (HTTP 405), so the merge step
 * enqueues the reviewed commit instead.
 */
export function requiresMergeQueue(rules: readonly { type: string }[]): boolean {
  return rules.some((rule) => rule.type === "merge_queue");
}

/**
 * Whether a direct merge's refusal is the merge queue rule's, which `requiresMergeQueue()` did
 * not see (the rules were unreadable, or the rule was added since): the merge step then enqueues
 * the reviewed commit, once.
 */
export function refusedForMergeQueue(status: number | undefined, message: string): boolean {
  return status === 405 && /merge queue/i.test(message);
}

/** A pull request's merge queue state, as the GraphQL API reports it. */
export interface QueueState {
  merged: boolean;
  /** The merge commit, once merged. */
  mergeCommit: string | null;
  isInMergeQueue: boolean;
}

/**
 * What a merge queue check makes of `state`: merged, still queued, or out of the queue unmerged.
 * GitHub may drop the entry a moment before it marks the pull request merged, so the run counts it
 * removed only when two checks a minute apart both read it so.
 */
export type QueueProgress =
  | { state: "merged"; sha: string }
  | { state: "queued" }
  | { state: "removed"; reason: string };

export const QUEUE_REMOVED_REASON =
  "the merge queue removed it without merging it (a required check failed on the merge group, or someone removed it from the queue)";

export function queueProgress(state: QueueState): QueueProgress {
  if (state.merged) return { state: "merged", sha: state.mergeCommit ?? "" };
  if (state.isInMergeQueue) return { state: "queued" };
  return { state: "removed", reason: QUEUE_REMOVED_REASON };
}

/** How a review run ended, as the rebase queue's report of the entry it was handed needs it. */
export type QueueEndKind =
  | "merged"
  | "not-merged"
  | "not-eligible"
  | "stopped"
  | "skipped"
  | "superseded"
  | "failed";

/** What the rebase queue records for an entry whose review run ended, and whether it says why. */
export interface QueueEnd {
  /** The entry's end, which frees the queue's head for the next entry. */
  outcome: EntryOutcome;
  /**
   * Whether the run states its reason on the pull request. Only a merge it approved and did not
   * get does: an end someone else caused (a push, a close, a draft, `review: skip`, or the merge
   * label's withdrawal) stays silent, as review's `stopped` ends do, and a run that never got to
   * approve the pull request has already said why in its review, or says nothing by convention.
   */
  comment: boolean;
}

/**
 * What a review run that ended `kind` reports to the rebase queue: a merge, a branch that moved
 * under the run (its `superseded`: a push) or a run that failed, as itself; a run that approved
 * the pull request and did not merge it as `not-merged`; and a run that never reviewed it, or
 * whose pull request no longer qualifies (its `stopped` ends: a close, a draft, `review: skip`
 * or the merge label's withdrawal), as `skipped`.
 */
export function queueEnd(kind: QueueEndKind): QueueEnd {
  switch (kind) {
    case "merged":
      return { outcome: "merged", comment: false };
    case "not-merged":
      return { outcome: "not-merged", comment: true };
    case "not-eligible":
      return { outcome: "not-merged", comment: false };
    case "skipped":
    case "stopped":
      return { outcome: "skipped", comment: false };
    case "superseded":
      return { outcome: "superseded", comment: false };
    case "failed":
      return { outcome: "failed", comment: false };
  }
}

/** Why a run that waited `minutes` for the merge queue took the pull request out of it. */
export function queueTimeoutReason(minutes: number): string {
  return `it waited ${minutes} minutes in the merge queue without being merged, so I removed it from the queue`;
}

/**
 * The messages of a GraphQL refusal (errors GitHub returned for the request, all of a type a retry
 * cannot pass), or null for anything else, a rate limit or an internal error included, which a
 * step retries.
 */
export function graphqlRefusal(error: unknown): string | null {
  if (!(error instanceof Error) || error.name !== "GraphqlResponseError") return null;
  const errors = (error as { errors?: readonly { type?: string; message?: string }[] }).errors;
  if (!errors?.length || !errors.every((e) => e.type && FINAL_GRAPHQL_ERRORS.has(e.type))) {
    return null;
  }
  return errors.map((e) => e.message ?? "").join("; ");
}

/** GraphQL error types a retry cannot pass; any other, or none (an internal error), is retried. */
const FINAL_GRAPHQL_ERRORS = new Set(["UNPROCESSABLE", "FORBIDDEN", "NOT_FOUND"]);
