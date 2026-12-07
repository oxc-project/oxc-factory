import { bumpAgent, implementAgent, planAgent, reviewAgent, triageAgent } from "./agents.ts";
import { routeImplement } from "./implement/webhook.ts";
import { log } from "./log.ts";
import { route as routePlan, type PlanTrigger } from "./plan/webhook.ts";
import { isPullRequestEvent, route as routeReview } from "./review/webhook.ts";
import { route as routeTriage, type Trigger } from "./triage/webhook.ts";
import { isValidDeliveryId, verifySignature, type WebhookPayload } from "./webhook.ts";

export { BumpAgent } from "./bump-deps/agent.ts";
export { BumpDepsWorkflow } from "./bump-deps/workflow.ts";
export { ImplementAgent } from "./implement/agent.ts";
export { ImplementWorkflow } from "./implement/workflow.ts";
export { PlanAgent } from "./plan/agent.ts";
export { PlanWorkflow } from "./plan/workflow.ts";
export { ReviewAgent } from "./review/agent.ts";
export { ReviewWorkflow } from "./review/workflow.ts";
export { SnapshotRegistry } from "./snapshots.ts";
export { TriageAgent } from "./triage/agent.ts";
export { TriageWorkflow } from "./triage/workflow.ts";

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
  log("bump-deps-started", { runId: id, repo: env.TARGET_REPO, trigger: "manual" });
  return Response.json({ id }, { status: 202 });
}

/** The issue number of a `{"issue": N}` request body, or null. */
async function requestedIssue(request: Request): Promise<number | null> {
  const body = (await request.json().catch(() => null)) as { issue?: unknown } | null;
  const issue = body?.issue;
  return typeof issue === "number" && Number.isSafeInteger(issue) && issue >= 1 ? issue : null;
}

/** `POST /triage` with `{"issue": N}`: triage an issue now, as a maintainer would. */
async function runTriage(request: Request, env: Env): Promise<Response> {
  const issue = await requestedIssue(request);
  if (issue === null) return new Response('Expected {"issue": <number>}', { status: 400 });
  const trigger: Trigger = { issue, kind: "manual", deliveryId: `manual-${Date.now()}` };
  const result = await (await triageAgent(env, issue)).enqueue(trigger);
  log("triage-requested", { trigger, ...result });
  return Response.json(result, { status: 202 });
}

/**
 * `POST /webhook`: GitHub events, from the relay workflow. Verifies the signature, routes the
 * delivery to implement (standalone feature requests and their PR closures), plan (direction
 * issues), triage (other issue events) or review (other PR events), and hands the trigger to that issue's or pull request's agent, which
 * starts or queues the run. Never runs work inline.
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

  const implement = routeImplement(event, payload, env.TRIAGE_REPO, deliveryId);
  if (implement) {
    if ("ignore" in implement) {
      log("webhook-ignored", { event, deliveryId, agent: "implement", reason: implement.ignore });
      return Response.json({ disposition: "ignored", reason: implement.ignore }, { status: 202 });
    }
    const { trigger } = implement;
    const result = await (await implementAgent(env, trigger.issue)).enqueue(trigger);
    log("webhook-routed", { event, deliveryId, agent: "implement", trigger, ...result });
    return Response.json(result, { status: 202 });
  }

  // Issue events go to the plan agent when they add a plan label, and to triage otherwise.
  const plan = isPullRequestEvent(event, payload)
    ? null
    : routePlan(event, payload, env.PLAN_REPO, deliveryId);
  const agent =
    plan && "trigger" in plan ? "plan" : isPullRequestEvent(event, payload) ? "review" : "triage";
  const routed =
    agent === "plan"
      ? plan!
      : agent === "review"
        ? routeReview(event, payload, env.REVIEW_REPO, deliveryId)
        : routeTriage(event, payload, env.TRIAGE_REPO, deliveryId);
  if ("ignore" in routed) {
    log("webhook-ignored", {
      event,
      action: payload.action,
      deliveryId,
      agent,
      reason: routed.ignore,
    });
    return Response.json({ disposition: "ignored", reason: routed.ignore }, { status: 202 });
  }
  const trigger = routed.trigger;
  const result =
    "pr" in trigger
      ? await (await reviewAgent(env, trigger.pr)).enqueue(trigger)
      : agent === "plan"
        ? await (await planAgent(env, trigger.issue)).enqueue(trigger as PlanTrigger)
        : await (await triageAgent(env, trigger.issue)).enqueue(trigger as Trigger);
  log("webhook-routed", { event, action: payload.action, agent, trigger, ...result });
  return Response.json(result, { status: 202 });
}

export default {
  /**
   * - `POST /webhook`: issue and pull request events from the Factory relay (signed with
   *   FACTORY_WEBHOOK_SECRET).
   * - `POST /run`, `POST /triage`: manual runs, with
   *   `Authorization: Bearer <FACTORY_RUN_TOKEN>`.
   *
   * Nothing else is served.
   */
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!["/run", "/triage", "/webhook"].includes(pathname)) {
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
    log("bump-deps-started", { runId: id, repo: env.TARGET_REPO, trigger: "cron" });
  },
} satisfies ExportedHandler<Env>;
