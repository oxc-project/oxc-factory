/**
 * Which webhook deliveries start a captain run. Pure, so it is unit-tested; `src/index.ts`
 * verifies the signature and hands the trigger to the captain's agent.
 */
import { isBot, type WebhookPayload } from "../webhook.ts";

/**
 * The mention that asks the captain: the comment's first word (`isCaptainCommand()`). There is no
 * `/captain` command, and a mention later in a comment is a conversation between people.
 */
export const CAPTAIN_COMMAND = "@oxc-captain";

/**
 * Where the comment lives: an issue's or pull request's conversation (`issues.getComment`), or a
 * review thread (`pulls.getReviewComment`). The run reads the comment back by this.
 */
export type CaptainCommentKind = "issue" | "review";

/** A request to the captain; also the CaptainWorkflow's params. */
export interface Trigger {
  /** The issue or pull request the comment is on. */
  issue: number;
  kind: CaptainCommentKind;
  /**
   * The comment's id. The run reads the comment live by it, never the payload's body, so an edit
   * or a deletion since the delivery is seen.
   */
  comment: number;
  /** GitHub's `X-GitHub-Delivery`. Part of the run id, so redeliveries dedupe. */
  deliveryId: string;
  /**
   * The login GitHub says sent the delivery. The queue checks it live for `maintain` or `admin`
   * before a request takes or displaces the pending slot; the run re-reads the comment by id and
   * checks its author, so this login never decides on its own.
   */
  sender: string;
}

export type Route = { trigger: Trigger } | { ignore: string };

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function captainRunId(trigger: Pick<Trigger, "issue" | "deliveryId">): string {
  return `captain-${trigger.issue}-${trigger.deliveryId}`;
}

/**
 * Whether `body` starts with the captain's mention: its first word, case-insensitive, as
 * `fixRequestText()` reads `/fix`. A mention later in a comment starts nothing, and neither does
 * one in an issue's or pull request's body, which is not a comment at all.
 */
export function isCaptainCommand(body: string | undefined): boolean {
  return /^\s*@oxc-captain(?=\s|$)/i.test(body ?? "");
}

/**
 * Decides whether a webhook delivery asks the captain something:
 *
 * - an `issue_comment` `created` on an issue or a pull request whose body starts with the mention,
 *   by a person;
 * - a `pull_request_review_comment` `created`, a reply under a review thread, the same way.
 *
 * Bots (the App included), a mention later in a comment, an issue's or pull request's body, an
 * edit, a deleted comment, another repository and every other event start nothing. Who may ask is
 * checked live by the run (`captainCommandProblem()`), because webhooks report private
 * organization members as contributors.
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
): Route {
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const kind: CaptainCommentKind | null =
    event === "issue_comment" ? "issue" : event === "pull_request_review_comment" ? "review" : null;
  if (!kind) return { ignore: `event ${event}` };
  if (payload.action !== "created") return { ignore: `${event}.${payload.action}` };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  const comment = payload.comment;
  if (!comment) return { ignore: `${event} has no comment` };
  if (isBot(comment.user)) return { ignore: `comment author ${comment.user?.login} is a bot` };
  if (!isCaptainCommand(comment.body)) {
    return { ignore: `comment does not start with ${CAPTAIN_COMMAND}` };
  }
  const target = kind === "issue" ? payload.issue : payload.pull_request;
  if (!target) return { ignore: `${event} names no issue or pull request` };
  if (comment.id === undefined) return { ignore: "comment has no id" };
  const sender = payload.sender?.login;
  if (sender === undefined) return { ignore: `${event} names no sender` };
  return {
    trigger: { issue: target.number, kind, comment: comment.id, deliveryId, sender },
  };
}
