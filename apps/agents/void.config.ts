import { defineConfig } from "void/config";

/**
 * The factory's agents as a native Void app, deployed to its own Void project
 * `oxc-factory-agents` (https://oxc-factory-agents.void.app). A framework app cannot hold Durable
 * Objects or Workflows on a Void platform, so the agents do not share the website's project.
 *
 * The code is `apps/factory`'s, unchanged: `durable-objects/`, `workflows/`, `routes/` and
 * `crons/` only register it (`src/factory.ts`). This file is the deployment's config, ported
 * from `apps/factory/cloudflare.config.ts` (which the Workers-runtime tests still use): no
 * Cloudflare account, so no containers (the platform's sandbox, `useVoidSandboxes()`), no AI
 * Gateway credentials (the `AI` binding), no rate limiter and no Workers Logs.
 */

/** How long a finished run's instance is kept. */
const RETENTION = { success_retention: "30 days", error_retention: "30 days" } as const;

/** One Workflow's settings; the binding and class are the ones Void names `workflows/<name>.ts`. */
function workflow(name: string, className: string, concurrency: number) {
  return {
    binding: `WORKFLOW_${name.toUpperCase()}`,
    class_name: className,
    name,
    concurrency: { limit: concurrency },
    default_retention: RETENTION,
  };
}

export default defineConfig({
  worker: {
    compatibility_date: "2026-11-23",
    compatibility_flags: ["nodejs_compat"],
  },
  // One sandbox image for every agent: the platform's `cloudflare/debian-trixie` with Node 24, the
  // image the factory's bootstrap expects. Its size is the largest a repository could ask for.
  sandbox: { instanceType: "standard-4" },
  cloudflare: {
    ai: { binding: "AI" },
    // Concurrency as on the Cloudflare deployment: see `apps/factory/cloudflare.config.ts`.
    workflows: [
      workflow("triage", "TriageWorkflow", 4),
      workflow("review", "ReviewWorkflow", 2),
      workflow("captain", "CaptainWorkflow", 2),
      workflow("plan", "PlanWorkflow", 2),
      workflow("build", "BuildWorkflow", 12),
      workflow("rebase", "RebaseWorkflow", 2),
      workflow("weekly", "WeeklyWorkflow", 2),
      workflow("sweep", "SweepWorkflow", 1),
      workflow("spike", "SpikeWorkflow", 2),
    ],
    // What each is: README.md's Configuration section and `apps/factory/cloudflare.config.ts`.
    vars: {
      FACTORY_REPO: "oxc-project/oxc-factory",
      WEBSITE_URL: "https://oxc-factory.void.app",
      FACTORY_URL: "https://oxc-factory-agents.void.app",
      FACTORY_MODELS: JSON.stringify({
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
      FACTORY_MAX_INSTANCE: "standard-4",
      FACTORY_MAX_BUILD_MS: String(30 * 60 * 1000),
      FACTORY_MAX_FILED_PER_DAY: "5",
      FACTORY_MAX_CACHE_BYTES: String(20 * 1024 ** 3),
      // The platform's sandbox stands in for the container; the runner backend needs a rate
      // limiter the platform does not bind, so it stays off.
      FACTORY_SANDBOX_BACKENDS: "container",
      // Whether `crons/` start the weekly upgrade and the hourly sweep. Off until this deployment
      // replaces the Cloudflare one, so the two never sweep the same repositories; cutover turns
      // it on in the same pull request that points the App's webhook here.
      FACTORY_CRONS: "off",
    },
  },
});
