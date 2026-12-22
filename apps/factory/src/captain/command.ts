/**
 * The captain's request as the factory reads it back: the comment a trigger names, live. The run
 * (load-request) refuses unless it is still on that issue or pull request, still starts with the
 * mention, its body still hashes to the delivered one, was written by a person, and that person may
 * ask (`mayAskCaptain()`), read live. The webhook payload's text is never used as the request: the
 * comment's id and the hash of the body it delivered are, and GitHub says what the comment is now.
 */
import {
  hasMaintainAccess,
  httpStatus,
  isOrgMember,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { isBot, type User } from "../webhook.ts";
import {
  CAPTAIN_COMMAND,
  isCaptainCommand,
  sha256Hex,
  type CaptainCommentKind,
} from "./webhook.ts";

/**
 * Why the factory does not answer a request: one fixed phrase each, so a log line or a run's
 * reason never carries the requester's words. `no-maintain` is the captain's own rule: only a
 * `maintain` or `admin`, or a member of the organization that owns the repository, may ask
 * (`mayAskCaptain()`). The name stays as records and logs already hold it.
 */
export type CaptainRefusal = "deleted" | "other" | "edited" | "author" | "no-maintain";

const REASONS: Readonly<Record<CaptainRefusal, string>> = {
  deleted: `the ${CAPTAIN_COMMAND} comment was deleted`,
  other: `the ${CAPTAIN_COMMAND} comment is not on this issue or pull request`,
  edited: `the ${CAPTAIN_COMMAND} comment was edited after it was delivered`,
  author: `the ${CAPTAIN_COMMAND} comment has no person as its author`,
  "no-maintain":
    "its author is neither a maintainer of the repository nor a member of its organization",
};

/** Why `refusal` refused a request, as one fixed phrase. */
export function captainRefusalReason(refusal: CaptainRefusal): string {
  return REASONS[refusal];
}

/** The comment as the API lists it: what `captainCommentProblem()` reads. */
export interface ListedComment {
  body?: string | null;
  /** When it was written: the time an edit of the issue's title or body is compared with. */
  created_at?: string;
  /** `…/issues/<n>`: the issue or pull request a conversation comment is on. */
  issue_url?: string;
  /** `…/pulls/<n>`: the pull request a review comment is on. */
  pull_request_url?: string;
  user: User | null;
}

/** The request a run checks: which comment, its issue or pull request, and the body's hash. */
export interface CaptainRequest {
  issue: number;
  kind: CaptainCommentKind;
  comment: number;
  /**
   * The SHA-256 of the comment's body as delivered (`sha256Hex()`), which the comment read live
   * must still match. An edit that keeps the mention and its author changes it, so it refuses.
   */
  bodyHash: string;
}

/**
 * Why `comment`, as GitHub has it now, does not stand for a request on `request`'s issue or pull
 * request, or null if it does: it is on that issue or pull request, still starts with the
 * mention, its body still hashes to the delivered one, and a person wrote it. Whether the person
 * may ask is checked separately (`captainCommandProblem()`).
 */
export async function captainCommentProblem(
  comment: ListedComment | null,
  request: CaptainRequest,
): Promise<CaptainRefusal | null> {
  if (!comment) return "deleted";
  const url = request.kind === "review" ? comment.pull_request_url : comment.issue_url;
  const on = request.kind === "review" ? `/pulls/${request.issue}` : `/issues/${request.issue}`;
  if (!url?.endsWith(on)) return "other";
  const body = comment.body ?? "";
  // An edit that keeps the mention still changes the body, so its hash is what refuses it.
  if (!isCaptainCommand(body)) return "edited";
  if ((await sha256Hex(body)) !== request.bodyHash) return "edited";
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
 * `captainCommentProblem()`, and its author passes `mayAskCaptain()`. A deleted comment (404)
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
  const problem = await captainCommentProblem(comment, request);
  if (problem) return { problem };
  // `captainCommentProblem()` refused a comment without a person as its author; this only narrows.
  const author = comment?.user?.login;
  if (comment === null || author === undefined) return { problem: "author" };
  if (!(await mayAskCaptain(github, ref, author))) return { problem: "no-maintain" };
  return { comment, author };
}

/**
 * Whether `login` may ask the captain, read live: the repository's `maintain` or `admin`
 * (`hasMaintainAccess()`), or a member of the organization that owns it (`isOrgMember()`). Write
 * access alone is not enough, and an outside collaborator is not a member. A private member counts
 * only when `github`'s token holds the organization's Members permission; otherwise only a public
 * membership does. Bots never get here: the route and `captainCommentProblem()` refuse them.
 */
export async function mayAskCaptain(
  github: Octokit,
  ref: RepoRef,
  login: string,
): Promise<boolean> {
  if (await hasMaintainAccess(github, ref, login)) return true;
  return await isOrgMember(github, ref.owner, login);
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

/**
 * What a captain run hands the plan agent in place of a writer's label event
 * (`docs/design/captain-agent.md` §4): the request it stands on, the captain run that wrote the
 * label, and the repository it wrote it on. The receiving run checks every piece live and refuses
 * unless all of them still hold (`checkLabeler()` in `plan/direction.ts`), so nothing here stands
 * on its own.
 */
export interface CaptainProof {
  /** `owner/repo` the captain's run answered on: the receiving run's own repository, compared. */
  repo: string;
  /**
   * The request the write stands for: the comment's id and where it lives, and the SHA-256 of the
   * body the captain's own trigger delivered. The receiving run re-reads the comment by that id
   * (`readCaptainRequest()`) and refuses one whose body changed since.
   */
  request: CaptainRequest;
  /** The captain run that wrote the label, `captainRunId()`: its record names the label's event. */
  run: string;
}

/** What one approving action of a captain run hands the plan agent: the trigger's own fields. */
export interface CaptainHandOff {
  /** The proof the receiving run checks in place of a writer's label event. */
  captain: CaptainProof;
  /**
   * The trigger's delivery id, fixed by the captain run and the action's index
   * (`captainDeliveryId()`): a retry of the same write starts the same run, never a second one.
   */
  deliveryId: string;
  /**
   * The maintainer's login, from the request the captain re-read live: the trigger's `labeler`.
   * The receiving run checks that login live (`maintain` or `admin`) and against the comment's
   * author again before it acts.
   */
  labeler: string;
}

/** An issue event as `listEvents` returns it, reduced to what the proof's label event reads. */
export interface ListedLabelEvent {
  id?: number;
  event?: string;
  label?: { name?: string } | null;
  actor?: { login?: string } | null;
}

/**
 * The App's own `labeled` event for `label` on the issue, and whether a later `unlabeled` took
 * the label off again: what the captain's proof rests on (`CaptainProofRecord`). The newest event
 * the App itself added counts, so a label the App added twice is read at its last addition; a
 * person's event, and a bot's other than the App's, is no proof of the captain's write. Null when
 * the issue's events show no such event yet: GitHub's events can lag the App's own write.
 */
export function appLabelEvent(
  events: readonly ListedLabelEvent[],
  label: string,
  botLogin: string,
): { eventId: number; removed: boolean } | null {
  const wanted = label.trim().toLowerCase();
  const bot = botLogin.trim().toLowerCase();
  let added: { at: number; eventId: number } | null = null;
  for (const [at, event] of events.entries()) {
    if (event.event !== "labeled") continue;
    if (event.label?.name?.trim().toLowerCase() !== wanted) continue;
    if (event.actor?.login?.trim().toLowerCase() !== bot) continue;
    if (typeof event.id !== "number") continue;
    added = { at, eventId: event.id };
  }
  if (added === null) return null;
  const removed = events
    .slice(added.at + 1)
    .some(
      (event) => event.event === "unlabeled" && event.label?.name?.trim().toLowerCase() === wanted,
    );
  return { eventId: added.eventId, removed };
}

/**
 * The delivery id one action of one captain run hands on: the captain run's id and the action's
 * index in the report, so a retried step builds the same id and the queue finds the run it already
 * started. The index counts from zero, in the report's own order.
 */
export function captainDeliveryId(run: string, action: number): string {
  if (!Number.isInteger(action) || action < 0) throw new Error(`Invalid action index ${action}`);
  return `${run}-a${action}`;
}

/**
 * What one approving action hands the plan agent: the proof, the delivery id and the labeler
 * (`docs/design/captain-agent.md` §4, §10 G). `request` is the captain run's own request as its
 * trigger carries it, its delivered body's hash included; `author` is the login
 * `readCaptainRequest()` gave when the run re-read it, never the payload's sender; `run` is the
 * captain run's id. Nothing here is the agent's text: the receiving run re-reads the request, its
 * author's permission and the captain's record before it writes anything.
 */
export function captainProof(input: {
  repo: string;
  request: CaptainRequest;
  author: string;
  run: string;
  action: number;
}): CaptainHandOff {
  return {
    captain: {
      repo: input.repo,
      request: {
        issue: input.request.issue,
        kind: input.request.kind,
        comment: input.request.comment,
        bodyHash: input.request.bodyHash,
      },
      run: input.run,
    },
    deliveryId: captainDeliveryId(input.run, input.action),
    labeler: input.author,
  };
}
