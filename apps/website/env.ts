import { defineEnv, string } from "void/env";

/**
 * The website's server values. Production values are secrets on the Void Cloud project
 * (`void secret put <name> --project oxc-factory`); locally, a root `.env` (kept out of Git).
 */
export default defineEnv({
  /**
   * Read-only Cloudflare API token (Workers Scripts Read, Workers Observability Read) for the
   * account the agents run in. That account is the only one the token can reach. Optional, so
   * `vp dev` starts without it; `src/server/cloudflare.ts` says it is missing when a page needs it.
   */
  CLOUDFLARE_READ_TOKEN: string().optional(),
});
