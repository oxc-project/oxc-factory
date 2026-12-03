/**
 * The review workflow's GitHub reads. Called from inside workflow steps, with an Octokit the
 * step connected itself. What is loaded is persisted as step output: truncated, and without
 * patches, which the post-review step reads again itself.
 */
import { hasWriteAccess, type Octokit, type RepoRef } from "../github.ts";
import { hasLabel, labelNames } from "../webhook.ts";
import type { Eligibility } from "./report.ts";
import { BUMP_DEPS_BRANCH, SKIP_LABEL, type Trigger } from "./webhook.ts";

const MAX_BODY_CHARS = 20_000;
/** Most files the prompt lists; the merge decision always sees every path. */
export const MAX_LISTED_FILES = 300;

/** The triage agent's fix branches; see `fixBranch()` in `src/triage/workflow.ts`. */
const TRIAGE_FIX_BRANCH = /^factory\/triage-\d+$/;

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

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... ${text.length - max} more characters truncated ...]`;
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
      body: truncate(pr.body ?? "", MAX_BODY_CHARS),
      author,
      association: pr.author_association,
      ownPullRequest,
      headSha: pr.head.sha,
      headRef: pr.head.ref,
      baseRef: pr.base.ref,
      labels,
      files: files.map((file) => ({
        path: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
      })),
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
    if (!pr.sameRepo || !TRIAGE_FIX_BRANCH.test(pr.headRef)) {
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
