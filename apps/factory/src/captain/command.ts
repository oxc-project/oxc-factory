/**
 * The captain's request as the factory reads it back: the comment a trigger names, live. The run
 * (load-request) refuses unless it is still on that issue or pull request, still starts with the
 * mention, was written by a person, and that person is a maintainer, read live. The webhook
 * payload's text is never read: the comment's id is, and GitHub says what the comment is now.
 */
import { hasMaintainAccess, httpStatus, type Octokit, type RepoRef } from "../github.ts";
import { isBot, type User } from "../webhook.ts";
import { CAPTAIN_COMMAND, isCaptainCommand, type CaptainCommentKind } from "./webhook.ts";

/**
 * Why the factory does not answer a request: one fixed phrase each, so a log line or a run's
 * reason never carries the requester's words. `no-maintain` is the captain's own rule: only a
 * `maintain` or `admin` may ask, stricter than the push access other commands take.
 */
export type CaptainRefusal = "deleted" | "other" | "edited" | "author" | "no-maintain";

const REASONS: Readonly<Record<CaptainRefusal, string>> = {
  deleted: `the ${CAPTAIN_COMMAND} comment was deleted`,
  other: `the ${CAPTAIN_COMMAND} comment is not on this issue or pull request`,
  edited: `the ${CAPTAIN_COMMAND} comment was edited and no longer starts with ${CAPTAIN_COMMAND}`,
  author: `the ${CAPTAIN_COMMAND} comment has no person as its author`,
  "no-maintain": "its author is not a maintainer of the repository",
};

/** Why `refusal` refused a request, as one fixed phrase. */
export function captainRefusalReason(refusal: CaptainRefusal): string {
  return REASONS[refusal];
}

/** The comment as the API lists it: what `captainCommentProblem()` reads. */
export interface ListedComment {
  body?: string | null;
  /** `…/issues/<n>`: the issue or pull request a conversation comment is on. */
  issue_url?: string;
  /** `…/pulls/<n>`: the pull request a review comment is on. */
  pull_request_url?: string;
  user: User | null;
}

/** The request a run checks: which comment, and the issue or pull request it must be on. */
export interface CaptainRequest {
  issue: number;
  kind: CaptainCommentKind;
  comment: number;
}

/**
 * Why `comment`, as GitHub has it now, does not stand for a request on `request`'s issue or pull
 * request, or null if it does: it is on that issue or pull request, still starts with the
 * mention, and was written by a person. Whether the person is a maintainer is checked separately
 * (`captainCommandProblem()`).
 */
export function captainCommentProblem(
  comment: ListedComment | null,
  request: CaptainRequest,
): CaptainRefusal | null {
  if (!comment) return "deleted";
  const url = request.kind === "review" ? comment.pull_request_url : comment.issue_url;
  const on = request.kind === "review" ? `/pulls/${request.issue}` : `/issues/${request.issue}`;
  if (!url?.endsWith(on)) return "other";
  if (!isCaptainCommand(comment.body ?? "")) return "edited";
  if (!comment.user || isBot(comment.user)) return "author";
  return null;
}

/**
 * The comment as the API lists it, read by id: `issues.getComment` for a conversation comment,
 * `pulls.getReviewComment` for one in a review thread. Null when GitHub says it is gone (404).
 */
async function readComment(
  github: Octokit,
  ref: RepoRef,
  request: CaptainRequest,
): Promise<ListedComment | null> {
  const call =
    request.kind === "review"
      ? github.rest.pulls.getReviewComment({ ...ref, comment_id: request.comment })
      : github.rest.issues.getComment({ ...ref, comment_id: request.comment });
  return call.then(
    ({ data }) => data as ListedComment,
    (error: unknown) => {
      if (httpStatus(error) === 404) return null;
      throw error;
    },
  );
}

/**
 * Why the request does not stand, read live by the comment's id, or null if it does:
 * `captainCommentProblem()`, and its author passes `hasMaintainAccess()`. A deleted comment (404)
 * is a refusal; any other read error is thrown, so a failed check never counts as yes.
 */
export async function captainCommandProblem(
  github: Octokit,
  ref: RepoRef,
  request: CaptainRequest,
): Promise<CaptainRefusal | null> {
  const read = await readCaptainRequest(github, ref, request);
  return "problem" in read ? read.problem : null;
}

/** The request as the run reads it: the comment live and its author, or why it does not stand. */
export type CaptainRequestRead =
  | { problem: CaptainRefusal }
  | { comment: ListedComment; author: string };

/**
 * The request as GitHub has it now: the comment read by id, and its author's login, when the
 * request stands; otherwise why it does not. The run takes the request's text and its author from
 * here, never from the webhook payload, and reads the comment once for both the check and the use.
 */
export async function readCaptainRequest(
  github: Octokit,
  ref: RepoRef,
  request: CaptainRequest,
): Promise<CaptainRequestRead> {
  const comment = await readComment(github, ref, request);
  const problem = captainCommentProblem(comment, request);
  if (problem) return { problem };
  // `captainCommentProblem()` refused a comment without a person as its author; this only narrows.
  const author = comment?.user?.login;
  if (comment === null || author === undefined) return { problem: "author" };
  if (!(await hasMaintainAccess(github, ref, author))) return { problem: "no-maintain" };
  return { comment, author };
}

/** The mention that starts a request, for `captainRequestText()` to cut off. */
const LEADING_COMMAND = new RegExp(`^\\s*${CAPTAIN_COMMAND}`, "i");

/**
 * The comment's text after the mention: what the maintainer asks. It is the only text the turn
 * treats as an instruction, and it comes from the comment the run re-read live, never from the
 * payload.
 */
export function captainRequestText(body: string | null | undefined): string {
  return (body ?? "").replace(LEADING_COMMAND, "").trim();
}
