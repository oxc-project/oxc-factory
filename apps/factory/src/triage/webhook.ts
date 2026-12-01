/**
 * GitHub webhook handling for triage: signature verification and routing. Both are pure (no
 * I/O besides WebCrypto), so they are unit-tested; `src/index.ts` wires them to the agents.
 */
import { SKIP_LABEL, STATE_LABELS, hasLabel } from "./labels.ts";

/** What started a triage run. `command` and `reply` are checked again by the workflow. */
export type TriggerKind = "opened" | "reopened" | "command" | "reply" | "manual";

/** A request to triage one issue; also the TriageWorkflow's params. */
export interface Trigger {
  issue: number;
  kind: TriggerKind;
  /** GitHub's `X-GitHub-Delivery`, or `manual-<ms>`. Part of the run id, so redeliveries dedupe. */
  deliveryId: string;
  /** Who commented, for `command` and `reply`. */
  commenter?: string;
}

export type Route = { trigger: Trigger } | { ignore: string };

/** The maintainer command that reruns triage, as the whole comment. */
export const TRIAGE_COMMAND = "/triage";

/** GitHub delivery ids are GUIDs; anything else is rejected before it becomes a run id. */
const DELIVERY_ID = /^[A-Za-z0-9-]{1,64}$/;

export function isValidDeliveryId(id: string): boolean {
  return DELIVERY_ID.test(id);
}

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function triageRunId(trigger: Pick<Trigger, "issue" | "deliveryId">): string {
  return `triage-${trigger.issue}-${trigger.deliveryId}`;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/**
 * Checks `X-Hub-Signature-256` (`sha256=<hex HMAC of the raw body>`). `crypto.subtle.verify`
 * compares in constant time.
 */
export async function verifySignature(
  secret: string,
  body: Uint8Array<ArrayBuffer>,
  header: string | null,
): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const signature = hexToBytes(header.slice("sha256=".length));
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, signature, body);
}

// The parts of the webhook payloads that routing reads.
interface User {
  login: string;
  type?: string;
}
export interface WebhookPayload {
  action?: string;
  sender?: User;
  repository?: { full_name?: string };
  issue?: {
    number: number;
    state?: string;
    user?: User;
    labels?: ({ name?: string } | string)[];
    pull_request?: unknown;
  };
  comment?: { body?: string; user?: User };
}

export function isBot(user: User | undefined): boolean {
  return user?.type === "Bot" || (user?.login.endsWith("[bot]") ?? false);
}

/**
 * Decides whether a webhook delivery starts a triage run:
 *
 * - `issues.opened` and `issues.reopened` always do;
 * - an issue comment that is exactly `/triage` does (the workflow checks the commenter can
 *   push, because webhooks report private organization members as contributors);
 * - the issue author's comment does while the issue is labeled `triage: needs info`.
 *
 * Bots (the factory included), pull requests, closed issues and other repositories never do.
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
  const issue = payload.issue;
  if (!issue) return { ignore: `${event} has no issue` };
  if (issue.pull_request !== undefined) return { ignore: "pull request" };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  const labels = (issue.labels ?? []).map((label) =>
    typeof label === "string" ? label : (label.name ?? ""),
  );
  if (hasLabel(labels, SKIP_LABEL)) return { ignore: `labeled ${SKIP_LABEL}` };

  if (event === "issues") {
    if (payload.action === "opened" || payload.action === "reopened") {
      return { trigger: { issue: issue.number, kind: payload.action, deliveryId } };
    }
    return { ignore: `issues.${payload.action}` };
  }

  if (event === "issue_comment") {
    if (payload.action !== "created") return { ignore: `issue_comment.${payload.action}` };
    if (issue.state !== "open") return { ignore: "issue is closed" };
    const commenter = payload.comment?.user?.login;
    if (!commenter) return { ignore: "comment has no author" };
    if (payload.comment?.body?.trim().toLowerCase() === TRIAGE_COMMAND) {
      return { trigger: { issue: issue.number, kind: "command", deliveryId, commenter } };
    }
    if (commenter === issue.user?.login && hasLabel(labels, STATE_LABELS.needsInfo.name)) {
      return { trigger: { issue: issue.number, kind: "reply", deliveryId, commenter } };
    }
    return { ignore: "comment is neither /triage nor the author's reply to needs info" };
  }

  return { ignore: `event ${event}` };
}
