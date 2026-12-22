import { defineEnv, string } from "void/env";

/**
 * The website's server values. Production values are on the Void Cloud project
 * (`void secret put <name> --project oxc-factory`); locally, a root `.env` (kept out of Git).
 */
export default defineEnv({
  /**
   * The factory's agents app, whose `/api/runs` the run pages read (`src/server/factory-api.ts`).
   * Optional: without it, the production app at https://oxc-factory-agents.void.app.
   */
  FACTORY_AGENTS_URL: string().optional(),
});
