/**
 * The review workflow's GitHub reads. Called from inside workflow steps, with an Octokit the
 * step connected itself. What is loaded is persisted as step output: truncated, and without
 * patches, which the post-review step reads again itself.
 */
import {
  BUMP_DEPS_BRANCH,
  isFeatureBranch,
  isTriageFixBranch,
  parseBuildBranch,
} from "../branches.ts";
import { hasWriteAccess, httpStatus, type Octokit, type RepoRef } from "../github.ts";
import { truncateHead } from "../tools.ts";
import { hasLabel, labelNames } from "../webhook.ts";
import {
  type ChangedFile,
  type CheckGate,
  checkRunResult,
  commitStatusResults,
  hasRequiredChecks,
  requiresMergeQueue,
  toChangedFile,
} from "./merge.ts";
import type { Eligibility } from "./report.ts";
import { SKIP_LABEL, type Trigger } from "./webhook.ts";

const MAX_BODY_CHARS = 20_000;
/** Most files the prompt lists; the merge decision always sees every path. */
export const MAX_LISTED_FILES = 300;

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
    return { skip: "it is bump-deps' pull request, which the factory does not review" };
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
 *   with every commit authored by the App, so no one else's code rides along;
 * - the factory's own planned task: opened by the App from a build branch
 *   (`factory/build-<n>-<task id>`) in this repository, with every commit authored by the App.
 *   Whether its task is still on the approved board is read with the policy when the review
 *   decides, and again before the merge (`readPlannedTask()`).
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
    if (pr.sameRepo && isFeatureBranch(pr.headRef)) {
      return {
        eligible: false,
        reason: "it implements a feature request, which its code owner merges",
      };
    }
    const build = pr.sameRepo ? parseBuildBranch(pr.headRef) : null;
    if (!build && (!pr.sameRepo || !isTriageFixBranch(pr.headRef))) {
      return {
        eligible: false,
        reason: "the factory opened it, but not as a triage fix or a planned task",
      };
    }
    const commits = await github.paginate(github.rest.pulls.listCommits, {
      ...ref,
      pull_number: pr.number,
      per_page: 100,
    });
    if (commits.some((commit) => commit.author?.login !== pr.botLogin)) {
      const what = build ? "planned task" : "triage fix";
      return { eligible: false, reason: `someone else pushed commits to this ${what}` };
    }
    if (build) return { eligible: true, as: "planned-task", ...build };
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
 * Whether `baseRef` requires a merge queue, read live from the rulesets that apply to it
 * (`requiresMergeQueue()`). Rules the App cannot read (403, 404) count as no queue, as in
 * `loadCheckGate()`: a direct merge's refusal then falls back to enqueuing
 * (`refusedForMergeQueue()`). A rate-limited 403 or 429 is thrown.
 */
export async function loadMergeQueue(
  github: Octokit,
  ref: RepoRef,
  baseRef: string,
): Promise<boolean> {
  const rules = await github
    .paginate(github.rest.repos.getBranchRules, { ...ref, branch: baseRef, per_page: 100 })
    .catch((error: unknown) => {
      const code = httpStatus(error);
      if (code === 404 || (code === 403 && !isRateLimited(error))) return [];
      throw error;
    });
  return requiresMergeQueue(rules);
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

/** Whether a GitHub error may pass on a retry: a server error (5xx) or a rate limit. */
export function isTransient(error: unknown): boolean {
  const code = httpStatus(error);
  return (code !== undefined && code >= 500) || isRateLimited(error);
}

/** The shortest wait before retrying a rate-limited GitHub call. */
const MIN_RATE_LIMIT_WAIT_MS = 1_000;

/**
 * How long to wait, in milliseconds, before retrying a rate-limited GitHub call at `now`:
 *
 * - until a positive `retry-after` has passed;
 * - else, for the primary rate limit (`x-ratelimit-remaining: 0`), until the
 *   `x-ratelimit-reset` epoch second. GitHub sends that header on every response, so on a
 *   secondary limit it says when the primary one resets, not when to retry;
 * - else a minute, as GitHub's documentation advises for a secondary rate limit, which a
 *   `retry-after: 0` is too: retrying it at once would spend the budget in requests.
 *
 * It is at least `MIN_RATE_LIMIT_WAIT_MS`, so a reset already past (a skewed clock) cannot
 * retry back to back.
 */
export function rateLimitWaitMs(error: unknown, now: number): number {
  const headers =
    (error as { response?: { headers?: Record<string, string | number | undefined> } }).response
      ?.headers ?? {};
  const retryAfter = Number(headers["retry-after"]);
  if (headers["retry-after"] !== undefined && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.max(MIN_RATE_LIMIT_WAIT_MS, retryAfter * 1000);
  }
  const reset = Number(headers["x-ratelimit-reset"]);
  if (
    String(headers["x-ratelimit-remaining"]) === "0" &&
    headers["x-ratelimit-reset"] !== undefined &&
    Number.isFinite(reset)
  ) {
    return Math.max(MIN_RATE_LIMIT_WAIT_MS, reset * 1000 - now);
  }
  return 60_000;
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
