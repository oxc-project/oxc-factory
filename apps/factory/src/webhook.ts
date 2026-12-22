/**
 * What every agent's webhook routing shares: signature verification, delivery ids, and telling
 * bots from people. Pure (no I/O besides WebCrypto), so it is unit-tested. Each agent's own
 * `route()` decides what starts its runs; `src/index.ts` wires them up.
 */

/** GitHub delivery ids are GUIDs; anything else is rejected before it becomes a run id. */
const DELIVERY_ID = /^[A-Za-z0-9-]{1,64}$/;

export function isValidDeliveryId(id: string): boolean {
  return DELIVERY_ID.test(id);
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

/** A user as webhook payloads describe one. */
export interface User {
  login: string;
  type?: string;
}

// The parts of the webhook payloads that routing reads.
export interface WebhookPayload {
  action?: string;
  sender?: User;
  repository?: { full_name?: string; private?: boolean };
  /** Issue events, and comments on issues and pull requests. */
  issue?: {
    number: number;
    state?: string;
    user?: User;
    labels?: ({ name?: string } | string)[];
    /** Present when the issue is a pull request. */
    pull_request?: unknown;
  };
  comment?: { id?: number; body?: string; user?: User; updated_at?: string };
  /** What an `edited` event changed: the comment's body before the edit. */
  changes?: { body?: { from?: string } };
  /** The label added or removed, for `issues.labeled` and `issues.unlabeled`. */
  label?: { name?: string };
  /** Pull request events. */
  pull_request?: {
    number: number;
    state?: string;
    draft?: boolean;
    /** Whether GitHub merged it, which it reports on a `closed` pull request. */
    merged?: boolean;
    /** The body, which its author writes: untrusted text, which only names things. */
    body?: string;
    user?: User;
    labels?: ({ name?: string } | string)[];
    /** The head branch, and the repository it is in, which is null when that repository is gone. */
    head?: { ref?: string; repo?: { full_name?: string } | null };
    /** The base branch, and the repository it targets, whose `default_branch` names the default. */
    base?: { ref?: string; repo?: { default_branch?: string } };
  };
}

/**
 * Whether a pull request event is for a fork's pull request: its head is in another repository,
 * or in one that is gone. The factory acts on none of these by itself, as the relay workflow it
 * used before the App's own webhook never forwarded them; a writer's `/review` comment, an
 * `issue_comment`, still reviews one.
 */
export function isForkPullRequest(event: string, payload: WebhookPayload): boolean {
  if (event !== "pull_request" && event !== "pull_request_target") return false;
  const pr = payload.pull_request;
  if (!pr) return false;
  const head = pr.head?.repo?.full_name?.toLowerCase();
  return head === undefined || head !== payload.repository?.full_name?.toLowerCase();
}

/**
 * Whether a delivery was sent by a bot account (`sender.type` is `Bot`): the App itself, a merge
 * queue, another integration. The factory acts on none of these, as the Factory relay never
 * forwarded them; routes may rely on it, such as `routeBuildClosed()` for the App's own merges.
 */
export function sentByBot(payload: WebhookPayload): boolean {
  return payload.sender?.type === "Bot";
}

export function isBot(user: User | undefined): boolean {
  return user?.type === "Bot" || (user?.login.endsWith("[bot]") ?? false);
}

/** Label names from a payload or API response, which lists labels as objects or strings. */
export function labelNames(labels: readonly ({ name?: string } | string)[]): string[] {
  return labels
    .map((label) => (typeof label === "string" ? label : (label.name ?? "")))
    .filter(Boolean);
}

export function hasLabel(labels: readonly string[], name: string): boolean {
  const wanted = name.toLowerCase();
  return labels.some((label) => label.toLowerCase() === wanted);
}
