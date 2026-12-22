import {
  type AgentName,
  agentEnabled,
  captainAgent,
  planAgent,
  rebaseQueueAgent,
  reviewAgent,
  runnerCoordinator,
  triageAgent,
} from "./agents.ts";
import { route as routeCaptain, sha256Hex } from "./captain/webhook.ts";
import type { RepositoryConfig } from "./environment.ts";
import { weeklyListRunId } from "./filing/weekly.ts";
import type { WeeklyParams } from "./filing/weekly-workflow.ts";
import { appCredentials, connectApp, createScopedToken, Octokit, parseRepo } from "./github.ts";
import { describeError, log } from "./log.ts";
import { fanOutMerged } from "./plan/merged.ts";
import {
  routeBuildClosed,
  routeDefaultBranchMerged,
  route as routePlan,
  type MergedPull,
  type PlanTrigger,
} from "./plan/webhook.ts";
import {
  isMergeCommand,
  route as routeRebase,
  type Trigger as RebaseTrigger,
} from "./rebase/webhook.ts";
import {
  DEFAULT_SCOPE,
  isPullRequestEvent,
  route as routeReview,
  type ScopeRules,
  type Trigger as ReviewTrigger,
} from "./review/webhook.ts";
import { SANDBOX_PATH, sandboxRoute } from "./runner/route.ts";
import {
  canonicalRepository,
  factoryRepository,
  type NotServedReason,
  ownedByFactory,
  readDeliveryServed,
  type Served,
} from "./served.ts";
import { cronJobs } from "./sweep/cron.ts";
import { startSweep } from "./sweep/start.ts";
import {
  DEFAULT_RERUN,
  readsRerunRules,
  route as routeTriage,
  type RerunRules,
  type Trigger,
} from "./triage/webhook.ts";
import {
  isRelayDelivery,
  isValidDeliveryId,
  RELAY_RETIRED,
  verifySignature,
  type WebhookPayload,
} from "./webhook.ts";

export { BuildAgent } from "./build/agent.ts";
export { BuildWorkflow } from "./build/workflow.ts";
export { CaptainAgent } from "./captain/agent.ts";
export { CaptainWorkflow } from "./captain/workflow.ts";
export { FilingAgent } from "./filing/agent.ts";
export { WeeklyWorkflow } from "./filing/weekly-workflow.ts";
export { PlanAgent } from "./plan/agent.ts";
export { PlanWorkflow } from "./plan/workflow.ts";
export { RebaseAgent } from "./rebase/agent.ts";
export { RebaseQueueAgent } from "./rebase/queue.ts";
export { RebaseWorkflow } from "./rebase/workflow.ts";
export { ReviewAgent } from "./review/agent.ts";
export { ReviewWorkflow } from "./review/workflow.ts";
export { RunnerCoordinator } from "./runner/coordinator.ts";
export { SnapshotRegistry } from "./snapshots.ts";
export { SweepWorkflow } from "./sweep/workflow.ts";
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

/**
 * Starts the weekly dependency upgrade (#208): one `weekly` Workflow instance, the list run
 * (`weeklyListRunId()`), whose steps list the repositories the factory serves with the upgrade on
 * and start one `weekly` run in each (`WeeklyWorkflow`), which reads the repository's config, files
 * or finds the week's issue and enqueues the `bump` trigger on its plan agent. The entry only
 * creates the instance: it holds no credential and calls GitHub never. The instance's id is built
 * from `deliveryId`, so a re-delivered cron joins the run it started. Answers the list run's id.
 */
async function startWeeklyUpgrades(env: Env, week: string, deliveryId: string): Promise<string> {
  const id = weeklyListRunId(deliveryId);
  const params: WeeklyParams = { week, deliveryId };
  try {
    await env.WEEKLY_WORKFLOW.create({ id, params });
    log("weekly-started", { runId: id, week });
  } catch (error) {
    // A re-delivered cron: the instance already exists, and the run it started goes on.
    if (!(error instanceof Error && /already exists/i.test(error.message))) throw error;
    log("weekly-joined", { runId: id, week });
  }
  return id;
}

/**
 * `POST /run`: the weekly dependency upgrade now, instead of waiting for the Monday cron. It is
 * the cron's flow, with a manual delivery id, so a manual run never collides with the cron's run;
 * a plan run whose week's board is already there joins it. It answers the list run's id, whose
 * steps start one run per served repository.
 */
async function runWeeklyUpgrade(env: Env): Promise<Response> {
  const now = new Date();
  const week = now.toISOString().slice(0, 10);
  try {
    const id = await startWeeklyUpgrades(env, week, `manual-${now.getTime()}`);
    log("bump-week-started", { week, trigger: "manual", runId: id });
    return Response.json({ id }, { status: 202 });
  } catch (error) {
    log("weekly-start-failed", { week, trigger: "manual", ...describeError(error) }, "error");
    return new Response("Could not start the weekly run", { status: 500 });
  }
}

/** The `{"issue": N, "repo": "owner/repo"}` request body, or null. `repo` may be left out. */
async function requestedRun(request: Request): Promise<{ issue: number; repo: unknown } | null> {
  const body = (await request.json().catch(() => null)) as {
    issue?: unknown;
    repo?: unknown;
  } | null;
  const issue = body?.issue;
  if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1) return null;
  return { issue, repo: body?.repo };
}

/**
 * The widest re-run rules a repository can set: any person's comment re-runs triage. A comment
 * triage's route ignores under these, it ignores under every repository's rules.
 */
const WIDEST_RERUN: RerunRules = { ...DEFAULT_RERUN, author_reply: true, any_comment: true };

/** The answer to a delivery or request whose repository the factory cannot read the config of now. */
function configUnavailable(): Response {
  return new Response("Could not read the repository's config; deliver it again", {
    status: 503,
  });
}

/** The reason a not-served answer gives, by `NotServedReason`. */
const NOT_SERVED: Record<NotServedReason, string> = {
  owner: "the factory serves only its own owner's repositories",
  private: "the factory serves only public repositories",
  "not-installed": "the App is not installed on the repository",
  "no-config": "the repository has no .agents/environment.json",
  "invalid-config": "the repository's .agents/environment.json is invalid",
};

/**
 * `POST /triage` with `{"issue": N, "repo": "owner/repo"}`: triage an issue now, as a maintainer
 * would. `repo` must be a repository the factory serves; a request that names none means the
 * factory's own (`FACTORY_REPO`). A repository it does not serve, or one that turns triage off,
 * starts nothing; one whose config cannot be read now answers 503.
 */
async function runTriage(request: Request, env: Env): Promise<Response> {
  const requested = await requestedRun(request);
  if (requested === null) return new Response('Expected {"issue": <number>}', { status: 400 });
  if (requested.repo !== undefined && typeof requested.repo !== "string") {
    return new Response('Expected {"repo": "owner/repo"}', { status: 400 });
  }
  let repository: string;
  try {
    repository = canonicalRepository(env, requested.repo ?? factoryRepository(env));
    parseRepo(repository);
  } catch {
    return new Response('Expected {"repo": "owner/repo"}', { status: 400 });
  }
  const trigger: Trigger = {
    issue: requested.issue,
    kind: "manual",
    deliveryId: `manual-${Date.now()}`,
  };
  let served: Served;
  try {
    served = await readDeliveryServed(env, repository, trigger.deliveryId);
  } catch (error) {
    log(
      "config-read-failed",
      { deliveryId: trigger.deliveryId, repo: repository, ...describeError(error) },
      "error",
    );
    return configUnavailable();
  }
  if (!served.served) {
    log("not-served", { repo: repository, trigger, agent: "triage", reason: served.reason });
    const reason = NOT_SERVED[served.reason];
    return new Response(`Expected {"repo": "owner/repo"} the factory serves: ${reason}`, {
      status: 400,
    });
  }
  // A repository may turn triage off: the request then starts nothing, and the log says so.
  if (!agentEnabled(served.config, "triage")) {
    log("agent-off", { repo: repository, trigger, agent: "triage" });
    return Response.json(
      { disposition: "ignored", reason: "the repository turns triage off" },
      { status: 202 },
    );
  }
  const result = await (await triageAgent(env, repository, requested.issue)).enqueue(trigger);
  log("triage-requested", { repo: repository, trigger, ...result });
  return Response.json(result, { status: 202 });
}

/**
 * Thrown when a delivery's repository config cannot be read now: the handler answers 503, so the
 * delivery fails where a person sees it, in the App's recent deliveries. Nothing retries it on
 * its own: a person redelivers it. It never reads as served or as not served.
 */
class ConfigUnavailable extends Error {
  constructor(cause: unknown) {
    super("The repository's config could not be read", { cause });
  }
}

/**
 * What the review route needs of the repository's config (`review.scope`): whether it reviews
 * every pull request or only the factory's own. A comment's payload names no head branch, so for a
 * repository that reviews only the factory's own, the pull request's head is read live, on a
 * pull_requests:read token for that repository alone, made and revoked here.
 */
async function reviewScopeRules(
  env: Env,
  repository: string,
  event: string,
  payload: WebhookPayload,
  deliveryId: string,
  config: RepositoryConfig,
): Promise<ScopeRules> {
  const scope = config.review.scope;
  if (scope === DEFAULT_SCOPE || event !== "issue_comment" || payload.issue === undefined) {
    return { scope };
  }
  const ref = parseRepo(repository);
  const token = await createScopedToken(appCredentials(env), ref, { pull_requests: "read" });
  try {
    const github = new Octokit({ auth: token.token });
    const { data } = await github.rest.pulls.get({ ...ref, pull_number: payload.issue.number });
    return { scope, head: data.head.ref };
  } finally {
    await token.revoke().catch((error: unknown) => {
      log("config-token-revoke-failed", { deliveryId, ...describeError(error) }, "warn");
    });
  }
}

/**
 * Wakes every open approved board after a pull request merged into the repository's default
 * branch, whatever the delivery's primary route decided (`routeDefaultBranchMerged()`): most
 * merges wake no board otherwise, since every route drops a merge the App made. Only where the
 * factory serves the repository with the plan agent on (`planOn()`, whose failed read throws
 * `ConfigUnavailable`). Best effort past that: the fan-out's errors are logged, and the delivery's
 * response keeps the primary route's result and its 202.
 */
async function wakeBoards(
  env: Env,
  event: string,
  payload: WebhookPayload,
  repository: string,
  deliveryId: string,
  planOn: () => Promise<boolean>,
): Promise<void> {
  const route = routeDefaultBranchMerged(event, payload, repository);
  if ("ignore" in route) return;
  if (!(await planOn())) return;
  const merged: MergedPull = route.merged;
  try {
    const { github } = await connectApp(appCredentials(env), parseRepo(repository));
    const result = await fanOutMerged({
      github,
      repo: repository,
      merged,
      deliveryId,
      wake: async (trigger) =>
        (await planAgent(env, repository, trigger.issue)).enqueueIfIdle(trigger),
    });
    log("plan-fan-out", { repo: repository, pr: merged.number, deliveryId, ...result });
  } catch (error) {
    log(
      "plan-fan-out-failed",
      { repo: repository, pr: merged.number, ...describeError(error) },
      "error",
    );
  }
}

/**
 * `POST /webhook`: GitHub events, from the App's webhook. Verifies the signature, ignores a copy
 * the retired Actions relay sent (`isRelayDelivery()`), routes the delivery to the rebase queue
 * (the merge label a writer adds to a pull request, or a writer's `/merge` comment on one), to plan
 * (`plan: run`, `plan: approved` and `plan: stop` added to an issue, answers and close-outs in a
 * plan's status comment, and a build branch's pull request closing), to triage (other issue events)
 * or to review (other pull request events, a writer's `/review` and `/fix` comments included;
 * review hands a `/fix` to the issue's plan agent, which decides whether a fix round starts), and
 * hands the trigger to the queue, issue's or pull request's agent, which starts or queues the run.
 *
 * Only a repository the factory serves starts anything (`src/served.ts`): one of another owner is
 * answered at once, and one with no valid `.agents/environment.json` once its config is read. The
 * repository's own config then decides which agents are on and what the review handles: a
 * delivery for a switched-off agent, or one a `factory` review scope leaves alone, starts nothing.
 * An event every route ignores whatever the config says reads no config. A config the handler
 * cannot read now answers 503, so the delivery fails where a person sees it and can redeliver
 * it; nothing retries it on its own.
 * Never runs work inline.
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
  // A copy from the retired Actions relay starts nothing beside the App's delivery of the same
  // event (`isRelayDelivery()`).
  if (isRelayDelivery(deliveryId)) {
    log("webhook-relay-ignored", { githubEvent: event, deliveryId });
    return Response.json({ disposition: "ignored", reason: RELAY_RETIRED }, { status: 202 });
  }
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return new Response("Set the webhook content type to application/json", { status: 415 });
  }
  let payload: WebhookPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as WebhookPayload;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const fullName = payload.repository?.full_name;
  if (fullName === undefined) {
    const reason = "repository (none)";
    log("webhook-ignored", { event, action: payload.action, deliveryId, reason });
    return Response.json({ disposition: "ignored", reason }, { status: 202 });
  }
  // A repository of another owner is never served, so it costs no GitHub read.
  if (!ownedByFactory(env, fullName)) {
    log("webhook-not-served", {
      // Not `event`, which would replace the log's own name.
      githubEvent: event,
      action: payload.action,
      deliveryId,
      repo: fullName,
      reason: "owner",
    });
    return Response.json({ disposition: "ignored", reason: NOT_SERVED.owner }, { status: 202 });
  }
  // A private repository is never served: its runs' reports and logs show on the public website.
  if (payload.repository?.private === true) {
    log("webhook-not-served", {
      githubEvent: event,
      action: payload.action,
      deliveryId,
      reason: "private",
    });
    return Response.json({ disposition: "ignored", reason: NOT_SERVED.private }, { status: 202 });
  }
  const repository = canonicalRepository(env, fullName);
  try {
    return await routeDelivery(env, event, payload, repository, deliveryId);
  } catch (error) {
    if (!(error instanceof ConfigUnavailable)) throw error;
    log(
      "webhook-config-unavailable",
      {
        githubEvent: event,
        action: payload.action,
        deliveryId,
        repo: repository,
        ...describeError(error.cause),
      },
      "error",
    );
    return configUnavailable();
  }
}

/**
 * Routes a signed delivery from `repository`, a repository of the factory's owner, to the agent it
 * is for, once the repository's config says the factory serves it and leaves that agent on. The
 * config is read at most once per delivery, by whichever decision needs it first: a route's agent
 * switch, the review's scope, triage's re-run rules or the merge's fan-out. A failed read throws
 * `ConfigUnavailable`.
 */
async function routeDelivery(
  env: Env,
  event: string,
  payload: WebhookPayload,
  repository: string,
  deliveryId: string,
): Promise<Response> {
  let read: Promise<Served> | undefined;
  const served = (): Promise<Served> =>
    (read ??= readDeliveryServed(env, repository, deliveryId).catch((error: unknown) => {
      throw new ConfigUnavailable(error);
    }));
  const planOn = async (): Promise<boolean> => {
    const config = await served();
    return config.served && agentEnabled(config.config, "plan");
  };
  const notServed = (agent: AgentName, reason: NotServedReason): Response => {
    log("webhook-not-served", {
      // Not `event`, which would replace the log's own name.
      githubEvent: event,
      action: payload.action,
      deliveryId,
      repo: repository,
      agent,
      reason,
    });
    return Response.json({ disposition: "ignored", reason: NOT_SERVED[reason] }, { status: 202 });
  };
  /**
   * The repository's config when the factory serves it with `agent` on; otherwise the answer that
   * says why not, logged. `name` is how the answer names the agent.
   */
  const gate = async (agent: AgentName, name: string): Promise<RepositoryConfig | Response> => {
    const config = await served();
    if (!config.served) return notServed(agent, config.reason);
    if (!agentEnabled(config.config, agent)) {
      log("agent-off", { action: payload.action, deliveryId, repo: repository, agent });
      return Response.json(
        { disposition: "ignored", reason: `the repository turns ${name} off` },
        { status: 202 },
      );
    }
    return config.config;
  };

  // The captain's mention is the captain's alone, so its route comes first: a request on a
  // `plan:` issue is never read as an answer, and one on a pull request is never a review. The
  // handler only enqueues: the run re-reads the comment, checks its author live and replies.
  // The delivered comment's hash, which the run compares with the comment it reads live: an edit
  // that keeps the mention changes it, so the request no longer stands. The trigger carries the
  // hash and never the text.
  const captain = routeCaptain(
    event,
    payload,
    repository,
    deliveryId,
    await sha256Hex(payload.comment?.body),
  );
  if ("trigger" in captain) {
    const trigger = captain.trigger;
    // A repository may turn the captain off: its delivery starts nothing, and the log says so.
    const gated = await gate("captain", "the captain");
    if (gated instanceof Response) return gated;
    const result = await (await captainAgent(env, repository, trigger.issue)).enqueue(trigger);
    log("webhook-routed", {
      event,
      action: payload.action,
      agent: "captain",
      trigger,
      ...result,
    });
    return Response.json(result, { status: 202 });
  }

  // A pull request event goes to the rebase queue when it adds the merge label to a pull
  // request or comments `/merge` on one, and to the plan agent when it closes a build branch's
  // pull request. Issue events go to the plan agent when they add a plan label, and to triage
  // otherwise; other pull request events go to review, as a `/review` comment and a `/fix` one do:
  // a `/fix` asks for a fix round, which review's short run hands to the issue's plan agent to
  // decide.
  const prEvent = isPullRequestEvent(event, payload);
  const rebase = prEvent ? routeRebase(event, payload, repository, deliveryId) : null;
  const plan =
    rebase && "trigger" in rebase
      ? null
      : prEvent
        ? routeBuildClosed(event, payload, repository, deliveryId)
        : routePlan(event, payload, repository, deliveryId);
  // A `/merge` comment the rebase route ignores is still the queue's to explain, not review's.
  const mergeCommand = event === "issue_comment" && isMergeCommand(payload.comment?.body);
  const agent =
    rebase && ("trigger" in rebase || mergeCommand)
      ? "rebase"
      : plan && "trigger" in plan
        ? "plan"
        : prEvent
          ? "review"
          : "triage";
  // The pure checks come first, so an event the route ignores whatever the repository's config
  // says (a label change, an edit, a bot's push, a fork's pull request) costs no GitHub read. A
  // review scope only narrows what review takes, and triage's widest re-run rules take any
  // person's comment, so what either route ignores under those rules it ignores under every
  // config, for the same reason.
  const unconditional =
    agent === "review"
      ? routeReview(event, payload, repository, deliveryId)
      : agent === "triage" && readsRerunRules(event, payload)
        ? routeTriage(event, payload, repository, deliveryId, WIDEST_RERUN)
        : null;
  const ignored = unconditional !== null && "ignore" in unconditional ? unconditional : null;
  // The review's scope and triage's re-run rules are the repository's to ask for, so the route
  // reads them before it decides: a repository the factory does not serve has none.
  let reviewRules: ScopeRules = { scope: DEFAULT_SCOPE };
  let rerun: RerunRules | undefined;
  if (
    ignored === null &&
    (agent === "review" || (agent === "triage" && readsRerunRules(event, payload)))
  ) {
    const config = await served();
    if (!config.served) {
      const answer = notServed(agent, config.reason);
      await wakeBoards(env, event, payload, repository, deliveryId, planOn);
      return answer;
    }
    if (agent === "review") {
      reviewRules = await reviewScopeRules(
        env,
        repository,
        event,
        payload,
        deliveryId,
        config.config,
      );
    } else {
      rerun = config.config.triage.rerun;
    }
  }
  const routed =
    ignored ??
    (agent === "rebase"
      ? rebase!
      : agent === "plan"
        ? plan!
        : agent === "review"
          ? routeReview(event, payload, repository, deliveryId, reviewRules)
          : routeTriage(event, payload, repository, deliveryId, rerun));
  if ("ignore" in routed) {
    log("webhook-ignored", {
      event,
      action: payload.action,
      deliveryId,
      agent,
      reason: routed.ignore,
    });
    // A merge into the repository's default branch wakes the boards even when the primary route
    // ignores it, as review's route ignores a closed pull request.
    await wakeBoards(env, event, payload, repository, deliveryId, planOn);
    return Response.json({ disposition: "ignored", reason: routed.ignore }, { status: 202 });
  }
  const trigger = routed.trigger;
  // A repository may turn the agent off: a delivery for a switched-off agent starts nothing, and
  // the log names the switch that did it. Read from the repository's config, never the delivery.
  const gated = await gate(agent, agent);
  if (gated instanceof Response) {
    await wakeBoards(env, event, payload, repository, deliveryId, planOn);
    return gated;
  }
  const result =
    agent === "rebase"
      ? await rebaseQueueAgent(env, repository).add(trigger as RebaseTrigger)
      : agent === "review"
        ? await (
            await reviewAgent(env, repository, (trigger as ReviewTrigger).pr)
          ).enqueue(trigger as ReviewTrigger)
        : agent === "plan"
          ? await (
              await planAgent(env, repository, (trigger as PlanTrigger).issue)
            ).enqueue(trigger as PlanTrigger)
          : await (
              await triageAgent(env, repository, (trigger as Trigger).issue)
            ).enqueue(trigger as Trigger);
  log("webhook-routed", { event, action: payload.action, agent, trigger, ...result });
  // After the primary enqueue, so the board whose own pull request merged is not started beside
  // its own advance.
  await wakeBoards(env, event, payload, repository, deliveryId, planOn);
  return Response.json(result, { status: 202 });
}

export default {
  /**
   * - `POST /webhook`: issue, comment and pull request events from the App's webhook (signed
   *   with FACTORY_WEBHOOK_SECRET).
   * - `POST /run`, `POST /triage`: manual runs, with
   *   `Authorization: Bearer <FACTORY_RUN_TOKEN>`. `/run` starts the weekly dependency upgrade
   *   now, as the cron does, in each repository the factory serves with it on: it files the
   *   week's issue and starts its board. `/triage` takes `{"issue": N, "repo": "owner/repo"}`,
   *   a repository the factory serves; left out, `repo` is the factory's own (`FACTORY_REPO`).
   * - `GET /sandbox`: the runner sandbox relay's WebSocket upgrade, carrying the run's GitHub
   *   OIDC token in `x-factory-oidc`. The route verifies it and forwards the upgrade to the
   *   repository's coordinator, which claims the run (`src/runner/route.ts`).
   *
   * Nothing else is served.
   */
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    // The sandbox route is its own entry: a WebSocket upgrade is a GET, and the token check is
    // this route's sign-in, so it comes before the method and bearer-token checks below.
    if (pathname === SANDBOX_PATH) {
      return sandboxRoute(request, {
        FACTORY_URL: env.FACTORY_URL,
        SANDBOX_RATE_LIMIT: env.SANDBOX_RATE_LIMIT,
        coordinator: (repositoryId) => runnerCoordinator(env, repositoryId),
      });
    }
    if (!["/run", "/triage", "/webhook"].includes(pathname)) {
      return new Response("Not found", { status: 404 });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    }
    if (pathname === "/webhook") return webhook(request, env);
    if (!(await authorized(request, env))) return new Response("Unauthorized", { status: 401 });
    return pathname === "/run" ? runWeeklyUpgrade(env) : runTriage(request, env);
  },

  /**
   * The cron triggers (`cloudflare.config.ts`): the sweep every hour (`0 * * * *`), and the weekly
   * dependency upgrade on Mondays at 02:00 UTC (`0 2 * * 1`). `cronJobs()` decides what a tick
   * starts, so an hourly tick never starts the week's upgrade, whose `weekly` run id names only
   * the day. A start that fails is logged and left to the next tick.
   */
  async scheduled(controller, env) {
    const jobs = cronJobs(controller.cron);
    if (jobs.length === 0) {
      log("cron-ignored", { cron: controller.cron }, "warn");
      return;
    }
    if (jobs.includes("sweep")) {
      try {
        const id = await startSweep(env, controller.scheduledTime);
        log("sweep-started", { runId: id, cron: controller.cron });
      } catch (error) {
        log("sweep-start-failed", { ...describeError(error) }, "error");
      }
    }
    if (!jobs.includes("weekly")) return;
    // The week's date, and the delivery id too, so a cron delivered twice starts one run.
    const week = new Date(controller.scheduledTime).toISOString().slice(0, 10);
    // The list run, which starts one `weekly` run per repository the factory serves with the
    // upgrade on; each files the week's issue and starts it as a board the factory approves
    // itself (#208). A start that fails is logged and left to the next cron.
    try {
      const id = await startWeeklyUpgrades(env, week, week);
      log("bump-week-started", { week, trigger: "cron", runId: id });
    } catch (error) {
      log("weekly-start-failed", { week, trigger: "cron", ...describeError(error) }, "error");
    }
  },
} satisfies ExportedHandler<Env>;
