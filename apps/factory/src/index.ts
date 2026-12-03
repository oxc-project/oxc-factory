import { getAgentByName } from "agents";
import type { BumpAgent } from "./bump-deps/agent.ts";
import { log } from "./log.ts";
import type { TriageAgent } from "./triage/agent.ts";
import {
  isValidDeliveryId,
  route,
  verifySignature,
  type Trigger,
  type WebhookPayload,
} from "./triage/webhook.ts";

export { BumpAgent } from "./bump-deps/agent.ts";
export { BumpDepsWorkflow } from "./bump-deps/workflow.ts";
export { SnapshotRegistry } from "./snapshots.ts";
export { TriageAgent } from "./triage/agent.ts";
export { TriageWorkflow } from "./triage/workflow.ts";

// The bindings refer to this Worker by name, so their generated types are untyped.

/** One bump-deps agent (and sandbox) per target repository. */
function bumpAgent(env: Env) {
  const namespace = env.BUMP_AGENT as DurableObjectNamespace<BumpAgent>;
  return getAgentByName<Env, BumpAgent>(namespace, env.TARGET_REPO);
}

/** One triage agent (conversation, sandbox, and run queue) per issue. */
function triageAgent(env: Env, issue: number) {
  const namespace = env.TRIAGE_AGENT as DurableObjectNamespace<TriageAgent>;
  return getAgentByName<Env, TriageAgent>(namespace, `${env.TRIAGE_REPO}#${issue}`);
}

/** Compares in constant time; hashing first makes the lengths equal. */
async function tokenMatches(given: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all(
    [given, expected].map((s) => crypto.subtle.digest("SHA-256", encoder.encode(s))),
  );
  return crypto.subtle.timingSafeEqual(a, b);
}

async function authorized(request: Request, env: Env): Promise<boolean> {
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  return Boolean(
    env.FACTORY_RUN_TOKEN && token && (await tokenMatches(token, env.FACTORY_RUN_TOKEN)),
  );
}

/** `POST /run`: a bump-deps run now. */
async function runBumpDeps(env: Env): Promise<Response> {
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  // Distinct from the cron's `bump-<date>`, so a manual run never collides with it.
  const id = `bump-manual-${now.getTime()}`;
  await (await bumpAgent(env)).startRun(date, id);
  console.log(`bump-deps manual run ${id} started for ${env.TARGET_REPO}`);
  return Response.json({ id }, { status: 202 });
}

/** `POST /triage` with `{"issue": N}`: triage an issue now, as a maintainer would. */
async function runTriage(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { issue?: unknown } | null;
  const issue = body?.issue;
  if (typeof issue !== "number" || !Number.isInteger(issue) || issue < 1) {
    return new Response('Expected {"issue": <number>}', { status: 400 });
  }
  const trigger: Trigger = { issue, kind: "manual", deliveryId: `manual-${Date.now()}` };
  const result = await (await triageAgent(env, issue)).enqueue(trigger);
  log("triage-requested", { trigger, ...result });
  return Response.json(result, { status: 202 });
}

/**
 * `POST /webhook`: the GitHub App's webhook. Verifies the signature, routes the delivery, and
 * hands triggers to the issue's agent, which starts or queues the run. Never runs work inline.
 */
async function webhook(request: Request, env: Env): Promise<Response> {
  const body = new Uint8Array(await request.arrayBuffer());
  if (!env.FACTORY_WEBHOOK_SECRET) {
    log("webhook-misconfigured", { reason: "FACTORY_WEBHOOK_SECRET is not set" }, "error");
    return new Response("Webhook secret not configured", { status: 500 });
  }
  const valid = await verifySignature(
    env.FACTORY_WEBHOOK_SECRET,
    body,
    request.headers.get("x-hub-signature-256"),
  );
  if (!valid) return new Response("Bad signature", { status: 401 });

  const event = request.headers.get("x-github-event") ?? "";
  const deliveryId = request.headers.get("x-github-delivery") ?? "";
  if (!event || !isValidDeliveryId(deliveryId)) {
    return new Response("Missing X-GitHub-Event or X-GitHub-Delivery", { status: 400 });
  }
  if (event === "ping") return new Response("pong");
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return new Response("Set the webhook content type to application/json", { status: 415 });
  }
  let payload: WebhookPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as WebhookPayload;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const routed = route(event, payload, env.TRIAGE_REPO, deliveryId);
  if ("ignore" in routed) {
    log("webhook-ignored", { event, action: payload.action, deliveryId, reason: routed.ignore });
    return Response.json({ disposition: "ignored", reason: routed.ignore }, { status: 202 });
  }
  const result = await (await triageAgent(env, routed.trigger.issue)).enqueue(routed.trigger);
  log("webhook-routed", { event, action: payload.action, trigger: routed.trigger, ...result });
  return Response.json(result, { status: 202 });
}

export default {
  /**
   * - `POST /webhook`: issue events from the Triage relay (signed with FACTORY_WEBHOOK_SECRET).
   * - `POST /run`, `POST /triage`: manual runs, with `Authorization: Bearer <FACTORY_RUN_TOKEN>`.
   *
   * Nothing else is served.
   */
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/run" && pathname !== "/triage" && pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    }
    if (pathname === "/webhook") return webhook(request, env);
    if (!(await authorized(request, env))) return new Response("Unauthorized", { status: 401 });
    return pathname === "/run" ? runBumpDeps(env) : runTriage(request, env);
  },

  async scheduled(controller, env) {
    const date = new Date(controller.scheduledTime).toISOString().slice(0, 10);
    const id = await (await bumpAgent(env)).startRun(date);
    console.log(`bump-deps run ${id} started for ${env.TARGET_REPO}`);
  },
} satisfies ExportedHandler<Env>;
