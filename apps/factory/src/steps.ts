/**
 * What every agent's Workflow does the same way: step retry settings, and the body of the
 * prepare step, which owns the clone token.
 */
import { createReadToken, parseRepo, type AppCredentials } from "./github.ts";
import { describeError, log } from "./log.ts";
import type { PrepareOptions, Prepared, SandboxAgent } from "./sandbox-agent.ts";

/** Retries for steps that call the GitHub API. */
export const GITHUB_RETRY = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "5 minutes",
} as const;

/** Retries for the prepare step, which starts the sandbox, clones and installs. */
export const PREPARE_STEP = {
  retries: { limit: 2, delay: "1 minute", backoff: "constant" },
  timeout: "20 minutes",
} as const;

/** Retries for the cleanup step, which destroys the sandbox. */
export const CLEANUP_STEP = {
  retries: { limit: 3, delay: "10 seconds", backoff: "constant" },
} as const;

/**
 * The prepare step: clones `repo` into the agent's sandbox. The read-only clone token is
 * created and revoked here and never returned, so it is not stored in workflow state and is
 * dead before the agent runs.
 */
export async function prepareSandbox(
  agent: Pick<SandboxAgent, "prepare">,
  creds: AppCredentials,
  repo: string,
  runId: string,
  options?: PrepareOptions,
): Promise<Prepared> {
  const read = await createReadToken(creds, parseRepo(repo));
  log("github-app", { runId, app: read.appSlug });
  try {
    const prepared = await agent.prepare(repo, runId, read.token, options);
    log("prepared", { runId, ...prepared });
    return prepared;
  } finally {
    await read.revoke().catch((error: unknown) => {
      log("clone-token-revoke-failed", { runId, ...describeError(error) }, "warn");
    });
  }
}
