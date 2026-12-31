import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const WORKER = "factory";

/** The production Worker without containers and with made-up secrets, so it runs anywhere. */
export default defineConfig({
  worker: {
    name: WORKER,
    entrypoint,
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    exports: {
      Repo: exports.durableObject({ storage: "sqlite" }),
      Runner: exports.durableObject({ storage: "sqlite" }),
      RunWorkflow: exports.workflow({ name: "factory-run" }),
    },
    env: {
      REPO: bindings.durableObject({ worker: WORKER, exportName: "Repo" }),
      RUNNER: bindings.durableObject({ worker: WORKER, exportName: "Runner" }),
      RUN_WORKFLOW: bindings.workflow({
        name: "factory-run",
        worker: WORKER,
        exportName: "RunWorkflow",
      }),
      REPOS: bindings.text("acme/web"),
      ACCESS_TEAM_DOMAIN: bindings.text("team.example"),
      ACCESS_AUD: bindings.text("aud"),
      AI_GATEWAY_ACCOUNT_ID: bindings.text("none"),
      AI_GATEWAY_API_TOKEN: bindings.text("none"),
      FACTORY_APP_ID: bindings.text("1"),
      FACTORY_APP_PRIVATE_KEY: bindings.text("none"),
      FACTORY_ADMINS: bindings.text("ann@x.dev"),
    },
  },
});
