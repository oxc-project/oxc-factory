/**
 * The relay's side of a GitHub delivery, for the Workers-runtime tests of `POST /webhook`
 * (`src/index.ts`): the body is the payload as JSON, the signature is HMAC-SHA-256 of that raw
 * body under the fake `FACTORY_WEBHOOK_SECRET` binding in `X-Hub-Signature-256` (`sha256=<hex>`),
 * and the request goes through the real entrypoint, as the relay's call to the Worker does.
 * `verifySignature()` (`src/webhook.ts`) is what checks it.
 */
import { env, exports } from "cloudflare:workers";
import type { WebhookPayload } from "../../webhook.ts";

const WEBHOOK_URL = "https://factory.test/webhook";

/** A delivery as the relay forwards one: the event's name, its id, and the payload. */
export interface Delivery {
  /** `X-GitHub-Event`. */
  event: string;
  /** `X-GitHub-Delivery`, the GUID GitHub gave the delivery. */
  deliveryId: string;
  /** The body GitHub sent, which the Worker verifies before it reads it. */
  payload: WebhookPayload;
}

/** The HMAC-SHA-256 of `body` under `secret`, hex, as `sha256=<hex>` carries it. */
async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const hex = [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

/** Posts `delivery` to `POST /webhook` signed, as the relay does. */
export async function post(delivery: Delivery): Promise<Response> {
  const body = JSON.stringify(delivery.payload);
  return await send(delivery, body, await sign(env.FACTORY_WEBHOOK_SECRET, body));
}

/** Posts `delivery` to `POST /webhook` with no signature: what anyone who finds the URL can send. */
export async function postUnsigned(delivery: Delivery): Promise<Response> {
  const body = JSON.stringify(delivery.payload);
  return await send(delivery, body, null);
}

async function send(delivery: Delivery, body: string, signature: string | null): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": delivery.event,
    "x-github-delivery": delivery.deliveryId,
  };
  if (signature !== null) headers["x-hub-signature-256"] = signature;
  return await exports.default.fetch(WEBHOOK_URL, { method: "POST", headers, body });
}
