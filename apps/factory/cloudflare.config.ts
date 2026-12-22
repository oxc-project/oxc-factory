import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const WORKER = "factory";

/**
 * Linux sandboxes for the agents, one container application per agent class. Each Durable
 * Object picks the image when it starts its container (the Cloudflare-managed
 * `cloudflare/debian-trixie`), so nothing is built here and Docker is not needed to deploy.
 */
const triageSandbox = defineContainer({
  name: "factory-triage-sandbox",
  schedulingPolicy: "durable-object",
});
const reviewSandbox = defineContainer({
  name: "factory-review-sandbox",
  schedulingPolicy: "durable-object",
});
/**
 * One container per issue or pull request the captain answers on. A captain turn starts with GitHub
 * reads only and asks for a sandbox when it needs code, so most turns never start one.
 */
const captainSandbox = defineContainer({
  name: "factory-captain-sandbox",
  schedulingPolicy: "durable-object",
});
const planSandbox = defineContainer({
  name: "factory-plan-sandbox",
  schedulingPolicy: "durable-object",
});
/**
 * One container per planned task's build agent. A Durable Object-managed container takes no
 * `maxInstances`, so the `build` Workflow's concurrency limit bounds them: each run holds at most
 * one sandbox.
 */
const buildSandbox = defineContainer({
  name: "factory-build-sandbox",
  schedulingPolicy: "durable-object",
});
/** One container per pull request's rebase agent; the `rebase` Workflow's concurrency bounds them. */
const rebaseSandbox = defineContainer({
  name: "factory-rebase-sandbox",
  schedulingPolicy: "durable-object",
});

const RETENTION = { successRetention: "30 days", errorRetention: "30 days" } as const;

export default defineConfig({
  worker: {
    name: WORKER,
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    // The weekly dependency upgrade (`WeeklyWorkflow`): Mondays at 02:00 UTC. The sweep: every
    // hour, all day UTC (a Worker cron has no working hours), so a red default branch holds new
    // builds for at most two sweeps. `scheduled()` dispatches on the cron (`src/sweep/cron.ts`);
    // manual runs and the GitHub webhook: see src/index.ts.
    triggers: [
      triggers.scheduled({ schedule: "0 2 * * 1" }),
      triggers.scheduled({ schedule: "0 * * * *" }),
    ],
    // Persist Worker logs so runs can be inspected after the fact (dashboard or `cf logs`).
    observability: { enabled: true },
    exports: {
      /**
       * The old bump-deps agent, gone with its Workflow (#208): the weekly upgrade is a board task
       * now. A class the deployed Worker had cannot just disappear from its exports; this deletes
       * its namespace and every object's storage on deploy. Keep the entry: a later deploy without
       * it would ask for the class again.
       */
      BumpAgent: exports.durableObject({ state: "deleted" }),
      TriageAgent: exports.durableObject({ storage: "sqlite", container: triageSandbox }),
      ReviewAgent: exports.durableObject({ storage: "sqlite", container: reviewSandbox }),
      CaptainAgent: exports.durableObject({ storage: "sqlite", container: captainSandbox }),
      PlanAgent: exports.durableObject({ storage: "sqlite", container: planSandbox }),
      BuildAgent: exports.durableObject({ storage: "sqlite", container: buildSandbox }),
      RebaseAgent: exports.durableObject({ storage: "sqlite", container: rebaseSandbox }),
      // A plain Durable Object (no container): it holds the repository's queue, not a sandbox.
      RebaseQueueAgent: exports.durableObject({ storage: "sqlite" }),
      // A plain Durable Object (no container): the repository's filing records, not a sandbox.
      FilingAgent: exports.durableObject({ storage: "sqlite" }),
      SnapshotRegistry: exports.durableObject({ storage: "sqlite" }),
      // A plain Durable Object (no container): the repository's runner slots and pending runs.
      RunnerCoordinator: exports.durableObject({ storage: "sqlite" }),
      // The Workflow names are what the website and `scripts/logs.ts` look runs up by.
      // Each run holds a sandbox; at most this many run at once, the rest wait their turn. Two
      // repositories get two runs each.
      TriageWorkflow: exports.workflow({
        name: "triage",
        concurrency: { limit: 4 },
        defaultRetention: RETENTION,
      }),
      ReviewWorkflow: exports.workflow({
        name: "review",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      // One run per maintainer's request; most runs answer from GitHub reads alone.
      CaptainWorkflow: exports.workflow({
        name: "captain",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      // Like triage, so an approval (no sandbox) waits behind at most one other issue's plan run.
      PlanWorkflow: exports.workflow({
        name: "plan",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      // One run per planned task's build attempt or fix round, each with its own sandbox. The
      // scheduler starts at most 3 per board (MAX_RUNNING_TASKS); this caps the boards together
      // at 6 sandboxes per repository, 12 for the two this deployment serves, and further runs
      // wait their turn.
      BuildWorkflow: exports.workflow({
        name: "build",
        concurrency: { limit: 12 },
        defaultRetention: RETENTION,
      }),
      // One run per rebase queue entry. The repository's queue runs one entry at a time; like
      // review's, this leaves room for a run of the queue's settling while another goes.
      RebaseWorkflow: exports.workflow({
        name: "rebase",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      // The weekly dependency upgrade's start (#208): one run per repository and delivery,
      // which files the week's issue and enqueues its plan run. No sandbox, a few GitHub calls.
      WeeklyWorkflow: exports.workflow({
        name: "weekly",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      // One run per cron tick, and one at a time: a sweep reads the default branch and the filing
      // records, and two overlapping sweeps would count one green read twice.
      SweepWorkflow: exports.workflow({
        name: "sweep",
        concurrency: { limit: 1 },
        defaultRetention: RETENTION,
      }),
    },
    env: {
      // Agent bindings are named after their class (TriageAgent → TRIAGE_AGENT): the Agents SDK
      // finds a workflow's agent by that name.
      TRIAGE_AGENT: bindings.durableObject({ worker: WORKER, exportName: "TriageAgent" }),
      REVIEW_AGENT: bindings.durableObject({ worker: WORKER, exportName: "ReviewAgent" }),
      CAPTAIN_AGENT: bindings.durableObject({ worker: WORKER, exportName: "CaptainAgent" }),
      PLAN_AGENT: bindings.durableObject({ worker: WORKER, exportName: "PlanAgent" }),
      BUILD_AGENT: bindings.durableObject({ worker: WORKER, exportName: "BuildAgent" }),
      REBASE_AGENT: bindings.durableObject({ worker: WORKER, exportName: "RebaseAgent" }),
      REBASE_QUEUE_AGENT: bindings.durableObject({
        worker: WORKER,
        exportName: "RebaseQueueAgent",
      }),
      /** The repository's filing records (`src/filing/agent.ts`): one object per repository. */
      FILING_AGENT: bindings.durableObject({ worker: WORKER, exportName: "FilingAgent" }),
      SNAPSHOT_REGISTRY: bindings.durableObject({ worker: WORKER, exportName: "SnapshotRegistry" }),
      // No `BUILD_CACHE` R2 bucket: the factory provisions nothing outside Void, so the build
      // cache (`src/build-cache.ts`) stays off and a repository's `build_cache` is not used.
      RUNNER_COORDINATOR: bindings.durableObject({
        worker: WORKER,
        exportName: "RunnerCoordinator",
      }),
      /**
       * The `/sandbox` route's global limit, keyed by the connecting IP and never by the token,
       * so a request with a junk token spends its share too. It is deliberately generous:
       * GitHub-hosted runners share IP ranges across every customer, so several of this
       * deployment's relays can arrive from one range within a minute, and a throttled relay is a
       * lost sandbox. 300 upgrades a minute per IP leaves room for that and still bounds a flood.
       */
      SANDBOX_RATE_LIMIT: bindings.rateLimit({
        namespace: "1001",
        simple: { limit: 300, period: 60 },
      }),
      TRIAGE_WORKFLOW: bindings.workflow({
        name: "triage",
        worker: WORKER,
        exportName: "TriageWorkflow",
      }),
      REVIEW_WORKFLOW: bindings.workflow({
        name: "review",
        worker: WORKER,
        exportName: "ReviewWorkflow",
      }),
      CAPTAIN_WORKFLOW: bindings.workflow({
        name: "captain",
        worker: WORKER,
        exportName: "CaptainWorkflow",
      }),
      PLAN_WORKFLOW: bindings.workflow({
        name: "plan",
        worker: WORKER,
        exportName: "PlanWorkflow",
      }),
      BUILD_WORKFLOW: bindings.workflow({
        name: "build",
        worker: WORKER,
        exportName: "BuildWorkflow",
      }),
      REBASE_WORKFLOW: bindings.workflow({
        name: "rebase",
        worker: WORKER,
        exportName: "RebaseWorkflow",
      }),
      WEEKLY_WORKFLOW: bindings.workflow({
        name: "weekly",
        worker: WORKER,
        exportName: "WeeklyWorkflow",
      }),
      /** The hourly sweep, one run per cron tick (`src/sweep/workflow.ts`). */
      SWEEP_WORKFLOW: bindings.workflow({
        name: "sweep",
        worker: WORKER,
        exportName: "SweepWorkflow",
      }),
      /**
       * The repositories the old bump-deps agent served, as a list separated by commas; the cron
       * and `POST /run` no longer read it (the weekly upgrade runs in each `PLAN_REPO` repository,
       * #208). The first one is the factory's own, which holds the captain's allowlist
       * (`.agents/captain.json`).
       */
      TARGET_REPO: bindings.text("oxc-project/oxc-factory"),
      /**
       * The repositories whose issues triage handles, as a list separated by commas; deliveries
       * from other repositories are ignored. `POST /triage` may name one of them, and may leave
       * it out only while the list names one repository.
       */
      TRIAGE_REPO: bindings.text("oxc-project/oxc-factory,oxc-project/oxc"),
      /**
       * The repositories whose pull requests review reviews and merges, as a list separated by
       * commas; deliveries from other repositories are ignored.
       */
      REVIEW_REPO: bindings.text("oxc-project/oxc-factory,oxc-project/oxc"),
      /**
       * The repositories whose pull requests the rebase queue rebases onto their default branch
       * and hands to review, as a list separated by commas; webhooks from other repositories are
       * ignored, and each repository has its own queue.
       */
      REBASE_REPO: bindings.text("oxc-project/oxc-factory"),
      /**
       * The repositories whose issues and pull requests the captain answers on, as a list
       * separated by commas; webhooks from other repositories are ignored. The allowlist of the
       * other public repositories it may read is always the factory's own, the first
       * `TARGET_REPO` lists, never one of these.
       */
      CAPTAIN_REPO: bindings.text("oxc-project/oxc-factory"),
      /**
       * The repositories whose direction issues the plan agent plans (labels `plan: run`,
       * `plan: approved`) and whose approved boards the build agent builds, as a list separated
       * by commas; deliveries from other repositories are ignored. The cron and `POST /run` start
       * the weekly dependency upgrade in each one (`WeeklyWorkflow`).
       */
      PLAN_REPO: bindings.text("oxc-project/oxc-factory,oxc-project/oxc"),
      /**
       * The website's URL, for links from the plan's status comment and the build's progress
       * comments to its board and run pages; empty for none. A plain `https` URL of at most 200
       * characters, or no link is shown.
       */
      WEBSITE_URL: bindings.text("https://oxc-factory.void.app"),
      /**
       * The factory Worker's own URL, and the audience a sandbox relay's GitHub OIDC token must
       * name: the relay asks GitHub for a token with this audience, and the `/sandbox` route
       * checks the token's `aud` against this fixed binding, never against the request's origin.
       * It is the deployed Worker's URL, `https://factory.<subdomain>.workers.dev`.
       */
      FACTORY_URL: bindings.text("https://factory.bchen-individual-account.workers.dev"),
      /**
       * The models each agent runs on, as JSON: `agents` keys each agent class's `snapshotName`
       * to its primary and fallback, `default` is the pair for an agent it names none for, and
       * `allow` is the models a repository's `.agents/models.json` may pick from. The ids are
       * the ones `src/model.ts` names (`GLM_5_3`, `DEEPSEEK_V4_1_FLASH`); the build agent
       * implements and fixes a task, every other agent plans, triages, reviews, answers or
       * rebases. Absent,
       * empty or invalid, the code defaults apply and `models-invalid` is logged.
       */
      FACTORY_MODELS: bindings.text(
        JSON.stringify({
          agents: {
            build: {
              primary: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
              fallback: "@cf/zai-org/glm-5.3",
            },
          },
          default: {
            primary: "@cf/zai-org/glm-5.3",
            fallback: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
          },
          allow: ["@cf/zai-org/glm-5.3", "@cf/deepseek-ai/deepseek-v4.1-flash-1017"],
        }),
      ),
      /**
       * The deployment's caps on what a repository's `.agents/environment.json` may ask for
       * (`src/environment.ts`), so one deployment can serve repositories with very different
       * needs. An ask above a cap runs at the cap; a binding that is absent or invalid falls back
       * to the code default.
       */
      /** The largest sandbox instance a repository may ask for: a Cloudflare instance type. */
      FACTORY_MAX_INSTANCE: bindings.text("standard-4"),
      /** The longest environment build, in ms: 30 minutes, under the prepare step's 50. */
      FACTORY_MAX_BUILD_MS: bindings.text(String(30 * 60 * 1000)),
      /**
       * The most issues the factory may file itself for one repository in a day: 5, besides the 2
       * it keeps for `main:red` and a stuck run. A repository's `self_filing_max_per_day` only
       * lowers it (`filedPerDay()` in `src/environment.ts`).
       */
      FACTORY_MAX_FILED_PER_DAY: bindings.text("5"),
      /** The largest build cache the deployment keeps for one repository, in bytes: 20 GiB. */
      FACTORY_MAX_CACHE_BYTES: bindings.text(String(20 * 1024 ** 3)),
      /**
       * The sandbox backends a repository's `.agents/environment.json` may ask for, comma
       * separated: `container` (today's Cloudflare container) or `runner` (the repository's own
       * GitHub-hosted runner). Absent, empty or invalid allows the container only, so turning the
       * runner on is this line's change. A backend the deployment does not allow fails the run with
       * a fixed reason (`sandboxRefusal()` in `src/environment.ts`).
       */
      FACTORY_SANDBOX_BACKENDS: bindings.text("container"),
      // Secrets carry the same name as the GitHub Actions secrets they come from; see the
      // Configuration section of README.md.
      /** Cloudflare account that owns the AI Gateway; not necessarily the one this Worker runs in. */
      AI_GATEWAY_ACCOUNT_ID: bindings.secret(),
      /**
       * API token for the gateway account, with Workers AI Read: it calls each agent's Workers AI
       * models (`src/model.ts`), paid by that account.
       */
      AI_GATEWAY_API_TOKEN: bindings.secret(),
      /**
       * The GitHub App installed on every repository TARGET_REPO, TRIAGE_REPO, REVIEW_REPO,
       * PLAN_REPO, REBASE_REPO and CAPTAIN_REPO list.
       */
      FACTORY_APP_ID: bindings.secret(),
      /** The App's key as PKCS#8 PEM; the Deploy workflow converts GitHub's PKCS#1 `.pem`. */
      FACTORY_APP_PRIVATE_KEY: bindings.secret(),
      /** Verifies every delivery to `POST /webhook`, which the Factory relay workflow signs with it. */
      FACTORY_WEBHOOK_SECRET: bindings.secret(),
      /** Bearer token for `POST /run` and `POST /triage`, which start runs by hand. */
      FACTORY_RUN_TOKEN: bindings.secret(),
    },
  },
  containers: [
    triageSandbox,
    reviewSandbox,
    captainSandbox,
    planSandbox,
    buildSandbox,
    rebaseSandbox,
  ],
});
