import {
  Think,
  type ChatErrorClassification,
  type ChatErrorContext,
  type ChatResponseResult,
  type ThinkSession,
  type ToolCallContext,
  type ToolCallDecision,
  type ToolCallResultContext,
  type TurnConfig,
  type TurnContext,
} from "@cloudflare/think";
import { createAI } from "agents/models/ai-sdk";
import { generateText, tool, wrapLanguageModel } from "ai";
import { z } from "zod";
import {
  MAX_OUTPUT_CHARS,
  WORKSPACE,
  assertFetchAllowed,
  parseNumstatBinary,
  parseRawDiffZ,
  type DraftDiff,
  type RawDiffEntry,
  resolveWorkspacePath,
  truncateHead,
  truncateTail,
  withTimeout,
} from "./tools.ts";
import { fileMode, unsupportedPaths } from "./changes.ts";
import { runnerCoordinator } from "./agents.ts";
import {
  appCredentials,
  cancelSandboxRun,
  connectApp,
  dispatchSandboxWorkflow,
  parseRepo,
  repositoryIds,
  type FileChange,
  type Octokit,
  type RepoRef,
} from "./github.ts";
import type { AgentRef } from "./runner/coordinator-state.ts";
import {
  RunnerSandbox,
  RunnerWaiters,
  relayAccepted,
  type RunnerCoordinatorPort,
  type RunnerGitHub,
  type RunnerHost,
  type RunnerRepositoryIds,
  type RunnerSandboxConfig,
  type RunnerStoredState,
} from "./runner/sandbox.ts";
import { checkSandboxWorkflow, githubReads } from "./runner/workflow-check.ts";
import type { HistoryCommit, HistoryFile } from "./rebase/commits.ts";
import { LOG_OUTPUT_CHARS, describeError, log } from "./log.ts";
import {
  type AgentModels,
  type ModelChoice,
  type ParsedRepositoryModels,
  aiAccess,
  chooseModels,
  DEFAULT_MODELS,
  modelCallMiddleware,
} from "./model.ts";
import { requiredToolCallMiddleware } from "./tool-choice.ts";
import { VoidSandbox, voidSandboxes, voidSandboxId } from "./void-sandbox.ts";
import {
  addCall,
  addSkillLoad,
  addToolCall,
  startTurn,
  turnEndFields,
  type TurnMetrics,
} from "./turn-metrics.ts";
import {
  commandPaths,
  type GivenGuides,
  type Guide,
  type GuideAnswer,
  guidesHeld,
  type StoredGuides,
  takeGuides,
  withGuides,
} from "./guides.ts";
import { ACTIVATE_SKILL, alreadyActive, skillSource, type SkillFile } from "./skills.ts";
import { classifyTurnError, parseTurnFailure, type TurnFailure } from "./turn-error.ts";
import { createCompaction } from "./compaction.ts";
import { snapshotRegistry, type StoredSnapshot } from "./snapshots.ts";
import {
  TOKEN_GIT,
  TOKEN_GIT_ENV,
  chooseSandboxSource,
  runnerCheckoutSteps,
  shouldSaveSnapshot,
  tokenGitEnv,
  type SandboxRequest,
  type SandboxSource,
} from "./sandbox-start.ts";
import {
  bestEffort,
  DestroyTracker,
  SandboxGenerations,
  StaleAttempt,
} from "./sandbox-generation.ts";
import {
  ContainerSandbox,
  SandboxStopped,
  type Sandbox,
  type SandboxStartOptions,
} from "./sandbox.ts";
import {
  CACHE_RESTORE_MS,
  cacheBudget,
  restoreBuildCache,
  warmBuildCache,
  type CacheBucket,
  type CacheExec,
} from "./build-cache.ts";
import {
  DEFAULT_CONFIG,
  chooseEnvironmentStart,
  deploymentCaps,
  environmentKey,
  environmentSnapshotName,
  recordBuildFailure,
  sandboxLimits,
  sandboxRefusal,
  unexpectedGitConfig,
  type EnvironmentRequest,
  type Instance,
  type RepositoryConfig,
} from "./environment.ts";

/** The storage key prefix under which `onChatError()` records a failed turn, by submission. */
const TURN_FAILURE_PREFIX = "turnFailure:";
/** Durable Object storage: the models `prepare()` chose for the run (`ModelChoice`). */
const MODELS_KEY = "models";
/** Durable Object storage: the repository's config `prepare()` read with its environment. */
const CONFIG_KEY = "config";
/** Keep the sandbox for 30 minutes after the last command. */
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;
/**
 * Cloudflare-managed sandbox image (Node.js 24 on Debian Trixie slim), so there is no
 * Dockerfile to build. git and Vite+ are installed by `prepare()`.
 */
const SANDBOX_IMAGE = "cloudflare/debian-trixie";
/**
 * The image a runner sandbox's job runs in, as the relay pins it by digest (`RELAY_ACTION_PATH`,
 * t09): the public Debian-Trixie Node.js 24 image, `node:24-trixie`. It matches `SANDBOX_IMAGE`'s
 * distribution and Node.js, so a repository's config changes where its sandbox runs, not what runs
 * in it. It carries `/usr/bin/git`, which `TOKEN_GIT` names, and the packages the bootstrap needs
 * (`ca-certificates`, `curl`, `libatomic1`); it carries no toolchain and no cache of its own. Those
 * come in through the mount contract (`runner/template.ts`, t03) at its fixed paths, outside the
 * runner's home.
 */
export const RUNNER_SANDBOX_IMAGE = "node:24-trixie";
/**
 * The root `package.json` script a fix round's verify runs instead of `ready` when the repository
 * defines it (`SandboxAgent.verify()`).
 */
export const READY_CHANGED = "ready:changed";

/** Default per-command limit for agent commands, in seconds. */
const COMMAND_TIMEOUT_S = 600;
/** How long to wait for a destroyed sandbox to exit before failing the prepare step. */
const DESTROY_WAIT_MS = 5_000;
/** Where the standalone Vite+ CLI is installed in the sandbox. */
const VP_HOME = "/opt/vite-plus";
/**
 * Environment for every sandbox command. PATH is set in full because exec does not run a
 * shell profile. CI=1 keeps installers and package managers non-interactive.
 */
const SANDBOX_ENV: Record<string, string> = {
  VP_HOME,
  PATH: `${VP_HOME}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  CI: "1",
};

/** The file `bash -l` reads, which puts the Vite+ CLI on the PATH `run_command` gets. */
export const PROFILE_D_PATH = "/etc/profile.d/vite-plus.sh";

/**
 * Installs the standalone Vite+ CLI into the sandbox, skipping tools that are already there (as in
 * a restored snapshot, or on a runner, whose relay mounted them). The npm `vite-plus` package is
 * not enough: only the standalone CLI can provision the Node.js and pnpm versions the repository
 * pins. libatomic1 is for Node.js: its Linux builds from 26 on load libatomic.so.1, which the
 * container's image lacks.
 *
 * The same script runs on both backends. In a container it runs as root, and installs the packages
 * the image lacks; on a runner the sandbox user has no root, so the image must already hold them
 * and a missing one fails the start with a fixed reason rather than an apt-get error.
 *
 * What a runner's relay hands it before the sandbox user runs anything (t09): `/opt/vite-plus`
 * (`VP_HOME`) and `/workspace` arrive owned by the sandbox user, with ownership set before the
 * container starts, on the host-side bind mounts, since container root under `--cap-drop=ALL`
 * cannot chown. The relay also writes `/etc/profile.d/vite-plus.sh` itself, root-owned, with the
 * two exports below, because the sandbox user must never own a file container root runs. So the
 * script skips its `profile.d` write when the file already holds those contents, and fails with a
 * fixed reason when a path it needs is not writable or that file is missing or wrong.
 */
const BOOTSTRAP_SCRIPT = [
  "set -e",
  // Root, in a container: install what the managed image lacks. A runner's sandbox user has no
  // root, so the packages must be in its image already.
  'if [ "$(id -u)" = "0" ]; then',
  "  if ! dpkg -s ca-certificates curl git libatomic1 >/dev/null 2>&1; then",
  "    apt-get update -qq",
  "    apt-get install -qq --yes --no-install-recommends ca-certificates curl git libatomic1",
  "    rm -rf /var/lib/apt/lists/*",
  "  fi",
  "else",
  '  missing=""',
  "  for package in ca-certificates curl git libatomic1; do",
  '    dpkg -s "$package" >/dev/null 2>&1 || missing="$missing $package"',
  "  done",
  '  if [ -n "$missing" ]; then',
  '    echo "the sandbox image is missing$missing, and the sandbox user cannot install it" >&2',
  "    exit 1",
  "  fi",
  '  if [ ! -w "$VP_HOME" ]; then',
  '    echo "the sandbox user cannot write $VP_HOME, so the Vite+ CLI cannot be installed" >&2',
  "    exit 1",
  "  fi",
  `  if [ ! -w ${WORKSPACE} ]; then`,
  `    echo "the sandbox user cannot write ${WORKSPACE}" >&2`,
  "    exit 1",
  "  fi",
  "fi",
  // CI=1 runs the installer silently; VP_HOME (from SANDBOX_ENV) pins where it installs.
  "command -v vp >/dev/null || curl -fsSL https://vite.plus | VP_NODE_MANAGER=yes VP_PM_MANAGER=yes bash",
  // `bash -l` (the agent's run_command) resets PATH in /etc/profile; restore it there. The
  // contents are compared, not the writer: a runner's relay wrote the same file, root-owned.
  `profile=${PROFILE_D_PATH}`,
  `want=$(printf 'export VP_HOME=%s\\nexport PATH="%s/bin:$PATH"\\n' "$VP_HOME" "$VP_HOME")`,
  'if [ "$(cat "$profile" 2>/dev/null)" != "$want" ]; then',
  "  dir=${profile%/*}",
  '  if [ -w "$profile" ] || { [ ! -e "$profile" ] && [ -w "$dir" ]; }; then',
  `    printf 'export VP_HOME=%s\\nexport PATH="%s/bin:$PATH"\\n' "$VP_HOME" "$VP_HOME" > "$profile"`,
  "  else",
  '    echo "the sandbox\'s $profile is missing or does not match, and the sandbox user cannot write it" >&2',
  "    exit 1",
  "  fi",
  "fi",
  "vp --version",
  // Fail here, not later in verify, if the managed Node.js cannot start. This also puts the
  // default Node.js in the snapshot.
  "vp node --version",
].join("\n");

/**
 * What the build keeps of its budget for the snapshot when it starts the setup. The build's own
 * limit is the repository's (`.agents/environment.json`'s `build_timeout_ms`), cut to the
 * deployment's cap, and is well under the prepare step's timeout (`PREPARE_STEP`), so a build
 * that runs out still leaves the step time to fall back to a fresh clone and install, and to
 * record the failure.
 */
const SNAPSHOT_RESERVE_MS = 2 * 60 * 1000;
/** The registry name every class's snapshots share on a Void platform (`#snapshotRegistryName()`). */
const VOID_SNAPSHOT_NAME = "sandbox";

/** Default time limit for the bootstrap, in seconds. */
const BOOTSTRAP_TIMEOUT_S = 600;
/** Time limit for a clone or fetch, in seconds. */
const FETCH_TIMEOUT_S = 900;
/**
 * Time limit for taking a Container snapshot. Cloudflare documents no time limit, only a
 * 20 GB size cap (over it the call fails) and a 30-day retention that each restore refreshes,
 * which the week's age limit stays under. A snapshot that takes longer than this is abandoned,
 * so it cannot use up the prepare step; the run goes on without it.
 */
const SNAPSHOT_TIMEOUT_MS = 5 * 60 * 1000;

/** The environment build ran out of its time budget. */
class BuildTimedOut extends Error {}

/**
 * The storage key under which an agent tool records that it found the sandbox gone: the sandbox
 * generation the call started in (`sandboxLost()`).
 */
const SANDBOX_LOST_KEY = "sandboxLost";
/** The storage key holding the generation of the last `prepare()` that finished. */
const PREPARED_KEY = "preparedGeneration";
/** The storage key holding when the running sandbox started (ms), for `sandbox-exit`'s uptime. */
const SANDBOX_STARTED_KEY = "sandboxStartedAt";
/**
 * The storage key holding the skills this run may load with `activate_skill`: one `{ runId, sets }`
 * entry, written by `storeSkills()` and read by nothing else. Never cleared by
 * `resetConversation()`: a review whose sandbox is lost resets the conversation after it read its
 * skills, and the retry turn must still answer from them.
 */
const SKILLS_KEY = "skills";
/**
 * The storage key holding the turn's skill record (`setTurnSkills()`): which of the run's sets the
 * turn's loads answer from, and the workflow's prompt step name for `skill-loaded`'s `step`. Its
 * own key, never `TURN_STEPS_KEY`: a continuation calls `setStepBudget()` again, which replaces the
 * whole `TurnSteps` record.
 */
const TURN_SKILLS_KEY = "turnSkills";

/**
 * The storage key holding the run's guides, every `AGENTS.md` at the commit the run trusts
 * (`StoredGuides`): written by `storeGuides()`, and read by the tools alone.
 */
const GUIDES_KEY = "guides";
/**
 * The storage key holding the guides the model has (`GivenGuides`), so none comes twice. Each turn
 * starts it from the messages the model is given (`guidesHeld()`); it is cleared with the
 * conversation, and when a compaction folds tool answers.
 */
const GIVEN_GUIDES_KEY = "givenGuides";

/**
 * The skills one run may load, by set name: `plan`, `build`, `review`, `rebase`, `triage`,
 * `captain`, each agent's `snapshotName` and never a core skill's path such as
 * `captain/answer`. One entry per run: a newer run's store replaces it.
 */
export interface StoredSkills {
  /** The run these sets belong to. `activate_skill` answers only while this is the current run. */
  runId: string;
  /** Each set's skill files, keyed by the set's name. */
  sets: Record<string, readonly SkillFile[]>;
}

/**
 * The turn's skill record: the set its `activate_skill` calls answer from, and the workflow's prompt
 * step name (`implement`, `self-review`, ...) that `skill-loaded` reports. No agent name in it: the
 * log's `agent` is the agent's own `snapshotName`.
 */
export interface TurnSkills {
  /** The run the record was written for. `activate_skill` ignores a record of any other run. */
  runId: string;
  /** The set the turn's loads answer from, when the record is this run's. */
  set: string;
  /** The workflow's prompt step name, or null when the caller names none. */
  step: string | null;
}

/**
 * The storage key holding the backend `prepare()` chose (`sandbox.backend` in the repository's
 * config). The `sandbox` getter reads it synchronously, so a rebuilt Durable Object reaches the
 * same backend, and a deployment that runs only runners needs no container at all.
 */
const SANDBOX_BACKEND_KEY = "sandboxBackend";
/** The storage key holding the repository `prepare()` clones, which the runner's calls name. */
const SANDBOX_REPO_KEY = "sandboxRepo";
/**
 * The storage key holding the runner's state: the run id, whether its relay is connected, and the
 * `prepare()` attempt the run belongs to. Written by the runner and by the coordinator's
 * notifications, read synchronously by `running`.
 */
const RUNNER_KEY = "runnerRun";

/** A time budget, which the environment build spends across its phases. */
class Deadline {
  readonly #end: number;

  constructor(ms: number) {
    this.#end = Date.now() + ms;
  }

  /** Milliseconds left; throws once none are. */
  remainingMs(): number {
    const left = this.#end - Date.now();
    if (left <= 0) throw new BuildTimedOut("The environment build ran out of time.");
    return left;
  }

  /**
   * Whole seconds left, at most `cap` and less `reserveMs` kept for later phases, for a
   * command's time limit; throws once none are.
   */
  seconds(cap: number, reserveMs = 0): number {
    const left = this.remainingMs() - reserveMs;
    if (left < 1000) throw new BuildTimedOut("The environment build ran out of time.");
    return Math.min(cap, Math.floor(left / 1000));
  }

  get expired(): boolean {
    return Date.now() >= this.#end;
  }
}

/**
 * Time limit for waiting on container destroys before a sandbox start. A destroy that has not
 * settled by then fails the start, so one that never settles cannot hold every later attempt in
 * this Durable Object until its step times out.
 */
const DESTROY_TIMEOUT_MS = 5 * 60 * 1000;

/** Durations of `prepare()`'s phases in milliseconds, summed per phase, for the log. */
class Phases {
  readonly durations: Record<string, number> = {};

  async time<T>(phase: string, run: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      return await run();
    } finally {
      this.durations[`${phase}Ms`] = (this.durations[`${phase}Ms`] ?? 0) + Date.now() - started;
    }
  }
}

/**
 * Bump to invalidate stored snapshots when what goes into them changes outside the hash. 3: the
 * build cache's paths left the environment snapshot (`src/build-cache.ts`), so a snapshot taken
 * before that change is rebuilt instead of restored with those paths inside.
 */
const SNAPSHOT_VERSION = 3;

async function snapshotKey(): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([SNAPSHOT_VERSION, SANDBOX_IMAGE, VP_HOME, BOOTSTRAP_SCRIPT]),
    ),
  );
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface PrepareOptions {
  /**
   * Clone the full history instead of only the head commit, so `git log` and `git blame` work.
   * Git cannot fetch missing objects later: the clone token is revoked once `prepare()` returns.
   */
  history?: boolean;
  /**
   * Check out this pull request's head instead of the default branch. `sha` is the head the
   * workflow read from GitHub; `prepare()` fails if the fetched head differs, so the sandbox
   * never holds commits the workflow did not see.
   */
  pullRequest?: { number: number; sha: string };
  /**
   * The repository's environment, read from its default branch (`src/environment.ts`). Without
   * it, the sandbox starts from the tools snapshot and clones and installs from nothing.
   */
  environment?: EnvironmentRequest;
  /**
   * The repository's `.agents/models.json`, read from its default branch and parsed
   * (`src/model.ts`), or null when it has none. `prepare()` resolves this agent's models from it
   * and the factory's `FACTORY_MODELS` (`chooseModels()`).
   */
  repositoryModels?: ParsedRepositoryModels | null;
}

/** What `prepare()` checked out. */
export interface Prepared {
  /** The commit in the workspace: the default branch's head, or the pull request's. */
  headSha: string;
  /** The default branch's head when it was cloned. */
  baseSha: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The pull request a run prepares, checked: GitHub's number and the head SHA the caller named. A
 * number or SHA the API could not have given fails here, before any git command runs on it.
 */
function pullRequestOf(
  pullRequest: PrepareOptions["pullRequest"],
): { number: number; sha: string } | undefined {
  if (pullRequest === undefined) return undefined;
  const { number, sha } = pullRequest;
  if (!Number.isInteger(number) || number < 1 || !FULL_SHA.test(sha)) {
    throw new Error(`Invalid pull request ${number} at ${sha}`);
  }
  return { number, sha };
}

/** The container size a config instance asks for: its named size, or the resources it names. */
function containerInstance(instance: Instance): SandboxStartOptions["instance"] {
  return typeof instance === "string"
    ? instance
    : { vcpu: instance.vcpu, memoryMib: instance.memory_mib, diskMb: instance.disk_mb };
}

/**
 * Git settings for a draft's diff that the workspace's own config could otherwise change: no
 * global attributes file, paths from the root with their prefixes, and blank context lines kept as
 * a space, so `git apply` takes the patch.
 */
const DRAFT_GIT_CONFIG = [
  "core.attributesFile=/dev/null",
  "diff.noprefix=false",
  "diff.relative=false",
  "diff.suppressBlankEmpty=false",
];
/** An ISO 8601 date, as git's `%aI` prints the author date and the Git Data API takes it back. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/;

/**
 * A Think agent whose Durable Object owns a Container sandbox. The sandbox holds a clone of the
 * target repository and never receives credentials; GitHub writes happen in the Workflows,
 * outside this class. Subclasses supply the system prompt and the snapshot name.
 */
export abstract class SandboxAgent extends Think<Env> {
  /** Each turn's step cap, unless `beforeTurn()` sets one (the build agent's, `build/budget.ts`). */
  override maxSteps = 80;

  /** Names this class's snapshot in the registry, and the snapshots it takes. */
  protected abstract readonly snapshotName: string;

  /**
   * The models this agent's calls go to when nothing chooses others: the code default
   * (`src/model.ts`). The build agent has its own.
   */
  protected readonly codeModels: AgentModels = DEFAULT_MODELS;

  /** The models `prepare()` chose for this run, from memory or storage. */
  #models: ModelChoice | undefined;

  /**
   * The models this run's calls go to: the pair `prepare()` resolved for it from the factory's
   * `FACTORY_MODELS` and the repository's `.agents/models.json` (`chooseModels()`), or the code
   * default before a run chose one.
   */
  protected get models(): AgentModels {
    return this.#models?.models ?? this.codeModels;
  }

  /** The model that last answered a call in each run, so `model-served` logs only a change. */
  #served: { runId: string | undefined; model: string | null } | undefined;

  /**
   * The turn in progress and what it did so far (`src/turn-metrics.ts`), logged as `turn-end` when
   * it ends. Think runs one turn at a time per agent, and `beforeTurn()` replaces a turn that
   * ended without `onChatResponse()`. Kept in memory only: a turn whose isolate restarts logs a
   * `turn-end` with only its outcome.
   */
  #turn:
    | { requestId: string | undefined; metrics: TurnMetrics; skillsAsked: Set<string> }
    | undefined;

  /** The workflow instance this sandbox is serving, for tagging logs. Persisted by `prepare`. */
  #runId: string | undefined;
  /** The repository environment's `env`. Persisted by `prepare`. */
  #sandboxEnv: Record<string, string> | undefined;
  /** The repository's config, from memory or storage. Set by `prepare`. */
  #config: RepositoryConfig | undefined;
  /** The instance `prepare()` starts every sandbox at, from the config and the caps. */
  #sandboxInstance: Instance | undefined;
  /** The environment build limit `prepare()` uses, from the config and the caps. */
  #buildMs: number | undefined;
  /** The run this sandbox served before the current `prepare()`, for the discard log. */
  #previousRunId: string | undefined;
  /** Which `prepare()` attempt may use the sandbox; see `src/sandbox-generation.ts`. */
  readonly #generations: SandboxGenerations;
  /**
   * The container destroys this Durable Object has in flight. A destroy cannot be called back, so
   * a newer attempt waits for one a stale attempt started before it starts its own container.
   */
  readonly #destroys = new DestroyTracker();
  /** The sandbox this Durable Object watches now: the token of its latest `#watchSandbox()`. */
  #watched = 0;
  /** The watch tokens of sandboxes this Durable Object asked to destroy (`sandbox-exit`). */
  readonly #destroyedWatches = new Set<number>();
  /** The repository `prepare()` clones, from memory or storage: the runner's calls name it. */
  #repo: string | undefined;
  /** The repository's numeric ids, read once for the coordinator's key and the run's record. */
  #runnerRepository: RunnerRepositoryIds | undefined;
  /** This Durable Object's own binding name, found once in `env` (`#agentBinding()`). */
  #agentBindingName: string | undefined;
  /**
   * The runner's waiters, one per run id: the coordinator's notify RPC resolves them, so
   * `monitor()` settles when the runner stops even though the sandbox object is rebuilt on every
   * `sandbox` read.
   */
  readonly #runnerWaiters = new RunnerWaiters();

  /**
   * The sandbox container this Durable Object owns, or undefined when it is declared without one.
   * Every read goes through here so that a test Worker can substitute a container: the
   * Workers-runtime tests (`src/workers-test/`) declare these Durable Objects without one, since
   * the plugin runs container-backed Durable Objects only with a local Docker engine.
   */
  protected get container(): Container | undefined {
    return this.ctx.container;
  }

  /**
   * The sandbox this agent runs in: the backend `prepare()` stored behind `Sandbox`, so that
   * `SandboxAgent` touches a container only through these seven operations. The Workers-runtime
   * tests override `container`, not this, so their fake sandbox is what production code reaches.
   *
   * A runner deployment rebuilds `RunnerSandbox` here from the stored run id and connected flag,
   * which is what makes a Durable Object that was evicted mid-run reach the same runner: its
   * storage outlives it, and `running` is read synchronously from there.
   */
  protected get sandbox(): Sandbox {
    if (this.ctx.storage.kv.get<string>(SANDBOX_BACKEND_KEY) === "runner") {
      return this.#runnerSandbox();
    }
    // On a Void platform the deployment's own sandbox is the platform's, not a container.
    const platform = voidSandboxes();
    if (platform) {
      return new VoidSandbox({
        id: voidSandboxId(this.snapshotName, this.ctx.id.toString()),
        getSandbox: platform.getSandbox,
        deleteSnapshot: platform.deleteSnapshot,
        kv: this.ctx.storage.kv,
        inactivityTimeoutMs: INACTIVITY_TIMEOUT_MS,
        sleep: (ms) => scheduler.wait(ms),
      });
    }
    return new ContainerSandbox(this.container);
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#generations = new SandboxGenerations(ctx.storage.kv);
    // `getModel()` is synchronous, so the models a previous `prepare()` stored are read before
    // anything else runs, and a Durable Object that restarted mid-run keeps calling them.
    void ctx.blockConcurrencyWhile(async () => {
      this.#models = (await ctx.storage.get<ModelChoice>(MODELS_KEY)) ?? undefined;
    });
    const sandbox = this.sandbox;
    if (sandbox.running) {
      void ctx.blockConcurrencyWhile(() => sandbox.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
      // A restarted Durable Object lost the earlier `monitor()` call; watch the sandbox again.
      this.#watchSandbox(sandbox, ctx.storage.kv.get<number>(SANDBOX_STARTED_KEY));
    }
  }

  override getModel() {
    return this.modelFor(this.models);
  }

  /**
   * A turn that outgrows the model's context window is not the end of it: Think compacts the
   * conversation (`configureSession()` registers the function) and re-runs the turn on the
   * shortened history, within its own retry budget. Workers AI reports a full context as a 413,
   * which `classifyChatError()` names `context_overflow`.
   */
  override contextOverflow = { reactive: true };

  /**
   * What an error means to Think. A context overflow, Workers AI's 413 among them (see
   * `classifyTurnError()`), is `context_overflow`: with `contextOverflow` set, Think then
   * compacts the conversation and re-runs the turn. Everything else is Think's own default,
   * which leaves it to `onChatError()` and the Workflow.
   */
  override classifyChatError(
    error: unknown,
    context?: ChatErrorContext,
  ): ChatErrorClassification | void {
    return classifyTurnError(error, context?.classification).kind === "context-overflow"
      ? "context_overflow"
      : undefined;
  }

  /** Registers the factory's compaction function with the conversation (`src/compaction.ts`). */
  override configureSession(session: ThinkSession): ThinkSession {
    return session.onCompaction(
      createCompaction({ summarize: (prompt) => this.#summarizeConversation(prompt) }),
    );
  }

  /**
   * The summary a compaction stores, from the agent's own models (`modelFor()`), so the fallback
   * answers when the primary cannot. Logged as `compaction`: a run that had to compact is worth
   * knowing about, and the log holds only the sizes, never the conversation.
   */
  async #summarizeConversation(prompt: string): Promise<string> {
    const { text } = await generateText({ model: this.modelFor(this.models), prompt });
    // The folded tool answers may hold guides, so the next file one covers brings it back. One in a
    // message the compaction keeps may then come a second time, which costs only its length.
    this.ctx.storage.kv.delete(GIVEN_GUIDES_KEY);
    const sizes = { promptChars: prompt.length, summaryChars: text.length };
    this.ctx.waitUntil(
      this.#currentRunId().then(
        (runId) => log("compaction", { runId, ...sizes }),
        () => log("compaction", sizes),
      ),
    );
    return text;
  }

  /**
   * `models` as the AI SDK model every turn calls, with its calls reported to the turn's metrics
   * and `model-served`. `getModel()` is the agent's own `models`; a subclass may give a turn
   * another order (the build agent's `fallbackFirst`).
   */
  protected modelFor(models: AgentModels) {
    const { primary, fallback } = models;
    // Through the `AI` binding on a deployment, or an account id and token where none is bound
    // (`aiAccess()`). A model call that the primary fails before any output goes to the fallback.
    const model = createAI(aiAccess(this.env))(primary, { fallback: [fallback] });
    return wrapLanguageModel({
      model,
      // Outermost, so the metrics count each of its tries as a call.
      middleware: [
        requiredToolCallMiddleware((nudge, finishReason) =>
          this.#toolCallNudged(nudge, finishReason),
        ),
        modelCallMiddleware({
          onServed: (served) => this.#modelServed(served, models),
          onCall: (call) => {
            if (this.#turn) addCall(this.#turn.metrics, call);
          },
        }),
      ],
    });
  }

  /**
   * Logs `tool-call-nudge` when a model answered a call that required a tool call in text alone,
   * and `requiredToolCallMiddleware()` asks it again (`nudge`, from 1).
   */
  #toolCallNudged(nudge: number, finishReason: string | undefined): void {
    this.ctx.waitUntil(
      this.#currentRunId().then(
        (runId) => log("tool-call-nudge", { runId, nudge, finishReason }, "warn"),
        () => log("tool-call-nudge", { nudge, finishReason }, "warn"),
      ),
    );
  }

  /**
   * Logs `model-served` when a run's first model call answers, and again whenever a different
   * model answers (the fallback, or the primary again), so a run's log shows which model served
   * it without a line per call. Any model but this agent's primary, or none named, is logged as a
   * warning; `primary` and `fallback` are the order the call was made in (`modelFor()`).
   */
  #modelServed(served: string | null, models: AgentModels): void {
    this.ctx.waitUntil(
      this.#currentRunId().then(
        (runId) => {
          const last = this.#served;
          if (last !== undefined && last.runId === runId && last.model === served) return;
          this.#served = { runId, model: served };
          const { primary, fallback } = models;
          log(
            "model-served",
            { runId, model: served, primary, fallback: served === fallback },
            served === this.models.primary ? "info" : "warn",
          );
        },
        (error) => log("model-served-unlogged", describeError(error), "warn"),
      ),
    );
  }

  /**
   * A turn that ended in an error: log the whole error, and record the factory's classification
   * of it under the turn's submission (`turnFailure()`), since a Workflow's `step.prompt` gets
   * only the error's text. The record is written before this returns, so it is stored before
   * Think tells the Workflow the submission failed. Returns the error unchanged.
   */
  override onChatError(error: unknown, context?: ChatErrorContext): unknown {
    const failure = classifyTurnError(error, context?.classification);
    const submissionId = context?.requestId;
    if (submissionId !== undefined && (context?.stage === "turn" || context?.stage === "stream")) {
      this.ctx.waitUntil(
        this.ctx.storage
          .put(`${TURN_FAILURE_PREFIX}${submissionId}`, failure)
          .catch((recordError) =>
            log("turn-error-unrecorded", { submissionId, ...describeError(recordError) }, "warn"),
          ),
      );
    }
    const { name, cause } = (error ?? {}) as { name?: unknown; cause?: unknown };
    const turn = this.#turn;
    const fields = {
      submissionId,
      ...failure,
      ...(turn && submissionId !== undefined && turn.requestId === submissionId
        ? { turn: turnEndFields(turn.metrics, Date.now(), "error") }
        : {}),
      stage: context?.stage,
      classification: context?.classification,
      name: typeof name === "string" ? name : undefined,
      ...describeError(error),
      ...(cause === undefined ? {} : { cause: describeError(cause) }),
    };
    this.ctx.waitUntil(
      this.#currentRunId().then(
        (runId) => log("turn-error", { runId, ...fields }, "error"),
        () => log("turn-error", fields, "error"),
      ),
    );
    return error;
  }

  /**
   * Answers a second load of a skill in one turn with a note: compaction cannot shorten the turn
   * in progress, so repeats could fill the context.
   */
  override beforeToolCall(ctx: ToolCallContext): ToolCallDecision | void {
    if (ctx.toolName !== ACTIVATE_SKILL) return;
    const { name } = ctx.input as { name: string };
    const asked = this.#turn?.skillsAsked;
    if (asked?.has(name)) return { action: "substitute", output: alreadyActive(name) };
    // Recorded before the load runs, since one step's calls run side by side.
    asked?.add(name);
  }

  /** Counts the turn's tool calls and the ones that threw, for its `turn-end` log. */
  override afterToolCall(ctx: ToolCallResultContext): void {
    const turn = this.#turn;
    if (turn && turn.requestId === ctx.requestId) addToolCall(turn.metrics, ctx.success !== false);
    if (ctx.toolName === ACTIVATE_SKILL) {
      const { name } = ctx.input as { name: string };
      if (ctx.success === false) turn?.skillsAsked.delete(name);
      else if (!turn?.metrics.skillsLoaded.includes(name)) {
        this.ctx.waitUntil(this.#skillActivated(name));
      }
    }
  }

  /**
   * Logs `turn-end` with what the turn did (`turnEndFields()`): how it ended, how long it took,
   * its model calls, tokens and tool calls. A failed turn also has its `turn-error` log. A turn
   * whose metrics were lost (a recovered turn, or one whose isolate restarted) logs only how it
   * ended.
   */
  override onChatResponse(result: ChatResponseResult): void {
    const turn = this.#turn;
    const own = turn !== undefined && turn.requestId === result.requestId;
    if (own) this.#turn = undefined;
    const fields = {
      submissionId: result.requestId,
      ...(own
        ? turnEndFields(turn.metrics, Date.now(), result.status)
        : { outcome: result.status }),
      ...(result.recovered ? { recovered: true } : {}),
    };
    const level = result.status === "completed" ? "info" : "warn";
    this.ctx.waitUntil(
      this.#currentRunId().then(
        (runId) => log("turn-end", { runId, ...fields }, level),
        () => log("turn-end", fields, level),
      ),
    );
  }

  /**
   * The classification `onChatError()` recorded for submission `submissionId`, or null. Kept
   * after it is read, so a replayed read gets the same; `resetConversation()` drops the rest.
   */
  async turnFailure(submissionId: string): Promise<TurnFailure | null> {
    return parseTurnFailure(await this.ctx.storage.get(`${TURN_FAILURE_PREFIX}${submissionId}`));
  }

  // Only expose the sandbox tools, not Think's built-in workspace tools.
  // Think appends its structured-output tool for step.prompt() turns itself.
  // A subclass may add to it, such as the build agent's per-turn `maxSteps`.
  override async beforeTurn(ctx?: TurnContext): Promise<TurnConfig> {
    this.#turn = {
      requestId: ctx?.requestId,
      metrics: startTurn(Date.now()),
      skillsAsked: new Set(),
    };
    // What the model is given now decides which guides it has: an older answer may be cut.
    const guides = this.ctx.storage.kv.get<StoredGuides>(GUIDES_KEY);
    if (ctx !== undefined && guides !== undefined) {
      this.ctx.storage.kv.put(GIVEN_GUIDES_KEY, guidesHeld(guides, ctx.messages));
    }
    return { activeTools: ["run_command", "write_file", "fetch_url", ACTIVATE_SKILL] };
  }

  override getTools() {
    return {
      run_command: tool({
        description:
          "Run a bash command in /workspace inside the Linux sandbox. Returns the exit code and the tail of stdout and stderr.",
        inputSchema: z.object({
          command: z.string().describe("The command, run with bash -lc"),
          timeoutSeconds: z
            .number()
            .int()
            .min(1)
            .max(1800)
            .optional()
            .describe(`Time limit, default ${COMMAND_TIMEOUT_S}`),
        }),
        execute: async ({ command, timeoutSeconds }) => {
          const result = await this.#sandboxTool(() => this.#runCommand(command, timeoutSeconds));
          return withGuides(result, await this.guidesFor(commandPaths(command)));
        },
      }),
      write_file: tool({
        description: "Create or replace a file inside /workspace with the given content.",
        inputSchema: z.object({
          path: z.string().describe("Path relative to /workspace, or absolute under /workspace"),
          content: z.string().describe("The complete new file content"),
        }),
        execute: async ({ path, content }) => {
          const target = resolveWorkspacePath(path);
          const result = await this.#sandboxTool(() =>
            this.#exec(["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", target], {
              stdin: content,
              source: "write_file",
            }),
          );
          return withGuides(
            result.exitCode === 0
              ? `Wrote ${target}`
              : `Failed to write ${target}: ${result.stderr}`,
            await this.guidesFor([target.slice(WORKSPACE.length + 1)]),
          );
        },
      }),
      fetch_url: tool({
        description:
          "Fetch release notes, a changelog, an issue, or package metadata. Allowed hosts: github.com, raw.githubusercontent.com, api.github.com, registry.npmjs.org.",
        inputSchema: z.object({ url: z.string().describe("An https URL on an allowed host") }),
        execute: async ({ url }) => {
          const parsed = assertFetchAllowed(url);
          const response = await fetch(parsed, {
            headers: {
              "User-Agent": "oxc-factory",
              Accept: "text/markdown, text/plain, application/json, text/html",
            },
          });
          const text = await response.text();
          log("fetch", {
            runId: await this.#currentRunId(),
            source: "fetch_url",
            url: parsed.href,
            status: response.status,
            chars: text.length,
          });
          return `HTTP ${response.status}\n${truncateHead(text)}`;
        },
      }),
    };
  }

  /**
   * Stores the skills of run `runId` under the set name `set` (`plan`, `build`, `review`, ...),
   * for `activate_skill` to answer from: one `{ runId, sets }` entry, so a run whose build stores its
   * `build` set and then its `review` set keeps both. A different run's call replaces the whole
   * entry: an earlier run's skills are not this run's. `resetConversation()` leaves it, since a
   * review whose sandbox is lost resets its conversation after the skill read, and the retry turn
   * still lists the index its prompt carries.
   *
   * The set is always the agent's `snapshotName`, never a core skill's path such as
   * `captain/answer`: `#turnSkillSet()` falls back to `sets[this.snapshotName]`.
   */
  async storeSkills(runId: string, set: string, skills: readonly SkillFile[]): Promise<void> {
    const stored = await this.ctx.storage.get<StoredSkills>(SKILLS_KEY);
    const sets = stored !== undefined && stored.runId === runId ? stored.sets : {};
    await this.ctx.storage.put(SKILLS_KEY, { runId, sets: { ...sets, [set]: skills } });
  }

  /**
   * Stores the guides of run `runId`: every `AGENTS.md` at commit `sha`, which the caller trusts
   * (`storeGuidesAt()` in `src/steps.ts`). A different run's call replaces them.
   */
  async storeGuides(runId: string, sha: string, guides: Guide[]): Promise<void> {
    const stored: StoredGuides = { runId, sha, guides };
    this.ctx.storage.kv.put(GUIDES_KEY, stored);
  }

  /**
   * The guides a tool's answer adds for the repository paths its call named: the ones that cover
   * them and that this conversation has not got, or null when there are none. They come from the
   * run's own store alone, never GitHub or `/workspace`. The read and the record are synchronous,
   * so two calls of one step never both give a guide.
   */
  protected async guidesFor(paths: readonly string[]): Promise<GuideAnswer | null> {
    const runId = await this.#currentRunId();
    const stored = this.ctx.storage.kv.get<StoredGuides>(GUIDES_KEY);
    if (runId === undefined || stored === undefined || stored.runId !== runId) return null;
    const record = this.ctx.storage.kv.get<GivenGuides>(GIVEN_GUIDES_KEY);
    const before = record?.runId === runId ? record : { runId, paths: [], bytes: 0 };
    const { answer, given } = takeGuides(stored, before, paths);
    if (answer === null) return null;
    this.ctx.storage.kv.put(GIVEN_GUIDES_KEY, given);
    log("guides-loaded", {
      runId,
      agent: this.snapshotName,
      at: stored.sha,
      paths: answer.guides?.map((guide) => guide.path) ?? [],
      notLoaded: answer.not_loaded?.map((guide) => `${guide.path}: ${guide.reason}`) ?? [],
      bytes: given.bytes - before.bytes,
    });
    return answer;
  }

  /**
   * Records which of the run's skill sets this turn's `activate_skill` calls answer from, and the
   * workflow's prompt step name (`implement`, `self-review`, ...) that `skill-loaded` reports, in
   * its own storage key: a continuation calls `setStepBudget()` again, which replaces the whole
   * `TurnSteps` record, so the record cannot live there. `#turnSkillSet()` ignores a record whose
   * `runId` is not the current run's: one build Durable Object serves every attempt and fix round
   * of a task, so a record an earlier run left still names `review` when a fix round starts.
   */
  async setTurnSkills(runId: string, set: string, step: string | null): Promise<void> {
    await this.ctx.storage.put(TURN_SKILLS_KEY, { runId, set, step });
  }

  /**
   * Sets the run this sandbox serves before `prepare()` runs, doing what `prepare()` does with the
   * run id: `#previousRunId` from the run it served before (so the warn log at a sandbox start
   * stays accurate), `#runId`, and storage key `runId`, which `#currentRunId()` falls back to after
   * a Durable Object eviction. A caller that stores skills before `prepare()` needs it: otherwise
   * `#currentRunId()` answers an older run, and every load says this run has no skills.
   */
  async setRunId(runId: string): Promise<void> {
    this.#previousRunId = await this.#currentRunId();
    this.#runId = runId;
    await this.ctx.storage.put("runId", runId);
  }

  /**
   * The run's skills as Think's one source: Think lists it before each turn, puts the names and
   * descriptions in the system prompt and offers `activate_skill`. It reads this run's stored sets
   * alone, never GitHub or `/workspace`: the turn record's set when that record is this run's, else
   * the agent's own, `sets[this.snapshotName]`. A run with no entry of its own has no skills.
   */
  override getSkills() {
    return [skillSource("run", async () => (await this.#turnSkillSet())?.files ?? [])];
  }

  async #turnSkillSet() {
    const runId = await this.#currentRunId();
    const stored = await this.ctx.storage.get<StoredSkills>(SKILLS_KEY);
    if (runId === undefined || stored?.runId !== runId) return null;
    const record = await this.ctx.storage.get<TurnSkills>(TURN_SKILLS_KEY);
    const own = record?.runId === runId ? record : null;
    const set = own?.set ?? this.snapshotName;
    return { runId, set, step: own?.step ?? null, files: stored.sets[set] ?? [] };
  }

  /** Records a skill the turn activated, for `turn-end` and the log. */
  async #skillActivated(name: string): Promise<void> {
    if (this.#turn) addSkillLoad(this.#turn.metrics, name);
    const turn = await this.#turnSkillSet();
    log("skill-loaded", {
      runId: turn?.runId,
      agent: this.snapshotName,
      skill: name,
      set: turn?.set,
      step: turn?.step ?? null,
    });
  }

  /**
   * Runs an agent tool's sandbox operation. When it fails because the sandbox is gone (it stopped
   * since `prepare()`, or the container is no longer running after the failure), records that,
   * under the generation the call started in, before the error reaches the model, so the Workflow
   * reads the loss from the factory's own record (`sandboxLost()`), never from the model's report.
   * Only a call that started and failed on the sandbox the last finished `prepare()` started, with
   * no newer generation claimed since, records anything: a call left over from an earlier run's
   * turn, before or while a newer `prepare()` replaces its sandbox, neither marks the new sandbox
   * lost nor overwrites a loss recorded for it.
   */
  async #sandboxTool<T>(run: () => Promise<T>): Promise<T> {
    const generation = this.#generations.current();
    try {
      return await run();
    } catch (error) {
      const current =
        generation === this.#generations.current() &&
        this.ctx.storage.kv.get(PREPARED_KEY) === generation;
      if (current && (error instanceof SandboxStopped || this.sandbox.running === false)) {
        await this.ctx.storage.put(SANDBOX_LOST_KEY, generation);
        log(
          "sandbox-lost",
          { runId: await this.#currentRunId(), ...describeError(error) },
          "error",
        );
      }
      throw error;
    }
  }

  /** The repository's config, as `prepare()` read it, for the Workflow's own steps. */
  async repositoryConfig(): Promise<RepositoryConfig> {
    return await this.#currentConfig();
  }

  /**
   * Whether an agent tool found the sandbox gone that the last `prepare()` started: its workspace,
   * and the agent's change in it, are lost, which no turn in this run can recover from.
   */
  async sandboxLost(): Promise<boolean> {
    return (await this.ctx.storage.get(SANDBOX_LOST_KEY)) === this.#generations.current();
  }

  // -------------------------------------------------------------------------
  // Sandbox helpers. Public methods are called over RPC by the Workflows.

  /**
   * The coordinator's notification about a run's relay: it connected, or it stopped. The agent
   * keeps the connected flag in its storage, so `running` reads it after an eviction, and settles
   * the run's waiter, which settles a `monitor()` call a rebuilt sandbox could not have kept.
   *
   * `false` means the run is not this agent's now — a stale `prepare()` attempt — so the
   * coordinator refuses that relay and cancels its run.
   */
  async runnerNotify(runId: string, connected: boolean): Promise<boolean> {
    const mine = relayAccepted(this.#storedRunner(), runId, this.#generations.current());
    if (connected && !mine) return false;
    this.#runnerWaiters.notify(runId, connected);
    const stored = this.#storedRunner();
    if (stored.runId === runId && stored.connected !== connected) {
      this.ctx.storage.kv.put(RUNNER_KEY, { ...stored, connected });
    }
    return true;
  }

  /** The runner's state, read synchronously: `running` is read that way. */
  #storedRunner(): RunnerStoredState {
    return (
      this.ctx.storage.kv.get<RunnerStoredState>(RUNNER_KEY) ?? {
        runId: null,
        connected: false,
        attempt: null,
      }
    );
  }

  /**
   * The runner's `Sandbox`, rebuilt from the stored run id and connected flag on every read, so a
   * Durable Object that was evicted reaches the same run.
   */
  #runnerSandbox(attempt?: number): RunnerSandbox {
    return new RunnerSandbox({
      config: this.#sandboxConfig(),
      caps: deploymentCaps(this.env),
      agent: this.#agentRef(),
      ...(attempt === undefined ? {} : { attempt }),
      github: this.#runnerGitHub(),
      coordinator: this.#runnerCoordinator(),
      host: this.#runnerHost(),
    });
  }

  /** The repository's sandbox config, read synchronously for the `sandbox` getter. */
  #sandboxConfig(): RunnerSandboxConfig {
    const config =
      this.#config ?? this.ctx.storage.kv.get<RepositoryConfig>(CONFIG_KEY) ?? DEFAULT_CONFIG;
    return config.sandbox;
  }

  /** What the runner keeps in this Durable Object's storage, and what it waits on. */
  #runnerHost(): RunnerHost {
    return {
      stored: () => this.#storedRunner(),
      update: (patch) => {
        this.ctx.storage.kv.put(RUNNER_KEY, { ...this.#storedRunner(), ...patch });
      },
      signals: (runId) => this.#runnerWaiters.signals(runId),
      stopped: (runId) => this.#runnerWaiters.notify(runId, false),
      accept: (runId) => relayAccepted(this.#storedRunner(), runId, this.#generations.current()),
      assertCurrent: (attempt, action) => this.#generations.assertCurrent(attempt, action),
    };
  }

  /** The run's record names this agent's Durable Object, which the coordinator notifies. */
  #agentRef(): AgentRef {
    return {
      binding: this.#agentBinding(),
      name: this.ctx.id.name ?? this.ctx.id.toString(),
    };
  }

  /**
   * This Durable Object's own binding name, found by asking each namespace in `env` for the object
   * with this object's name and comparing ids. Read from `env` rather than from the class name,
   * which a production build may rename.
   */
  #agentBinding(): string {
    if (this.#agentBindingName !== undefined) return this.#agentBindingName;
    const name = this.ctx.id.name;
    if (name === undefined) throw new Error("This agent's Durable Object has no name.");
    const bindings = this.env as unknown as Record<string, unknown>;
    const own = this.ctx.id.toString();
    for (const [binding, value] of Object.entries(bindings)) {
      // Only the agent bindings are looked at (`BUILD_AGENT`, `PLAN_AGENT`, ...): a Workflow, a
      // queue or a service binding is reached through RPC, so touching one would call it.
      if (!binding.endsWith("_AGENT")) continue;
      if (value === null || typeof value !== "object") continue;
      const namespace = value as {
        idFromName?: unknown;
        getByName?: (name: string) => { id: { toString(): string } };
      };
      // A Durable Object namespace has both; anything else is not one.
      if (typeof namespace.idFromName !== "function" || typeof namespace.getByName !== "function") {
        continue;
      }
      let id: string;
      try {
        id = namespace.getByName(name).id.toString();
      } catch {
        continue;
      }
      if (id === own) {
        this.#agentBindingName = binding;
        return binding;
      }
    }
    throw new Error("This agent's binding is not in env.");
  }

  /** The GitHub reads and writes a runner start and destroy make, on the installation client. */
  #runnerGitHub(): RunnerGitHub {
    return {
      check: async () => {
        const { github, ref } = await this.#runnerClient();
        return await checkSandboxWorkflow(githubReads(github), ref);
      },
      ids: async () => await this.#runnerRepositoryIds(),
      dispatch: async () => {
        const { github, ref } = await this.#runnerClient();
        return await dispatchSandboxWorkflow(github, ref);
      },
      cancel: async (runId) => {
        const { github, ref } = await this.#runnerClient();
        await cancelSandboxRun(github, ref, runId);
      },
    };
  }

  /** The App's installation client on the repository this run prepares, and its ref. */
  async #runnerClient(): Promise<{ github: Octokit; ref: RepoRef }> {
    const ref = parseRepo(await this.#currentRepo());
    const { github } = await connectApp(appCredentials(this.env), ref);
    return { github, ref };
  }

  /** The repository's and its owner's numeric ids, read once and kept for this object. */
  async #runnerRepositoryIds(): Promise<RunnerRepositoryIds> {
    if (this.#runnerRepository !== undefined) return this.#runnerRepository;
    const { github, ref } = await this.#runnerClient();
    this.#runnerRepository = await repositoryIds(github, ref);
    return this.#runnerRepository;
  }

  /** The repository this run prepares, which the runner's GitHub calls name. */
  async #currentRepo(): Promise<string> {
    this.#repo ??= await this.ctx.storage.get<string>(SANDBOX_REPO_KEY);
    if (this.#repo === undefined) {
      throw new Error("The sandbox's repository is unknown: prepare() has not run.");
    }
    return this.#repo;
  }

  /** The repository's coordinator, keyed by the repository's numeric id, reached over RPC. */
  #runnerCoordinator(): RunnerCoordinatorPort {
    const stub = async () =>
      runnerCoordinator(this.env, (await this.#runnerRepositoryIds()).repositoryId);
    return {
      reserve: async (maxJobs) => await (await stub()).reserve(maxJobs),
      record: async (slot, run) => await (await stub()).record(slot, run),
      release: async (slot) => await (await stub()).release(slot),
      exec: async (runId, request) => await (await stub()).exec(runId, request),
      stop: async (runId) => await (await stub()).stop(runId),
      idle: async (runId, durationMs) => await (await stub()).idle(runId, durationMs),
    };
  }

  /**
   * Starts a fresh sandbox for a new run from `source`. A sandbox still running from an earlier
   * run or attempt is destroyed first, never reused: processes it left running (a pull request's
   * install script, say) could read the clone token from the next clone, and could end up in a
   * snapshot. Only `prepare()` starts the sandbox; see `#runningSandbox()`. A stale `attempt`
   * starts nothing, so it cannot destroy a newer attempt's sandbox.
   */
  async #startSandbox(
    source: SandboxSource,
    kind: "tools" | "environment",
    attempt: number,
  ): Promise<void> {
    // The backend the repository's config chose, and whether this deployment allows it. A
    // deployment that allows only runners needs no container binding at all, so the container is
    // never touched on that path; a container ask where none is declared fails with
    // `NO_CONTAINER_REASON` from `ContainerSandbox`.
    const config = await this.#currentConfig();
    this.#generations.assertCurrent(attempt, "sandbox start");
    const backend = config.sandbox.backend;
    const refusal = sandboxRefusal(backend, deploymentCaps(this.env));
    if (refusal !== null) throw new Error(`The sandbox cannot start: ${refusal}.`);
    // Whatever an earlier run left, in whichever backend it ran.
    await this.#discardSandbox(attempt);
    // A destroy that a stale attempt started before this attempt claimed its generation could
    // still tear down the container started below; let it finish first.
    await this.#destroys.settled(DESTROY_TIMEOUT_MS);
    // The getter reads this synchronously, so it builds the backend asked for from here on.
    this.ctx.storage.kv.put(SANDBOX_BACKEND_KEY, backend);
    const sandbox = backend === "runner" ? this.#runnerSandbox(attempt) : this.sandbox;
    if (sandbox.running) throw new Error("The previous sandbox is still running.");
    // `ContainerSandbox.start()` is synchronous, so nothing can claim a newer generation or
    // start a destroy between this check and it. A backend that dispatches first resolves later,
    // and the start checks the generation again after each of its awaits.
    this.#generations.assertCurrent(attempt, "sandbox start");
    const snapshot = source.from === "snapshot" ? source.snapshot : undefined;
    if (backend === "runner") {
      // A runner starts no container and restores no snapshot: it checks the workflow, takes a
      // slot and dispatches, and the relay dials back.
      await sandbox.start({ enableInternet: true });
    } else {
      // Internet is needed for git clone and the npm registry. No env or secrets are passed in.
      await sandbox.start({
        ...(snapshot ? { snapshot: snapshot.id } : { image: SANDBOX_IMAGE }),
        instance: containerInstance(this.#sandboxInstance ?? DEFAULT_CONFIG.instance),
        // The image's default command exits immediately, which stops the container and kills
        // every exec (exit 137). Keep it alive; commands run through `exec`.
        entrypoint: ["sleep", "infinity"],
        enableInternet: true,
      });
    }
    const startedAt = Date.now();
    this.ctx.storage.kv.put(SANDBOX_STARTED_KEY, startedAt);
    this.#watchSandbox(sandbox, startedAt);
    log("sandbox-start", {
      runId: await this.#currentRunId(),
      backend,
      source: backend === "runner" ? "runner" : snapshot ? `${kind}-snapshot` : "image",
      snapshotId: snapshot?.id,
      snapshotAgeMs: snapshot ? Date.now() - snapshot.createdAt : undefined,
    });
  }

  /**
   * Destroys the sandbox an earlier run left, in whichever backend it ran, and waits for it to
   * exit. A destroy the container cannot take back is bounded, so one that never settles fails
   * here fast, not at the step timeout. A stale `attempt` destroys nothing.
   */
  async #discardSandbox(attempt: number): Promise<void> {
    const sandbox = this.sandbox;
    this.#generations.assertCurrent(attempt, "sandbox start");
    if (!sandbox.running) return;
    log(
      "sandbox-discarded",
      { runId: await this.#currentRunId(), previousRunId: this.#previousRunId },
      "warn",
    );
    this.#generations.assertCurrent(attempt, "sandbox start");
    await withTimeout(
      this.#destroySandbox(sandbox),
      DESTROY_TIMEOUT_MS,
      "Destroying the previous sandbox",
    );
    // destroy() stops the container immediately, but `running` may lag behind it; monitor()
    // settles once it has exited (rejecting if it exited with an error, which is expected).
    // Bound the wait, so a container that never exits fails here fast, not at the step timeout.
    if (sandbox.running) {
      await Promise.race([sandbox.monitor().catch(() => {}), scheduler.wait(DESTROY_WAIT_MS)]);
    }
    if (sandbox.running) throw new Error("The previous sandbox is still running.");
  }

  /**
   * Starts a fresh sandbox with the tools installed: from the class's tools snapshot when
   * `chooseSandboxSource()` allows, otherwise from the image, saving a new tools snapshot right
   * after the bootstrap. Returns when the tools it has were installed. A runner restores no
   * snapshot and saves none: its workflow mounts the toolchain, and every job starts fresh.
   */
  async #startTools(
    phases: Phases,
    attempt: number,
    deadline?: Deadline,
  ): Promise<{ toolsCreatedAt: number }> {
    const registry = snapshotRegistry(this.env);
    const key = await snapshotKey();
    const bootstrapTimeout = () => deadline?.seconds(BOOTSTRAP_TIMEOUT_S) ?? BOOTSTRAP_TIMEOUT_S;
    const runner = (await this.#currentConfig()).sandbox.backend === "runner";
    let source: SandboxSource = runner
      ? { from: "image" }
      : chooseSandboxSource(await registry.get(this.#snapshotRegistryName()), key, Date.now());
    await phases.time("start", () => this.#startSandbox(source, "tools", attempt));
    try {
      await phases.time("bootstrap", () => this.#bootstrap(attempt, bootstrapTimeout()));
    } catch (error) {
      // A newer attempt destroying this sandbox is no reason to drop the snapshot.
      this.#generations.assertCurrent(attempt, "snapshot-restore fallback");
      if (source.from !== "snapshot") throw error;
      const restored = source.snapshot;
      // The snapshot expired or does not restore; rebuild from the image.
      log(
        "snapshot-restore-failed",
        { runId: await this.#currentRunId(), snapshotId: restored.id, error: String(error) },
        "warn",
      );
      source = { from: "image" };
      await phases.time("start", () => this.#startSandbox(source, "tools", attempt));
      await phases.time("bootstrap", () => this.#bootstrap(attempt, bootstrapTimeout()));
      // Only now blame the snapshot: had the image failed too, the error was not the
      // snapshot's (a network error, say), and the class-wide snapshot stays. A transient
      // restore error that cleared before the image attempt still drops a good snapshot; we
      // accept that, since nothing tells it apart from a broken snapshot, and keeping a broken
      // one would cost every run a failed restore. The image start below saves a replacement,
      // so only a failed save leaves the next run without one, and that run is just slower.
      await registry.deleteIf(this.#snapshotRegistryName(), restored.id);
    }
    if (source.from === "snapshot") return { toolsCreatedAt: source.snapshot.createdAt };
    // Snapshot the tools only, before any repository files exist, so restores start clean.
    if (!runner && shouldSaveSnapshot(source)) {
      await phases
        .time("toolsSnapshot", () =>
          this.#saveSnapshot(
            this.#snapshotRegistryName(),
            { key },
            attempt,
            Math.min(SNAPSHOT_TIMEOUT_MS, deadline?.remainingMs() ?? SNAPSHOT_TIMEOUT_MS),
          ),
        )
        .catch(async (error: unknown) => {
          if (error instanceof StaleAttempt) throw error;
          // A newer attempt destroying this sandbox fails the snapshot with a container error.
          this.#generations.assertCurrent(attempt, "snapshot");
          // A missing cache only makes the next run slower; do not fail this one.
          log(
            "snapshot-save-failed",
            { runId: await this.#currentRunId(), error: String(error) },
            "warn",
          );
        });
    }
    return { toolsCreatedAt: Date.now() };
  }

  /**
   * The running sandbox. Throws if it stopped since `prepare()`: starting a new one here
   * would silently run later steps without the clone and the agent's changes.
   */
  #runningSandbox(): Sandbox {
    const sandbox = this.sandbox;
    if (!sandbox.running) {
      throw new SandboxStopped(
        "The sandbox stopped since prepare(); its workspace is gone. Rerun the workflow.",
      );
    }
    return sandbox;
  }

  /**
   * Snapshots the sandbox for later runs to restore, and stores it under `name`. Call it only on
   * a sandbox that `prepare()` just started, before any untrusted code ran in it: right after the
   * bootstrap of an image start (`shouldSaveSnapshot()`), or right after the repository's setup
   * ran on the default branch. Bounded by `timeoutMs`, so a slow snapshot fails here instead of
   * using up the prepare step. A stale `attempt` neither takes nor stores one.
   */
  async #saveSnapshot(
    name: string,
    fields: Pick<StoredSnapshot, "key" | "toolsCreatedAt">,
    attempt: number,
    timeoutMs = SNAPSHOT_TIMEOUT_MS,
  ): Promise<StoredSnapshot> {
    const started = Date.now();
    const sandbox = this.#runningSandbox();
    this.#generations.assertCurrent(attempt, "snapshot");
    const snapshot = await withTimeout(sandbox.snapshot({ name }), timeoutMs, "Container snapshot");
    if (this.#generations.current() !== attempt) {
      // The Container binding cannot delete a snapshot; an unregistered one expires on its own.
      log("snapshot-orphaned", {
        runId: await this.#currentRunId(),
        name,
        snapshotId: snapshot.id,
      });
      this.#generations.assertCurrent(attempt, "snapshot");
    }
    const stored: StoredSnapshot = {
      id: snapshot.id,
      ...fields,
      createdAt: Date.now(),
      size: snapshot.size,
    };
    const replaced = await snapshotRegistry(this.env).put(name, stored);
    if (replaced && replaced.id !== stored.id && sandbox.deleteSnapshot) {
      // The platform caps the snapshots a project keeps, so the one this replaces goes now.
      await sandbox.deleteSnapshot(replaced.id).catch(async (error: unknown) =>
        log(
          "snapshot-delete-failed",
          {
            runId: await this.#currentRunId(),
            name,
            snapshotId: replaced.id,
            error: String(error),
          },
          "warn",
        ),
      );
    }
    log("snapshot-saved", {
      runId: await this.#currentRunId(),
      name,
      snapshotId: stored.id,
      sizeBytes: stored.size,
      durationMs: Date.now() - started,
    });
    return stored;
  }

  /**
   * The registry name of this class's tools snapshot, and the prefix of its environment
   * snapshots. A container snapshot restores only into its own class's container, so each class
   * keeps its own. On a Void platform every agent shares one image, and the project keeps 10
   * snapshots in all, so the classes share theirs.
   */
  #snapshotRegistryName(): string {
    return voidSandboxes() ? VOID_SNAPSHOT_NAME : this.snapshotName;
  }

  /** The current run's ID, from memory or (after the Durable Object restarted) storage. */
  async #currentRunId(): Promise<string | undefined> {
    this.#runId ??= await this.ctx.storage.get<string>("runId");
    return this.#runId;
  }

  /**
   * The repository's config, from memory or storage. Set by `prepare`; every default for a run
   * that has not prepared one.
   */
  async #currentConfig(): Promise<RepositoryConfig> {
    this.#config ??= (await this.ctx.storage.get<RepositoryConfig>(CONFIG_KEY)) ?? DEFAULT_CONFIG;
    return this.#config;
  }

  /** The repository environment's `env`, from memory or storage. Set by `prepare`. */
  async #currentSandboxEnv(): Promise<Record<string, string>> {
    this.#sandboxEnv ??= (await this.ctx.storage.get<Record<string, string>>("sandboxEnv")) ?? {};
    return this.#sandboxEnv;
  }

  /**
   * Sets the repository's config every later step reads: its checks (`verify()`), its pull
   * request rules and the bots its branches tolerate. A stale `attempt` sets nothing.
   */
  async #setConfig(config: RepositoryConfig, attempt: number): Promise<void> {
    this.#generations.assertCurrent(attempt, "config");
    this.#config = config;
    await this.ctx.storage.put(CONFIG_KEY, config);
  }

  /**
   * Sets the `env` every later command gets: the repository environment's from its setup on,
   * and none for the bootstrap, the tools snapshot, or a run whose environment was skipped or
   * failed. A stale `attempt` sets nothing, so it cannot change a newer attempt's `env`.
   */
  async #setSandboxEnv(env: Record<string, string>, attempt: number): Promise<void> {
    this.#generations.assertCurrent(attempt, "sandbox env");
    this.#sandboxEnv = env;
    await this.ctx.storage.put("sandboxEnv", env);
  }

  /**
   * Sets the models this run's turns call (`models`), from `chooseModels()`, which logged the
   * choice. A stale `attempt` sets nothing, so it cannot change a newer attempt's models.
   */
  async #setModels(choice: ModelChoice, attempt: number): Promise<void> {
    this.#generations.assertCurrent(attempt, "models");
    this.#models = choice;
    await this.ctx.storage.put(MODELS_KEY, choice);
  }

  async #exec(
    argv: string[],
    options: {
      /**
       * The `prepare()` attempt running the command. A stale one fails without touching the
       * container, and never sees the output of a command that ran into a newer attempt's start.
       */
      attempt?: number;
      cwd?: string;
      /** Extra environment for this command only. Never logged. */
      env?: Record<string, string>;
      /** Leave out the repository environment's `env`, as for commands carrying the token. */
      withoutRepoEnv?: boolean;
      stdin?: string;
      timeoutSeconds?: number;
      /**
       * The exact strings to mask in this command's output, such as the clone token a fetch
       * carries. A backend that runs the command elsewhere (`RunnerSandbox`) sends these
       * strings, never key names.
       */
      mask?: string[];
      /** Who ran the command, for the log: a factory step or one of the agent's tools. */
      source?: string;
      /** Leave stdout out of the log, for commands whose output is file contents. */
      quietStdout?: boolean;
    } = {},
  ): Promise<CommandResult> {
    const started = Date.now();
    const action = argv.slice(0, 2).join(" ");
    const sandbox = this.#runningSandbox();
    // The repository's `env` is validated to never name a SANDBOX_ENV variable or GIT_*.
    const env = {
      ...(options.withoutRepoEnv ? {} : await this.#currentSandboxEnv()),
      ...SANDBOX_ENV,
      ...options.env,
    };
    this.#generations.assertCurrent(options.attempt, action);
    await sandbox.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    const cwd = options.cwd ?? WORKSPACE;
    const timeoutSeconds = options.timeoutSeconds ?? COMMAND_TIMEOUT_S;
    // Checked again right before the `exec()` call, after the last await.
    this.#generations.assertCurrent(options.attempt, action);
    const result = await sandbox.exec(argv, {
      cwd,
      env,
      stdin: options.stdin,
      timeoutSeconds,
      ...(options.mask === undefined ? {} : { mask: options.mask }),
    });
    log(
      "exec",
      {
        runId: await this.#currentRunId(),
        source: options.source ?? "factory",
        argv,
        cwd,
        exitCode: result.exitCode,
        durationMs: Date.now() - started,
        stdinChars: options.stdin?.length,
        stdout: options.quietStdout
          ? `[${result.stdout.length} characters omitted]`
          : truncateTail(result.stdout, LOG_OUTPUT_CHARS),
        stderr: truncateTail(result.stderr, LOG_OUTPUT_CHARS),
      },
      result.exitCode === 0 ? "info" : "warn",
    );
    // A newer attempt may have destroyed the container under this command; drop its result.
    this.#generations.assertCurrent(options.attempt, action);
    return result;
  }

  /** The build cache's commands, in the sandbox this attempt started (`src/build-cache.ts`). */
  #cacheExec(attempt: number): CacheExec {
    return (argv, options) => this.#exec(argv, { attempt, ...options, source: "build-cache" });
  }

  /**
   * The deployment's build cache bucket, narrowed to what `src/build-cache.ts` uses: an object's
   * size, a range of its bytes, and a multipart upload. A part crosses at a time, so a cache
   * larger than a Worker's memory still moves. Null when the deployment binds no `BUILD_CACHE`
   * (production binds none: the factory provisions nothing outside Void), so nothing is warmed
   * or restored.
   */
  #cacheBucket(): CacheBucket | null {
    const bucket = (this.env as { BUILD_CACHE?: R2Bucket }).BUILD_CACHE;
    if (bucket === undefined) return null;
    return {
      async head(key) {
        const object = await bucket.head(key);
        return object ? { size: object.size } : null;
      },
      async get(key, range) {
        const object = await bucket.get(key, { range });
        if (!object || !("arrayBuffer" in object)) return null;
        return { bytes: new Uint8Array(await object.arrayBuffer()) };
      },
      async createUpload(key) {
        const upload = await bucket.createMultipartUpload(key);
        return {
          async part(number, bytes) {
            const uploaded = await upload.uploadPart(number, bytes);
            return uploaded.etag;
          },
          async complete(parts) {
            await upload.complete(
              parts.map((part) => ({ partNumber: part.number, etag: part.etag })),
            );
          },
          async abort() {
            await upload.abort();
          },
        };
      },
    };
  }

  /** The agent's `run_command`: a login shell, and output cut to what fits in a turn. */
  async #runCommand(command: string, timeoutSeconds?: number): Promise<CommandResult> {
    const result = await this.#exec(["bash", "-lc", command], {
      timeoutSeconds,
      source: "run_command",
    });
    return {
      exitCode: result.exitCode,
      stdout: truncateTail(result.stdout, MAX_OUTPUT_CHARS),
      stderr: truncateTail(result.stderr, MAX_OUTPUT_CHARS),
    };
  }

  #assertOk(step: string, result: CommandResult): void {
    if (result.exitCode !== 0) {
      throw new Error(
        `${step} failed with exit code ${result.exitCode}\n${truncateTail(result.stdout + result.stderr, 4000)}`,
      );
    }
  }

  async #bootstrap(attempt: number, timeoutSeconds = BOOTSTRAP_TIMEOUT_S): Promise<void> {
    this.#assertOk(
      "bootstrap",
      await this.#exec(["sh", "-c", BOOTSTRAP_SCRIPT], { attempt, cwd: "/", timeoutSeconds }),
    );
  }

  /**
   * Starts a fresh sandbox holding the target repository, checked out and installed.
   *
   * With a repository environment (`options.environment`), the sandbox restores the
   * repository's environment snapshot, building it first when it is missing or stale, then
   * fetches the default branch's head. Without one, or when the environment fails, it starts
   * from the tools snapshot and clones afresh. Either way it then checks out the pull request,
   * if any, restores the repository's build cache when it configures one (`build_cache`), and
   * runs `vp install`, which on a restored environment only installs what changed.
   *
   * On the runner backend there is no snapshot at all: the sandbox workflow's own setup steps took
   * the environment's place, so `setup` is unused there, and nothing is saved or restored. Prepare
   * still starts the runner and runs the same bootstrap, then moves the checkout the workflow
   * mounted at `/workspace` to the run's commit — or to the pull request's head — with the clone
   * token (`runnerCheckoutSteps()`), cloning the repository itself when that checkout is missing.
   *
   * `cloneToken` (a read-only token for private repositories) reaches only the `git clone` and
   * `git fetch` processes, through git's environment config: it is not in argv, `.git/config`
   * or any file, so later commands, the agent, and snapshots cannot see it. Those processes run
   * the system git with a fixed PATH, without hooks, global or system git config, or the
   * repository's `env` (`TOKEN_GIT`, `TOKEN_GIT_ENV`). A restored environment's setup ran as
   * root and could still have changed git or its TLS stack; that is accepted, since the token
   * only reads this repository and the workflow revokes it after this returns.
   *
   * Each call claims a new generation before anything else, which makes any earlier call that is
   * still running (a Workflows attempt that timed out) fail at its next sandbox operation.
   */
  async prepare(
    repo: string,
    runId: string,
    cloneToken?: string,
    options: PrepareOptions = {},
  ): Promise<Prepared> {
    const attempt = this.#generations.claim();
    await this.setRunId(runId);
    // The repository this run's sandbox holds: the runner's GitHub calls name it, and a Durable
    // Object that restarts mid-run still knows it.
    this.#repo = repo;
    await this.ctx.storage.put(SANDBOX_REPO_KEY, repo);
    // The models this run's turns call, resolved once from the factory's `FACTORY_MODELS` and the
    // repository's `.agents/models.json`, and logged as `models-chosen`.
    await this.#setModels(
      chooseModels({
        agent: this.snapshotName,
        runId,
        code: this.codeModels,
        factory: this.env.FACTORY_MODELS,
        repository: options.repositoryModels ?? null,
      }),
      attempt,
    );
    const request = options.environment;
    // The repository's config, from the environment file the prepare step read: its instance,
    // build limit, checks and pull request rules. A repository without one keeps every default.
    const config: RepositoryConfig = request?.environment ?? DEFAULT_CONFIG;
    const limits = sandboxLimits(config, deploymentCaps(this.env));
    const capped =
      limits.instance !== config.instance || limits.buildMs !== config.build_timeout_ms;
    log(
      "sandbox-limits",
      {
        runId,
        instance: limits.instance,
        buildMs: limits.buildMs,
        requestedInstance: config.instance,
        requestedBuildMs: config.build_timeout_ms,
      },
      capped ? "warn" : "info",
    );
    this.#sandboxInstance = limits.instance;
    this.#buildMs = limits.buildMs;
    // The config every later step reads, `verify()` included.
    await this.#setConfig(config, attempt);
    // The repository's env applies from its setup on (`#startEnvironment()`), never earlier.
    await this.#setSandboxEnv({}, attempt);
    const phases = new Phases();
    const gitEnv = tokenGitEnv(cloneToken);
    // The backend the repository's config chose; `#startSandbox()` checks the deployment allows
    // it. A runner starts no container, restores and saves no snapshot, and moves the checkout its
    // workflow mounted instead of cloning the repository.
    const runner = config.sandbox.backend === "runner";

    const environment = request
      ? await this.#startEnvironment(repo, request, gitEnv, phases, attempt)
      : "none";
    /** The runner's base commit, read before its pull request moved the checkout. */
    let runnerBase: string | undefined;
    if (runner) {
      // Nothing to restore and nothing to save: `#startEnvironment()` or `#startTools()` started
      // the runner and ran the bootstrap, and the checkout below is all that is left.
      if (environment === "none") await this.#startTools(phases, attempt);
      runnerBase = await phases.time("checkout", () =>
        this.#runnerCheckout(repo, request, options, cloneToken, attempt),
      );
    } else if (request && (environment === "restored" || environment === "built")) {
      // The snapshot holds the default branch at `request.commit`; move it to the branch's head.
      await phases.time("fetch", () =>
        this.#moveToBranchHead(request.defaultBranch, options.history ?? false, gitEnv, attempt),
      );
    } else {
      await this.#startTools(phases, attempt);
      this.#assertOk(
        "clean workspace",
        await this.#exec(["rm", "-rf", WORKSPACE], { attempt, cwd: "/" }),
      );
      const clone = await phases.time("clone", () =>
        this.#exec(
          [
            ...TOKEN_GIT,
            "clone",
            ...(options.history ? ["--single-branch"] : ["--depth=1"]),
            "--",
            `https://github.com/${repo}.git`,
            WORKSPACE,
          ],
          { attempt, cwd: "/", env: gitEnv, withoutRepoEnv: true, timeoutSeconds: FETCH_TIMEOUT_S },
        ),
      );
      this.#assertOk("git clone", clone);
    }
    // Automatic repacking can stall a single `git blame` for many minutes.
    this.#assertOk("git config", await this.#exec(["git", "config", "gc.auto", "0"], { attempt }));
    // The commit the change is made on: the default branch's head, which on the runner is where
    // `#runnerCheckout()` left the workspace before it moved to the pull request's head.
    const baseSha = runnerBase ?? (await this.#revParse("HEAD", attempt));
    // The runner's own checkout already fetched and verified the pull request (`#runnerCheckout()`).
    const pullRequest = runner ? undefined : pullRequestOf(options.pullRequest);
    if (pullRequest !== undefined) {
      const { number, sha } = pullRequest;
      // GitHub keeps every pull request's head under refs/pull/, forks included.
      const ref = `refs/remotes/origin/pull/${number}`;
      const fetch = await phases.time("fetch", () =>
        this.#exec(
          [...TOKEN_GIT, "fetch", "--no-tags", "origin", `+refs/pull/${number}/head:${ref}`],
          { attempt, env: gitEnv, withoutRepoEnv: true, timeoutSeconds: FETCH_TIMEOUT_S },
        ),
      );
      this.#assertOk("git fetch", fetch);
      const fetched = await this.#revParse(ref, attempt);
      if (fetched !== sha) {
        throw new Error(`Pull request #${number} is now at ${fetched}, not ${sha}.`);
      }
      this.#assertOk(
        "git checkout",
        await this.#exec(["git", "checkout", "--quiet", "--detach", sha], { attempt }),
      );
    }
    // Every sandbox start gets the repository's warmed build cache before the agent runs, and
    // before the install, so the install has what the cache holds; a missing or failed restore
    // only makes this run slower.
    const restoreBucket = this.#cacheBucket();
    if (request && request.environment.build_cache.paths.length > 0 && restoreBucket !== null) {
      const cacheKey = await environmentKey(await snapshotKey(), repo, request);
      const restored = await phases.time("cacheRestore", () =>
        restoreBuildCache({
          exec: this.#cacheExec(attempt),
          bucket: restoreBucket,
          repo,
          key: cacheKey,
          workspace: WORKSPACE,
          remainingMs: cacheBudget(CACHE_RESTORE_MS),
        }).catch((error: unknown) => ({ status: "failed" as const, error: String(error) })),
      );
      log(
        "build-cache-restore",
        { runId, repo, key: cacheKey, ...restored },
        restored.status === "failed" ? "warn" : "info",
      );
    }
    const install = await phases.time("install", () =>
      this.#exec(["vp", "install"], { attempt, timeoutSeconds: 900 }),
    );
    this.#assertOk("vp install", install);
    log("prepare-phases", { runId, environment, ...phases.durations });
    const headSha = await this.#revParse("HEAD", attempt);
    // The sandbox an agent tool may now find gone (`#sandboxTool()`).
    this.#generations.assertCurrent(attempt, "prepare");
    this.ctx.storage.kv.put(PREPARED_KEY, attempt);
    return { headSha, baseSha };
  }

  /**
   * Starts the sandbox from the repository's environment snapshot, building the snapshot first
   * when `chooseEnvironmentStart()` says so, and applies the environment's `env`. Returns how it
   * went; on anything but "restored" or "built", no sandbox is left running, `env` is not
   * applied, and the caller starts from the tools snapshot. A failed build, or a fresh snapshot
   * that does not restore, is recorded by key, so runs skip it for a while (`buildRetryMs()`).
   *
   * On the runner backend it returns "runner": `chooseEnvironmentStart()` never restores and never
   * builds there, so the registry is not even read, and the runner is started with the same
   * bootstrap and the environment's `env`, and nothing saved.
   */
  async #startEnvironment(
    repo: string,
    request: EnvironmentRequest,
    gitEnv: Record<string, string>,
    phases: Phases,
    attempt: number,
  ): Promise<"restored" | "built" | "skipped" | "failed" | "runner"> {
    const runId = await this.#currentRunId();
    const backend = (await this.#currentConfig()).sandbox.backend;
    const registry = snapshotRegistry(this.env);
    const name = environmentSnapshotName(this.#snapshotRegistryName(), repo);
    const key = await environmentKey(await snapshotKey(), repo, request);
    const failure = backend === "runner" ? null : await registry.getBuildFailure(name);
    const stored = backend === "runner" ? null : await registry.get(name);
    const start = chooseEnvironmentStart(stored, failure, key, Date.now(), backend);
    if (start.action === "runner") {
      // The workflow's own setup steps took the environment's place, so `setup` is unused here:
      // one start, the same bootstrap, and the environment's `env`, with nothing saved or restored.
      await phases.time("start", () =>
        this.#startSandbox({ from: "image" }, "environment", attempt),
      );
      await phases.time("bootstrap", () => this.#bootstrap(attempt));
      await this.#setSandboxEnv(request.environment.env ?? {}, attempt);
      log("environment", { runId, name, key, backend, action: start.action });
      return "runner";
    }
    if (start.action === "skip") {
      log("environment-skipped", { runId, name, key, reason: start.reason }, "warn");
      return "skipped";
    }
    // Recording is best effort: a registry error must not turn a fallback into a failed step.
    const recordFailure = async (): Promise<number | string> => {
      const recorded = recordBuildFailure(failure, key, Date.now());
      try {
        await registry.putBuildFailure(name, recorded);
        return recorded.count;
      } catch (error) {
        return `not recorded: ${String(error)}`;
      }
    };
    let snapshot: StoredSnapshot;
    if (start.action === "restore") {
      snapshot = start.snapshot;
    } else {
      const deadline = new Deadline(this.#buildMs ?? DEFAULT_CONFIG.build_timeout_ms);
      try {
        snapshot = await this.#buildEnvironment(repo, request, name, key, gitEnv, phases, {
          attempt,
          deadline,
        });
      } catch (error) {
        this.#generations.assertCurrent(attempt, "environment-build-failed");
        await this.#setSandboxEnv({}, attempt);
        // The tools start destroys a sandbox left running, so a failed destroy only gets logged.
        const destroyError = await bestEffort(() => this.#destroy(attempt));
        log(
          "environment-build-failed",
          {
            runId,
            name,
            key,
            timedOut: error instanceof BuildTimedOut || deadline.expired,
            failures: await recordFailure(),
            error: String(error),
            destroyError,
          },
          "warn",
        );
        return "failed";
      }
    }
    try {
      await phases.time("restore", () =>
        this.#startSandbox({ from: "snapshot", snapshot }, "environment", attempt),
      );
      await phases.time("bootstrap", () => this.#bootstrap(attempt));
      const head = await this.#revParse("HEAD", attempt);
      if (head !== request.commit && start.action === "build") {
        throw new Error(`The environment snapshot is at ${head}, not ${request.commit}.`);
      }
    } catch (error) {
      this.#generations.assertCurrent(attempt, "environment-restore-failed");
      // A fresh build applied the env; the fallback runs without it.
      await this.#setSandboxEnv({}, attempt);
      const deleteError = await bestEffort(() => registry.deleteIf(name, snapshot.id));
      const destroyError = await bestEffort(() => this.#destroy(attempt));
      log(
        "environment-restore-failed",
        {
          runId,
          name,
          snapshotId: snapshot.id,
          // A snapshot this run just built that does not restore would be rebuilt by every run.
          failures: start.action === "build" ? await recordFailure() : undefined,
          error: String(error),
          deleteError,
          destroyError,
        },
        "warn",
      );
      return "failed";
    }
    if (start.action === "build" && failure) {
      // A later failure with this key starts counting afresh.
      await registry.deleteBuildFailure(name).catch((error: unknown) => {
        log("environment-failure-not-cleared", { runId, name, error: String(error) }, "warn");
      });
    }
    await this.#setSandboxEnv(request.environment.env ?? {}, attempt);
    log("environment", { runId, name, key, action: start.action, snapshotId: snapshot.id });
    return start.action === "build" ? "built" : "restored";
  }

  /**
   * Builds and stores the repository's environment snapshot within `deadline`: a fresh sandbox
   * with the tools, the default branch's `request.commit` fetched with the clone token, then the
   * setup script, run without it and with the environment's `env`. Nothing untrusted has run by
   * then: the commit, the file and the setup all come from the default branch. Before the
   * snapshot, the build warms the repository's build cache: it uploads the configured paths
   * (`build_cache`) once per key and removes them from the workspace, so the cache is where a
   * run gets them and the snapshot holds none. `#cleanGitDir()` then removes the git config and
   * hooks the setup left, so a restored workspace starts like a fresh clone. The sandbox is
   * destroyed afterwards, so no process the setup left running survives into the run, which
   * restores the snapshot like any later run.
   */
  async #buildEnvironment(
    repo: string,
    request: EnvironmentRequest,
    name: string,
    key: string,
    gitEnv: Record<string, string>,
    phases: Phases,
    { attempt, deadline }: { attempt: number; deadline: Deadline },
  ): Promise<StoredSnapshot> {
    if (!FULL_SHA.test(request.commit)) throw new Error(`Invalid commit ${request.commit}`);
    // The tools are bootstrapped and snapshotted without the repository's env.
    const { toolsCreatedAt } = await this.#startTools(phases, attempt, deadline);
    await phases.time("clone", async () => {
      this.#assertOk(
        "clean workspace",
        await this.#exec(["rm", "-rf", WORKSPACE], { attempt, cwd: "/" }),
      );
      this.#assertOk(
        "git init",
        await this.#exec(["git", "init", "--quiet", WORKSPACE], { attempt, cwd: "/" }),
      );
      this.#assertOk(
        "git remote",
        await this.#exec(["git", "remote", "add", "origin", `https://github.com/${repo}.git`], {
          attempt,
        }),
      );
      this.#assertOk(
        "git fetch",
        await this.#exec(
          [...TOKEN_GIT, "fetch", "--depth=1", "--no-tags", "origin", request.commit],
          {
            attempt,
            env: gitEnv,
            withoutRepoEnv: true,
            timeoutSeconds: deadline.seconds(FETCH_TIMEOUT_S),
          },
        ),
      );
      this.#assertOk(
        "git checkout",
        await this.#exec(["git", "checkout", "--quiet", "--detach", request.commit], { attempt }),
      );
    });
    await this.#setSandboxEnv(request.environment.env ?? {}, attempt);
    // Leave the snapshot time to run.
    const setupLimitS = deadline.seconds(Number.MAX_SAFE_INTEGER, SNAPSHOT_RESERVE_MS);
    const setupStarted = Date.now();
    const setup = await phases.time("setup", () =>
      this.#exec(["bash", "-e", "-c", request.environment.setup], {
        attempt,
        timeoutSeconds: setupLimitS,
        source: "environment-setup",
      }),
    );
    if (setup.exitCode !== 0) {
      // `timeout` exits 124 when it stopped the command, 137 when it had to kill it; a setup
      // that exits with either code itself before its limit did not time out.
      const timedOut =
        (setup.exitCode === 124 || setup.exitCode === 137) &&
        Date.now() - setupStarted >= setupLimitS * 1000;
      throw new (timedOut ? BuildTimedOut : Error)(
        `setup ${timedOut ? "ran out of time" : `failed with exit code ${setup.exitCode}`}\n${truncateTail(setup.stdout + setup.stderr, 4000)}`,
      );
    }
    // The cache is where a run gets the paths it warms, so none of them may enter the snapshot:
    // the build uploads them once per key, then takes them out of the workspace.
    // Without a bucket nothing is warmed, but the paths still leave the workspace.
    const cachePaths = request.environment.build_cache.paths;
    const warmBucket = this.#cacheBucket();
    if (cachePaths.length > 0 && warmBucket === null) {
      log("build-cache-warm", { runId: await this.#currentRunId(), repo, key, status: "unbound" });
      this.#assertOk(
        "clean build cache",
        await this.#exec(["rm", "-rf", "--", ...cachePaths], { attempt }),
      );
    }
    if (cachePaths.length > 0 && warmBucket !== null) {
      const warm = await phases.time("cacheWarm", () =>
        warmBuildCache({
          exec: this.#cacheExec(attempt),
          bucket: warmBucket,
          repo,
          key,
          paths: cachePaths,
          workspace: WORKSPACE,
          maxBytes: deploymentCaps(this.env).maxCacheBytes,
          // The snapshot comes next, so the warm stops before its reserve is spent.
          remainingMs: () => (deadline.expired ? 0 : deadline.remainingMs() - SNAPSHOT_RESERVE_MS),
        }).catch((error: unknown) => ({ status: "failed" as const, error: String(error) })),
      );
      log(
        "build-cache-warm",
        { runId: await this.#currentRunId(), repo, key, ...warm },
        warm.status === "failed" ? "warn" : "info",
      );
      this.#assertOk(
        "clean build cache",
        await this.#exec(["rm", "-rf", "--", ...cachePaths], { attempt }),
      );
    }
    await this.#cleanGitDir(attempt);
    const stored = await phases.time("envSnapshot", () =>
      this.#saveSnapshot(
        name,
        { key, toolsCreatedAt },
        attempt,
        Math.min(SNAPSHOT_TIMEOUT_MS, deadline.remainingMs()),
      ),
    );
    await this.#destroy(attempt);
    return stored;
  }

  /**
   * Puts the workspace's `.git` back to what the build wrote before it is snapshotted: removes
   * every local config key the setup added (`unexpectedGitConfig()`, such as a `core.hooksPath`
   * from a `prepare` script or an `http.proxy`) and every hook. Throws, so nothing is
   * snapshotted, if `.git` is not a plain directory or the config still holds other keys.
   */
  async #cleanGitDir(attempt: number): Promise<void> {
    // System tools by absolute path and a fixed PATH: the setup could write to $VP_HOME/bin.
    const system = { attempt, env: TOKEN_GIT_ENV, withoutRepoEnv: true };
    this.#assertOk(
      "check .git",
      await this.#exec(
        ["/bin/sh", "-c", "test -d .git && ! test -L .git && ! test -L .git/config"],
        system,
      ),
    );
    const listConfig = async () => {
      const names = await this.#exec(
        [...TOKEN_GIT, "config", "--local", "--name-only", "--list"],
        system,
      );
      this.#assertOk("git config", names);
      return unexpectedGitConfig(names.stdout);
    };
    const removed = await listConfig();
    for (const key of removed) {
      // Exit 5: the key went with an earlier one's section.
      const unset = await this.#exec(
        [...TOKEN_GIT, "config", "--local", "--unset-all", key],
        system,
      );
      if (unset.exitCode !== 0 && unset.exitCode !== 5) this.#assertOk("git config", unset);
    }
    const left = await listConfig();
    if (left.length > 0) {
      throw new Error(`git config still holds ${left.join(", ")}; not snapshotting`);
    }
    this.#assertOk(
      "remove hooks",
      await this.#exec(["/bin/sh", "-c", "rm -rf .git/hooks && mkdir .git/hooks"], system),
    );
    if (removed.length > 0) {
      log("environment-git-config-removed", { runId: await this.#currentRunId(), keys: removed });
    }
  }

  /**
   * The runner backend's checkout. The sandbox workflow's own steps leave a plain checkout at
   * `/workspace`; this moves it to the run's commit with the clone token, then to the pull
   * request's head. A missing checkout — a private repository, whose plain checkout cannot clone
   * with `id-token: write` alone, or a checkout that failed — is cloned with the token instead, so
   * the agent never runs against an empty workspace. Every git command comes from
   * `runnerCheckoutSteps()`, so the Node test covers exactly what the runner runs.
   *
   * Returns the commit the workspace holds before the pull request moves it: the default branch's
   * head, which is the commit the change is made on. A pull request's fetched head is checked
   * against the head the workflow read before it is checked out, as on a container, so the sandbox
   * never holds commits the workflow did not see.
   */
  async #runnerCheckout(
    repo: string,
    request: EnvironmentRequest | undefined,
    options: PrepareOptions,
    cloneToken: string | undefined,
    attempt: number,
  ): Promise<string> {
    const present = await this.#exec(["/bin/sh", "-c", `test -d ${WORKSPACE}/.git`], {
      attempt,
      cwd: "/",
    });
    const pullRequest = pullRequestOf(options.pullRequest);
    const steps = runnerCheckoutSteps({
      repo,
      ...(request === undefined ? {} : { commit: request.commit }),
      ...(pullRequest === undefined ? {} : { pullRequest }),
      ...(options.history ? { history: true } : {}),
      ...(cloneToken === undefined ? {} : { cloneToken }),
    });
    const run = async (step: SandboxRequest): Promise<void> => {
      this.#assertOk(
        step.step,
        await this.#exec(step.argv, {
          attempt,
          cwd: step.cwd,
          env: step.env,
          mask: step.mask,
          withoutRepoEnv: true,
          timeoutSeconds: FETCH_TIMEOUT_S,
        }),
      );
    };
    // A checkout the workflow could not make (a private repository) is cloned, then moved like
    // any other, so the run's commit is the one the sandbox holds either way.
    if (present.exitCode !== 0) for (const step of steps.clone) await run(step);
    for (const step of steps.move) await run(step);
    const baseSha = await this.#revParse("HEAD", attempt);
    if (pullRequest !== undefined) {
      const { number, sha } = pullRequest;
      for (const step of steps.pullRequest) await run(step);
      // GitHub keeps every pull request's head under refs/pull/, forks included.
      const fetched = await this.#revParse(`refs/remotes/origin/pull/${number}`, attempt);
      if (fetched !== sha) {
        throw new Error(`Pull request #${number} is now at ${fetched}, not ${sha}.`);
      }
      for (const step of steps.pullRequestCheckout) await run(step);
    }
    return baseSha;
  }

  /**
   * Moves a restored workspace to `branch`'s head, as a fresh clone would have it: on the
   * branch, with its full history when `history` is set. Untracked files the setup left are
   * removed. Ignored ones are kept, as a CI cache would keep them: installed dependencies and
   * build caches, but also outputs the setup built from the snapshot's older commit, which
   * `vp install` and `vp run ready` build again only if the repository's scripts do.
   */
  async #moveToBranchHead(
    branch: string,
    history: boolean,
    gitEnv: Record<string, string>,
    attempt: number,
  ): Promise<void> {
    const shallow = await this.#exec(["git", "rev-parse", "--is-shallow-repository"], { attempt });
    this.#assertOk("git rev-parse", shallow);
    const depth = history
      ? shallow.stdout.trim() === "true"
        ? ["--unshallow"]
        : []
      : ["--depth=1"];
    const remote = `refs/remotes/origin/${branch}`;
    this.#assertOk(
      "git fetch",
      await this.#exec(
        [...TOKEN_GIT, "fetch", ...depth, "--no-tags", "origin", `+refs/heads/${branch}:${remote}`],
        { attempt, env: gitEnv, withoutRepoEnv: true, timeoutSeconds: FETCH_TIMEOUT_S },
      ),
    );
    this.#assertOk(
      "git checkout",
      await this.#exec(["git", "checkout", "--quiet", "--force", "-B", branch, remote], {
        attempt,
      }),
    );
    this.#assertOk("git clean", await this.#exec(["git", "clean", "-ffd", "--quiet"], { attempt }));
  }

  async #revParse(rev: string, attempt?: number): Promise<string> {
    const result = await this.#exec(["git", "rev-parse", "--verify", `${rev}^{commit}`], {
      attempt,
    });
    this.#assertOk("git rev-parse", result);
    return result.stdout.trim();
  }

  /**
   * Puts the workspace back to commit `sha` (the `headSha` prepare() returned), detached, with
   * fresh dependencies, wherever the agent moved HEAD (a checkout, a bisect). Discards every
   * change and untracked file, ignored ones included (`node_modules` is reinstalled instead).
   */
  async resetWorkspace(sha: string): Promise<void> {
    if (!FULL_SHA.test(sha)) throw new Error(`Invalid commit ${sha}`);
    this.#assertOk("git reset", await this.#exec(["git", "reset", "--hard", "--quiet"]));
    // Ends a bisect the agent left running (a no-op when there is none). `HEAD` keeps it from
    // checking out the commit the bisect started from; the checkout below moves HEAD anyway.
    this.#assertOk("git bisect reset", await this.#exec(["git", "bisect", "reset", "HEAD"]));
    this.#assertOk(
      "git checkout",
      await this.#exec(["git", "checkout", "--quiet", "--force", "--detach", sha]),
    );
    this.#assertOk("git clean", await this.#exec(["git", "clean", "-ffdx", "-e", "node_modules"]));
    const head = await this.#revParse("HEAD");
    if (head !== sha) throw new Error(`The workspace is at ${head}, not ${sha}.`);
    this.#assertOk("vp install", await this.#exec(["vp", "install"], { timeoutSeconds: 900 }));
  }

  /**
   * Whether HEAD is commit `sha` or a descendant of it. A diff against `sha` (`changedFiles`)
   * is the agent's change only then; from anywhere else it also reverts or re-adds commits.
   */
  async headDescendsFrom(sha: string): Promise<boolean> {
    if (!FULL_SHA.test(sha)) throw new Error(`Invalid commit ${sha}`);
    const result = await this.#exec(["git", "merge-base", "--is-ancestor", sha, "HEAD"]);
    // 1: not an ancestor. Anything else is an error.
    if (result.exitCode === 1) return false;
    this.#assertOk("git merge-base", result);
    return true;
  }

  /**
   * Forgets the model conversation, so a new run starts without an earlier run's turns, the
   * failed turns' records (`turnFailure()`), which only the run that had them reads, and which
   * guides the conversation got (`guidesFor()`), so the next one gets them again.
   */
  async resetConversation(): Promise<void> {
    await this.clearMessages();
    this.ctx.storage.kv.delete(GIVEN_GUIDES_KEY);
    const records = await this.ctx.storage.list({ prefix: TURN_FAILURE_PREFIX });
    if (records.size > 0) await this.ctx.storage.delete([...records.keys()]);
  }

  /**
   * The factory's own check, independent of what the agent reported: the repository's full check
   * (`.agents/environment.json`'s `checks.full`, `vp run ready` by default), or its fix-round
   * check (`checks.fix`, `vp run ready:changed` by default) with `changedSince`, the commit the
   * workspace's change is made on. The default fix check runs only when the repository's root
   * `package.json` defines its script, as today; an explicitly configured one runs as it is.
   * HEAD is first moved to that commit, keeping the working tree and index (where git refuses the
   * move, as in a merge in progress, the full check runs instead), so the whole change is
   * uncommitted, which is what `--changed` tools read, whatever the agent committed. It is the
   * same kind of command from the same workspace as the full check, and the full check stays the
   * repository's required check before a merge. The factory lists and commits changes against
   * the commit, never HEAD, so the move changes nothing it reads.
   */
  async verify(
    options: {
      changedSince?: string;
      /** The repository's checks; the factory's own when absent. */
      checks?: RepositoryConfig["checks"];
    } = {},
  ): Promise<{ ok: boolean; log: string; exitCode: number; command: string }> {
    const checks = options.checks ?? (await this.#currentConfig()).checks;
    const since = options.changedSince;
    let check = checks.full;
    if (since !== undefined && FULL_SHA.test(since)) {
      // A configured fix check runs as it is; the default one only when the repository defines it.
      const configured =
        checks.fix.command !== DEFAULT_CONFIG.checks.fix.command ||
        (await this.#definesScript(READY_CHANGED));
      if (configured) {
        check = checks.fix;
        const reset = await this.#exec(["git", "reset", "--soft", "--quiet", since]);
        if (reset.exitCode !== 0) {
          const reason = reset.stderr.trim().split("\n")[0] ?? "";
          const runId = await this.#currentRunId();
          log("verify-reset-refused", { runId, exitCode: reset.exitCode, reason }, "warn");
          check = checks.full;
        }
      }
    }
    const result = await this.#check(
      check.command,
      Math.max(1, Math.ceil(check.timeout_ms / 1000)),
    );
    return {
      ok: result.exitCode === 0,
      log: truncateTail(result.stdout + result.stderr, 8000),
      exitCode: result.exitCode,
      command: check.command,
    };
  }

  /**
   * Runs one of the repository's checks. A plain `vp run <script>` runs as argv, as the factory
   * always has; anything else runs through the shell, so a configured command may use its own
   * syntax, with the PATH the agent's own commands get.
   */
  async #check(command: string, timeoutSeconds: number): Promise<CommandResult> {
    const script = /^vp run ([A-Za-z0-9:_-]+)$/.exec(command);
    if (script) return this.#exec(["vp", "run", script[1]!], { timeoutSeconds });
    return this.#exec(["bash", "-lc", command], { timeoutSeconds });
  }

  /** Whether the workspace's root `package.json` defines script `name`; false when unreadable. */
  async #definesScript(name: string): Promise<boolean> {
    const read = await this.#exec(["cat", "package.json"], { quietStdout: true });
    if (read.exitCode !== 0) return false;
    try {
      const scripts = (JSON.parse(read.stdout) as { scripts?: unknown }).scripts;
      return (
        typeof scripts === "object" &&
        scripts !== null &&
        typeof (scripts as Record<string, unknown>)[name] === "string"
      );
    } catch {
      return false;
    }
  }

  /**
   * Paths that differ between commit `base` and the working tree, untracked files included,
   * wherever HEAD is now. Pass the `headSha` prepare() returned; `HEAD` (the default) is what
   * the agent left, which the agent or a dependency script can move.
   */
  async changedPaths(base = "HEAD"): Promise<RawDiffEntry[]> {
    if (base !== "HEAD" && !FULL_SHA.test(base)) throw new Error(`Invalid commit ${base}`);
    this.#assertOk("git add", await this.#exec(["git", "add", "--all"]));
    const diff = await this.#exec([
      "git",
      "diff",
      "--cached",
      "--raw",
      "-z",
      "--no-renames",
      "--no-abbrev",
      base,
      "--",
    ]);
    this.#assertOk("git diff", diff);
    return parseRawDiffZ(diff.stdout);
  }

  /**
   * Files that differ between commit `base` and the working tree (see `changedPaths`), with
   * their modes and base64 contents as staged: a symbolic link's content is its target. With
   * `only`, just the changed paths it lists.
   */
  async changedFiles(base = "HEAD", only?: readonly string[]): Promise<FileChange[]> {
    const files: FileChange[] = [];
    for (const entry of await this.changedPaths(base)) {
      if (only && !only.includes(entry.path)) continue;
      const mode = fileMode(entry);
      // A link replaced by a file is still a link change to the policy (`isLinkFileChange`).
      const wasLink =
        entry.oldMode === "120000" && mode !== "120000" ? { wasLink: true as const } : {};
      if (entry.newMode === null || entry.blob === null) {
        files.push({ path: entry.path, contentBase64: null, mode });
        continue;
      }
      files.push({
        path: entry.path,
        contentBase64: await this.#blobBase64(entry.blob, entry.path),
        mode,
        ...wasLink,
      });
    }
    return files;
  }

  /**
   * A draft task's change, for the factory to check and show and never commit: everything in the
   * working tree (untracked files included, see `changedPaths`) is staged and written as a tree,
   * and its raw diff, its numstat and its unified patch against commit `base` are all read from
   * that one tree, so what the factory checks is exactly what it shows, whatever runs in the
   * sandbox meanwhile. The patch is what `git apply` reads: no external diff driver, text
   * conversion or color, fixed prefixes, and blank context lines kept. Kept out of the log.
   */
  async draftDiff(base: string): Promise<DraftDiff> {
    if (!FULL_SHA.test(base)) throw new Error(`Invalid commit ${base}`);
    this.#assertOk("git add", await this.#exec(["git", "add", "--all"]));
    const written = await this.#exec(["git", "write-tree"]);
    this.#assertOk("git write-tree", written);
    const tree = written.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("git write-tree printed no tree");
    const git = ["git", ...DRAFT_GIT_CONFIG.flatMap((setting) => ["-c", setting]), "diff"];
    const options = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
    const range = [base, tree, "--"];
    const raw = await this.#exec([...git, "--raw", "-z", "--no-abbrev", ...options, ...range]);
    this.#assertOk("git diff --raw", raw);
    const numstat = await this.#exec([...git, "--numstat", "-z", ...options, ...range]);
    this.#assertOk("git diff --numstat", numstat);
    const patch = await this.#exec(
      [...git, "--src-prefix=a/", "--dst-prefix=b/", ...options, ...range],
      { quietStdout: true },
    );
    this.#assertOk("git diff", patch);
    return {
      entries: parseRawDiffZ(raw.stdout),
      binary: parseNumstatBinary(numstat.stdout),
      patch: patch.stdout,
    };
  }

  /**
   * The commits between commit `base` and HEAD, oldest first, each with its sha, its parents,
   * its author and author date, its message, and the files it changed against its first parent
   * with base64 contents: what a workflow needs to recreate them through the Git Data API
   * (`commitPlan` and `recreateCommits` in `src/rebase/commits.ts`).
   *
   * Reads only what the sandbox holds, like `changedFiles`: it never starts a sandbox, so it
   * fails when none runs, and it takes no token. File contents are read here, kept out of the
   * log, and returned to the workflow that recreates them, which reads them and pushes them in
   * one step, so they persist nowhere.
   */
  async commitHistory(base: string): Promise<HistoryCommit[]> {
    if (!FULL_SHA.test(base)) throw new Error(`Invalid commit ${base}`);
    const list = await this.#exec(["git", "rev-list", "--reverse", `${base}..HEAD`]);
    this.#assertOk("git rev-list", list);
    const shas = list.stdout.split("\n");
    if (shas.at(-1) === "") shas.pop();
    if (shas.some((sha) => !FULL_SHA.test(sha))) {
      throw new Error(`Unexpected git rev-list output: ${JSON.stringify(list.stdout)}`);
    }
    const history: HistoryCommit[] = [];
    // The commit each one's changes are read against: the base, then the previous commit. A
    // rebase runs from the base, so this is each commit's first parent; `commitPlan` checks
    // that it is, and refuses the history when it is not.
    let parent = base;
    for (const sha of shas) {
      const show = await this.#exec([
        "git",
        "show",
        "-s",
        "--no-notes",
        "--pretty=format:%P%x00%an%x00%ae%x00%aI%x00%B",
        sha,
      ]);
      this.#assertOk("git show", show);
      // The fields before the message are fixed, and the message keeps even a NUL byte a
      // hand-built commit object may carry, which git refuses to make.
      const fields = show.stdout.split("\0");
      const [parentsField, name, email, date] = fields;
      const parents = parentsField === "" ? [] : parentsField.split(" ");
      if (
        fields.length < 5 ||
        !ISO_DATE.test(date) ||
        parents.some((parentSha) => !FULL_SHA.test(parentSha))
      ) {
        throw new Error(`Unexpected git show output for ${sha}: ${JSON.stringify(show.stdout)}`);
      }
      const diff = await this.#exec([
        "git",
        "diff-tree",
        "-r",
        "-z",
        "--no-renames",
        "--no-abbrev",
        parent,
        sha,
      ]);
      this.#assertOk("git diff-tree", diff);
      const entries = parseRawDiffZ(diff.stdout);
      // A change the factory does not commit (a submodule) has no blob to read here; the plan
      // refuses the history on its mode instead.
      const unsupported = new Set(unsupportedPaths(entries));
      const files: HistoryFile[] = [];
      for (const entry of entries) {
        files.push({
          ...entry,
          contentBase64:
            entry.blob === null || unsupported.has(entry.path)
              ? null
              : await this.#blobBase64(entry.blob, entry.path),
        });
      }
      history.push({
        sha,
        parents,
        author: { name, email, date },
        message: fields.slice(4).join("\0"),
        files,
      });
      parent = sha;
    }
    return history;
  }

  /**
   * A blob's content, base64. Quiet, so file contents stay out of the log: they reach only the
   * workflow that asked for them.
   */
  async #blobBase64(sha: string, path: string): Promise<string> {
    const content = await this.#exec(
      ["bash", "-c", 'set -o pipefail; git cat-file blob "$1" | base64 -w0', "bash", sha],
      { quietStdout: true },
    );
    this.#assertOk(`read ${path}`, content);
    return content.stdout.trim();
  }

  /**
   * Destroys the sandbox; the cleanup step. It claims a generation first, so a timed-out
   * `prepare()` attempt whose RPC is still running cannot start a sandbox after cleanup.
   */
  async destroySandbox(): Promise<void> {
    await this.#destroy(this.#generations.claim());
  }

  /** Destroys the sandbox, unless `attempt` is a stale `prepare()` attempt. */
  async #destroy(attempt: number): Promise<void> {
    const sandbox = this.sandbox;
    this.#generations.assertCurrent(attempt, "sandbox destroy");
    if (sandbox.running) await this.#destroySandbox(sandbox);
  }

  /** Destroys `sandbox`, tracked in `#destroys`. Call it right after a generation check. */
  #destroySandbox(sandbox: Sandbox): Promise<void> {
    // Counted as the factory's from the call, since the exit can settle before `destroy()` does;
    // a destroy that fails leaves the sandbox running, so whatever stops it later is not.
    const watch = this.#watched;
    this.#destroyedWatches.add(watch);
    const destroy = sandbox.destroy();
    destroy.catch(() => this.#destroyedWatches.delete(watch));
    return this.#destroys.track(destroy);
  }

  /**
   * Logs how the sandbox ended (`sandbox-exit`) once its main process exits: the exit code or the
   * runtime's reason (`monitor()` rejects with an `exitCode` when the main process fails), whether
   * this Durable Object asked to destroy it (`byFactory`), and how long it ran. Each watch keeps
   * its own token, run and start time, so a replaced sandbox's exit, settling after the next one
   * started, is still reported as its own. A rejection the factory did not ask for (exit 137 from
   * the kernel's OOM killer, a platform stop) is an error, and any other exit it did not ask for (an
   * inactivity stop, say) a warning. Diagnostic only: nothing reads it. `monitor()` reports only
   * while this Durable Object is in memory, which a pending call keeps it for up to 15 minutes; an
   * exit after it leaves memory goes unlogged.
   */
  #watchSandbox(sandbox: Sandbox, startedAt: number | undefined): void {
    const watch = ++this.#watched;
    const runId = this.#currentRunId();
    // Read when the exit is logged; a failed read only fails that log, never unhandled.
    runId.catch(() => {});
    const exited = async (fields: { exitCode?: unknown; message?: string }, failed: boolean) => {
      const byFactory = this.#destroyedWatches.delete(watch);
      log(
        "sandbox-exit",
        {
          runId: await runId,
          byFactory,
          ...fields,
          uptimeMs: startedAt === undefined ? undefined : Date.now() - startedAt,
        },
        byFactory ? "info" : failed ? "error" : "warn",
      );
    };
    sandbox
      .monitor()
      .then(
        () => exited({}, false),
        (error: unknown) =>
          exited(
            {
              exitCode: (error as { exitCode?: unknown } | undefined)?.exitCode,
              message: describeError(error).message,
            },
            true,
          ),
      )
      .catch(() => {});
  }
}
