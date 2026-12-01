import { bindings, defineConfig } from "cf/config";

/**
 * The factory's website: a TanStack Start app on Workers. Pages read run data from the
 * Cloudflare API (Workflows and Workers Logs) on the server, so the token never reaches
 * the browser.
 */
export default defineConfig({
  worker: {
    name: "oxc-factory",
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "@tanstack/react-start/server-entry",
    observability: { enabled: true },
    env: {
      /**
       * Read-only Cloudflare API token (Workers Scripts Read, Workers Observability Read) for
       * the account the agents run in. That account is the only one the token can reach.
       */
      CLOUDFLARE_READ_TOKEN: bindings.secret(),
    },
  },
});
