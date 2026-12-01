import { Think } from "@cloudflare/think";
import { createAI } from "agents/models/ai-sdk";
import { tool } from "ai";
import { z } from "zod";
import { SYSTEM_PROMPT } from "./prompt.ts";
import {
  MAX_OUTPUT_CHARS,
  WORKSPACE,
  assertFetchAllowed,
  parsePorcelainZ,
  resolveWorkspacePath,
  truncateHead,
  truncateTail,
} from "./tools.ts";
import type { FileChange } from "./github.ts";
import { LOG_OUTPUT_CHARS, log } from "./log.ts";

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

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface OutdatedResult {
  count: number;
  /** Raw `vp outdated --format json` output, passed to the agent. */
  json: string;
}

/**
 * The bump-deps agent: a Think agent whose Durable Object owns a Container
 * sandbox. The sandbox holds a public clone of the target repository and never
 * receives credentials; GitHub writes happen in the Workflow, outside this class.
 */
export class BumpAgent extends Think<Env> {
  override maxSteps = 80;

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

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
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
        execute: ({ command, timeoutSeconds }) =>
          this.runCommand(command, timeoutSeconds, "run_command"),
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
          "Fetch a release notes page, changelog or package metadata. Allowed hosts: github.com, raw.githubusercontent.com, api.github.com, registry.npmjs.org.",
        inputSchema: z.object({ url: z.string().describe("An https URL on an allowed host") }),
        execute: async ({ url }) => {
          const parsed = assertFetchAllowed(url);
          const response = await fetch(parsed, {
            headers: {
              "User-Agent": "oxc-factory-bump-deps",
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
  // Sandbox helpers. Public methods are called over RPC by BumpDepsWorkflow.

  #ensureStarted(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("No container is configured for BumpAgent");
    if (!container.running) {
      // Internet is needed for git clone and the npm registry. No env or secrets are passed in.
      container.start({
        image: SANDBOX_IMAGE,
        instance: SANDBOX_INSTANCE,
        // The image's default command exits immediately, which stops the container and kills
        // every exec (exit 137). Keep it alive; commands run through `exec`.
        entrypoint: ["sleep", "infinity"],
        enableInternet: true,
      });
    }
    return container;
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
    const container = this.#ensureStarted();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    const timeout = String(options.timeoutSeconds ?? COMMAND_TIMEOUT_S);
    // `timeout` stops the command and every process it started.
    const process = await container.exec(["timeout", "--kill-after=5", timeout, ...argv], {
      cwd: options.cwd ?? WORKSPACE,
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
        cwd: options.cwd ?? WORKSPACE,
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

  async runCommand(
    command: string,
    timeoutSeconds?: number,
    source = "factory",
  ): Promise<CommandResult> {
    const result = await this.#exec(["bash", "-lc", command], { timeoutSeconds, source });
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

  /**
   * Installs git and the standalone Vite+ CLI into the managed image. Skips tools that are
   * already there. The npm `vite-plus` package is not enough: only the standalone CLI can
   * provision the Node.js and pnpm versions the repository pins.
   */
  async #bootstrap(): Promise<void> {
    const script = [
      "set -e",
      "if ! command -v git >/dev/null || ! command -v curl >/dev/null; then",
      "  apt-get update -qq",
      "  apt-get install -qq --yes --no-install-recommends ca-certificates curl git",
      "  rm -rf /var/lib/apt/lists/*",
      "fi",
      // CI=1 runs the installer silently; VP_HOME (from SANDBOX_ENV) pins where it installs.
      "command -v vp >/dev/null || curl -fsSL https://vite.plus | VP_NODE_MANAGER=yes VP_PM_MANAGER=yes bash",
      // `bash -l` (the agent's run_command) resets PATH in /etc/profile; restore it there.
      `printf 'export VP_HOME=%s\\nexport PATH="%s/bin:$PATH"\\n' "$VP_HOME" "$VP_HOME" > /etc/profile.d/vite-plus.sh`,
      "vp --version",
    ].join("\n");
    this.#assertOk(
      "bootstrap",
      await this.#exec(["sh", "-c", script], { cwd: "/", timeoutSeconds: 600 }),
    );
  }

  /**
   * Fresh shallow clone of the target repository and an install.
   *
   * `cloneToken` (a read-only token for private repositories) reaches only the `git clone`
   * process, through git's environment config: it is not in argv, `.git/config` or any file,
   * so later commands and the agent cannot see it. The workflow revokes it after this returns.
   */
  async prepare(repo: string, runId: string, cloneToken?: string): Promise<{ headSha: string }> {
    this.#runId = runId;
    await this.ctx.storage.put("runId", runId);
    await this.#bootstrap();
    this.#assertOk("clean workspace", await this.#exec(["rm", "-rf", WORKSPACE], { cwd: "/" }));
    const auth: Record<string, string> = cloneToken
      ? {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${cloneToken}`)}`,
        }
      : {};
    const clone = await this.#exec(
      ["git", "clone", "--depth=1", "--", `https://github.com/${repo}.git`, WORKSPACE],
      { cwd: "/", env: { GIT_TERMINAL_PROMPT: "0", ...auth } },
    );
    this.#assertOk("git clone", clone);
    this.#assertOk("vp install", await this.#exec(["vp", "install"], { timeoutSeconds: 900 }));
    const head = await this.#exec(["git", "rev-parse", "HEAD"]);
    this.#assertOk("git rev-parse", head);
    return { headSha: head.stdout.trim() };
  }

  async outdated(): Promise<OutdatedResult> {
    const result = await this.#exec(["vp", "outdated", "-r", "-w", "--format", "json"]);
    // pnpm exits 1 when it finds outdated packages.
    if (result.exitCode !== 0 && result.exitCode !== 1) this.#assertOk("vp outdated", result);
    const json = result.stdout.trim() || "{}";
    const parsed = JSON.parse(json) as Record<string, unknown> | unknown[];
    const count = Array.isArray(parsed) ? parsed.length : Object.keys(parsed).length;
    return { count, json };
  }

  /** The factory's own check, independent of what the agent reported. */
  async verify(): Promise<{ ok: boolean; log: string }> {
    const result = await this.#exec(["vp", "run", "ready"], { timeoutSeconds: 1800 });
    return { ok: result.exitCode === 0, log: truncateTail(result.stdout + result.stderr, 8000) };
  }

  /** Changed files relative to HEAD, with base64 contents for the GitHub API. */
  async changedFiles(): Promise<FileChange[]> {
    this.#assertOk("git add", await this.#exec(["git", "add", "--all"]));
    const status = await this.#exec(["git", "status", "--porcelain=v1", "-z"]);
    this.#assertOk("git status", status);
    const files: FileChange[] = [];
    for (const entry of parsePorcelainZ(status.stdout)) {
      if (entry.deleted) {
        files.push({ path: entry.path, contentBase64: null });
        continue;
      }
      const content = await this.#exec(["base64", "-w0", "--", entry.path], { quietStdout: true });
      this.#assertOk(`read ${entry.path}`, content);
      files.push({ path: entry.path, contentBase64: content.stdout.trim() });
    }
    return files;
  }

  async destroySandbox(): Promise<void> {
    const container = this.ctx.container;
    if (container?.running) await container.destroy();
  }

  /**
   * Starts (or joins) a run. The cron passes only the date, so a re-delivered cron joins that
   * day's run; manual runs pass their own `id`.
   */
  async startRun(date: string, id = `bump-${date}`): Promise<string> {
    try {
      return await this.runWorkflow("BUMP_WORKFLOW", { date }, { id });
    } catch (error) {
      // Re-delivered cron for the same day: the instance already exists.
      if (error instanceof Error && /already exists/i.test(error.message)) return id;
      throw error;
    }
  }
}
