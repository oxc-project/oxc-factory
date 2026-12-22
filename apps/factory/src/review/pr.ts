/**
 * The review workflow's GitHub reads. Called from inside workflow steps, with an Octokit the
 * step connected itself. What is loaded is persisted as step output: truncated, and without
 * patches, which the post-review step reads again itself.
 */
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import { BUMP_DEPS_BRANCH, isFeatureBranch, parseBuildBranch } from "../branches.ts";
import { hasWriteAccess, httpStatus, type Octokit, type RepoRef } from "../github.ts";
import { readLabeled } from "../plan/direction.ts";
import { isFactoryRebase, parseRebaseTrailer } from "../rebase/marker.ts";
import { mergeCommandProblem } from "../rebase/command.ts";
import { MERGE_LABEL } from "../rebase/webhook.ts";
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
 * The rebase run the factory's record names for a head commit, or null when it records none for
 * it (`ReviewAgent.rebase()`). Injected, so this module keeps no Durable Object types: the
 * workflow passes the agent's reader, tests a stub.
 */
export type RebaseRunReader = (headSha: string) => Promise<string | null>;

/**
 * Loads the pull request as it is now (not as the webhook described it), or says why this run
 * should not review it.
 */
export async function loadPullRequest(
  github: Octokit,
  ref: RepoRef,
  trigger: Trigger,
  own: OwnLogins,
  rebaseRun: RebaseRunReader,
): Promise<{ skip: string } | { pr: PullRequestContext }> {
  const { data: pr } = await github.rest.pulls.get({ ...ref, pull_number: trigger.pr });
  if (pr.state !== "open") return { skip: "the pull request is closed" };
  if (pr.draft) return { skip: "the pull request is a draft" };
  const labels = labelNames(pr.labels);
  if (hasLabel(labels, SKIP_LABEL)) return { skip: `the pull request is labeled ${SKIP_LABEL}` };
  const sameRepo = pr.head.repo?.full_name.toLowerCase() === pr.base.repo.full_name.toLowerCase();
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
  // The head commit itself, read once here: eligibility tells the factory's rebase from a
  // person's push by the trailer on the head the rebase created.
  const { data: head } = await github.rest.repos.getCommit({ ...ref, ref: pr.head.sha });
  const author = pr.user.login;
  const ownPullRequest = isOwnLogin(own, author);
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
      eligibility: await eligibility(
        github,
        ref,
        {
          number: pr.number,
          author,
          own,
          sameRepo,
          headOwner: pr.head.repo?.owner.login ?? null,
          headRef: pr.head.ref,
          headSha: pr.head.sha,
          headMessage: head.commit.message,
          labels,
        },
        trigger,
        rebaseRun,
      ),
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
 * - the factory's own planned task: opened by the App from a build branch
 *   (`factory/build-<n>-<task id>`) in this repository, with every commit authored by the App.
 *   Whether its task is still on the approved board is read with the policy when the review
 *   decides, and again before the merge (`readPlannedTask()`).
 * - the factory's own bump-deps pull request: opened by the App from `factory/bump-deps` in this
 *   repository, with every commit authored by the App, as the weekly upgrade's pull request was
 *   before it became a board task. A commit someone else pushed leaves it eligible for a review,
 *   but not for the factory to merge (`mergeDecision()` refuses one anyway). A bump task's pull
 *   request comes from a build branch, so it is read as a planned task here; its board's `source`
 *   makes it the weekly upgrade's, and it merges under those bump rules (`mergeKind()` in
 *   `report.ts`).
 *
 * Before all of these: a head the factory itself rebased holds the conflict resolutions its
 * agent chose, code the pull request's author never wrote, so it is refused however eligible
 * the author is, until a person takes the merge over (`personInstructsMerge()`).
 */
async function eligibility(
  github: Octokit,
  ref: RepoRef,
  pr: {
    number: number;
    author: string;
    /** The factory's own logins: the current App's and any former App's. */
    own: OwnLogins;
    sameRepo: boolean;
    headOwner: string | null;
    headRef: string;
    headSha: string;
    /** The head commit's message, as `loadPullRequest` read it (`repos.getCommit`). */
    headMessage: string;
    /** The pull request's labels, for the merge label. */
    labels: string[];
  },
  trigger: Trigger,
  rebaseRun: RebaseRunReader,
): Promise<Eligibility> {
  if (
    (await rebasedByFactory(rebaseRun, pr.headSha, pr.headMessage)) &&
    !(await personInstructsMerge(github, ref, pr, trigger))
  ) {
    return {
      eligible: false,
      reason: "the factory rebased its conflicts, so a person merges it",
    };
  }
  if (isOwnLogin(pr.own, pr.author)) {
    if (pr.sameRepo && isFeatureBranch(pr.headRef)) {
      return {
        eligible: false,
        reason: "it implements a feature request, which its code owner merges",
      };
    }
    if (pr.sameRepo && pr.headRef === BUMP_DEPS_BRANCH) {
      if (!(await onlyAppCommits(github, ref, pr.number, pr.own))) {
        return {
          eligible: false,
          reason: "someone else pushed commits to this weekly upgrade's pull request",
        };
      }
      return { eligible: true, as: "bump-deps" };
    }
    const build = pr.sameRepo ? parseBuildBranch(pr.headRef) : null;
    // Triage's old fix branches (`factory/triage-<n>`) are among these: the factory no longer
    // opens them, so one left from before is not the factory's to merge.
    if (!build) {
      return { eligible: false, reason: "the factory opened it, but not as a planned task" };
    }
    if (!(await onlyAppCommits(github, ref, pr.number, pr.own))) {
      return { eligible: false, reason: "someone else pushed commits to this planned task" };
    }
    return { eligible: true, as: "planned-task", ...build };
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
 * Whether every commit GitHub lists on pull request `number` was authored by the App (any of
 * `own`: a pull request a former App opened and the current App fixed since is still the
 * factory's): a commit anyone else pushed is code the factory's agent never wrote, so it is not
 * the factory's to merge. Paginated, as a long-lived pull request can have more commits than one
 * page.
 */
async function onlyAppCommits(
  github: Octokit,
  ref: RepoRef,
  number: number,
  own: OwnLogins,
): Promise<boolean> {
  const commits = await github.paginate(github.rest.pulls.listCommits, {
    ...ref,
    pull_number: number,
    per_page: 100,
  });
  return commits.every((commit) => isOwnLogin(own, commit.author?.login));
}

/**
 * Whether the factory's own rebase wrote the head commit at `headSha`: the trailer its message
 * carries (`parseRebaseTrailer`) names the run the factory recorded for exactly that head
 * (`isFactoryRebase`). Neither half alone decides: the trailer is anyone's to write into a
 * commit of their own, and the record names the head the run created, so an author's own push,
 * which moves the head, leaves no record standing for the new one.
 */
async function rebasedByFactory(
  rebaseRun: RebaseRunReader,
  headSha: string,
  message: string,
): Promise<boolean> {
  if (parseRebaseTrailer(message) === null) return false;
  const runId = await rebaseRun(headSha);
  return isFactoryRebase(message, headSha, runId === null ? [] : [{ head: headSha, runId }]);
}

/**
 * Whether a person has taken the merge of the factory's rebased head over, which the refusal in
 * `eligibility()` waits for:
 *
 * - the writer's merge label, whose adder the pull request's label events name, live
 *   (`readLabeled()`), and who must be a person who can push. The queue enters the pull request
 *   by it, and it stands as the writer's merge instruction;
 * - the writer's `/merge` comment the queue entry came from (`trigger.mergeCommand`), read live
 *   (`mergeCommandProblem()`): still on this pull request, still exactly `/merge`, by a person
 *   who can push. It stands in for the label, the queue having been entered by it;
 * - the author's own `/review` command, which `loadPullRequest` has already checked can push.
 *
 * The author's own push is the third way, and needs nothing here: it moves the head, taking it
 * off the rebase, so `eligibility()` no longer sees a head the factory rebased. Nothing else
 * lifts the refusal: not the queue's hand-over, nor another commenter's `/review`.
 */
async function personInstructsMerge(
  github: Octokit,
  ref: RepoRef,
  pr: { number: number; author: string; labels: string[] },
  trigger: Trigger,
): Promise<boolean> {
  if (trigger.kind === "command" && trigger.commenter === pr.author) return true;
  // The comment the entry came from is the instruction, whatever labels the pull request has:
  // the merge checks then watch that comment, not the label (`MergeOrder`).
  if (trigger.kind === "rebase" && trigger.mergeCommand !== undefined) {
    return (await mergeCommandProblem(github, ref, pr.number, trigger.mergeCommand)) === null;
  }
  if (!hasLabel(pr.labels, MERGE_LABEL)) return false;
  const labeled = await readLabeled(github, ref, pr.number, MERGE_LABEL);
  const adder = labeled && !labeled.bot && labeled.actor ? labeled.actor : null;
  return adder !== null && (await hasWriteAccess(github, ref, adder));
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
