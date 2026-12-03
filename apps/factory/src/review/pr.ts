/**
 * The review workflow's GitHub reads. Called from inside workflow steps, with an Octokit the
 * step connected itself. What is loaded is persisted as step output: truncated, and without
 * patches, which the post-review step reads again itself.
 */
import { BUMP_DEPS_BRANCH, isTriageFixBranch } from "../branches.ts";
import { hasWriteAccess, type Octokit, type RepoRef } from "../github.ts";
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
