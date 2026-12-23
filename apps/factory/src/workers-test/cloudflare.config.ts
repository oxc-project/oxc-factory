import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const WORKER = "factory";

const RETENTION = { successRetention: "30 days", errorRetention: "30 days" } as const;

/**
 * The Worker the Workers-runtime tests in this directory load in workerd: the production Worker
 * (`cloudflare.config.ts`) under the same name, with the same export, binding and trigger names,
 * but four differences.
 *
 * - The six sandbox agent Durable Objects are declared without containers: the plugin runs a
 *   container-backed Durable Object only with a local Docker engine, and these tests run without
 *   Docker (in the factory's own sandbox and in CI). `./worker.ts` exports the agent classes with
 *   their container accessor overridden, so nothing here can start a sandbox.
 * - The six secrets are fake text bindings, so no Cloudflare account and no secret is needed.
 * - Observability is left out: the tests call the entrypoint themselves. The two cron triggers
 *   are production's, so the config names both crons as the deployed Worker does.
 * - The Analytics SQL binding is left out: it reads a real account's logs over a remote proxy, so
 *   a test that needs a query fakes it, as the fake sandbox stands in for the containers.
 */
export default defineConfig({
  worker: {
    name: WORKER,
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    // The two crons, as in production: the sweep hourly, and the weekly dependency upgrade on
    // Mondays at 02:00 UTC.
    triggers: [
      triggers.scheduled({ schedule: "0 2 * * 1" }),
      triggers.scheduled({ schedule: "0 * * * *" }),
    ],
    exports: {
      TriageAgent: exports.durableObject({ storage: "sqlite" }),
      ReviewAgent: exports.durableObject({ storage: "sqlite" }),
      CaptainAgent: exports.durableObject({ storage: "sqlite" }),
      PlanAgent: exports.durableObject({ storage: "sqlite" }),
      BuildAgent: exports.durableObject({ storage: "sqlite" }),
      RebaseAgent: exports.durableObject({ storage: "sqlite" }),
      RebaseQueueAgent: exports.durableObject({ storage: "sqlite" }),
      FilingAgent: exports.durableObject({ storage: "sqlite" }),
      SnapshotRegistry: exports.durableObject({ storage: "sqlite" }),
      RunnerCoordinator: exports.durableObject({ storage: "sqlite" }),
      // The Workflow names are what the Worker looks runs up by; they match the production ones.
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
      CaptainWorkflow: exports.workflow({
        name: "captain",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      PlanWorkflow: exports.workflow({
        name: "plan",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      BuildWorkflow: exports.workflow({
        name: "build",
        concurrency: { limit: 12 },
        defaultRetention: RETENTION,
      }),
      RebaseWorkflow: exports.workflow({
        name: "rebase",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      WeeklyWorkflow: exports.workflow({
        name: "weekly",
        concurrency: { limit: 2 },
        defaultRetention: RETENTION,
      }),
      SweepWorkflow: exports.workflow({
        name: "sweep",
        concurrency: { limit: 1 },
        defaultRetention: RETENTION,
      }),
    },
    env: {
      // Agent bindings are named after their class (TriageAgent → TRIAGE_AGENT), as in production.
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
      FILING_AGENT: bindings.durableObject({ worker: WORKER, exportName: "FilingAgent" }),
      SNAPSHOT_REGISTRY: bindings.durableObject({ worker: WORKER, exportName: "SnapshotRegistry" }),
      /** The build cache's bucket, as in production: the tests' own bucket, local to the run. */
      BUILD_CACHE: bindings.r2({ name: "factory-build-cache" }),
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
      /**
       * The deployed version's metadata, as in production: workerd runs this binding locally, so
       * the code that reads it runs here too. Nothing is deployed, so it names no tag, and a
       * reader must add no field for one.
       */
      VERSION_METADATA: bindings.versionMetadata(),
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
      SWEEP_WORKFLOW: bindings.workflow({
        name: "sweep",
        worker: WORKER,
        exportName: "SweepWorkflow",
      }),
      // The factory's own repository, as in production: every repository of its owner with the
      // App installed and a valid config is served (`src/served.ts`), the second repository the
      // tests route deliveries from, `oxc-project/oxc`, included.
      FACTORY_REPO: bindings.text("oxc-project/oxc-factory"),
      WEBSITE_URL: bindings.text("https://oxc-factory.void.app"),
      /**
       * The factory Worker's own URL, and the audience a sandbox relay's GitHub OIDC token must
       * name: the relay asks GitHub for a token with this audience, and the `/sandbox` route
       * checks the token's `aud` against this fixed binding, never against the request's origin.
       * A fixed test value here, as production holds the deployed Worker's URL.
       */
      FACTORY_URL: bindings.text("https://factory.test"),
      /**
       * The models each agent runs on, as JSON: `agents` keys each agent class's `snapshotName`
       * to its primary and fallback, `default` is the pair for an agent it names none for, and
       * `allow` is the models a repository's `.agents/models.json` may pick from. The ids are
       * the ones `src/model.ts` names (`GLM_5_3`, `DEEPSEEK_V4_1_FLASH`); the build agent
       * implements and fixes a task, every other agent plans, triages, reviews or rebases. Absent,
       * empty or invalid, the code defaults apply and `models-invalid` is logged. Tests seed a
       * repository's `.agents/models.json` against this allowlist.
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
       * The deployment's caps on what a repository's `.agents/environment.json` may ask for,
       * as in production (`src/environment.ts`): the largest instance, build limit and cache,
       * and the sandbox backends a repository may ask for.
       */
      FACTORY_MAX_INSTANCE: bindings.text("standard-4"),
      FACTORY_MAX_BUILD_MS: bindings.text(String(30 * 60 * 1000)),
      FACTORY_MAX_CACHE_BYTES: bindings.text(String(20 * 1024 ** 3)),
      /**
       * The sandbox backends a repository may ask for, as in production: both here, so the tests
       * cover the runner as well as the container.
       */
      FACTORY_SANDBOX_BACKENDS: bindings.text("container,runner"),
      /**
       * A former App's login, as in production: the fake GitHub's App is `oxc-factory`, so what
       * `oxc-captain[bot]` made counts as the factory's own, and any other bot's does not.
       */
      FACTORY_FORMER_APP_LOGINS: bindings.text("oxc-captain[bot]"),
      // The six secrets are fake: nothing in the tests signs a webhook or reaches GitHub for real.
      AI_GATEWAY_ACCOUNT_ID: bindings.text("test-ai-gateway-account-id"),
      AI_GATEWAY_API_TOKEN: bindings.text("test-ai-gateway-api-token"),
      FACTORY_APP_ID: bindings.text("test-factory-app-id"),
      FACTORY_APP_PRIVATE_KEY: bindings.text("test-factory-app-private-key"),
      FACTORY_WEBHOOK_SECRET: bindings.text("test-factory-webhook-secret"),
      FACTORY_RUN_TOKEN: bindings.text("test-factory-run-token"),
    },
  },
});
