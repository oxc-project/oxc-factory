import {
  captainAgent,
  matchRepository,
  planAgent,
  rebaseQueueAgent,
  repositories,
  reviewAgent,
  runnerCoordinator,
  triageAgent,
} from "./agents.ts";
import { route as routeCaptain } from "./captain/webhook.ts";
import { readRepositoryConfig } from "./environment.ts";
import { weeklyRunId } from "./filing/weekly.ts";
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
  isPullRequestEvent,
  route as routeReview,
  type Trigger as ReviewTrigger,
} from "./review/webhook.ts";
import { SANDBOX_PATH, sandboxRoute } from "./runner/route.ts";
import { cronJobs } from "./sweep/cron.ts";
import { startSweep } from "./sweep/start.ts";
import {
  readsRerunRules,
  route as routeTriage,
  type RerunRules,
  type Trigger,
} from "./triage/webhook.ts";
import { isValidDeliveryId, verifySignature, type WebhookPayload } from "./webhook.ts";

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

/** One repository's weekly run: the `weekly` Workflow instance the entry created or joined. */
interface WeeklyStart {
  repo: string;
  id: string;
}

/**
 * Starts the weekly dependency upgrade (#208) in each repository `PLAN_REPO` lists: one `weekly`
 * Workflow instance per repository (`WeeklyWorkflow`), whose steps read the repository's config,
 * file or find the week's issue and enqueue the `bump` trigger on its plan agent. The entry only
 * creates the instance: it holds no credential and calls GitHub never. The instance's id is built
 * from the repository and `deliveryId` (`weeklyRunId()`), so a re-delivered cron joins the run it
 * started. A repository whose start fails is logged and left to the next run; the others start.
 */
async function startWeeklyUpgrades(
  env: Env,
  week: string,
  deliveryId: string,
): Promise<WeeklyStart[]> {
  const started: WeeklyStart[] = [];
  for (const repo of repositories(env.PLAN_REPO)) {
    const id = weeklyRunId(repo, deliveryId);
    const params: WeeklyParams = { repo, week, deliveryId };
    try {
      await env.WEEKLY_WORKFLOW.create({ id, params });
      log("weekly-started", { runId: id, repo, week });
      started.push({ repo, id });
    } catch (error) {
      // A re-delivered cron: the instance already exists, and the run it started goes on.
      if (error instanceof Error && /already exists/i.test(error.message)) {
        log("weekly-joined", { runId: id, repo, week });
        started.push({ repo, id });
        continue;
      }
      log("weekly-start-failed", { runId: id, repo, week, ...describeError(error) }, "error");
    }
  }
  return started;
}

/**
 * `POST /run`: the weekly dependency upgrade now, instead of waiting for the Monday cron. It is
 * the cron's flow, in each repository `PLAN_REPO` lists, with a manual delivery id, so a manual
 * run never collides with the cron's run; a plan run whose week's board is already there joins
 * it. It answers the first `weekly` run's id, and every run it started.
 */
async function runWeeklyUpgrade(env: Env): Promise<Response> {
  const now = new Date();
  const week = now.toISOString().slice(0, 10);
  const started = await startWeeklyUpgrades(env, week, `manual-${now.getTime()}`);
  log("bump-week-started", { week, trigger: "manual", runs: started.length });
  return Response.json({ id: started[0]?.id ?? null, runs: started }, { status: 202 });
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
 * `POST /triage` with `{"issue": N, "repo": "owner/repo"}`: triage an issue now, as a maintainer
 * would. `repo` names which of the repositories `TRIAGE_REPO` lists, and a request that names
 * none means the one repository when the binding lists only one, as a deployment of one
 * repository had it.
 */
async function runTriage(request: Request, env: Env): Promise<Response> {
  const requested = await requestedRun(request);
  if (requested === null) return new Response('Expected {"issue": <number>}', { status: 400 });
  const listed = repositories(env.TRIAGE_REPO);
  const repository =
    requested.repo === undefined
      ? listed.length === 1
        ? (listed[0] ?? null)
        : null
      : typeof requested.repo === "string"
        ? matchRepository(env.TRIAGE_REPO, requested.repo)
        : null;
  if (repository === null) {
    return new Response('Expected {"repo": "owner/repo"} that TRIAGE_REPO lists', { status: 400 });
  }
  const trigger: Trigger = {
    issue: requested.issue,
    kind: "manual",
    deliveryId: `manual-${Date.now()}`,
  };
  const result = await (await triageAgent(env, repository, requested.issue)).enqueue(trigger);
  log("triage-requested", { repo: repository, trigger, ...result });
  return Response.json(result, { status: 202 });
}

/**
 * The re-run rules (`triage.rerun`) of the repository a triage delivery names, read live from its
 * config at the default branch's head (`readRepositoryConfig()`), never from the delivery: only for
 * a person's new comment on an open issue of a repository `TRIAGE_REPO` lists, the one delivery
 * they decide, on a contents:read token for that repository alone, revoked after the read. A
 * failed read fails the delivery; it never reads as some other rules.
 */
async function triageRerun(
  env: Env,
  repository: string | null,
  event: string,
  payload: WebhookPayload,
  deliveryId: string,
): Promise<RerunRules | undefined> {
  if (repository === null || !readsRerunRules(event, payload)) return undefined;
  // Only this handler holds the token, for this one read, and revokes it after: contents:read on
  // this repository alone, which reads its config and default branch and nothing else.
  const token = await createScopedToken(appCredentials(env), parseRepo(repository), {
    contents: "read",
  });
  try {
    const github = new Octokit({ auth: token.token });
    return (await readRepositoryConfig(github, repository, deliveryId)).triage.rerun;
  } finally {
    await token.revoke().catch((error: unknown) => {
      log("triage-rerun-token-revoke-failed", { deliveryId, ...describeError(error) }, "warn");
    });
  }
}

/**
 * Wakes every open approved board after a pull request merged into the plan repository's default
 * branch, whatever the delivery's primary route decided (`routeDefaultBranchMerged()`): most
 * merges wake no board otherwise, since the relay forwards no merge the App made. Best effort: its
 * errors are logged, and the delivery's response keeps the primary route's result and its 202.
 */
async function wakeBoards(
  env: Env,
  event: string,
  payload: WebhookPayload,
  planRepo: string | null,
  deliveryId: string,
): Promise<void> {
  if (planRepo === null) return;
  const route = routeDefaultBranchMerged(event, payload, planRepo);
  if ("ignore" in route) return;
  const merged: MergedPull = route.merged;
  try {
    const { github } = await connectApp(appCredentials(env), parseRepo(planRepo));
    const result = await fanOutMerged({
      github,
      repo: planRepo,
      merged,
      deliveryId,
      wake: async (trigger) =>
        (await planAgent(env, planRepo, trigger.issue)).enqueueIfIdle(trigger),
    });
    log("plan-fan-out", { repo: planRepo, pr: merged.number, deliveryId, ...result });
  } catch (error) {
    log(
      "plan-fan-out-failed",
      { repo: planRepo, pr: merged.number, ...describeError(error) },
      "error",
    );
  }
}

/**
 * `POST /webhook`: GitHub events, from the relay workflow. Verifies the signature, routes the
 * delivery to the rebase queue (the merge label a writer adds to a pull request of
 * `REBASE_REPO`, or a writer's `/merge` comment on one), to plan (`plan: run`, `plan: approved` and `plan: stop` added to an issue,
 * answers and close-outs in a plan's status comment, and a build branch's pull request
 * closing), to triage (other issue events) or to review (other pull request events, a writer's
 * `/review` and `/fix` comments included; review hands a `/fix` to the issue's plan agent, which
 * decides whether a fix round starts), and hands the trigger to the queue, issue's or pull
 * request's agent, which starts or queues the run.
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
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return new Response("Set the webhook content type to application/json", { status: 415 });
  }
  let payload: WebhookPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as WebhookPayload;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  // One deployment serves several repositories: each list binding names the ones its agent
  // serves, and the run it starts works on the delivery's own. A delivery from a repository a
  // route's binding does not list is ignored, as a single binding always ignored another's.
  const repository = payload.repository?.full_name;
  const captainRepo = matchRepository(env.CAPTAIN_REPO, repository);

  // The captain's mention is the captain's alone, so its route comes first: a request on a
  // `plan:` issue is never read as an answer, and one on a pull request is never a review. The
  // handler only enqueues: the run re-reads the comment, checks its author live and replies.
  const captain = routeCaptain(event, payload, captainRepo ?? "", deliveryId);
  if ("trigger" in captain) {
    const trigger = captain.trigger;
    const result = await (await captainAgent(env, captainRepo!, trigger.issue)).enqueue(trigger);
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
  // request of REBASE_REPO or comments `/merge` on one, and to the plan agent when it closes a build branch's pull request.
  // Issue events go to the plan agent when they add a plan label, and to triage otherwise; other
  // pull request events go to review, as a `/review` comment and a `/fix` one do: a `/fix` asks
  // for a fix round, which review's short run hands to the issue's plan agent to decide.
  const planRepo = matchRepository(env.PLAN_REPO, repository);
  const reviewRepo = matchRepository(env.REVIEW_REPO, repository);
  const triageRepo = matchRepository(env.TRIAGE_REPO, repository);
  const rebaseRepo = matchRepository(env.REBASE_REPO, repository);
  const prEvent = isPullRequestEvent(event, payload);
  const rebase = prEvent ? routeRebase(event, payload, rebaseRepo ?? "", deliveryId) : null;
  const plan =
    rebase && "trigger" in rebase
      ? null
      : prEvent
        ? routeBuildClosed(event, payload, planRepo ?? "", deliveryId)
        : routePlan(event, payload, planRepo ?? "", deliveryId);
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
  const routed =
    agent === "rebase"
      ? rebase!
      : agent === "plan"
        ? plan!
        : agent === "review"
          ? routeReview(event, payload, reviewRepo ?? "", deliveryId)
          : routeTriage(
              event,
              payload,
              triageRepo ?? "",
              deliveryId,
              await triageRerun(env, triageRepo, event, payload, deliveryId),
            );
  if ("ignore" in routed) {
    log("webhook-ignored", {
      event,
      action: payload.action,
      deliveryId,
      agent,
      reason: routed.ignore,
    });
    // A merge into the plan repository's default branch wakes the boards even when the primary
    // route ignores it, as review's route ignores a closed pull request.
    await wakeBoards(env, event, payload, planRepo, deliveryId);
    return Response.json({ disposition: "ignored", reason: routed.ignore }, { status: 202 });
  }
  const trigger = routed.trigger;
  // A route answers with a trigger only when the delivery's repository is one its binding lists,
  // so each of these names the repository that route matched.
  const result =
    agent === "rebase"
      ? await rebaseQueueAgent(env, rebaseRepo!).add(trigger as RebaseTrigger)
      : agent === "review"
        ? await (
            await reviewAgent(env, reviewRepo!, (trigger as ReviewTrigger).pr)
          ).enqueue(trigger as ReviewTrigger)
        : agent === "plan"
          ? await (
              await planAgent(env, planRepo!, (trigger as PlanTrigger).issue)
            ).enqueue(trigger as PlanTrigger)
          : await (
              await triageAgent(env, triageRepo!, (trigger as Trigger).issue)
            ).enqueue(trigger as Trigger);
  log("webhook-routed", { event, action: payload.action, agent, trigger, ...result });
  // After the primary enqueue, so the board whose own pull request merged is not started beside
  // its own advance.
  await wakeBoards(env, event, payload, planRepo, deliveryId);
  return Response.json(result, { status: 202 });
}

export default {
  /**
   * - `POST /webhook`: issue and pull request events from the Factory relay (signed with
   *   FACTORY_WEBHOOK_SECRET).
   * - `POST /run`, `POST /triage`: manual runs, with
   *   `Authorization: Bearer <FACTORY_RUN_TOKEN>`. `/run` starts the weekly dependency upgrade
   *   now, as the cron does, in each repository `PLAN_REPO` lists: it files the week's issue and
   *   starts its board. `/triage` takes `{"issue": N, "repo": "owner/repo"}`;
   *   `repo` may be left out only when `TRIAGE_REPO` lists one repository, and then the run is
   *   on that one.
   * - `GET /sandbox`: the relay's WebSocket upgrade, carrying the run's GitHub OIDC token in
   *   `x-factory-oidc`. The route verifies it and forwards the upgrade to the repository's
   *   coordinator, which claims the run (`src/runner/route.ts`).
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
    // One `weekly` run per repository `PLAN_REPO` lists, which files the week's issue and starts
    // it as a board the factory approves itself (#208). A repository whose start fails is logged
    // and left to the next cron; the others still run.
    const started = await startWeeklyUpgrades(env, week, week);
    log("bump-week-started", { week, trigger: "cron", runs: started.length });
  },
} satisfies ExportedHandler<Env>;
