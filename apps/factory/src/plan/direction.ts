/**
 * The plan workflow's GitHub reads: the direction issue and its writers' comments as they are
 * now, and the comment that asked for the run. Called from inside workflow steps, with an Octokit
 * the step connected itself. Nothing here trusts the webhook payload.
 */
import { ensureLabels, hasWriteAccess, httpStatus, type Octokit, type RepoRef } from "../github.ts";
import { truncateHead } from "../tools.ts";
import { isBot } from "../webhook.ts";
import { directionText, type DirectionPin } from "./board.ts";
import {
  DIRECTION_LABEL,
  isPlanCommandComment,
  parseCommand,
  type PlanCommand,
  type PlanTrigger,
} from "./webhook.ts";

export const MAX_BODY_CHARS = 20_000;
export const MAX_COMMENT_CHARS = 4_000;
/** Most comments the planner sees, newest kept. */
export const MAX_COMMENTS = 50;
/** Most distinct comment authors whose write access is checked, newest first. */
export const MAX_AUTHORS = 20;

export interface DirectionComment {
  author: string;
  createdAt: string;
  body: string;
}

/** The direction as the planner sees it. Persisted as step output: public data, truncated. */
export interface Direction {
  number: number;
  url: string;
  title: string;
  author: string;
  body: string;
  /** Writers' comments, oldest first, the factory's own and plan commands left out. */
  comments: DirectionComment[];
  pin: DirectionPin;
}

/** SHA-256, in hex, of a direction's title and body (`directionText()`). */
export async function directionHash(title: string, body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(directionText(title, body)),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A comment as GitHub has it now, for checking that it still says what the webhook said. */
export interface LiveComment {
  author: string;
  bot: boolean;
  url: string;
  createdAt: string;
  edited: boolean;
  command: PlanCommand;
  /** The issue the comment is on, from its `issue_url`. */
  issue: number | null;
}

/**
 * Why the command comment as GitHub has it now no longer stands for the trigger, or null if it
 * does: it is on the trigger's issue, by the trigger's commenter (not a bot), unedited, and its
 * whole body is still the same command (`/plan`, or `/approve` of the same SHA).
 */
export function commandProblem(comment: LiveComment | null, trigger: PlanTrigger): string | null {
  if (!comment) return "the comment is gone";
  if (comment.issue !== trigger.issue) return "the comment is not on this issue";
  if (comment.bot || comment.author !== trigger.commenter) {
    return "the comment's author is not the one the webhook named";
  }
  if (comment.edited) return "the comment was edited";
  const command = comment.command;
  if (trigger.kind === "plan" && command?.kind !== "plan")
    return "the comment no longer says /plan";
  if (trigger.kind === "approve" && (command?.kind !== "approve" || command.sha !== trigger.sha)) {
    return `the comment no longer says /approve ${trigger.sha}`;
  }
  return null;
}

/** The comment by id, or null when it is gone. */
export async function readComment(
  github: Octokit,
  ref: RepoRef,
  id: number,
): Promise<LiveComment | null> {
  try {
    const { data } = await github.rest.issues.getComment({ ...ref, comment_id: id });
    const issue = /\/issues\/(\d+)$/.exec(data.issue_url)?.[1];
    return {
      author: data.user?.login ?? "",
      bot: isBot(data.user ?? undefined),
      url: data.html_url,
      createdAt: data.created_at,
      edited: data.updated_at !== data.created_at,
      command: parseCommand(data.body ?? ""),
      issue: issue ? Number(issue) : null,
    };
  } catch (error) {
    if (httpStatus(error) === 404) return null;
    throw error;
  }
}

/**
 * Checks the trigger's command against GitHub now: the comment still stands for it
 * (`commandProblem()`) and its author can push. Returns the comment, or why the run must skip.
 * A manual run has no comment.
 */
export async function checkCommand(
  github: Octokit,
  ref: RepoRef,
  trigger: PlanTrigger,
): Promise<{ skip: string } | { comment: LiveComment | null }> {
  if (trigger.kind === "manual") return { comment: null };
  if (trigger.commentId === undefined) return { skip: "the trigger names no comment" };
  const comment = await readComment(github, ref, trigger.commentId);
  const problem = commandProblem(comment, trigger);
  if (problem) return { skip: problem };
  if (!(await hasWriteAccess(github, ref, comment!.author))) {
    return { skip: `${comment!.author} cannot push to the repository` };
  }
  return { comment };
}

/** A comment as `listComments` returns it, reduced to what `writersComments` reads. */
export interface ListedComment {
  user?: { login: string; type?: string } | null;
  body?: string;
  created_at: string;
}

/**
 * The comments the planner may read: those of people who can push (`canPush`, called once per
 * author, for at most `MAX_AUTHORS` authors, newest first; later authors are left out), not
 * bots, and not plan commands. The newest `MAX_COMMENTS`, oldest first, bodies truncated.
 */
export async function writersComments(
  comments: readonly ListedComment[],
  canPush: (login: string) => Promise<boolean>,
): Promise<DirectionComment[]> {
  const checked = new Map<string, boolean>();
  const kept: DirectionComment[] = [];
  for (const comment of [...comments].reverse()) {
    if (kept.length >= MAX_COMMENTS) break;
    const login = comment.user?.login;
    if (!login || isBot(comment.user ?? undefined)) continue;
    if (isPlanCommandComment(comment.body ?? "")) continue;
    let writer = checked.get(login);
    if (writer === undefined) {
      if (checked.size >= MAX_AUTHORS) continue;
      writer = await canPush(login);
      checked.set(login, writer);
    }
    if (!writer) continue;
    kept.push({
      author: login,
      createdAt: comment.created_at,
      body: truncateHead(comment.body ?? "", MAX_COMMENT_CHARS),
    });
  }
  return kept.reverse();
}

/**
 * Loads the direction issue as it is now, or why the run should skip: it must be an open issue,
 * not a pull request. Creates the `direction` label if missing and applies it.
 */
export async function loadDirection(
  github: Octokit,
  ref: RepoRef,
  issueNumber: number,
): Promise<{ skip: string } | Direction> {
  const { data: issue } = await github.rest.issues.get({ ...ref, issue_number: issueNumber });
  if (issue.pull_request) return { skip: "it is a pull request" };
  if (issue.state !== "open") return { skip: "the issue is closed" };
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issueNumber,
    per_page: 100,
  });
  const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
    ...ref,
    per_page: 100,
  });
  await ensureLabels(
    github,
    ref,
    repoLabels.map((label) => label.name),
    [DIRECTION_LABEL],
  );
  await github.rest.issues.addLabels({
    ...ref,
    issue_number: issueNumber,
    labels: [DIRECTION_LABEL.name],
  });
  const body = issue.body ?? "";
  return {
    number: issue.number,
    url: issue.html_url,
    title: issue.title,
    author: issue.user?.login ?? "ghost",
    body: truncateHead(body, MAX_BODY_CHARS),
    comments: await writersComments(comments, (login) => hasWriteAccess(github, ref, login)),
    pin: {
      title: issue.title,
      sha256: await directionHash(issue.title, body),
      updated_at: issue.updated_at,
    },
  };
}
