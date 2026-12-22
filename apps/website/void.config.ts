import { defineConfig } from "void/config";

/**
 * The factory's website: a TanStack Start app, built by Void and deployed to its Void Cloud
 * project `oxc-factory` (https://oxc-factory.void.app; `.void/project.json`), from
 * `.github/workflows/void-deploy.yml`. Pages read run data on the server from the agents app's
 * public `/api/runs` (Void project `oxc-factory-agents`, `src/server/factory-api.ts`).
 */
export default defineConfig({
  worker: {
    compatibility_date: "2026-11-23",
    compatibility_flags: ["nodejs_compat"],
  },
  cloudflare: {
    name: "oxc-factory",
  },
});
