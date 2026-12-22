/**
 * Which webhook deliveries start a captain run. Pure, so it is unit-tested; `src/index.ts`
 * verifies the signature and hands the trigger to the captain's agent.
 */
import { isBot, type WebhookPayload } from "../webhook.ts";

/**
 * The mention that asks the captain: the comment's first word (`isCaptainCommand()`). There is no
 * `/captain` command, and a mention later in a comment is a conversation between people.
 */
export const CAPTAIN_COMMAND = "@oxc-factory";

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
  /**
   * The SHA-256 of the comment's body as delivered (`sha256Hex()`), never the text. The run
   * compares it with the body it reads live and refuses a request whose body changed since
   * (`readCaptainRequest()`), so an edit that keeps the mention steers nothing.
   */
  bodyHash: string;
  /** GitHub's `X-GitHub-Delivery`. Part of the run id, so redeliveries dedupe. */
  deliveryId: string;
  /**
   * The login GitHub says sent the delivery. The queue checks it live (`mayAskCaptain()`)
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
 * The SHA-256 of `text`, as lowercase hex: one pure helper for every place the factory hashes a
 * person's text instead of keeping it. `src/index.ts` hashes the delivered comment with it and the
 * trigger carries that hash, the run compares it with the comment it reads live
 * (`readCaptainRequest()`), and the captain proof hashes its request the same way, so no record
 * carries anyone's words.
 */
export async function sha256Hex(text: string | null | undefined): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text ?? ""));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether `body` starts with the captain's mention: its first word, case-insensitive, as
 * `fixRequestText()` reads `/fix`. A mention later in a comment starts nothing, and neither does
 * one in an issue's or pull request's body, which is not a comment at all.
 */
export function isCaptainCommand(body: string | undefined): boolean {
  return /^\s*@oxc-factory(?=\s|$)/i.test(body ?? "");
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
 *
 * `bodyHash` is the SHA-256 of the delivered comment's body (`sha256Hex()`), which `src/index.ts`
 * computes before it routes, so the trigger carries the hash and never the text. A caller that
 * only asks whether a delivery acts, as `relay.test.ts` does, leaves it out: the trigger then
 * carries no hash, which no body's hash ever equals, so the run refuses that request as edited.
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
  bodyHash = "",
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
  const body = comment.body ?? "";
  if (!isCaptainCommand(body)) {
    return { ignore: `comment does not start with ${CAPTAIN_COMMAND}` };
  }
  const target = kind === "issue" ? payload.issue : payload.pull_request;
  if (!target) return { ignore: `${event} names no issue or pull request` };
  if (comment.id === undefined) return { ignore: "comment has no id" };
  const sender = payload.sender?.login;
  if (sender === undefined) return { ignore: `${event} names no sender` };
  return {
    trigger: {
      issue: target.number,
      kind,
      comment: comment.id,
      bodyHash,
      deliveryId,
      sender,
    },
  };
}
