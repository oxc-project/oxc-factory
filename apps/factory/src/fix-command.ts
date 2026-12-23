/**
 * The `/fix` command as the factory reads it back: a writer's comment on a build pull request that
 * asks for a fix round, read live by id. The review agent routes it to the issue's plan agent, the
 * plan run re-reads it (`fixCommandProblem()`) before the scheduler grants a round, and the build's
 * writer round reads it again (`fixCommandRequest()`) for the request itself. Never the webhook
 * payload: a comment can be deleted or edited between the delivery and the run.
 */
import { hasWriteAccess, httpStatus, type Octokit, type RepoRef } from "./github.ts";
import type { ListedComment } from "./rebase/command.ts";
import { isBot } from "./webhook.ts";

/**
 * The command a writer comments on a build pull request to ask for a fix round: its first word,
 * with the text that follows as the request (`fixRequestText()`). A writer's command like
 * `/merge`; the scheduler still decides whether the round starts.
 */
export const FIX_COMMAND = "/fix";

/**
 * Why the factory does not run a writer's `/fix`: a fixed phrase each, so a refusal a run posts or
 * logs never carries the writer's words. The command's own problems are `unnamed` to `no-push`;
 * the scheduler's (`plan/schedule.ts`) are `cap` to `held`.
 */
export type FixRefusal =
  /** The run does not name the comment it was started for. */
  | "unnamed"
  /** The comment is gone: GitHub answers 404. */
  | "deleted"
  /** The comment is on another pull request, or on an issue. */
  | "other-pr"
  /** The comment was edited and no longer asks for a fix. */
  | "edited"
  /** Its author is a bot, or GitHub names none. */
  | "author"
  /** Its author cannot push to the repository. */
  | "no-push"
  /** The task's fix rounds are used (`MAX_FIX_ROUNDS`). */
  | "cap"
  /** The task is a draft: a person applies its diff, so there is nothing to fix. */
  | "draft"
  /** A person builds the task. */
  | "person"
  /** No task's `status.json` entry names the pull request. */
  | "no-task"
  /** A fix round is already running on the pull request. */
  | "running"
  /** The task needs a person, and its pull request is no longer open. */
  | "not-open"
  /** The task needs a person, and its branch holds someone else's commit. */
  | "others"
  /** The board is not building, so it starts nothing. */
  | "stopped"
  /** The pull request's head moved while the request waited for a free slot. */
  | "moved"
  /**
   * A writer's comment holds the task (`TaskStatus.held`), so the factory starts nothing for it,
   * and this request does not answer the comment that holds it (#256 Part C item 4).
   */
  | "held";

/** Each refusal as the factory says it in a log line or a run's reason, never echoing a comment. */
const REASONS: Readonly<Record<FixRefusal, string>> = {
  unnamed: `the run does not name its ${FIX_COMMAND} comment`,
  deleted: `the ${FIX_COMMAND} comment was deleted`,
  "other-pr": `the ${FIX_COMMAND} comment is not on this pull request`,
  edited: `the ${FIX_COMMAND} comment was edited and no longer asks for a fix`,
  author: `the ${FIX_COMMAND} comment has no person as its author`,
  "no-push": `its author cannot push to the repository`,
  cap: "the task's fix rounds are used",
  draft: "a draft task's diff is applied by a person",
  person: "a person builds the task",
  "no-task": "no task's status names this pull request",
  running: "a fix round is already running",
  "not-open": "the task's pull request is no longer open",
  others: "someone else committed to the task's branch",
  stopped: "the board is not building",
  moved: "the pull request's head moved while the request waited",
  held: "a writer's comment holds the task, and this request does not answer it",
};

/** Why `refusal` refused a `/fix`, as one fixed phrase. */
export function fixRefusalReason(refusal: FixRefusal): string {
  return REASONS[refusal];
}

/** Each refusal as the short answer the factory posts on the pull request it was asked on. */
const ANSWERS: Readonly<Record<FixRefusal, string>> = {
  unnamed: "the factory cannot tell which comment it was",
  deleted: "the comment it was asked for is gone",
  "other-pr": "the comment it was asked for is not on this pull request",
  edited: "the comment it was asked for was edited and no longer asks for a fix",
  author: "the comment it was asked for has no person as its author",
  "no-push": "only people who can push to the repository can ask for a fix round",
  cap: "the task has used its fix rounds, so a person takes it from here",
  draft: "a draft task's diff is applied by a person",
  person: "a person builds the task",
  "no-task": "no task's status names this pull request",
  running: "a fix round is already running; comment again once it ends",
  "not-open": "the pull request is no longer open",
  others: "someone else committed to its branch, so a person takes it from here",
  stopped: "the board is not building, so it starts nothing",
  moved:
    "the pull request's head moved while the request waited for a free slot; comment again to fix the new head",
  held: `a writer's comment holds the task, so the factory starts nothing for it until the writer deletes that comment, a ${FIX_COMMAND} written after it answers the hold, or the board is planned again`,
};

/**
 * What a plan or review run posts on the pull request when it does not run a writer's `/fix`:
 * fixed phrases only, so nothing a commenter wrote is echoed, and no login, so it pings no one.
 */
export function fixRefusalBody(refusal: FixRefusal): string {
  return `The factory did not start a fix round for this ${FIX_COMMAND}: ${ANSWERS[refusal]}.`;
}

/**
 * The text a `/fix` comment asks for: the comment's first word `/fix`, case-insensitive as
 * `/merge` is, and what follows it. Null when the comment is not a `/fix` request, or when no text
 * follows the command: there is nothing to fix.
 */
export function fixRequestText(body: string | undefined): string | null {
  const text = body ?? "";
  const match = /^\s*\/fix(?=\s|$)/i.exec(text);
  if (!match) return null;
  const request = text.slice(match[0].length).trim();
  return request === "" ? null : request;
}

/**
 * Why `comment`, as GitHub has it now, does not stand for a `/fix` on pull request `pr`, or null
 * if it does: it is on that pull request, still a `/fix` with text, and written by a person.
 * Whether the person can push is checked separately (`fixCommandProblem()`).
 */
export function fixCommentProblem(comment: ListedComment | null, pr: number): FixRefusal | null {
  if (!comment) return "deleted";
  if (!comment.issue_url.endsWith(`/issues/${pr}`)) return "other-pr";
  if (fixRequestText(comment.body ?? "") === null) return "edited";
  if (!comment.user || isBot(comment.user)) return "author";
  return null;
}

/** The comment as the API lists it, or null when GitHub says it is gone (404). */
async function readComment(
  github: Octokit,
  ref: RepoRef,
  commentId: number | undefined,
): Promise<ListedComment | null> {
  if (commentId === undefined) return null;
  return github.rest.issues.getComment({ ...ref, comment_id: commentId }).then(
    ({ data }) => data as ListedComment,
    (error: unknown) => {
      if (httpStatus(error) === 404) return null;
      throw error;
    },
  );
}

/**
 * The writer's request of comment `commentId` on pull request `pr`, read live: its text, or why it
 * does not stand for a request. `fixCommentProblem()`, and its author passes `hasWriteAccess`. A
 * deleted comment (404) is a refusal; any other read error is thrown, so a failed check never
 * counts as yes.
 */
export async function fixCommandRequest(
  github: Octokit,
  ref: RepoRef,
  pr: number,
  commentId: number | undefined,
): Promise<{ request: string } | { refusal: FixRefusal }> {
  if (commentId === undefined) return { refusal: "unnamed" };
  const comment = await readComment(github, ref, commentId);
  const problem = fixCommentProblem(comment, pr);
  if (problem) return { refusal: problem };
  // `fixCommentProblem()` refused a comment without a person as its author; this only narrows.
  if (!comment?.user) return { refusal: "author" };
  if (!(await hasWriteAccess(github, ref, comment.user.login))) return { refusal: "no-push" };
  const request = fixRequestText(comment.body ?? "");
  return request === null ? { refusal: "edited" } : { request };
}

/**
 * Why comment `commentId` on pull request `pr` does not stand for a writer's `/fix`, read live, or
 * null if it does (`fixCommandRequest()`, whose request the plan run does not need).
 */
export async function fixCommandProblem(
  github: Octokit,
  ref: RepoRef,
  pr: number,
  commentId: number | undefined,
): Promise<FixRefusal | null> {
  const found = await fixCommandRequest(github, ref, pr, commentId);
  return "refusal" in found ? found.refusal : null;
}
