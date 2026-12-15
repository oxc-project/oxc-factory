/**
 * What every agent's Workflow does the same way: step retry settings, the body of the prepare
 * step, which owns the clone token, the captain's deepen step, which owns its own, and reading
 * the sandbox's changes.
 */
import { NonRetryableError } from "cloudflare:workflows";
import type { CaptainAgent, Deepened } from "./captain/agent.ts";
import { captainHistoryDepth } from "./captain/limits.ts";
import { isUnsupportedModeError } from "./changes.ts";
import {
  ENVIRONMENT_PATH,
  blobShasInTree,
  cacheKeyFiles,
  parseEnvironment,
  type EnvironmentRequest,
  type TreeEntries,
} from "./environment.ts";
import {
  Octokit,
  connectApp,
  createReadToken,
  decodeBase64Utf8,
  entryAt,
  fileAt,
  httpStatus,
  parseRepo,
  type AppCredentials,
  type FileChange,
  type RepoRef,
} from "./github.ts";
import { describeError, log } from "./log.ts";
import { MODELS_PATH, parseRepositoryModels, type ParsedRepositoryModels } from "./model.ts";
import {
  NO_POLICY,
  POLICY_DIR,
  POLICY_PATH,
  policyFromDirectory,
  policyFromEntry,
  type ParsedPolicy,
  type RepoPolicy,
} from "./policy.ts";
import type { PrepareOptions, Prepared, SandboxAgent } from "./sandbox-agent.ts";

/** Retries for steps that call the GitHub API. */
export const GITHUB_RETRY = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "5 minutes",
} as const;

/**
 * Retries for the prepare step, which starts the sandbox, clones and installs.
 *
 * The timeout stays under the clone token's lifetime: `prepareSandbox()` mints it once per
 * attempt, and GitHub expires installation tokens an hour later, so an attempt still running
 * past that fails its last fetches anyway. Usual first builds of an environment, the slowest
 * path, fit well within it; one that does not is retried with a fresh token, and restores the
 * environment snapshot if its build got as far as saving one. A retry is safe either way: it
 * claims a new generation, so the timed-out attempt, whose RPC keeps running, fails at its next
 * sandbox operation (`src/sandbox-generation.ts`).
 */
export const PREPARE_STEP = {
  retries: { limit: 2, delay: "1 minute", backoff: "constant" },
  timeout: "50 minutes",
} as const;

/** Retries for the cleanup step, which destroys the sandbox. */
export const CLEANUP_STEP = {
  retries: { limit: 3, delay: "10 seconds", backoff: "constant" },
} as const;

/**
 * Retries for the captain's deepen step, which fetches more of the clone's history into a sandbox
 * `prepare()` started. The timeout stays under the clone token's lifetime, as `PREPARE_STEP`'s
 * does: `deepenSandbox()` mints the token once per attempt, so a retry carries a fresh one.
 */
export const DEEPEN_STEP = {
  retries: { limit: 2, delay: "1 minute", backoff: "constant" },
  timeout: "20 minutes",
} as const;

/**
 * The prepare step: clones `repo` into the agent's sandbox, set up by the repository's
 * environment when its default branch defines one. The repository's environment and models
 * (`.agents/environment.json`, `.agents/models.json`) are read here, through the GitHub API at
 * the default branch's head, and handed to `prepare()`. The read-only clone token is created and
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
    // Any failure to read the environment or the models falls back to a run without it. Both are
    // read with the App's client, like the policy and the skill, so the clone token only ever
    // reaches git.
    const github = await connectApp(creds, parseRepo(repo)).then(
      (app) => app.github,
      (error: unknown) => {
        log("environment-read-failed", { runId, ...describeError(error) }, "warn");
        return null;
      },
    );
    const environment =
      github === null
        ? null
        : await readEnvironment(github, repo, runId).catch((error: unknown) => {
            log("environment-read-failed", { runId, ...describeError(error) }, "warn");
            return null;
          });
    const repositoryModels =
      github === null
        ? null
        : await readModelsFile(github, repo, runId).catch((error: unknown) => {
            log("models-read-failed", { runId, ...describeError(error) }, "warn");
            return null;
          });
    const prepared = await agent.prepare(repo, runId, read.token, {
      ...options,
      ...(environment ? { environment } : {}),
      ...(repositoryModels ? { repositoryModels } : {}),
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
 * The captain's deepen step: more of the clone's history, fetched into the sandbox `prepare()`
 * started (`docs/design/captain-agent.md` §5). The turn asks for commits; `captainHistoryDepth()`
 * bounds them by `MAX_CAPTAIN_HISTORY_COMMITS`, so one request cannot fetch more than the factory
 * allows.
 *
 * The read-only clone token is created and revoked here, inside the step, as `prepareSandbox()`'s
 * is, and reaches only the fetch, through git's own environment config: the sandbox's later
 * commands, the agent's tools and every step result are without it. Only `prepare()` starts a
 * sandbox, so a sandbox that is gone fails this step instead of starting an empty one.
 */
export async function deepenSandbox(
  agent: Pick<CaptainAgent, "deepenHistory">,
  creds: AppCredentials,
  repo: string,
  runId: string,
  commits: number,
  options?: { pullRequest?: number },
): Promise<Deepened> {
  const depth = captainHistoryDepth(commits);
  const read = await createReadToken(creds, parseRepo(repo));
  try {
    const deepened = await agent.deepenHistory(read.token, depth, options);
    log("deepened", { runId, requested: commits, depth, ...deepened });
    return deepened;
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
  only?: readonly string[],
): Promise<FileChange[]> {
  try {
    return await agent.changedFiles(base, only);
  } catch (error) {
    if (isUnsupportedModeError(error)) throw new NonRetryableError((error as Error).message);
    throw error;
  }
}

/**
 * The repository's policy (`src/policy.ts`), from `POLICY_PATH` at `commit`, the default branch's
 * commit the run is built on, through the GitHub API: never from the sandbox, which the agent and
 * the repository's install scripts control. With no file, the floor alone applies (`NO_POLICY`).
 * Anything else at the path that is not a valid policy file (a directory or submodule included),
 * or a `POLICY_DIR` that is not a directory, comes back as `ok: false` and is logged as
 * `policy-invalid`; the caller must not go on with less protection than the repository asked for.
 * A failure to read it throws, is retried like any other GitHub call, and never falls back to the
 * floor.
 */
export async function readPolicyFile(
  github: Octokit,
  ref: RepoRef,
  commit: string,
  runId: string,
): Promise<ParsedPolicy> {
  const parsed =
    policyFromEntry(await entryAt(github, ref, POLICY_PATH, commit)) ??
    policyFromDirectory(await entryAt(github, ref, POLICY_DIR, commit));
  if (parsed === null) {
    log("policy-read", { runId, path: POLICY_PATH, commit, found: false, policy: NO_POLICY });
    return { ok: true, policy: NO_POLICY };
  }
  if (!parsed.ok) {
    log("policy-invalid", { runId, path: POLICY_PATH, commit, error: parsed.error }, "error");
    return parsed;
  }
  log("policy-read", { runId, path: POLICY_PATH, commit, found: true, policy: parsed.policy });
  return parsed;
}

/** `readPolicyFile()`, failing the step without retries when the policy is invalid. */
export async function readPolicy(
  github: Octokit,
  ref: RepoRef,
  commit: string,
  runId: string,
): Promise<RepoPolicy> {
  const parsed = await readPolicyFile(github, ref, commit, runId);
  if (!parsed.ok) {
    throw new NonRetryableError(
      `${POLICY_PATH} at ${commit} is invalid (${parsed.error}); fix it on the default branch.`,
    );
  }
  return parsed.policy;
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
  const { defaultBranch, commit } = await defaultBranchHead(github, ref);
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

/** The repository's default branch and its head commit, through the GitHub API. */
async function defaultBranchHead(
  github: Octokit,
  ref: RepoRef,
): Promise<{ defaultBranch: string; commit: string }> {
  const defaultBranch = (await github.rest.repos.get(ref)).data.default_branch;
  const commit = (await github.rest.repos.getBranch({ ...ref, branch: defaultBranch })).data.commit
    .sha;
  return { defaultBranch, commit };
}

/**
 * The repository's models (`.agents/models.json`, `src/model.ts`) at its default branch's head
 * through the GitHub API: never from a sandbox or a pull request, so a pull request cannot choose
 * the model that reviews it. Null when there is no file; a file that does not parse comes back as
 * `ok: false` for `prepare()` to log as `models-invalid`, and the run uses the factory's choice.
 */
async function readModelsFile(
  github: Octokit,
  repo: string,
  runId: string,
): Promise<ParsedRepositoryModels | null> {
  const ref = parseRepo(repo);
  const { commit } = await defaultBranchHead(github, ref);
  const text = await fileAt(github, ref, MODELS_PATH, commit);
  if (text === null) {
    log("models-read", { runId, path: MODELS_PATH, commit, found: false });
    return null;
  }
  const parsed = parseRepositoryModels(text);
  log("models-read", { runId, path: MODELS_PATH, commit, found: true, ok: parsed.ok });
  return parsed;
}

/** Each path's blob SHA at `commit`, or null where there is none, without downloading files. */
async function blobShas(
  github: Octokit,
  ref: RepoRef,
  commit: string,
  paths: string[],
): Promise<Record<string, string | null>> {
  return blobShasInTree(commit, paths, async (sha) => {
    const { data } = await github.rest.git.getTree({ ...ref, tree_sha: sha });
    if (data.truncated) throw new Error(`The tree ${sha} is too large to list.`);
    const entries: TreeEntries = new Map();
    for (const entry of data.tree) {
      if (entry.path && entry.type && entry.sha) {
        entries.set(entry.path, { type: entry.type, sha: entry.sha });
      }
    }
    return entries;
  });
}

/**
 * The skill at `path` at commit `sha`, through the contents API, for an agent that must not
 * read it from its sandbox (the review agent, whose sandbox runs the pull request's code, and the
 * plan agent). Fails without retrying, naming
 * the cause, when it is missing, is not a regular file (the API resolves a symlink only to a
 * file in the repository), is over the API's 1 MB inline limit, or is empty.
 */
export async function readSkillAt(
  github: Octokit,
  ref: RepoRef,
  sha: string,
  path: string,
): Promise<string> {
  const tooLarge = `${path} is over 1 MB, too large for the GitHub contents API.`;
  let data;
  try {
    ({ data } = await github.rest.repos.getContent({ ...ref, path, ref: sha }));
  } catch (error) {
    if (httpStatus(error) === 404) {
      throw new NonRetryableError(
        `${path} not found in the repository. Commit a skill there that tells the agent what to do.`,
      );
    }
    // Over 1 MB, the default media type may answer 403 with the error code `too_large`.
    if (httpStatus(error) === 403 && responseText(error).includes("too_large")) {
      throw new NonRetryableError(tooLarge);
    }
    throw error;
  }
  if (Array.isArray(data) || data.type !== "file") {
    const kind = Array.isArray(data) ? "a directory" : `a ${data.type}`;
    throw new NonRetryableError(
      `${path} is ${kind}, not a file. Commit the skill as a regular file.`,
    );
  }
  if (data.encoding !== "base64") throw new NonRetryableError(tooLarge);
  const content = decodeBase64Utf8(data.content);
  if (content.trim() === "") {
    throw new NonRetryableError(
      `${path} is empty. Commit a skill there that tells the agent what to do.`,
    );
  }
  return content;
}

/** The body of a failed request's response, as text, or "" when it has none. */
function responseText(error: unknown): string {
  const data = (error as { response?: { data?: unknown } }).response?.data;
  if (data === undefined) return "";
  return typeof data === "string" ? data : JSON.stringify(data);
}
