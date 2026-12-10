/**
 * The fake sandbox Container the Workers-runtime tests give the agents.
 *
 * The plugin runs a container-backed Durable Object only with a local Docker engine, which the
 * factory's sandbox and CI do not have. `./worker.ts` therefore declares the six agent Durable
 * Objects without containers and returns this fake from `SandboxAgent`'s container accessor, so
 * the production `prepare()`, command and snapshot paths run unchanged against scripted answers.
 *
 * It implements the `Container` surface `SandboxAgent` uses: `running`, `start`, `exec` (scripted
 * stdout, stderr and exit code per command), `monitor`, `destroy`, `snapshotContainer` and
 * `setInactivityTimeout`. The state lives on `globalThis`, so the test files and the Worker
 * bundle share one sandbox even if they are loaded as separate module graphs.
 */

/** What a scripted command answers. */
export interface ScriptedResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /**
   * The sandbox stops while the command runs, as a container that died does: the command fails
   * with the runtime's error, `running` reads false from then on, and a pending `monitor()`
   * rejects with exit code 137.
   */
  stops?: boolean;
}

/** One scripted answer, for the commands whose argv (joined by spaces) it matches. */
export interface ScriptedCommand {
  /**
   * A test of the argv joined by spaces: a substring, or a regular expression. The first rule
   * that matches answers, so put narrower rules before wider ones.
   */
  command: string | RegExp;
  /** The answer, or a function of the argv for one computed per call. */
  answer: ScriptedResult | ((argv: readonly string[]) => ScriptedResult);
  /** How many calls this rule answers; every call after that falls through. Unlimited by default. */
  times?: number;
}

/** One command the production code ran in the sandbox. */
export interface ContainerCommand {
  /** The argv `container.exec()` was called with: the command behind the factory's `timeout` wrapper. */
  argv: string[];
  /** `argv` without the factory's `timeout` wrapper, joined by spaces: what a script matches. */
  line: string;
  cwd: string | undefined;
  /** The environment the command ran with, `SANDBOX_ENV` included. */
  env: Record<string, string> | undefined;
  /** The command's stdin, if any. */
  stdin: string | undefined;
}

/** What a `start()` asked for. */
export interface ContainerStart {
  options: ContainerStartupOptions;
  /** The time it started, for a test that checks the order of starts and destroys. */
  startedAt: number;
}

/** Reads a command's stdin, for the tests that script `git apply -` and the like. */
async function readStdin(stream: ReadableStream | "pipe" | undefined): Promise<string> {
  if (stream === undefined || stream === "pipe") return "";
  return await new Response(stream).text();
}

/** The sandbox's own state: what was started, what ran, and what the script answers. */
export class FakeSandbox implements Container {
  #running = false;
  #starts: ContainerStart[] = [];
  #commands: ContainerCommand[] = [];
  #script: { rule: ScriptedCommand; used: number }[] = [];
  #snapshots: ContainerSnapshotOptions[] = [];
  #inactivityTimeouts: (number | bigint)[] = [];
  #destroyed = 0;
  /** The pending `monitor()` calls, settled when the sandbox stops. */
  #exits: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  #snapshotsTaken = 0;

  get running(): boolean {
    return this.#running;
  }

  /** Every `start()`, oldest first. */
  get starts(): readonly ContainerStart[] {
    return this.#starts;
  }

  /** Every command the production code ran, oldest first. */
  get commands(): readonly ContainerCommand[] {
    return this.#commands;
  }

  /** Every `snapshotContainer()` call, oldest first. */
  get snapshots(): readonly ContainerSnapshotOptions[] {
    return this.#snapshots;
  }

  /** Every `setInactivityTimeout()` the production code set, oldest first. */
  get inactivityTimeouts(): readonly (number | bigint)[] {
    return this.#inactivityTimeouts;
  }

  /** How many times the production code destroyed the sandbox. */
  get destroys(): number {
    return this.#destroyed;
  }

  /** The commands whose `line` matches `command`, as `ContainerCommand`s. */
  ran(command: string | RegExp): ContainerCommand[] {
    return this.#commands.filter((entry) => matches(command, entry.line));
  }

  /** Replaces the script: the rules that answer commands, in order. */
  script(rules: readonly ScriptedCommand[]): this {
    this.#script = rules.map((rule) => ({ rule, used: 0 }));
    return this;
  }

  /** Adds rules after the ones already scripted. */
  also(rules: readonly ScriptedCommand[]): this {
    this.#script.push(...rules.map((rule) => ({ rule, used: 0 })));
    return this;
  }

  /**
   * Scripts what `prepare()` asks a sandbox started from the image: `git rev-parse --verify`
   * answers `headSha` for every revision, which is what a clone that found the expected commit
   * prints. Every other command exits 0 with no output, which `prepare()` accepts.
   */
  scriptPrepare(options: { headSha: string; revisions?: Record<string, string> }): this {
    const revisions = options.revisions ?? {};
    return this.script([
      {
        command: /^git rev-parse --verify /,
        answer: (argv) => {
          const rev = argv.at(-1) ?? "";
          const found = Object.entries(revisions).find(([name]) => rev.startsWith(name));
          return { stdout: `${found?.[1] ?? options.headSha}\n` };
        },
      },
    ]);
  }

  /** Forgets everything: what started, what ran, the script and the snapshots. */
  reset(): void {
    this.#running = false;
    this.#starts = [];
    this.#commands = [];
    this.#script = [];
    this.#snapshots = [];
    this.#inactivityTimeouts = [];
    this.#destroyed = 0;
    this.#snapshotsTaken = 0;
    // Dropped unsettled: an earlier test's sandbox did not exit, so its watch logs nothing.
    this.#exits = [];
  }

  get images(): Record<string, string> {
    return {};
  }

  start(options?: ContainerStartupOptions): void {
    if (this.#running) throw new Error("The sandbox is already running.");
    this.#running = true;
    this.#starts.push({ options: options ?? {}, startedAt: Date.now() });
  }

  monitor(): Promise<void> {
    if (!this.#running) return Promise.resolve();
    return new Promise((resolve, reject) => this.#exits.push({ resolve, reject }));
  }

  /** Like the runtime, `monitor()` resolves, or rejects with `error` when one is given. */
  destroy(error?: unknown): Promise<void> {
    this.#destroyed += 1;
    this.#running = false;
    for (const exit of this.#exits.splice(0)) {
      if (error === undefined) exit.resolve();
      else exit.reject(error);
    }
    return Promise.resolve();
  }

  setInactivityTimeout(durationMs: number | bigint): Promise<void> {
    this.#inactivityTimeouts.push(durationMs);
    return Promise.resolve();
  }

  snapshotContainer(options: ContainerSnapshotOptions = {}): Promise<ContainerSnapshot> {
    this.#snapshotsTaken += 1;
    this.#snapshots.push(options);
    return Promise.resolve({
      id: `snapshot-${this.#snapshotsTaken}`,
      size: 1024 * this.#snapshotsTaken,
      ...(options.name === undefined ? {} : { name: options.name }),
    });
  }

  async exec(argv: string[], options: ContainerExecOptions = {}): Promise<ExecProcess> {
    const stdin = await readStdin(options.stdin);
    this.#commands.push({
      argv,
      line: unwrapTimeout(argv).join(" "),
      cwd: options.cwd,
      env: options.env,
      stdin: stdin === "" ? undefined : stdin,
    });
    const answer = this.#answer(argv);
    if (answer.stops) {
      // The main process was killed (SIGKILL, as the kernel's OOM killer does): `monitor()`
      // rejects with its exit code, as the runtime's does.
      this.#running = false;
      const killed = Object.assign(new Error("Container exited with code 137"), { exitCode: 137 });
      for (const exit of this.#exits.splice(0)) exit.reject(killed);
      throw new Error("Container exited unexpectedly");
    }
    const stdout = new TextEncoder().encode(answer.stdout ?? "");
    const stderr = new TextEncoder().encode(answer.stderr ?? "");
    const exitCode = answer.exitCode ?? 0;
    const output = {
      stdout: stdout.buffer as ArrayBuffer,
      stderr: stderr.buffer as ArrayBuffer,
      exitCode,
    };
    return {
      stdin: null,
      stdout: null,
      stderr: null,
      pid: this.#commands.length,
      isPty: false,
      exitCode: Promise.resolve(exitCode),
      output: () => Promise.resolve(output),
      kill: () => {},
      resize: () => {},
    };
  }

  /** The scripted answer for `argv`: the first rule that matches and has calls left. */
  #answer(argv: readonly string[]): ScriptedResult {
    const command = unwrapTimeout(argv);
    const line = command.join(" ");
    for (const entry of this.#script) {
      if (entry.rule.times !== undefined && entry.used >= entry.rule.times) continue;
      if (!matches(entry.rule.command, line)) continue;
      entry.used += 1;
      return typeof entry.rule.answer === "function"
        ? entry.rule.answer(command)
        : entry.rule.answer;
    }
    // Nothing scripted: a command that does nothing and succeeds, as most sandbox commands do
    // for the factory's purposes (installs, clones, `git config`).
    return {};
  }

  signal(): void {
    throw new Error("The fake sandbox cannot be signalled.");
  }

  getTcpPort(): Fetcher {
    throw new Error("The fake sandbox has no ports.");
  }

  interceptOutboundHttp(): Promise<void> {
    throw new Error("The fake sandbox cannot intercept outbound HTTP.");
  }

  interceptOutboundHttps(): Promise<void> {
    throw new Error("The fake sandbox cannot intercept outbound HTTPS.");
  }

  interceptAllOutboundHttp(): Promise<void> {
    throw new Error("The fake sandbox cannot intercept outbound HTTP.");
  }

  inspect(): Promise<ContainerInfo | null> {
    return Promise.resolve({ labels: {}, image: "fake-sandbox" });
  }
}

/**
 * The command behind the factory's `timeout` wrapper: `SandboxAgent.#exec()` runs every command
 * as `timeout --kill-after=5 <seconds> <argv>`, which a script or an assertion does not name.
 */
export function unwrapTimeout(argv: readonly string[]): string[] {
  const wrapped = argv[0] === "timeout" && (argv[1] ?? "").startsWith("--kill-after=");
  return argv.slice(wrapped ? 3 : 0);
}

function matches(command: string | RegExp, line: string): boolean {
  return typeof command === "string" ? line.includes(command) : command.test(line);
}

const SANDBOX = "__oxcFactoryFakeSandbox";

/**
 * The one fake sandbox of this isolate. It lives on `globalThis` so that the test files and the
 * Worker bundle, which may be separate module graphs, script and run the same sandbox.
 */
export function fakeSandbox(): FakeSandbox {
  const globals = globalThis as unknown as Record<string, FakeSandbox | undefined>;
  return (globals[SANDBOX] ??= new FakeSandbox());
}
