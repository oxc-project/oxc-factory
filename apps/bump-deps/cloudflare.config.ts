import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const WORKER = "bump-deps";

/**
 * Linux sandbox for the agent. The Durable Object picks the image when it starts the
 * container (the Cloudflare-managed `cloudflare/debian-trixie`), so nothing is built here
 * and Docker is not needed to deploy.
 */
const sandbox = defineContainer({
  name: "bump-deps-sandbox",
  schedulingPolicy: "durable-object",
});

export default defineConfig({
  worker: {
    name: WORKER,
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    // Mondays at 02:00 UTC. Manual runs: `POST /run` (see src/index.ts).
    triggers: [triggers.scheduled({ schedule: "0 2 * * 1" })],
    // Persist Worker logs so runs can be inspected after the fact (dashboard or `cf logs`).
    observability: { enabled: true },
    exports: {
      BumpAgent: exports.durableObject({ storage: "sqlite", container: sandbox }),
      BumpDepsWorkflow: exports.workflow({
        name: WORKER,
        concurrency: { limit: 1 },
        defaultRetention: { successRetention: "30 days", errorRetention: "30 days" },
      }),
    },
    env: {
      BUMP_AGENT: bindings.durableObject({ worker: WORKER, exportName: "BumpAgent" }),
      BUMP_WORKFLOW: bindings.workflow({
        name: WORKER,
        worker: WORKER,
        exportName: "BumpDepsWorkflow",
      }),
      /** The repository this factory is installed in. */
      TARGET_REPO: bindings.text("oxc-project/oxc-factory"),
      /** Cloudflare account that owns the AI Gateway; may differ from the deploy account. */
      AI_GATEWAY_ACCOUNT_ID: bindings.secret(),
      /** API token for the gateway account, with Workers AI Read. */
      AI_GATEWAY_API_TOKEN: bindings.secret(),
      /** The GitHub App installed on TARGET_REPO. */
      GITHUB_APP_ID: bindings.secret(),
      /** PKCS#8 PEM; convert GitHub's key with `openssl pkcs8 -topk8 -nocrypt -in key.pem`. */
      GITHUB_APP_PRIVATE_KEY: bindings.secret(),
      /** Bearer token for `POST /run`, which starts a run outside the cron. */
      RUN_TOKEN: bindings.secret(),
    },
  },
  containers: [sandbox],
});
