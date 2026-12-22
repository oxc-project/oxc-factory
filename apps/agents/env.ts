import { defineEnv, string } from "void/env";

/**
 * The factory's secrets, the same names as on the Cloudflare deployment (README.md's
 * Configuration section). Production values are secrets on the Void project
 * (`void secret put <name> --project oxc-factory-agents`); the Deploy agents workflow does not
 * upload them, so a value changes only when a person puts it.
 */
export default defineEnv({
  /** The oxc-factory GitHub App's ID. */
  FACTORY_APP_ID: string(),
  /** The App's private key as PKCS#8 PEM (`openssl pkey` converts GitHub's PKCS#1 `.pem`). */
  FACTORY_APP_PRIVATE_KEY: string(),
  /** The App's webhook secret: `POST /webhook` rejects a delivery without its signature. */
  FACTORY_WEBHOOK_SECRET: string(),
  /** The bearer token of `POST /run`, `POST /triage` and the spike's routes. */
  FACTORY_RUN_TOKEN: string(),
});
