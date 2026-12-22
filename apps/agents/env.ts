import { defineEnv, string } from "void/env";

/**
 * Production values are secrets on the Void project
 * (`void secret put <name> --project oxc-factory-agents`).
 */
export default defineEnv({
  /** Bearer token for the spike's routes, which spend model and sandbox time. */
  FACTORY_RUN_TOKEN: string().optional(),
});
