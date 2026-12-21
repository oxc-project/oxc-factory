/**
 * `RunnerSandbox` and the relay's protocol in Node: a fake socket pair stands in for the relay,
 * and msw answers GitHub as the existing fakes do.
 *
 * What is covered here: the start's order (the workflow check, then a `max_jobs` slot, then the
 * one fixed dispatch), the exec round trip and its caps, the request id every frame carries, what
 * an unsolicited frame does, destroy with and without a relay that exits, the start timeout, the
 * attempt tie, and the fixture (`protocol.fixture.json`) both sides replay.
 *
 * What needs the real runtime is in `src/workers-test/runner/sandbox.test.ts`: the coordinator's
 * Durable Object, its socket, and the agent's storage.
 */
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  NO_ACTIONS_WRITE_REASON,
  Octokit,
  cancelSandboxRun,
  dispatchSandboxWorkflow,
  parseRepo,
  repositoryIds,
  type RepositoryIds,
} from "../github.ts";
import { SandboxStopped } from "../sandbox.ts";
import type { AgentRef, PendingRunInput } from "./coordinator-state.ts";
import FIXTURE_TEXT from "./protocol.fixture.json?raw";
import {
  MAX_FRAME_CHARS,
  MAX_OUTPUT_CHARS,
  NO_SOCKET_REASON,
  RELAY_TOKEN_HEADER,
  RUNNER_NO_SNAPSHOT_REASON,
  RunnerRelay,
  RunnerSandbox,
  RunnerWaiters,
  readFrame,
  relayAccepted,
  type RecordAnswer,
  type RelayAnswer,
  type RelayRequest,
  type RelayResponse,
  type RelaySocket,
  type ReserveAnswer,
  type RunnerCoordinatorPort,
  type RunnerExecRequest,
  type RunnerGitHub,
  type RunnerHost,
  type RunnerStoredState,
} from "./sandbox.ts";
import type { SandboxCheck } from "./workflow-check.ts";

const FIXTURE = JSON.parse(FIXTURE_TEXT) as {
  version: number;
  connect: { path: string; header: string; run_header: string; jti_header: string };
  exec: { request: Record<string, unknown>; response: RelayResponse };
  destroy: { request: Record<string, unknown>; response: RelayResponse };
};

const API = "https://api.github.com";
const REPO = "oxc-project/oxc-factory";
const REF = parseRepo(REPO);
const REPOSITORY_ID = 4321;
const OWNER_ID = 99;
const HEAD = "a".repeat(40);
const RUN_ID = "7788";
const AGENT: AgentRef = { binding: "BUILD_AGENT", name: `${REPO}#236/t07` };
/** The fixture's exec, as the sandbox is asked to run it. */
const EXEC: RunnerExecRequest = {
  argv: FIXTURE.exec.request.argv as string[],
  cwd: FIXTURE.exec.request.cwd as string,
  env: FIXTURE.exec.request.env as Record<string, string>,
  stdin: FIXTURE.exec.request.stdin as string,
  timeout_ms: FIXTURE.exec.request.timeout_ms as number,
  mask: FIXTURE.exec.request.mask as string[],
};

/** Every GitHub request the test's handlers saw, in order, with its body. */
let requests: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
/** The run ids the API was asked to cancel, in order. */
let cancelled: number[] = [];
/** What the dispatch answers: a run id, or the status GitHub answers. */
let dispatched: { runId: number } | { status: number } = { runId: Number(RUN_ID) };
/** The order of the start's own steps, as both the fakes and GitHub saw them. */
let order: string[] = [];

const server = setupServer(
  http.post(
    `${API}/repos/:owner/:repo/actions/workflows/:file/dispatches`,
    async ({ request, params }) => {
      order.push("dispatch");
      requests.push({
        method: "POST",
        path: `/actions/workflows/${String(params.file)}/dispatches`,
        body: (await request.json()) as Record<string, unknown>,
      });
      if ("status" in dispatched) return new HttpResponse(null, { status: dispatched.status });
      return HttpResponse.json({
        workflow_run_id: dispatched.runId,
        run_url: `${API}/repos/${REPO}/actions/runs/${dispatched.runId}`,
        html_url: `https://github.com/${REPO}/actions/runs/${dispatched.runId}`,
      });
    },
  ),
  http.get(`${API}/repos/:owner/:repo`, ({ params }) => {
    requests.push({
      method: "GET",
      path: `/repos/${String(params.owner)}/${String(params.repo)}`,
      body: null,
    });
    return HttpResponse.json({ id: REPOSITORY_ID, owner: { id: OWNER_ID } });
  }),
  http.post(`${API}/repos/:owner/:repo/actions/runs/:id/cancel`, ({ params }) => {
    cancelled.push(Number(params.id));
    return new HttpResponse(null, { status: 202 });
  }),
);

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  requests = [];
  cancelled = [];
  order = [];
  dispatched = { runId: Number(RUN_ID) };
});

/** One end of a fake socket pair: what it sent, and whether it was closed. */
class FakeSocket implements RelaySocket {
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  /** What the far side does with each frame this end sends. */
  onSend: (data: string) => void = () => {};

  send(data: string): void {
    this.sent.push(data);
    this.onSend(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
}

/**
 * Attaches a fake relay to `relay`: each frame is answered with what `answer` returns, and a
 * frame it does not answer is left to the request's own timeout.
 */
function connect(
  relay: RunnerRelay,
  answer: (frame: RelayRequest) => RelayResponse | undefined,
): FakeSocket {
  const socket = new FakeSocket();
  socket.onSend = (data) => {
    const frame = JSON.parse(data) as RelayRequest;
    const response = answer(frame);
    if (response !== undefined) relay.message(JSON.stringify(response));
  };
  relay.attach(socket);
  return socket;
}

/** The relay's own answer: exit 0, and the exec's stdout as the test wrote it. */
function answerOk(frame: RelayRequest): RelayResponse {
  if (frame.type === "destroy") {
    return { type: "destroyed", request_id: frame.request_id, exit_code: 0 };
  }
  return {
    type: "exec_result",
    request_id: frame.request_id,
    exit_code: 0,
    stdout: "ok\n",
    stderr: "",
  };
}

/** The agent's storage and waiters, as the real agent keeps them. */
class FakeHost implements RunnerHost {
  #state: RunnerStoredState;
  /** The latest `prepare()` attempt, which a start's own attempt must equal. */
  generation = 1;
  readonly waiters = new RunnerWaiters();

  constructor(state: Partial<RunnerStoredState> = {}) {
    this.#state = { runId: null, connected: false, attempt: null, ...state };
  }

  stored(): RunnerStoredState {
    return this.#state;
  }

  update(patch: Partial<RunnerStoredState>): void {
    this.#state = { ...this.#state, ...patch };
  }

  signals(runId: string) {
    return this.waiters.signals(runId);
  }

  stopped(runId: string): void {
    this.waiters.notify(runId, false);
  }

  accept(runId: string): boolean {
    return relayAccepted(this.#state, runId, this.generation);
  }

  assertCurrent(attempt: number | undefined, action: string): void {
    if (attempt !== undefined && attempt !== this.generation) {
      throw new Error(`prepare() attempt ${attempt} was replaced; not running ${action}.`);
    }
  }

  /** What the agent's `runnerNotify` does with a notification it takes. */
  notify(runId: string, connected: boolean): void {
    this.waiters.notify(runId, connected);
    if (this.#state.runId === runId) this.update({ connected });
  }
}

/** The repository's coordinator, as the sandbox reaches it: over RPC, with the socket inside. */
class FakeCoordinator implements RunnerCoordinatorPort {
  readonly relay = new RunnerRelay();
  readonly calls: string[] = [];
  readonly recorded: PendingRunInput[] = [];
  readonly released: string[] = [];
  readonly idles: { runId: string; durationMs: number }[] = [];
  reserveAnswer: ReserveAnswer = { ok: true, slot: "slot-1", reserved_until: 0 };
  recordAnswer: RecordAnswer = { ok: true };
  /** What the relay does with each frame, once one is attached. */
  answer: (frame: RelayRequest) => RelayResponse | undefined = answerOk;
  /** The agent to notify once a run is recorded, or undefined for a relay that never dials back. */
  onRecorded: ((run: PendingRunInput) => void) | undefined;

  async reserve(maxJobs: number): Promise<ReserveAnswer> {
    this.calls.push(`reserve:${maxJobs}`);
    order.push("reserve");
    return this.reserveAnswer;
  }

  async record(slot: string, run: PendingRunInput): Promise<RecordAnswer> {
    this.calls.push(`record:${run.run_id}`);
    if (!this.recordAnswer.ok) return this.recordAnswer;
    this.recorded.push(run);
    this.onRecorded?.(run);
    return this.recordAnswer;
  }

  async release(slot: string): Promise<boolean> {
    this.calls.push(`release:${slot}`);
    this.released.push(slot);
    return true;
  }

  async exec(_runId: string, request: RunnerExecRequest): Promise<RelayAnswer> {
    return await this.relay.exec(request, 200);
  }

  async stop(_runId: string): Promise<RelayAnswer> {
    return await this.relay.stop(50);
  }

  async idle(runId: string, durationMs: number): Promise<boolean> {
    this.idles.push({ runId, durationMs });
    return true;
  }

  /** The relay dials back, and the coordinator tells the agent its run connected. */
  connect(host: FakeHost): void {
    connect(this.relay, (frame) => this.answer(frame));
    const run = this.recorded.at(-1);
    if (run !== undefined) host.notify(run.run_id, true);
  }
}

/** The GitHub port, over the real helpers and the fake network. */
function fakeGitHub(check: SandboxCheck = { ok: true, head: HEAD }): RunnerGitHub {
  const github = new Octokit({ auth: "test-token" });
  return {
    check: async () => check,
    ids: async () => await repositoryIds(github, REF),
    dispatch: async () => await dispatchSandboxWorkflow(github, REF),
    cancel: async (runId) => await cancelSandboxRun(github, REF, runId),
  };
}

/** A sandbox over the fakes, whose relay dials back and connects as its run is recorded. */
function runnerSandbox(options: {
  host?: FakeHost;
  coordinator?: FakeCoordinator;
  github?: RunnerGitHub;
  attempt?: number;
  startTimeoutMs?: number;
  caps?: { sandboxBackends: ("container" | "runner")[] };
  maxJobs?: number;
  relay?: boolean;
}): { sandbox: RunnerSandbox; host: FakeHost; coordinator: FakeCoordinator; github: RunnerGitHub } {
  const host = options.host ?? new FakeHost();
  const coordinator = options.coordinator ?? new FakeCoordinator();
  const github = options.github ?? fakeGitHub();
  if (options.relay !== false) {
    coordinator.onRecorded ??= (run) => {
      connect(coordinator.relay, (frame) => coordinator.answer(frame));
      host.notify(run.run_id, true);
    };
  }
  const sandbox = new RunnerSandbox({
    config: {
      backend: "runner",
      max_jobs: options.maxJobs ?? 4,
      start_timeout_ms: options.startTimeoutMs ?? 5_000,
    },
    caps: options.caps ?? { sandboxBackends: ["container", "runner"] },
    agent: AGENT,
    ...(options.attempt === undefined ? {} : { attempt: options.attempt }),
    github,
    coordinator,
    host,
  });
  return { sandbox, host, coordinator, github };
}

describe("the runner sandbox's start", () => {
  it("takes a max_jobs slot before anything is dispatched", async () => {
    const { sandbox } = runnerSandbox({});
    await sandbox.start({});

    expect(order.indexOf("reserve")).toBeLessThan(order.indexOf("dispatch"));
    expect(order.indexOf("dispatch")).toBeGreaterThanOrEqual(0);
  });

  it("dispatches the one fixed workflow on factory/sandbox and records its run", async () => {
    const { sandbox, coordinator, host } = runnerSandbox({});
    await sandbox.start({});

    // The workflow file is fixed: the code builds it, and no argument can change it.
    expect(requests.map((request) => request.path)).toEqual([
      `/repos/oxc-project/oxc-factory`,
      "/actions/workflows/factory-sandbox.yml/dispatches",
    ]);
    expect(requests[1]?.body).toEqual({ ref: "factory/sandbox", return_run_details: true });
    expect(coordinator.recorded[0]).toMatchObject({
      run_id: RUN_ID,
      repository: REPO,
      repository_id: String(REPOSITORY_ID),
      repository_owner_id: String(OWNER_ID),
      workflow_sha: HEAD,
      agent: AGENT,
    });
    expect(coordinator.recorded[0]?.expires_at).toBeGreaterThan(Date.now());
    expect(host.stored()).toEqual({ runId: RUN_ID, connected: true, attempt: null });
  });

  it("dispatches nothing when the workflow check refuses", async () => {
    const { sandbox, coordinator } = runnerSandbox({
      github: fakeGitHub({ ok: false, refusal: "differs", reason: "the workflow differs" }),
    });
    await expect(sandbox.start({})).rejects.toThrow(/the workflow differs/);
    expect(requests).toEqual([]);
    expect(coordinator.calls).toEqual([]);
  });

  it("fails a start beyond max_jobs, and dispatches nothing", async () => {
    const coordinator = new FakeCoordinator();
    coordinator.reserveAnswer = { ok: false, reason: "the repository's 1 runner slots are taken" };
    const { sandbox } = runnerSandbox({ coordinator, maxJobs: 1 });
    await expect(sandbox.start({})).rejects.toThrow(/1 runner slots are taken/);
    expect(requests).toEqual([]);
    expect(coordinator.calls).toEqual(["reserve:1"]);
  });

  it("fails a backend the deployment does not allow, before anything else", async () => {
    const { sandbox, coordinator } = runnerSandbox({ caps: { sandboxBackends: ["container"] } });
    await expect(sandbox.start({})).rejects.toThrow(/does not allow the runner sandbox backend/);
    expect(coordinator.calls).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("fails with a fixed reason when the dispatch is refused for a missing Actions write", async () => {
    dispatched = { status: 403 };
    const { sandbox, coordinator } = runnerSandbox({});
    await expect(sandbox.start({})).rejects.toThrow(NO_ACTIONS_WRITE_REASON);
    // The slot it took is released, and nothing is recorded.
    expect(coordinator.released).toEqual(["slot-1"]);
    expect(coordinator.recorded).toEqual([]);
  });

  it("cancels the previous run when a new prepare() starts one", async () => {
    const host = new FakeHost({ runId: "4321", connected: true, attempt: 1 });
    host.generation = 2;
    const { sandbox, coordinator } = runnerSandbox({ host, attempt: 2 });
    await sandbox.start({});

    expect(cancelled).toEqual([4321]);
    expect(coordinator.recorded[0]?.run_id).toBe(RUN_ID);
  });

  it("cancels the run and fails the start when the relay never connects in time", async () => {
    const { sandbox, host } = runnerSandbox({ relay: false, startTimeoutMs: 20 });
    await expect(sandbox.start({})).rejects.toThrow(SandboxStopped);
    expect(cancelled).toEqual([Number(RUN_ID)]);
    expect(host.stored().connected).toBe(false);
  });

  it("cancels the run when the attempt is stale after an await", async () => {
    const host = new FakeHost();
    const github = fakeGitHub();
    const { sandbox } = runnerSandbox({
      host,
      attempt: 1,
      // A newer prepare() claims the next generation while the start waits for its dispatch.
      github: {
        ...github,
        dispatch: async () => {
          const runId = await github.dispatch();
          host.generation = 2;
          return runId;
        },
      },
    });
    await expect(sandbox.start({})).rejects.toThrow(/attempt 1 was replaced/);
    expect(cancelled).toEqual([Number(RUN_ID)]);
    expect(host.stored().runId).toBeNull();
  });

  it("does not clear a newer attempt's connection when a stale start times out", async () => {
    const host = new FakeHost();
    const coordinator = new FakeCoordinator();
    // A newer prepare() stores and connects its own run while this start waits for its relay.
    coordinator.onRecorded = () => {
      setTimeout(() => {
        host.generation = 2;
        host.update({ runId: "9999", connected: true, attempt: 2 });
      }, 0);
    };
    const { sandbox } = runnerSandbox({
      host,
      coordinator,
      attempt: 1,
      relay: false,
      startTimeoutMs: 20,
    });

    // The stale start fails on its generation, and cancels only its own run: the newer attempt's
    // connected flag stays as its relay left it.
    await expect(sandbox.start({})).rejects.toThrow(/attempt 1 was replaced/);
    expect(cancelled).toEqual([Number(RUN_ID)]);
    expect(host.stored()).toEqual({ runId: "9999", connected: true, attempt: 2 });
  });
});

describe("the relay's protocol", () => {
  it("matches the fixture both sides replay", async () => {
    expect(FIXTURE.version).toBe(1);
    expect(FIXTURE.connect.header).toBe(RELAY_TOKEN_HEADER);
    expect(FIXTURE.connect.path).toBe("/sandbox");
    expect(FIXTURE.exec.request.mask).toEqual(["ghs_exampleCloneToken"]);

    // The exec frame the coordinator sends is the fixture's, field for field.
    const relay = new RunnerRelay();
    const socket = connect(relay, () => undefined);
    const answered = relay.exec(EXEC, 10);
    expect(JSON.parse(socket.sent[0] ?? "")).toEqual(FIXTURE.exec.request);
    relay.message(JSON.stringify(FIXTURE.exec.response));
    expect(await answered).toEqual({ ok: true, response: FIXTURE.exec.response });

    // And so is the destroy frame, on its own request id.
    const destroy = relay.stop(10);
    expect(JSON.parse(socket.sent[1] ?? "")).toEqual(FIXTURE.destroy.request);
    relay.message(JSON.stringify(FIXTURE.destroy.response));
    expect(await destroy).toEqual({ ok: true, response: FIXTURE.destroy.response });
  });

  it("round-trips argv, cwd, env, stdin and timeout into output and exit code", async () => {
    const { sandbox, coordinator, host } = runnerSandbox({
      host: new FakeHost({ runId: RUN_ID, connected: true, attempt: 1 }),
    });
    const socket = connect(coordinator.relay, (frame) => ({
      type: "exec_result",
      request_id: frame.request_id,
      exit_code: 2,
      stdout: "out\n",
      stderr: "err\n",
    }));

    const output = await sandbox.exec(EXEC.argv, {
      cwd: EXEC.cwd,
      env: EXEC.env,
      stdin: EXEC.stdin,
      timeoutSeconds: EXEC.timeout_ms / 1000,
      mask: EXEC.mask,
    });

    expect(output).toEqual({ exitCode: 2, stdout: "out\n", stderr: "err\n" });
    expect(JSON.parse(socket.sent[0] ?? "")).toEqual(FIXTURE.exec.request);
    expect(host.stored().connected).toBe(true);
  });

  it("carries a request id on every frame, and caps the output", async () => {
    const relay = new RunnerRelay();
    const long = "x".repeat(MAX_OUTPUT_CHARS + 10);
    const socket = connect(relay, (frame) => ({
      type: "exec_result",
      request_id: frame.request_id,
      exit_code: 0,
      stdout: long,
      stderr: "",
    }));
    const first = await relay.exec(EXEC, 100);
    const second = await relay.exec(EXEC, 100);
    const ids = socket.sent.map((data) => (JSON.parse(data) as RelayRequest).request_id);
    expect(ids).toEqual(["req-1", "req-2"]);
    expect(first.ok).toBe(true);
    if (first.ok && first.response.type === "exec_result") {
      // The cap keeps MAX_OUTPUT_CHARS characters and says how many it dropped.
      expect(first.response.stdout.length).toBeGreaterThan(MAX_OUTPUT_CHARS);
      expect(first.response.stdout.length).toBeLessThan(MAX_OUTPUT_CHARS + 200);
      expect(first.response.stdout).toContain("characters omitted");
    }
    expect(second.ok).toBe(true);
  });

  it("closes the socket on an unsolicited, unknown or oversized frame", async () => {
    const relay = new RunnerRelay();
    const socket = connect(relay, () => undefined);
    relay.message(
      JSON.stringify({
        type: "exec_result",
        request_id: "req-99",
        exit_code: 0,
        stdout: "",
        stderr: "",
      }),
    );
    expect(socket.closed?.code).toBe(1002);
    expect(relay.connected).toBe(false);

    const unknown = new RunnerRelay();
    const unknownSocket = connect(unknown, () => undefined);
    unknown.message(JSON.stringify({ type: "hello", request_id: "req-1" }));
    expect(unknownSocket.closed?.code).toBe(1002);

    const junk = new RunnerRelay();
    const junkSocket = connect(junk, () => undefined);
    junk.message("not json");
    expect(junkSocket.closed?.code).toBe(1002);

    const oversized = new RunnerRelay();
    const bigSocket = connect(oversized, () => undefined);
    oversized.message("y".repeat(MAX_FRAME_CHARS + 1));
    expect(bigSocket.closed?.code).toBe(1002);
  });

  it("reads only an answer to a request it waits for", () => {
    const pending = new Set(["req-1"]);
    expect(readFrame(JSON.stringify(FIXTURE.exec.response), pending)).toEqual({
      action: "answer",
      response: FIXTURE.exec.response,
    });
    expect(readFrame(JSON.stringify(FIXTURE.destroy.response), pending)).toMatchObject({
      action: "close",
    });
    expect(
      readFrame(
        JSON.stringify({
          type: "exec_result",
          request_id: "req-1",
          exit_code: 0.5,
          stdout: "",
          stderr: "",
        }),
        pending,
      ),
    ).toMatchObject({ action: "close" });
  });

  it("reads a missing or closed socket as a stopped sandbox", async () => {
    const { sandbox, coordinator, host } = runnerSandbox({
      host: new FakeHost({ runId: RUN_ID, connected: true, attempt: 1 }),
    });
    // Nothing is attached yet: the coordinator answers that the run has no socket.
    await expect(sandbox.exec(["true"], { cwd: "/", env: {}, timeoutSeconds: 1 })).rejects.toThrow(
      SandboxStopped,
    );
    expect(host.stored().connected).toBe(false);

    // A socket that closes under a command is the same: a stopped sandbox, and a cleared flag.
    host.update({ connected: true });
    connect(coordinator.relay, () => undefined);
    const running = sandbox.exec(["sleep", "1"], { cwd: "/", env: {}, timeoutSeconds: 1 });
    coordinator.relay.closed();
    await expect(running).rejects.toThrow(SandboxStopped);
    expect(host.stored().connected).toBe(false);
  });

  it("leaves a newer run's connection alone when an old command fails", async () => {
    const host = new FakeHost({ runId: RUN_ID, connected: true, attempt: 1 });
    const coordinator = new FakeCoordinator();
    const { sandbox } = runnerSandbox({ host, coordinator });
    // A newer prepare() stored its own run while this command's answer was on its way back.
    coordinator.exec = async () => {
      host.update({ runId: "9999", connected: true, attempt: 2 });
      return { ok: false, reason: NO_SOCKET_REASON };
    };

    // The command reads as a stopped sandbox, but only its own run's flag could be cleared.
    await expect(sandbox.exec(["true"], { cwd: "/", env: {}, timeoutSeconds: 1 })).rejects.toThrow(
      SandboxStopped,
    );
    expect(host.stored()).toEqual({ runId: "9999", connected: true, attempt: 2 });
  });

  it("answers a command with no socket for the run with a fixed reason", async () => {
    const answer = await new FakeCoordinator().exec("1", EXEC);
    expect(answer).toEqual({ ok: false, reason: NO_SOCKET_REASON });
  });
});

describe("the runner sandbox's end", () => {
  it("ends the job when the relay exits", async () => {
    const { sandbox, coordinator, host } = runnerSandbox({
      host: new FakeHost({ runId: RUN_ID, connected: true, attempt: 1 }),
    });
    connect(coordinator.relay, answerOk);
    const monitored = sandbox.monitor();
    await sandbox.destroy();
    await expect(monitored).resolves.toBeUndefined();
    expect(cancelled).toEqual([]);
    expect(host.stored()).toEqual({ runId: null, connected: false, attempt: null });
    expect(sandbox.running).toBe(false);
  });

  it("cancels the run through the API when the relay does not exit in time", async () => {
    const { sandbox, coordinator, host } = runnerSandbox({
      host: new FakeHost({ runId: RUN_ID, connected: true, attempt: 1 }),
    });
    // The relay holds the socket but never answers the destroy.
    connect(coordinator.relay, () => undefined);
    await sandbox.destroy();
    expect(cancelled).toEqual([Number(RUN_ID)]);
    expect(host.stored().runId).toBeNull();
  });

  it("settles monitor() when the coordinator reports the runner stopped", async () => {
    const host = new FakeHost({ runId: RUN_ID, connected: true, attempt: 1 });
    const { sandbox } = runnerSandbox({ host });
    const monitored = sandbox.monitor();
    host.notify(RUN_ID, false);
    await expect(monitored).resolves.toBeUndefined();
  });

  it("settles a rebuilt sandbox's monitor() on the same waiter", async () => {
    const host = new FakeHost({ runId: RUN_ID, connected: true, attempt: 1 });
    // A Durable Object that was evicted rebuilds the sandbox from storage: the waiter is the
    // agent's own, so the monitor() the rebuild makes still settles.
    const rebuilt = runnerSandbox({ host }).sandbox;
    const monitored = rebuilt.monitor();
    const early = await Promise.race([
      monitored.then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 10)),
    ]);
    expect(early).toBe("waiting");
    host.notify(RUN_ID, false);
    await expect(monitored).resolves.toBeUndefined();
  });

  it("sets the coordinator's idle deadline, and cannot snapshot", async () => {
    const { sandbox, coordinator } = runnerSandbox({
      host: new FakeHost({ runId: RUN_ID, connected: true, attempt: 1 }),
    });
    await sandbox.setInactivityTimeout(30 * 60_000);
    expect(coordinator.idles).toEqual([{ runId: RUN_ID, durationMs: 30 * 60_000 }]);
    await expect(sandbox.snapshot({ name: "tools" })).rejects.toThrow(RUNNER_NO_SNAPSHOT_REASON);
  });
});

describe("the attempt tie", () => {
  it("accepts only the run of the attempt the agent is on now", () => {
    const stored: RunnerStoredState = { runId: "9", connected: false, attempt: 2 };
    expect(relayAccepted(stored, "9", 2)).toBe(true);
    expect(relayAccepted(stored, "9", 3)).toBe(false);
    expect(relayAccepted(stored, "10", 2)).toBe(false);
    expect(relayAccepted({ runId: null, connected: false, attempt: null }, "9", 2)).toBe(false);
  });

  it("refuses a relay from a stale attempt and cancels its run", async () => {
    // The agent is on attempt 3, and the relay that dials back belongs to attempt 2's run.
    const host = new FakeHost({ runId: "500", connected: false, attempt: 3 });
    host.generation = 3;
    expect(host.accept("400")).toBe(false);
    // What the coordinator does with a refusal: the run is cancelled through the API.
    await fakeGitHub().cancel("400");
    expect(cancelled).toEqual([400]);
    expect(host.stored()).toEqual({ runId: "500", connected: false, attempt: 3 });
  });

  it("keeps one waiter per run id, and resolves what is already settled", async () => {
    const waiters = new RunnerWaiters();
    const signals = waiters.signals("7");
    waiters.notify("7", true);
    await expect(signals.connected()).resolves.toBeUndefined();
    expect(waiters.isConnected("7")).toBe(true);
    const stopped = signals.stopped();
    waiters.notify("7", false);
    await expect(stopped).resolves.toBeUndefined();
    // A stop also settles a start that was still waiting for the relay to connect.
    const late = waiters.signals("8");
    const connected = late.connected();
    waiters.notify("8", false);
    await expect(connected).resolves.toBeUndefined();
    await expect(late.stopped()).resolves.toBeUndefined();
  });
});

describe("the repository's ids", () => {
  it("reads the repository's and its owner's numeric ids", async () => {
    const github = new Octokit({ auth: "test-token" });
    const ids: RepositoryIds = await repositoryIds(github, REF);
    expect(ids).toEqual({
      repository: REPO,
      repositoryId: String(REPOSITORY_ID),
      ownerId: String(OWNER_ID),
    });
  });
});
