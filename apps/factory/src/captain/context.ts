/**
 * What the captain reads as data before it answers (`docs/design/captain-agent.md` §5): the issue
 * or pull request the request sits on, with its body, its comments and, for a pull request, its
 * files and review comments; the issues and pull requests the thread links; and the factory's own
 * record of earlier requests. Every piece is text the prompt wraps in a tag, so none of it can
 * pass itself off as an instruction: only the re-read request can.
 */
import type { Octokit, RepoRef } from "../github.ts";
import {
  MAX_CONTEXT_COMMENTS,
  MAX_CONTEXT_FILES,
  MAX_CONTEXT_REVIEW_COMMENTS,
  MAX_LINKED,
} from "./limits.ts";
import type { CaptainThread, LinkedItem } from "./prompt.ts";

/** The issue or pull request the request sits on, and what the turn reads around it. */
export async function readThread(
  github: Octokit,
  ref: RepoRef,
  number: number,
): Promise<CaptainThread> {
  const { data: issue } = await github.rest.issues.get({ ...ref, issue_number: number });
  const all = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: number,
    per_page: 100,
  });
  // GitHub pages comments oldest first, so the newest ones are on the last pages.
  const comments = all.slice(-MAX_CONTEXT_COMMENTS).map((comment) => ({
    author: comment.user?.login ?? "unknown",
    createdAt: comment.created_at,
    body: comment.body ?? "",
  }));
  const thread: CaptainThread = {
    kind: issue.pull_request ? "pull_request" : "issue",
    number: issue.number,
    title: issue.title,
    author: issue.user?.login ?? "unknown",
    state: issue.state,
    body: issue.body ?? "",
    comments,
  };
  if (thread.kind !== "pull_request") return thread;
  const [pull, files, reviewComments] = await Promise.all([
    github.rest.pulls.get({ ...ref, pull_number: number }),
    github.rest.pulls.listFiles({ ...ref, pull_number: number, per_page: MAX_CONTEXT_FILES }),
    github.rest.pulls.listReviewComments({
      ...ref,
      pull_number: number,
      per_page: MAX_CONTEXT_REVIEW_COMMENTS,
    }),
  ]);
  return {
    ...thread,
    state: pull.data.merged ? "merged" : pull.data.state,
    files: files.data.map((file) => ({
      path: file.filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
    })),
    reviewComments: reviewComments.data.map((comment) => ({
      author: comment.user?.login ?? "unknown",
      path: comment.path,
      line: comment.line ?? comment.original_line ?? 0,
      createdAt: comment.created_at,
      body: comment.body,
    })),
  };
}

/** One issue or pull request the thread links, as its timeline's cross-reference names it. */
interface SourceIssue {
  number?: unknown;
  title?: unknown;
  state?: unknown;
  pull_request?: unknown;
  repository?: { full_name?: unknown };
}

/** The issue `source` names, as a `LinkedItem`, or null when it names none the run can read. */
function linkedItem(source: unknown, ownRepo: string): LinkedItem | null {
  if (typeof source !== "object" || source === null) return null;
  const issue = (source as { issue?: unknown }).issue;
  if (typeof issue !== "object" || issue === null) return null;
  const { number, title, state, pull_request: pullRequest, repository } = issue as SourceIssue;
  if (typeof number !== "number" || typeof title !== "string") return null;
  const fullName = repository?.full_name;
  return {
    kind: pullRequest === undefined ? "issue" : "pull_request",
    repo: typeof fullName === "string" ? fullName : ownRepo,
    number,
    title,
    state: typeof state === "string" ? state : "unknown",
  };
}

/**
 * The issues and pull requests the thread links, from its timeline's `cross-referenced` events, at
 * most `MAX_LINKED`. A repository the run may not read is not read: the turn can ask for it with
 * the read tools, which refuse one outside the allowlist.
 */
export async function readLinked(
  github: Octokit,
  ref: RepoRef,
  number: number,
): Promise<LinkedItem[]> {
  const ownRepo = `${ref.owner}/${ref.repo}`;
  const events = await github.paginate(github.rest.issues.listEvents, {
    ...ref,
    issue_number: number,
    per_page: 100,
  });
  const linked: LinkedItem[] = [];
  for (const event of events) {
    const kind = (event as { event?: unknown }).event;
    if (kind !== "cross-referenced") continue;
    const item = linkedItem((event as { source?: unknown }).source, ownRepo);
    if (item === null) continue;
    if (linked.some((one) => one.repo === item.repo && one.number === item.number)) continue;
    linked.push(item);
    if (linked.length === MAX_LINKED) break;
  }
  return linked;
}
