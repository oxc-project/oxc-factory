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
  defaultBranchHead,
  readEnvironment,
  readRepositoryConfig,
  triageSkillPath,
} from "./environment.ts";
import { FACTORY_SKILL_FILES } from "./factory-skills.ts";
import {
  Octokit,
  connectApp,
  createReadToken,
  entryAt,
  fileAt,
  parseRepo,
  type AppCredentials,
  type FileChange,
  type RepoRef,
} from "./github.ts";
import { readGuides } from "./guides-read.ts";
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
import { coreSkillFailure, readCoreSkill, readSkills, type ReadSkills } from "./skills-read.ts";
import type { SkillAgent, SkillSource } from "./skills.ts";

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
 * the default branch's head, and handed to `prepare()`, which keeps the file's config for the
 * run's later steps. The read-only clone token is created and revoked here and never returned,
 * so it is not stored in workflow state and is dead before the agent runs.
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

/**
 * The agent's skills at commit `sha`, at a commit the caller already trusts: its core skill, which
 * is the bundle's default when the repository has none at `corePath`, and the index of the extras
 * it may load. The pure half is `skills-read.ts`, which a Node test can import; this file's
 * `cloudflare:workflows` import would keep it out of one. A core skill that is missing with no
 * bundled default, empty, not a file or too large fails the step without spending the retry; a
 * request error is rethrown, so `GITHUB_RETRY` retries it.
 *
 * The repository's config (`readRepositoryConfig()`, at the default branch's head) says which
 * flat folder is the triage agent's core skill (`triage.skill`), so no other agent is offered it.
 */
export async function readSkillsAt(
  github: Octokit,
  ref: RepoRef,
  sha: string,
  runId: string,
  agent: SkillAgent,
  corePath: string,
): Promise<ReadSkills> {
  const config = await readRepositoryConfig(github, `${ref.owner}/${ref.repo}`, runId);
  const read = await readSkills({
    github,
    ref,
    sha,
    runId,
    agent,
    corePath,
    factory: FACTORY_SKILL_FILES,
    corePaths: [triageSkillPath(config.triage.skill)],
  });
  if (read.core.kind !== "file") {
    throw new NonRetryableError(coreSkillFailure(corePath, read.core));
  }
  return {
    core: { text: read.core.text, source: read.core.source },
    index: read.index,
    skills: read.skills,
    leftOut: read.leftOut,
  };
}

/**
 * Reads the repository's guides (every `AGENTS.md`) at commit `sha`, the one the caller already
 * trusts and reads its skills at, and stores them in the agent, whose tools add the ones that
 * cover the files a turn opens (`src/guides.ts`). A run calls it in its read-skills step, so no
 * step's result carries a guide's text.
 */
export async function storeGuidesAt(
  agent: Pick<SandboxAgent, "storeGuides">,
  github: Octokit,
  ref: RepoRef,
  sha: string,
  runId: string,
): Promise<void> {
  await agent.storeGuides(runId, sha, await readGuides({ github, ref, sha, runId }));
}

/**
 * One skill file at commit `sha`, with no index, for a skill a run pastes beside its core skill:
 * the build's bump task reads the repository's bump-deps skill this way, at the commit it already
 * trusts, through the API and never from the sandbox. The read is `readSkills()`'s own core read
 * (`readCoreSkill()`), so a missing file is answered by the factory's default only where the
 * factory ships one for `path`. A file that is missing with no default, empty, not a file or too
 * large fails the step without spending the retry; a request error is rethrown, so `GITHUB_RETRY`
 * retries it.
 */
export async function readCoreSkillAt(
  github: Octokit,
  ref: RepoRef,
  sha: string,
  runId: string,
  agent: SkillAgent,
  path: string,
): Promise<{ text: string; source: SkillSource }> {
  const core = await readCoreSkill({
    github,
    ref,
    sha,
    runId,
    agent,
    corePath: path,
    factory: FACTORY_SKILL_FILES,
  });
  if (core.kind !== "file") throw new NonRetryableError(coreSkillFailure(path, core));
  return { text: core.text, source: core.source };
}
