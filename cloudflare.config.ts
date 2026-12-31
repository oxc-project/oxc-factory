import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const WORKER = "factory";

/** One container per run. The image is Cloudflare's own, so nothing is built here. */
const sandbox = defineContainer({ name: "factory-sandbox", schedulingPolicy: "durable-object" });

export default defineConfig({
  worker: {
    name: WORKER,
    entrypoint,
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    observability: { enabled: true },
    exports: {
      Repo: exports.durableObject({ storage: "sqlite" }),
      Runner: exports.durableObject({ storage: "sqlite", container: sandbox }),
      RunWorkflow: exports.workflow({
        name: "factory-run",
        defaultRetention: { successRetention: "30 days", errorRetention: "30 days" },
      }),
    },
    env: {
      REPO: bindings.durableObject({ worker: WORKER, exportName: "Repo" }),
      // The Agents SDK finds an agent by its class name, so this one must stay RUNNER.
      RUNNER: bindings.durableObject({ worker: WORKER, exportName: "Runner" }),
      RUN_WORKFLOW: bindings.workflow({
        name: "factory-run",
        worker: WORKER,
        exportName: "RunWorkflow",
      }),
      /** The repositories the factory works on, separated by spaces. */
      REPOS: bindings.text("oxc-project/oxc-factory"),
      /** The Access application in front of this Worker. Both are public identifiers. */
      ACCESS_TEAM_DOMAIN: bindings.text("cf-bchen-individual-account.cloudflareaccess.com"),
      ACCESS_AUD: bindings.text("39ad0c8b4b514ad67b9d56d90a7a70a507b6860447989d75ff1623cbd005eaf9"),
      /** The account that runs and pays for the models. Used for nothing else. Set by `deploy.yml`. */
      AI_GATEWAY_ACCOUNT_ID: bindings.secret(),
      AI_GATEWAY_API_TOKEN: bindings.secret(),
      /** The GitHub App, and who may save settings. Set by `deploy.yml`. */
      FACTORY_APP_ID: bindings.secret(),
      FACTORY_APP_PRIVATE_KEY: bindings.secret(),
      FACTORY_ADMINS: bindings.secret(),
    },
  },
  containers: [sandbox],
});
