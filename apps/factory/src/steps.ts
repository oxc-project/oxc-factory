/**
 * What every agent's Workflow does the same way: step retry settings, the body of the prepare
 * step, which owns the clone token, and reading the sandbox's changes.
 */
import { NonRetryableError } from "cloudflare:workflows";
import { isUnsupportedModeError } from "./changes.ts";
import {
  ENVIRONMENT_PATH,
  cacheKeyFiles,
  parseEnvironment,
  type EnvironmentRequest,
} from "./environment.ts";
import {
  Octokit,
  createReadToken,
  fileAt,
  httpStatus,
  parseRepo,
  type AppCredentials,
  type FileChange,
  type RepoRef,
} from "./github.ts";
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
 * The prepare step: clones `repo` into the agent's sandbox, set up by the repository's
 * environment when its default branch defines one. The read-only clone token is created and
 * revoked here and never returned, so it is not stored in workflow state and is dead before the
 * agent runs.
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
    const environment = await readEnvironment(new Octokit({ auth: read.token }), repo, runId);
    const prepared = await agent.prepare(repo, runId, read.token, {
      ...options,
      ...(environment ? { environment } : {}),
    });
    log("prepared", { runId, ...prepared });
    return prepared;
  } finally {
    await read.revoke().catch((error: unknown) => {
      log("clone-token-revoke-failed", { runId, ...describeError(error) }, "warn");
    });
  }
}

/**
 * The sandbox's changes against `base` (`SandboxAgent.changedFiles`). A change the factory does
 * not commit, such as a submodule, fails the step without retries: no retry changes it.
 */
export async function readChanges(
  agent: Pick<SandboxAgent, "changedFiles">,
  base?: string,
): Promise<FileChange[]> {
  try {
    return await agent.changedFiles(base);
  } catch (error) {
    if (isUnsupportedModeError(error)) throw new NonRetryableError((error as Error).message);
    throw error;
  }
}

/**
 * The repository's environment, from `ENVIRONMENT_PATH` at its default branch's head through the
 * GitHub API: never from a sandbox or a pull request, so a pull request cannot change the
 * environment it is reviewed in. Null when there is no file, or when it is invalid (logged), in
 * which case the run goes on as if there were none.
 */
async function readEnvironment(
  github: Octokit,
  repo: string,
  runId: string,
): Promise<EnvironmentRequest | null> {
  const ref = parseRepo(repo);
  const defaultBranch = (await github.rest.repos.get(ref)).data.default_branch;
  const commit = (await github.rest.repos.getBranch({ ...ref, branch: defaultBranch })).data.commit
    .sha;
  const text = await fileAt(github, ref, ENVIRONMENT_PATH, commit);
  if (text === null) return null;
  const parsed = parseEnvironment(text);
  if (!parsed.ok) {
    log(
      "environment-invalid",
      { runId, path: ENVIRONMENT_PATH, commit, error: parsed.error },
      "warn",
    );
    return null;
  }
  const cacheFiles = await blobShas(github, ref, commit, cacheKeyFiles(parsed.environment));
  log("environment-read", { runId, path: ENVIRONMENT_PATH, commit, cacheFiles });
  return { environment: parsed.environment, defaultBranch, commit, cacheFiles };
}

/**
 * Each path's blob SHA at `commit`, or null where there is none, from one directory listing per
 * parent directory, so large lockfiles are never downloaded.
 */
async function blobShas(
  github: Octokit,
  ref: RepoRef,
  commit: string,
  paths: string[],
): Promise<Record<string, string | null>> {
  const byDirectory = new Map<string, string[]>();
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    const directory = slash === -1 ? "" : path.slice(0, slash);
    byDirectory.set(directory, [...(byDirectory.get(directory) ?? []), path]);
  }
  const shas: Record<string, string | null> = {};
  for (const [directory, files] of byDirectory) {
    let entries: Map<string, string>;
    try {
      const { data } = await github.rest.repos.getContent({ ...ref, path: directory, ref: commit });
      entries = new Map(
        (Array.isArray(data) ? data : [])
          .filter((entry) => entry.type === "file" || entry.type === "symlink")
          .map((entry) => [entry.path, entry.sha]),
      );
    } catch (error) {
      if (httpStatus(error) !== 404) throw error;
      entries = new Map();
    }
    for (const file of files) shas[file] = entries.get(file) ?? null;
  }
  return shas;
}
