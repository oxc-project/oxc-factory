/**
 * `RunnerSandbox`: the `Sandbox` backend that runs an agent's sandbox on the repository's own
 * GitHub-hosted runner instead of in a Cloudflare container.
 *
 * Starting one is asynchronous, where a container's start is synchronous: the factory runs the
 * workflow check (`runner/workflow-check.ts`), takes one of the repository's runner slots, then
 * dispatches the one fixed workflow on `factory/sandbox`. The job's relay dials back to the
 * repository's coordinator (`runner/coordinator.ts`), which holds the socket and tells this
 * agent when the relay connected or stopped. So this module holds three things:
 *
 * - the wire protocol between the relay and the coordinator: the frame types, the request id
 *   every frame carries, and what an unsolicited or unknown frame does (`readFrame()`);
 * - `RunnerRelay`, the coordinator's half of a socket: it sends one request at a time and
 *   answers with the frame whose request id matches, and closes the socket on anything else;
 * - `RunnerSandbox`, the `Sandbox` the agent reaches through its `sandbox` getter. It keeps no
 *   state of its own that matters: the run id and whether the relay is connected live in the
 *   agent's storage, so a rebuilt Durable Object reads the same sandbox back (`RunnerHost`).
 *
 * The relay's own code lives in `.github/` (t09) and replays `protocol.fixture.json`, so the two
 * sides cannot drift apart.
 */
import { sandboxRefusal, type DeploymentCaps, type SandboxBackend } from "../environment.ts";
import { SandboxStopped } from "../sandbox.ts";
import type {
  Sandbox,
  SandboxExecOptions,
  SandboxOutput,
  SandboxSnapshot,
  SandboxStartOptions,
} from "../sandbox.ts";
import type { AgentRef, PendingRunInput } from "./coordinator-state.ts";
import type { SandboxCheck } from "./workflow-check.ts";

/**
 * The header the relay sends its OIDC token in. The sandbox route reads it, verifies the token,
 * and forwards the upgrade to the coordinator with the run id and the token's `jti`.
 */
export const RELAY_TOKEN_HEADER = "x-factory-oidc";

/** The most characters one frame may carry, in either direction. */
export const MAX_FRAME_CHARS = 512 * 1024;

/**
 * The most characters one command's stdout or stderr may carry over the wire. A turn's output is
 * cut further (`MAX_OUTPUT_CHARS` in `src/tools.ts`); this is the protocol's own cap, so a command
 * that prints a whole file cannot fill the socket or the agent's memory.
 */
export const MAX_OUTPUT_CHARS = 128 * 1024;

/** The fixed reason `RunnerSandbox.snapshot()` gives: a GitHub-hosted runner cannot snapshot. */
export const RUNNER_NO_SNAPSHOT_REASON = "A runner sandbox cannot take a snapshot.";

/** The fixed reason an exec fails when the coordinator holds no socket for the run. */
export const NO_SOCKET_REASON = "The runner's relay is not connected.";

/** The fixed reason a sandbox operation gives once the runner's relay is gone. */
export const RUNNER_STOPPED_REASON =
  "The runner sandbox stopped since prepare(); its workspace is gone. Rerun the workflow.";

/** How long a destroy waits for the relay to exit before the run is cancelled through the API. */
export const STOP_TIMEOUT_MS = 30_000;

/** A command as the wire carries it: what to run, where, with what, and what to mask. */
export interface ExecWireRequest {
  type: "exec";
  /** This request's id: its answer carries the same one. */
  request_id: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** The command's stdin, or an empty string when it reads none. */
  stdin: string;
  /** The command's time limit in milliseconds, as `SandboxExecOptions.timeoutSeconds` asks it. */
  timeout_ms: number;
  /** The exact strings to mask in the output, such as the clone token. Never key names. */
  mask: string[];
}

/** What the relay answers an exec with. */
export interface ExecWireResponse {
  type: "exec_result";
  request_id: string;
  exit_code: number;
  stdout: string;
  stderr: string;
}

/** A destroy: clean up the workspace and exit. */
export interface DestroyWireRequest {
  type: "destroy";
  request_id: string;
}

/** What the relay answers a destroy with: its own exit code. */
export interface DestroyWireResponse {
  type: "destroyed";
  request_id: string;
  exit_code: number;
}

/** What the coordinator sends the relay. */
export type RelayRequest = ExecWireRequest | DestroyWireRequest;

/** What the relay sends the coordinator. */
export type RelayResponse = ExecWireResponse | DestroyWireResponse;

/** An exec as the caller names it; the request id and the type are the protocol's. */
export interface RunnerExecRequest {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  timeout_ms: number;
  mask: string[];
}

/** What one request on the socket answered. */
export type RelayAnswer = { ok: true; response: RelayResponse } | { ok: false; reason: string };

/** What a frame read off the socket decides: an answer to a request, or a close. */
export type FrameRead =
  | { action: "answer"; response: RelayResponse }
  | { action: "close"; reason: string };

/** Whether `value` is a plain object: not null, not an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads one frame the relay sent. Only an answer to a request the coordinator is waiting for is
 * taken; anything else — a frame that is not JSON, an unknown type, a request id nothing waits
 * for, an exit code that is not an integer — closes the socket, so a confused or hostile relay
 * cannot leave the coordinator waiting or answer for another request.
 */
export function readFrame(text: string, pending: ReadonlySet<string>): FrameRead {
  if (text.length > MAX_FRAME_CHARS) return { action: "close", reason: "the frame is too large" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { action: "close", reason: "the frame is not JSON" };
  }
  if (!isRecord(value)) return { action: "close", reason: "the frame is not an object" };
  const type = value.type;
  const requestId = value.request_id;
  if (typeof requestId !== "string" || requestId === "") {
    return { action: "close", reason: "the frame has no request id" };
  }
  if (!pending.has(requestId)) {
    return { action: "close", reason: "the frame answers no request" };
  }
  const exitCode = value.exit_code;
  if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) {
    return { action: "close", reason: "the frame has no exit code" };
  }
  if (type === "exec_result") {
    const stdout = value.stdout;
    const stderr = value.stderr;
    if (typeof stdout !== "string" || typeof stderr !== "string") {
      return { action: "close", reason: "the frame has no output" };
    }
    return {
      action: "answer",
      response: {
        type: "exec_result",
        request_id: requestId,
        exit_code: exitCode,
        stdout: truncate(stdout, MAX_OUTPUT_CHARS),
        stderr: truncate(stderr, MAX_OUTPUT_CHARS),
      },
    };
  }
  if (type === "destroyed") {
    return {
      action: "answer",
      response: { type: "destroyed", request_id: requestId, exit_code: exitCode },
    };
  }
  return { action: "close", reason: "the frame's type is unknown" };
}

/** `text` cut to its first `max` characters, with the cut marked. */
function truncate(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n[${text.length - max} characters omitted]`;
}

/** The socket the coordinator's half of the relay sends on and closes. */
export interface RelaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/**
 * The coordinator's half of the relay's socket: it sends one request, waits for the frame whose
 * request id matches, and keeps the answers it gets apart by that id. The coordinator holds one
 * `RunnerRelay` per connected run and drops it when the socket closes.
 */
export class RunnerRelay {
  #socket: RelaySocket | undefined;
  readonly #pending = new Map<string, (answer: RelayAnswer) => void>();
  #next = 0;

  /** Whether a relay is attached now. */
  get connected(): boolean {
    return this.#socket !== undefined;
  }

  /** The requests this relay is waiting for, which only they may answer. */
  get pending(): string[] {
    return [...this.#pending.keys()];
  }

  /** Takes the socket the route just upgraded. */
  attach(socket: RelaySocket): void {
    if (this.#socket !== undefined) throw new Error("The relay already holds a socket.");
    this.#socket = socket;
  }

  /** A frame the relay sent: an answer to a waiting request, or the socket closes. */
  message(text: string): void {
    const read = readFrame(text, new Set(this.#pending.keys()));
    if (read.action === "close") {
      this.#close(read.reason);
      return;
    }
    const answer = this.#pending.get(read.response.request_id);
    if (answer === undefined) {
      this.#close("the frame answers no request");
      return;
    }
    this.#pending.delete(read.response.request_id);
    answer({ ok: true, response: read.response });
  }

  /** The socket ended: nothing more is sent, and every waiting request fails. */
  closed(): void {
    this.#socket = undefined;
    for (const answer of this.#pending.values()) {
      answer({ ok: false, reason: "the relay's socket closed" });
    }
    this.#pending.clear();
  }

  /** Runs one command, answering with what the relay printed and the code it exited with. */
  async exec(request: RunnerExecRequest, timeoutMs: number): Promise<RelayAnswer> {
    return await this.#ask({ type: "exec", request_id: this.#requestId(), ...request }, timeoutMs);
  }

  /** Tells the relay to clean up and exit, and answers with its exit code. */
  async stop(timeoutMs = STOP_TIMEOUT_MS): Promise<RelayAnswer> {
    return await this.#ask({ type: "destroy", request_id: this.#requestId() }, timeoutMs);
  }

  /** Ends the socket from this side, telling the relay why: an idle run, a lost one. */
  end(reason: string): void {
    this.#close(reason);
  }

  #requestId(): string {
    this.#next += 1;
    return `req-${this.#next}`;
  }

  async #ask(frame: RelayRequest, timeoutMs: number): Promise<RelayAnswer> {
    const socket = this.#socket;
    if (socket === undefined) return { ok: false, reason: NO_SOCKET_REASON };
    const text = JSON.stringify(frame);
    if (text.length > MAX_FRAME_CHARS) {
      return { ok: false, reason: "the request is too large to send" };
    }
    const answered = new Promise<RelayAnswer>((resolve) => {
      this.#pending.set(frame.request_id, resolve);
    });
    socket.send(text);
    const deadline = delay(timeoutMs);
    const timed = await Promise.race([answered, deadline.promise.then(() => undefined)]);
    deadline.cancel();
    if (timed !== undefined) return timed;
    // No answer in time: the request can never be matched, so the socket is no longer trusted.
    this.#pending.delete(frame.request_id);
    this.#close("the relay did not answer in time");
    return { ok: false, reason: "the relay did not answer in time" };
  }

  #close(reason: string): void {
    const socket = this.#socket;
    this.closed();
    socket?.close(1002, reason.slice(0, 120));
  }
}

/** A timer that resolves its promise, and can be cancelled so no timer outlives its race. */
function delay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, ms));
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/** The repository's numeric ids, as the dispatch read them. */
export interface RunnerRepositoryIds {
  /** The full name `owner/repo`. */
  repository: string;
  /** The repository's numeric id, as a string. */
  repositoryId: string;
  /** The repository owner's numeric id, as a string. */
  ownerId: string;
}

/** The GitHub reads and writes a runner start and a runner destroy make. */
export interface RunnerGitHub {
  /** t03's check of the sandbox workflow: its head SHA, or the fixed reason it refused. */
  check(): Promise<SandboxCheck>;
  /** The repository's and its owner's numeric ids, read once and kept. */
  ids(): Promise<RunnerRepositoryIds>;
  /** Dispatches the one fixed workflow, and answers with the run's id. */
  dispatch(): Promise<string>;
  /** Cancels a run through the API, on the repository that dispatched it. */
  cancel(runId: string): Promise<void>;
}

/** What the coordinator answers a request for a slot. */
export type ReserveAnswer =
  | { ok: true; slot: string; reserved_until: number }
  | { ok: false; reason: string };

/** What the coordinator answers a record. */
export type RecordAnswer = { ok: true } | { ok: false; reason: string };

/**
 * The repository's coordinator, as this sandbox reaches it: over RPC, never by holding the socket.
 * The coordinator owns the relay's socket; this side only asks it to run a command, to stop the
 * run, or to note when the run should idle out.
 */
export interface RunnerCoordinatorPort {
  reserve(maxJobs: number): Promise<ReserveAnswer>;
  record(slot: string, run: PendingRunInput): Promise<RecordAnswer>;
  release(slot: string): Promise<boolean>;
  exec(runId: string, request: RunnerExecRequest): Promise<RelayAnswer>;
  stop(runId: string): Promise<RelayAnswer>;
  /** Sets the run's idle deadline: past it the coordinator closes the socket, as the relay's own
   * 30-minute idle exit does. */
  idle(runId: string, durationMs: number): Promise<boolean>;
}

/**
 * The runner's state, which lives in the agent's Durable Object storage rather than in this
 * object: the backend, the run id, whether the relay is connected, and the `prepare()` attempt the
 * run belongs to. A rebuilt Durable Object reads the same sandbox back, and `running` is a
 * synchronous read, as `SandboxAgent.#runningSandbox()` needs.
 */
export interface RunnerStoredState {
  runId: string | null;
  connected: boolean;
  attempt: number | null;
}

/** The two things a start waits for: the relay connecting, and the relay stopping. */
export interface RunnerSignals {
  /** Resolves once the coordinator reports the run's relay connected. */
  connected(): Promise<void>;
  /** Resolves once the coordinator reports the run's relay gone. */
  stopped(): Promise<void>;
}

/** The agent's side of the runner: its storage, its waiters, and its generation check. */
export interface RunnerHost {
  /** The stored state, read synchronously: `running` is read that way. */
  stored(): RunnerStoredState;
  /** Writes part of the stored state, synchronously. */
  update(patch: Partial<RunnerStoredState>): void;
  /** The one waiter per run id, which the coordinator's notify RPC resolves. */
  signals(runId: string): RunnerSignals;
  /** Settles a run's waiters as if the coordinator had reported it stopped. */
  stopped(runId: string): void;
  /** Whether a relay for `runId` belongs to the run the agent holds now. */
  accept(runId: string): boolean;
  /** Throws when `attempt` is no longer the current `prepare()` attempt. */
  assertCurrent(attempt: number | undefined, action: string): void;
}

/** The repository's sandbox config, as t02 reads it from `.agents/environment.json`. */
export interface RunnerSandboxConfig {
  backend: SandboxBackend;
  max_jobs: number;
  start_timeout_ms: number;
}

/** What `RunnerSandbox` needs: the config, the ports, and the agent's own state. */
export interface RunnerSandboxOptions {
  config: RunnerSandboxConfig;
  caps: Pick<DeploymentCaps, "sandboxBackends">;
  /** The agent Durable Object a run belongs to, which the coordinator notifies. */
  agent: AgentRef;
  /** The `prepare()` attempt this sandbox starts for; left out for a rebuilt sandbox. */
  attempt?: number;
  github: RunnerGitHub;
  coordinator: RunnerCoordinatorPort;
  host: RunnerHost;
}

/**
 * Whether a relay connection for `runId` belongs to the run this agent holds now: the run id and
 * the `prepare()` attempt must both be the stored ones. A relay from an earlier attempt is
 * refused, and the coordinator cancels its run.
 */
export function relayAccepted(stored: RunnerStoredState, runId: string, attempt: number): boolean {
  return stored.runId === runId && stored.attempt !== null && stored.attempt === attempt;
}

/** One run id's waiters, and what the coordinator last reported about it. */
interface Waiter {
  connected: boolean;
  stopped: boolean;
  readonly connect: (() => void)[];
  readonly stop: (() => void)[];
}

/**
 * One waiter per run id, kept by the agent: `monitor()` awaits it, and the coordinator's notify
 * RPC resolves it. Rebuilding `RunnerSandbox` on each `sandbox` read would otherwise leave the
 * `monitor()` a `#watchSandbox()` call made with nothing to settle it.
 */
export class RunnerWaiters {
  readonly #runs = new Map<string, Waiter>();

  #waiter(runId: string): Waiter {
    let waiter = this.#runs.get(runId);
    if (waiter === undefined) {
      waiter = { connected: false, stopped: false, connect: [], stop: [] };
      this.#runs.set(runId, waiter);
    }
    return waiter;
  }

  /** The run's two waiters, each resolved at once when it is already settled. */
  signals(runId: string): RunnerSignals {
    const waiter = this.#waiter(runId);
    return {
      connected: () =>
        waiter.connected
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              waiter.connect.push(resolve);
            }),
      stopped: () =>
        waiter.stopped
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              waiter.stop.push(resolve);
            }),
    };
  }

  /** What the coordinator reported: the relay connected, or it stopped. */
  notify(runId: string, connected: boolean): void {
    const waiter = this.#waiter(runId);
    if (connected) {
      waiter.connected = true;
      for (const resolve of waiter.connect.splice(0)) resolve();
      return;
    }
    waiter.stopped = true;
    for (const resolve of waiter.stop.splice(0)) resolve();
    for (const resolve of waiter.connect.splice(0)) resolve();
  }

  /** Whether the run's relay is connected, as last reported. */
  isConnected(runId: string): boolean {
    return this.#waiter(runId).connected;
  }
}

/**
 * The sandbox that runs on the repository's own GitHub-hosted runner. `SandboxAgent` reaches it
 * through its `sandbox` getter, which builds one per read from the stored run id, so nothing here
 * outlives the Durable Object.
 */
export class RunnerSandbox implements Sandbox {
  readonly #options: RunnerSandboxOptions;
  /** The runs this sandbox already cancelled, so a stale path cancels a run once. */
  readonly #cancelled = new Set<string>();

  constructor(options: RunnerSandboxOptions) {
    this.#options = options;
  }

  /** Whether the relay is connected now, read synchronously from the agent's storage. */
  get running(): boolean {
    const stored = this.#options.host.stored();
    return stored.runId !== null && stored.connected;
  }

  /**
   * Starts a runner sandbox: the workflow check, then a slot, then the one fixed dispatch. The
   * relay dials back to the coordinator, and this resolves once the coordinator reports it
   * connected. A refused check, a full repository, a refused dispatch or a relay that never
   * arrives cancels the run and fails the start.
   */
  async start(_options: SandboxStartOptions = {}): Promise<void> {
    const { config, caps, github, coordinator, host, attempt } = this.#options;
    const refusal = sandboxRefusal(config.backend, caps);
    if (refusal !== null) throw new Error(`The runner sandbox cannot start: ${refusal}.`);
    // The workflow check runs before a slot is taken: a refused check dispatches nothing.
    await this.#cancel(host.stored().runId);
    await this.#current(attempt, "sandbox start");
    const check = await github.check();
    await this.#current(attempt, "sandbox start");
    if (!check.ok) throw new Error(`The runner sandbox cannot start: ${check.reason}`);
    const reserved = await coordinator.reserve(config.max_jobs);
    await this.#current(attempt, "sandbox start");
    if (!reserved.ok) throw new Error(`The runner sandbox could not start: ${reserved.reason}.`);
    let runId: string | null = null;
    try {
      const ids = await github.ids();
      await this.#current(attempt, "sandbox start");
      runId = await github.dispatch();
      await this.#current(attempt, "sandbox start", runId);
      // The run is stored before it is recorded, so a relay that dials back at once is this
      // agent's own run rather than a stale one.
      host.update({ runId, connected: false, attempt: attempt ?? null });
      const recorded = await coordinator.record(reserved.slot, {
        run_id: runId,
        repository_id: ids.repositoryId,
        repository: ids.repository,
        repository_owner_id: ids.ownerId,
        agent: this.#options.agent,
        workflow_sha: check.head,
        attempt: attempt ?? 0,
        expires_at: Date.now() + config.start_timeout_ms,
      });
      await this.#current(attempt, "sandbox start", runId);
      if (!recorded.ok) {
        throw new Error(`The runner sandbox could not record its run: ${recorded.reason}.`);
      }
    } catch (error) {
      await coordinator.release(reserved.slot);
      await this.#cancel(runId);
      this.#forget(runId);
      throw error;
    }
    const started = runId;
    const signals = host.signals(started);
    const deadline = delay(config.start_timeout_ms);
    const outcome = await Promise.race([
      signals.connected().then(() => "connected" as const),
      signals.stopped().then(() => "stopped" as const),
      deadline.promise.then(() => "timeout" as const),
    ]);
    deadline.cancel();
    // The wait for the relay is an await like any other: a newer prepare() that took over while
    // this start waited must not have its own run's connected flag cleared by this stale one.
    await this.#current(attempt, "sandbox start", started);
    if (outcome !== "connected") {
      // A run that never connected, or one whose relay stopped first, is cancelled: nothing else
      // can free its slot, and the start fails as any lost sandbox does.
      await this.#cancel(started);
      host.update({ connected: false });
      throw new SandboxStopped(
        outcome === "timeout"
          ? `The runner sandbox did not connect within ${config.start_timeout_ms} ms.`
          : RUNNER_STOPPED_REASON,
      );
    }
    host.update({ connected: true });
  }

  /** Runs one command over the relay, through the coordinator's socket. */
  async exec(argv: string[], options: SandboxExecOptions): Promise<SandboxOutput> {
    const runId = this.#requireRun();
    const answer = await this.#options.coordinator.exec(runId, {
      argv,
      cwd: options.cwd,
      env: options.env,
      stdin: options.stdin ?? "",
      timeout_ms: Math.max(1, Math.round(options.timeoutSeconds * 1000)),
      mask: [...(options.mask ?? [])],
    });
    if (!answer.ok || answer.response.type !== "exec_result") {
      // No socket, or a socket that closed or went silent: the sandbox is gone. The flag is only
      // this run's to clear: a newer run's connection is not this command's to report on.
      if (this.#options.host.stored().runId === runId) {
        this.#options.host.update({ connected: false });
      }
      throw new SandboxStopped(RUNNER_STOPPED_REASON);
    }
    return {
      exitCode: answer.response.exit_code,
      stdout: answer.response.stdout,
      stderr: answer.response.stderr,
    };
  }

  /**
   * Tells the relay to clean up and exit. A relay that does not exit in time has its run
   * cancelled through the API, so a stuck job cannot keep one of the repository's slots.
   */
  async destroy(): Promise<void> {
    const { coordinator, host } = this.#options;
    const runId = host.stored().runId;
    host.update({ connected: false });
    if (runId === null) return;
    const answer = await coordinator.stop(runId);
    if (!answer.ok) await this.#cancel(runId);
    host.update({ runId: null, connected: false, attempt: null });
    // The factory asked for the end, so a `monitor()` call settles and `sandbox-exit` logs it.
    host.stopped(runId);
  }

  /** Settles when the runner stops, and at once for one that is not running. */
  async monitor(): Promise<void> {
    const stored = this.#options.host.stored();
    if (stored.runId === null || !stored.connected) return;
    await this.#options.host.signals(stored.runId).stopped();
  }

  /**
   * Sets the run's idle deadline in the coordinator, besides the relay's own 30-minute idle exit:
   * whichever comes first stops the sandbox.
   */
  async setInactivityTimeout(durationMs: number): Promise<void> {
    const stored = this.#options.host.stored();
    if (stored.runId === null) return;
    await this.#options.coordinator.idle(stored.runId, durationMs);
  }

  async snapshot(_options: { name: string }): Promise<SandboxSnapshot> {
    throw new Error(RUNNER_NO_SNAPSHOT_REASON);
  }

  /** The stored run, for a command that needs a connected relay. */
  #requireRun(): string {
    const stored = this.#options.host.stored();
    if (stored.runId === null || !stored.connected) throw new SandboxStopped(RUNNER_STOPPED_REASON);
    return stored.runId;
  }

  /** Forgets the stored run, when it is still `runId`: a start that failed leaves none. */
  #forget(runId: string | null): void {
    if (runId === null) return;
    if (this.#options.host.stored().runId === runId) {
      this.#options.host.update({ runId: null, connected: false, attempt: null });
    }
  }

  /** Checks the attempt is current after an await, cancelling `runId` when it is not. */
  async #current(
    attempt: number | undefined,
    action: string,
    runId: string | null = null,
  ): Promise<void> {
    try {
      this.#options.host.assertCurrent(attempt, action);
    } catch (error) {
      await this.#cancel(runId);
      throw error;
    }
  }

  /** Cancels a run through the API, ignoring a cancel that fails: the slot's own checks free it. */
  async #cancel(runId: string | null): Promise<void> {
    if (runId === null || this.#cancelled.has(runId)) return;
    this.#cancelled.add(runId);
    try {
      await this.#options.github.cancel(runId);
    } catch {
      // Logged by the caller's own path if it matters; a failed cancel never hides the failure.
    }
  }
}
