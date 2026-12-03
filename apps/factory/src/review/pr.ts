/**
 * The review workflow's GitHub reads. Called from inside workflow steps, with an Octokit the
 * step connected itself. What is loaded is persisted as step output: truncated, and without
 * patches, which the post-review step reads again itself.
 */
import { BUMP_DEPS_BRANCH, isTriageFixBranch } from "../branches.ts";
import { hasWriteAccess, httpStatus, type Octokit, type RepoRef } from "../github.ts";
import { inlineCode } from "../markdown.ts";
import { truncateHead } from "../tools.ts";
import { hasLabel, labelNames } from "../webhook.ts";
import type { Eligibility } from "./report.ts";
import { SKIP_LABEL, type Trigger } from "./webhook.ts";

const MAX_BODY_CHARS = 20_000;
/** Most files the prompt lists; the merge decision always sees every path. */
export const MAX_LISTED_FILES = 300;

export interface ChangedFile {
  path: string;
  /** added, removed, modified, renamed, ... */
  status: string;
  additions: number;
  deletions: number;
  /** For a rename, the old path. */
  previousPath?: string;
}

export interface PullRequestContext {
  number: number;
  url: string;
  title: string;
  body: string;
  author: string;
  /** GitHub's author association: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ... */
  association: string;
  /** Whether the factory's App opened it, so it cannot approve or request changes. */
  ownPullRequest: boolean;
  headSha: string;
  headRef: string;
  baseRef: string;
  labels: string[];
  files: ChangedFile[];
  eligibility: Eligibility;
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
 * Loads the pull request as it is now (not as the webhook described it), or says why this run
 * should not review it.
 */
export async function loadPullRequest(
  github: Octokit,
  ref: RepoRef,
  trigger: Trigger,
  botLogin: string,
): Promise<{ skip: string } | { pr: PullRequestContext }> {
  const { data: pr } = await github.rest.pulls.get({ ...ref, pull_number: trigger.pr });
  if (pr.state !== "open") return { skip: "the pull request is closed" };
  if (pr.draft) return { skip: "the pull request is a draft" };
  const labels = labelNames(pr.labels);
  if (hasLabel(labels, SKIP_LABEL)) return { skip: `the pull request is labeled ${SKIP_LABEL}` };
  const sameRepo = pr.head.repo?.full_name.toLowerCase() === pr.base.repo.full_name.toLowerCase();
  if (sameRepo && pr.head.ref === BUMP_DEPS_BRANCH) {
    return { skip: "it is bump-deps' pull request, which merges on its own" };
  }
  if (pr.base.ref !== pr.base.repo.default_branch) {
    return { skip: `it targets ${pr.base.ref}, not ${pr.base.repo.default_branch}` };
  }
  if (trigger.kind === "command") {
    const commenter = trigger.commenter ?? "";
    if (!commenter || !(await hasWriteAccess(github, ref, commenter))) {
      return { skip: `${commenter || "the commenter"} cannot push to the repository` };
    }
  }

  const files = await github.paginate(github.rest.pulls.listFiles, {
    ...ref,
    pull_number: pr.number,
    per_page: 100,
  });
  const author = pr.user.login;
  const ownPullRequest = author === botLogin;
  return {
    pr: {
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      body: truncateHead(pr.body ?? "", MAX_BODY_CHARS),
      author,
      association: pr.author_association,
      ownPullRequest,
      headSha: pr.head.sha,
      headRef: pr.head.ref,
      baseRef: pr.base.ref,
      labels,
      files: files.map(toChangedFile),
      eligibility: await eligibility(github, ref, {
        number: pr.number,
        author,
        botLogin,
        sameRepo,
        headOwner: pr.head.repo?.owner.login ?? null,
        headRef: pr.head.ref,
      }),
    },
  };
}

/**
 * Whether no one but the author, or people who can push to the repository anyway, can push to
 * the pull request's branch: it is in this repository, or in the author's own fork.
 */
export function headControlledByAuthor(pr: {
  sameRepo: boolean;
  headOwner: string | null;
  author: string;
}): boolean {
  return pr.sameRepo || pr.headOwner?.toLowerCase() === pr.author.toLowerCase();
}

/**
 * Whether the factory may merge the pull request once it approves, checked against live data
 * (webhooks report private organization members as contributors):
 *
 * - a maintainer's: its author can push to the repository, and its head branch is in this
 *   repository or the author's own fork. A branch in someone else's fork takes that person's
 *   pushes, which would then merge as the maintainer's;
 * - the factory's own triage fix: opened by the App from its fix branch in this repository,
 *   with every commit authored by the App, so no one else's code rides along.
 */
async function eligibility(
  github: Octokit,
  ref: RepoRef,
  pr: {
    number: number;
    author: string;
    botLogin: string;
    sameRepo: boolean;
    headOwner: string | null;
    headRef: string;
  },
): Promise<Eligibility> {
  if (pr.author === pr.botLogin) {
    if (!pr.sameRepo || !isTriageFixBranch(pr.headRef)) {
      return { eligible: false, reason: "the factory opened it, but not as a triage fix" };
    }
    const commits = await github.paginate(github.rest.pulls.listCommits, {
      ...ref,
      pull_number: pr.number,
      per_page: 100,
    });
    if (commits.some((commit) => commit.author?.login !== pr.botLogin)) {
      return { eligible: false, reason: "someone else pushed commits to this triage fix" };
    }
    return { eligible: true, as: "triage-fix" };
  }
  if (!headControlledByAuthor(pr)) {
    return { eligible: false, reason: "its branch is in a fork its author does not own" };
  }
  if (await hasWriteAccess(github, ref, pr.author)) return { eligible: true, as: "maintainer" };
  return {
    eligible: false,
    reason: `its author cannot push to the repository, so a maintainer merges it`,
  };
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
  draft: boolean;
  labels: readonly string[];
}

/**
 * Why the run must not merge the reviewed commit any more, or null: someone closed the pull
 * request, pushed to it (the push's own run reviews the new head), made it a draft, or
 * labeled it `review: skip`.
 */
export function stopReason(current: MergeState, reviewedSha: string): string | null {
  if (!current.open) return "it was closed";
  if (current.headSha !== reviewedSha) return "someone pushed to it";
  if (current.draft) return "it became a draft";
  if (hasLabel(current.labels, SKIP_LABEL)) return `it was labeled ${SKIP_LABEL}`;
  return null;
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

/**
 * Reads the base branch's required checks and, when it has none, the checks on `headSha`,
 * live. A 403 or 404 for the branch rules reads as no required checks; for the checks
 * themselves, as checks the App cannot read (see `mergeReadiness()`). A rate-limited 403 or
 * 429 is thrown, not read as either.
 */
export async function loadCheckGate(
  github: Octokit,
  ref: RepoRef,
  baseRef: string,
  headSha: string,
): Promise<CheckGate> {
  const denied = (error: unknown) => {
    const code = httpStatus(error);
    if (code === 404 || (code === 403 && !isRateLimited(error))) return null;
    throw error;
  };
  const branch = await github.rest.repos
    .getBranch({ ...ref, branch: baseRef })
    .then(({ data }) => data, denied);
  const rules = await github
    .paginate(github.rest.repos.getBranchRules, { ...ref, branch: baseRef, per_page: 100 })
    .catch(denied);
  if (hasRequiredChecks(branch?.protection, rules ?? [])) return { required: true };

  const runs = await github
    .paginate(github.rest.checks.listForRef, {
      ...ref,
      ref: headSha,
      filter: "latest",
      per_page: 100,
    })
    .catch(denied);
  const statuses = await latestStatuses(github, ref, headSha).catch(denied);
  if (!runs || !statuses) return { required: false, checks: null };
  return {
    required: false,
    checks: [...runs.map(checkRunResult), ...commitStatusResults(statuses)],
  };
}

/**
 * The latest status of each context on `sha`, from the combined status, which Octokit's
 * paginate() cannot page.
 */
async function latestStatuses(github: Octokit, ref: RepoRef, sha: string) {
  const statuses: { context: string; state: string }[] = [];
  for (let page = 1; ; page++) {
    const { data } = await github.rest.repos.getCombinedStatusForRef({
      ...ref,
      ref: sha,
      per_page: 100,
      page,
    });
    statuses.push(...data.statuses);
    if (data.statuses.length < 100 || statuses.length >= data.total_count) return statuses;
  }
}

/**
 * Whether a 403 or 429 is GitHub's rate limit, primary or secondary, rather than a missing
 * permission. A rate-limited read is waited out, not taken as unreadable.
 */
export function isRateLimited(error: unknown): boolean {
  const code = httpStatus(error);
  if (code === 429) return true;
  if (code !== 403) return false;
  const { response, message } = error as {
    response?: { headers?: Record<string, string | number | undefined> };
    message?: string;
  };
  const headers = response?.headers ?? {};
  return (
    String(headers["x-ratelimit-remaining"]) === "0" ||
    headers["retry-after"] !== undefined ||
    /rate limit/i.test(message ?? "")
  );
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
    return `the check ${inlineCode(check.name)} failed and had not passed on a re-run after ${minutes} minutes, and the base branch requires no status checks`;
  }
  if (check) {
    return `the check ${inlineCode(check.name)} had not completed after ${minutes} minutes, and the base branch requires no status checks`;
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
