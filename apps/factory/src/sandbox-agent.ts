import { Think } from "@cloudflare/think";
import { createAI } from "agents/models/ai-sdk";
import { tool } from "ai";
import { z } from "zod";
import {
  MAX_OUTPUT_CHARS,
  WORKSPACE,
  assertFetchAllowed,
  parseRawDiffZ,
  type RawDiffEntry,
  resolveWorkspacePath,
  truncateHead,
  truncateTail,
} from "./tools.ts";
import { fileMode } from "./changes.ts";
import type { FileChange } from "./github.ts";
import { LOG_OUTPUT_CHARS, log } from "./log.ts";
import { snapshotRegistry, type StoredSnapshot } from "./snapshots.ts";
import { chooseSandboxSource, shouldSaveSnapshot, type SandboxSource } from "./sandbox-start.ts";

/** GLM-5.3 on Workers AI, called through AI Gateway. */
export const MODEL = "@cf/zai-org/glm-5.3";

/** Keep the sandbox for 30 minutes after the last command. */
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;
/**
 * Cloudflare-managed sandbox image (Node.js 24 on Debian Trixie slim), so there is no
 * Dockerfile to build. git and Vite+ are installed by `prepare()`.
 */
const SANDBOX_IMAGE = "cloudflare/debian-trixie";
/** Sized for `vp run ready`: 1 vCPU, 6 GiB memory. */
const SANDBOX_INSTANCE = "standard-2";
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

/**
 * Installs git and the standalone Vite+ CLI into the managed image, skipping tools that are
 * already there (as in a restored snapshot). The npm `vite-plus` package is not enough: only
 * the standalone CLI can provision the Node.js and pnpm versions the repository pins.
 * libatomic1 is for Node.js: its Linux builds from 26 on load libatomic.so.1, which the image
 * lacks.
 */
const BOOTSTRAP_SCRIPT = [
  "set -e",
  "if ! dpkg -s ca-certificates curl git libatomic1 >/dev/null 2>&1; then",
  "  apt-get update -qq",
  "  apt-get install -qq --yes --no-install-recommends ca-certificates curl git libatomic1",
  "  rm -rf /var/lib/apt/lists/*",
  "fi",
  // CI=1 runs the installer silently; VP_HOME (from SANDBOX_ENV) pins where it installs.
  "command -v vp >/dev/null || curl -fsSL https://vite.plus | VP_NODE_MANAGER=yes VP_PM_MANAGER=yes bash",
  // `bash -l` (the agent's run_command) resets PATH in /etc/profile; restore it there.
  `printf 'export VP_HOME=%s\\nexport PATH="%s/bin:$PATH"\\n' "$VP_HOME" "$VP_HOME" > /etc/profile.d/vite-plus.sh`,
  "vp --version",
  // Fail here, not later in verify, if the managed Node.js cannot start. This also puts the
  // default Node.js in the snapshot.
  "vp node --version",
].join("\n");

/** Bump to invalidate stored snapshots when what goes into them changes outside the hash. */
const SNAPSHOT_VERSION = 2;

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
 * A Think agent whose Durable Object owns a Container sandbox. The sandbox holds a clone of the
 * target repository and never receives credentials; GitHub writes happen in the Workflows,
 * outside this class. Subclasses supply the system prompt and the snapshot name.
 */
export abstract class SandboxAgent extends Think<Env> {
  override maxSteps = 80;

  /** Names this class's snapshot in the registry, and the snapshots it takes. */
  protected abstract readonly snapshotName: string;

  /** The workflow instance this sandbox is serving, for tagging logs. Persisted by `prepare`. */
  #runId: string | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    }
  }

  override getModel() {
    // The AI Gateway lives in a different Cloudflare account, so it is reached over HTTPS
    // with that account's id and API token, through its `default` gateway.
    return createAI({
      accountId: this.env.AI_GATEWAY_ACCOUNT_ID,
      apiToken: this.env.AI_GATEWAY_API_TOKEN,
    })(MODEL);
  }

  // Only expose the sandbox tools, not Think's built-in workspace tools.
  // Think appends its structured-output tool for step.prompt() turns itself.
  override beforeTurn() {
    return { activeTools: ["run_command", "write_file", "fetch_url"] };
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
        execute: ({ command, timeoutSeconds }) => this.#runCommand(command, timeoutSeconds),
      }),
      write_file: tool({
        description: "Create or replace a file inside /workspace with the given content.",
        inputSchema: z.object({
          path: z.string().describe("Path relative to /workspace, or absolute under /workspace"),
          content: z.string().describe("The complete new file content"),
        }),
        execute: async ({ path, content }) => {
          const target = resolveWorkspacePath(path);
          const result = await this.#exec(
            ["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", target],
            { stdin: content, source: "write_file" },
          );
          return result.exitCode === 0
            ? `Wrote ${target}`
            : `Failed to write ${target}: ${result.stderr}`;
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

  // -------------------------------------------------------------------------
  // Sandbox helpers. Public methods are called over RPC by the Workflows.

  /**
   * Starts a fresh sandbox for a new run: from the stored snapshot when `chooseSandboxSource()`
   * allows, otherwise from the image. Returns what it started from.
   *
   * A sandbox still running from an earlier run or attempt is destroyed first, never reused:
   * processes it left running (a pull request's install script, say) could read the clone
   * token from the next clone, and could end up in the snapshot.
   * Only `prepare()` starts the sandbox; see `#runningContainer()`.
   */
  async #startSandbox(
    options: { ignoreSnapshot?: boolean; previousRunId?: string } = {},
  ): Promise<SandboxSource> {
    const container = this.ctx.container;
    if (!container) throw new Error(`No container is configured for ${this.constructor.name}`);
    if (container.running) {
      log(
        "sandbox-discarded",
        { runId: await this.#currentRunId(), previousRunId: options.previousRunId },
        "warn",
      );
      await container.destroy();
      // destroy() stops the container immediately, but `running` may lag behind it; monitor()
      // settles once it has exited (rejecting if it exited with an error, which is expected).
      // Bound the wait, so a container that never exits fails here fast, not at the step timeout.
      if (container.running) {
        await Promise.race([container.monitor().catch(() => {}), scheduler.wait(DESTROY_WAIT_MS)]);
      }
      if (container.running) throw new Error("The previous sandbox is still running.");
    }
    const source = chooseSandboxSource(
      await snapshotRegistry(this.env).get(this.snapshotName),
      await snapshotKey(),
      Date.now(),
      options,
    );
    const snapshot = source.from === "snapshot" ? source.snapshot : undefined;
    // Internet is needed for git clone and the npm registry. No env or secrets are passed in.
    container.start({
      ...(snapshot ? { containerSnapshot: { id: snapshot.id } } : { image: SANDBOX_IMAGE }),
      instance: SANDBOX_INSTANCE,
      // The image's default command exits immediately, which stops the container and kills
      // every exec (exit 137). Keep it alive; commands run through `exec`.
      entrypoint: ["sleep", "infinity"],
      enableInternet: true,
    });
    log("sandbox-start", {
      runId: await this.#currentRunId(),
      source: source.from,
      snapshotId: snapshot?.id,
      snapshotAgeMs: snapshot ? Date.now() - snapshot.createdAt : undefined,
    });
    return source;
  }

  /**
   * The running sandbox. Throws if it stopped since `prepare()`: starting a new one here
   * would silently run later steps without the clone and the agent's changes.
   */
  #runningContainer(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error(`No container is configured for ${this.constructor.name}`);
    if (!container.running) {
      throw new Error(
        "The sandbox stopped since prepare(); its workspace is gone. Rerun the workflow.",
      );
    }
    return container;
  }

  /**
   * Snapshots the sandbox for the next run to restore. Call it only on a sandbox that
   * `prepare()` just started from the image and bootstrapped (`shouldSaveSnapshot()`), before
   * anything else runs in it.
   */
  async #saveSnapshot(): Promise<void> {
    const started = Date.now();
    const snapshot = await this.#runningContainer().snapshotContainer({
      name: this.snapshotName,
    });
    const stored: StoredSnapshot = {
      id: snapshot.id,
      key: await snapshotKey(),
      createdAt: Date.now(),
      size: snapshot.size,
    };
    await snapshotRegistry(this.env).put(this.snapshotName, stored);
    log("snapshot-saved", {
      runId: await this.#currentRunId(),
      snapshotId: stored.id,
      sizeBytes: stored.size,
      durationMs: Date.now() - started,
    });
  }

  /** The current run's ID, from memory or (after the Durable Object restarted) storage. */
  async #currentRunId(): Promise<string | undefined> {
    this.#runId ??= await this.ctx.storage.get<string>("runId");
    return this.#runId;
  }

  async #exec(
    argv: string[],
    options: {
      cwd?: string;
      /** Extra environment for this command only. Never logged. */
      env?: Record<string, string>;
      stdin?: string;
      timeoutSeconds?: number;
      /** Who ran the command, for the log: a factory step or one of the agent's tools. */
      source?: string;
      /** Leave stdout out of the log, for commands whose output is file contents. */
      quietStdout?: boolean;
    } = {},
  ): Promise<CommandResult> {
    const started = Date.now();
    const container = this.#runningContainer();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    const cwd = options.cwd ?? WORKSPACE;
    const timeout = String(options.timeoutSeconds ?? COMMAND_TIMEOUT_S);
    // `timeout` stops the command and every process it started.
    const process = await container.exec(["timeout", "--kill-after=5", timeout, ...argv], {
      cwd,
      env: { ...SANDBOX_ENV, ...options.env },
      stdin: options.stdin === undefined ? undefined : new Blob([options.stdin]).stream(),
    });
    const output = await process.output();
    const decoder = new TextDecoder();
    const result = {
      exitCode: output.exitCode,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
    };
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
    return result;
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

  async #bootstrap(): Promise<void> {
    this.#assertOk(
      "bootstrap",
      await this.#exec(["sh", "-c", BOOTSTRAP_SCRIPT], { cwd: "/", timeoutSeconds: 600 }),
    );
  }

  /**
   * Fresh clone of the target repository and an install.
   *
   * `cloneToken` (a read-only token for private repositories) reaches only the `git clone`
   * process, through git's environment config: it is not in argv, `.git/config` or any file,
   * so later commands and the agent cannot see it. The workflow revokes it after this returns.
   */
  async prepare(
    repo: string,
    runId: string,
    cloneToken?: string,
    options: PrepareOptions = {},
  ): Promise<Prepared> {
    const previousRunId = await this.#currentRunId();
    this.#runId = runId;
    await this.ctx.storage.put("runId", runId);
    let source = await this.#startSandbox({ previousRunId });
    try {
      await this.#bootstrap();
    } catch (error) {
      if (source.from !== "snapshot") throw error;
      const restored = source.snapshot;
      // The snapshot expired or does not restore; rebuild from the image.
      log(
        "snapshot-restore-failed",
        { runId, snapshotId: restored.id, error: String(error) },
        "warn",
      );
      await this.destroySandbox();
      source = await this.#startSandbox({ ignoreSnapshot: true });
      await this.#bootstrap();
      // Only now blame the snapshot: had the image failed too, the error was not the
      // snapshot's (a network error, say), and the class-wide snapshot stays. A transient
      // restore error that cleared before the image attempt still drops a good snapshot; we
      // accept that, since nothing tells it apart from a broken snapshot, and keeping a broken
      // one would cost every run a failed restore. The image start below saves a replacement,
      // so only a failed save leaves the next run without one, and that run is just slower.
      await snapshotRegistry(this.env).deleteIf(this.snapshotName, restored.id);
    }
    // Snapshot the tools only, before any repository files exist, so restores start clean.
    if (shouldSaveSnapshot(source)) {
      await this.#saveSnapshot().catch((error: unknown) => {
        // A missing cache only makes the next run slower; do not fail this one.
        log("snapshot-save-failed", { runId, error: String(error) }, "warn");
      });
    }
    this.#assertOk("clean workspace", await this.#exec(["rm", "-rf", WORKSPACE], { cwd: "/" }));
    const auth: Record<string, string> = cloneToken
      ? {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${cloneToken}`)}`,
        }
      : {};
    const clone = await this.#exec(
      [
        "git",
        "clone",
        ...(options.history ? ["--single-branch"] : ["--depth=1"]),
        "--",
        `https://github.com/${repo}.git`,
        WORKSPACE,
      ],
      { cwd: "/", env: { GIT_TERMINAL_PROMPT: "0", ...auth }, timeoutSeconds: 900 },
    );
    this.#assertOk("git clone", clone);
    // Automatic repacking can stall a single `git blame` for many minutes.
    this.#assertOk("git config", await this.#exec(["git", "config", "gc.auto", "0"]));
    const baseSha = await this.#revParse("HEAD");
    if (options.pullRequest) {
      const { number, sha } = options.pullRequest;
      if (!Number.isInteger(number) || number < 1 || !FULL_SHA.test(sha)) {
        throw new Error(`Invalid pull request ${number} at ${sha}`);
      }
      // GitHub keeps every pull request's head under refs/pull/, forks included.
      const ref = `refs/remotes/origin/pull/${number}`;
      const fetch = await this.#exec(
        ["git", "fetch", "--no-tags", "origin", `+refs/pull/${number}/head:${ref}`],
        { env: { GIT_TERMINAL_PROMPT: "0", ...auth }, timeoutSeconds: 900 },
      );
      this.#assertOk("git fetch", fetch);
      const fetched = await this.#revParse(ref);
      if (fetched !== sha) {
        throw new Error(`Pull request #${number} is now at ${fetched}, not ${sha}.`);
      }
      this.#assertOk(
        "git checkout",
        await this.#exec(["git", "checkout", "--quiet", "--detach", sha]),
      );
    }
    this.#assertOk("vp install", await this.#exec(["vp", "install"], { timeoutSeconds: 900 }));
    return { headSha: await this.#revParse("HEAD"), baseSha };
  }

  async #revParse(rev: string): Promise<string> {
    const result = await this.#exec(["git", "rev-parse", "--verify", `${rev}^{commit}`]);
    this.#assertOk("git rev-parse", result);
    return result.stdout.trim();
  }

  /**
   * A skill the repository commits, by path: from the workspace, or from commit `at`. Throws if
   * it is missing.
   *
   * Reading at a commit does not protect a reviewer's skill from the pull request under review:
   * `prepare()` has already run its install scripts in the sandbox, and they can rewrite `.git`.
   * Read such a skill outside the sandbox instead.
   */
  async readSkill(path: string, at?: string): Promise<string> {
    if (at !== undefined && !FULL_SHA.test(at)) throw new Error(`Invalid commit ${at}`);
    const argv = at === undefined ? ["cat", "--", path] : ["git", "show", `${at}:${path}`];
    const result = await this.#exec(argv, { quietStdout: true });
    if (result.exitCode !== 0) {
      throw new Error(
        `${path} not found in the repository. Commit a skill there that tells the agent what to do.`,
      );
    }
    return result.stdout;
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

  /** Forgets the model conversation, so a new run starts without an earlier run's turns. */
  async resetConversation(): Promise<void> {
    await this.clearMessages();
  }

  /** The factory's own check, independent of what the agent reported. */
  async verify(): Promise<{ ok: boolean; log: string }> {
    const result = await this.#exec(["vp", "run", "ready"], { timeoutSeconds: 1800 });
    return { ok: result.exitCode === 0, log: truncateTail(result.stdout + result.stderr, 8000) };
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
   * their modes and base64 contents as staged: a symbolic link's content is its target.
   */
  async changedFiles(base = "HEAD"): Promise<FileChange[]> {
    const files: FileChange[] = [];
    for (const entry of await this.changedPaths(base)) {
      const mode = fileMode(entry);
      if (entry.newMode === null || entry.blob === null) {
        files.push({ path: entry.path, contentBase64: null, mode });
        continue;
      }
      const content = await this.#exec(
        ["bash", "-c", 'set -o pipefail; git cat-file blob "$1" | base64 -w0', "bash", entry.blob],
        { quietStdout: true },
      );
      this.#assertOk(`read ${entry.path}`, content);
      files.push({ path: entry.path, contentBase64: content.stdout.trim(), mode });
    }
    return files;
  }

  async destroySandbox(): Promise<void> {
    const container = this.ctx.container;
    if (container?.running) await container.destroy();
  }
}
