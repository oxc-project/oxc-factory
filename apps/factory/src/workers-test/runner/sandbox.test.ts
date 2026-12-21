/**
 * The runner sandbox in workerd: a real agent Durable Object and the real `RunnerCoordinator`,
 * through their real bindings and their real storage, with GitHub answered by the fake's network.
 *
 * What is covered here, and nowhere else: the agent's `sandbox` getter rebuilds `RunnerSandbox`
 * from the backend, run id and connected flag in its storage (so a Durable Object that was
 * evicted reaches the same run, and the runner path starts no container); the coordinator's
 * notifications update that flag; a command goes over the coordinator's real socket, reached over
 * RPC; a relay from a stale attempt is refused and its run cancelled; and the alarm retries a
 * notification until the agent takes it.
 *
 * The sandbox's own logic and the protocol are unit-tested in Node (`src/runner/sandbox.test.ts`).
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { runnerCoordinator } from "../../agents.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import {
  NOTIFICATIONS_KEY,
  RELAY_JTI_HEADER,
  RELAY_PATH,
  RELAY_RUN_HEADER,
  type RunnerCoordinator,
} from "../../runner/coordinator.ts";
import type { CoordinatorState, PendingRunInput } from "../../runner/coordinator-state.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { network } from "../fakes/network.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";
import { REPO, seedRepository } from "../queues/support.ts";

const API = "https://api.github.com";
/** The repository the coordinator serves: its numeric id, which is the object's name. */
const REPOSITORY_ID = "1234";
const OWNER_ID = "99";
const RUN_ID = "101";
const WORKFLOW_SHA = "a".repeat(40);
/** The agent the run belongs to: the test Worker's `PlanAgent`, whose container is the fake. */
const AGENT_NAME = `${REPO}#236/t07`;
const AGENT: PendingRunInput["agent"] = { binding: "PLAN_AGENT", name: AGENT_NAME };

/** `src/runner/coordinator.ts`'s one storage key, which no answer alone shows. */
const STATE_KEY = "coordinator";
/** `src/sandbox-agent.ts`'s storage keys for the runner, and the generation it keeps. */
const BACKEND_KEY = "sandboxBackend";
const REPO_KEY = "sandboxRepo";
const RUNNER_KEY = "runnerRun";
const GENERATION_KEY = "sandboxGeneration";

/** What the runner keeps in the agent's storage. */
interface StoredRunnerRun {
  runId: string | null;
  connected: boolean;
  attempt: number | null;
}

/** A notification the coordinator keeps for the alarm. */
interface StoredNotification {
  run_id: string;
  agent: PendingRunInput["agent"];
  connected: boolean;
  attempts: number;
  next_at: number;
}

/** The run ids the API was asked to cancel, in order. */
let cancelled: number[] = [];

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(AGENT_NAME);
}

/** The repository's coordinator, as the agent reaches it. */
function coordinator(): DurableObjectStub<RunnerCoordinator> {
  return runnerCoordinator(env, REPOSITORY_ID);
}

/** A pending record, as the dispatcher records one for `runId`. */
function pendingRun(runId: string, overrides: Partial<PendingRunInput> = {}): PendingRunInput {
  return {
    run_id: runId,
    repository_id: REPOSITORY_ID,
    repository: REPO,
    repository_owner_id: OWNER_ID,
    agent: AGENT,
    workflow_sha: WORKFLOW_SHA,
    attempt: 2,
    expires_at: Date.now() + 60_000,
    ...overrides,
  };
}

/** Takes a slot and records `runId` on it, as a dispatch does. */
async function dispatch(runId: string, overrides: Partial<PendingRunInput> = {}): Promise<void> {
  const object = coordinator();
  const reserved = await object.reserve(4);
  if (!reserved.ok) throw new Error(`The test could not take a slot: ${reserved.reason}`);
  const recorded = await object.record(reserved.slot, pendingRun(runId, overrides));
  if (!recorded.ok) throw new Error(`The test could not record the run: ${recorded.reason}`);
}

/** What the agent's storage holds about the runner. */
async function storedRunner(): Promise<StoredRunnerRun | undefined> {
  return await runInDurableObject(planAgent(), async (_instance, state) => {
    return await state.storage.get<StoredRunnerRun>(RUNNER_KEY);
  });
}

/** Writes the runner's state into the agent's storage, as a previous instance left it. */
async function seedRunner(run: StoredRunnerRun, generation = run.attempt ?? 1): Promise<void> {
  await runInDurableObject(planAgent(), async (_instance, state) => {
    await state.storage.put(BACKEND_KEY, "runner");
    await state.storage.put(REPO_KEY, REPO);
    await state.storage.put(GENERATION_KEY, generation);
    await state.storage.put(RUNNER_KEY, run);
  });
}

/** The notifications the coordinator still owes the agents. */
async function notifications(): Promise<StoredNotification[]> {
  return await runInDurableObject(coordinator(), async (_instance, state) => {
    return (await state.storage.get<StoredNotification[]>(NOTIFICATIONS_KEY)) ?? [];
  });
}

/** The coordinator's own state, as it stores it. */
async function coordinatorState(): Promise<CoordinatorState> {
  return await runInDurableObject(coordinator(), async (_instance, state) => {
    return (
      (await state.storage.get<CoordinatorState>(STATE_KEY)) ?? {
        slots: [],
        pending: [],
        used: [],
        connections: [],
        actor_id: null,
      }
    );
  });
}

/** The relay's upgrade, as the route forwards it once the token verified. */
async function upgrade(runId: string, jti: string): Promise<Response> {
  return await coordinator().fetch(
    new Request(`https://coordinator.test${RELAY_PATH}`, {
      headers: {
        upgrade: "websocket",
        [RELAY_RUN_HEADER]: runId,
        [RELAY_JTI_HEADER]: jti,
      },
    }),
  );
}

/** The next frame the relay receives on its socket. */
function nextFrame(socket: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
  });
}

/** Waits for `check` to hold, for at most `timeoutMs`. */
async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The condition did not hold in time.");
}

describe("the runner sandbox in workerd", () => {
  beforeAll(async () => {
    await setupFakes();
    // The two GitHub calls the runner makes, answered before the fake's own handlers.
    network.use(
      http.get(`${API}/repos/:owner/:repo`, () =>
        HttpResponse.json({ id: Number(REPOSITORY_ID), owner: { id: Number(OWNER_ID) } }),
      ),
      http.post(`${API}/repos/:owner/:repo/actions/runs/:run_id/cancel`, ({ params }) => {
        cancelled.push(Number(params.run_id));
        return new HttpResponse(null, { status: 202 });
      }),
    );
  });
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    cancelled = [];
    await seedRepository();
    // One object per repository and per agent serves every test: each starts empty, as one that
    // never dispatched a run or prepared a sandbox.
    await runInDurableObject(coordinator(), async (_instance, state) => {
      await state.storage.deleteAll();
    });
    await runInDurableObject(planAgent(), async (_instance, state) => {
      await state.storage.deleteAll();
    });
  });

  it("rebuilds the runner from storage, and starts no container", async () => {
    // A Durable Object that was evicted left the backend, the run and the connected flag behind.
    await seedRunner({ runId: RUN_ID, connected: true, attempt: 2 });
    await dispatch(RUN_ID);
    expect((await coordinatorState()).pending).toHaveLength(1);

    // `destroySandbox()` reads `sandbox.running` synchronously: the getter rebuilt the runner
    // from storage, so the run is stopped rather than a container.
    await planAgent().destroySandbox();

    // No container ever started: a runner-only deployment needs no container binding.
    expect(fakeSandbox().starts).toEqual([]);
    // The coordinator held no socket for the run, so it did not exit in time: the API cancels it.
    expect(cancelled).toEqual([Number(RUN_ID)]);
    expect(await storedRunner()).toEqual({ runId: null, connected: false, attempt: null });
  });

  it("tells the agent its relay connected and stopped, and runs a command over the socket", async () => {
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 });
    await dispatch(RUN_ID);

    const response = await upgrade(RUN_ID, "jti-1");
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    expect(socket).not.toBeNull();
    if (!socket) return;
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", (event) => resolve(event.code));
    });
    socket.accept();

    // The coordinator told the agent the relay connected, and the agent stored it.
    await waitFor(async () => (await storedRunner())?.connected === true);

    // A command goes over the socket the coordinator holds: the agent asks it, over RPC, and the
    // frame on the socket carries the request id and the mask strings.
    const frame = nextFrame(socket);
    const answer = coordinator().exec(RUN_ID, {
      argv: ["echo", "hi"],
      cwd: "/workspace",
      env: { CI: "1" },
      stdin: "",
      timeout_ms: 1_000,
      mask: ["ghs_token"],
    });
    const request = JSON.parse(await frame) as { type: string; request_id: string };
    expect(request.type).toBe("exec");
    expect(JSON.parse(JSON.stringify(request))).toMatchObject({
      argv: ["echo", "hi"],
      mask: ["ghs_token"],
    });
    socket.send(
      JSON.stringify({
        type: "exec_result",
        request_id: request.request_id,
        exit_code: 0,
        stdout: "hi\n",
        stderr: "",
      }),
    );
    expect(await answer).toMatchObject({ ok: true, response: { stdout: "hi\n", exit_code: 0 } });

    // The relay's socket closes: the agent is told the sandbox stopped, and stores that.
    socket.close(1000, "done");
    await waitFor(async () => (await storedRunner())?.connected === false);
    expect(await closed).toBe(1000);
    expect((await coordinatorState()).slots).toMatchObject([{ run_id: RUN_ID, connected: false }]);
  });

  it("refuses a relay from a stale attempt, and cancels its run", async () => {
    // The agent is on attempt 3, and the relay that dials back belongs to attempt 2's run.
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 }, 3);
    await dispatch(RUN_ID);

    const response = await upgrade(RUN_ID, "jti-1");
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    expect(socket).not.toBeNull();
    if (!socket) return;
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", (event) => resolve(event.code));
    });
    socket.accept();

    // The agent refused it, so the coordinator closes the socket and cancels the run through the
    // API; the agent's own run is untouched.
    expect(await closed).toBe(1000);
    expect(cancelled).toEqual([Number(RUN_ID)]);
    expect(await storedRunner()).toEqual({ runId: RUN_ID, connected: false, attempt: 2 });
  });

  it("closes a run past its idle deadline, and tells the agent it stopped", async () => {
    await seedRunner({ runId: RUN_ID, connected: false, attempt: 2 });
    await dispatch(RUN_ID);
    const response = await upgrade(RUN_ID, "jti-1");
    const socket = response.webSocket;
    expect(socket).not.toBeNull();
    if (!socket) return;
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", (event) => resolve(event.code));
    });
    socket.accept();
    await waitFor(async () => (await storedRunner())?.connected === true);

    // The deadline is already past: the alarm closes the socket, as the relay's own idle exit
    // would, and the agent learns the run stopped.
    expect(await coordinator().idle(RUN_ID, 0)).toBe(true);
    await runInDurableObject(coordinator(), async (instance) => {
      await instance.alarm();
    });
    expect(await closed).toBe(1002);
    await waitFor(async () => (await storedRunner())?.connected === false);
  });

  it("retries a notification from the alarm until the agent takes it", async () => {
    await seedRunner({ runId: RUN_ID, connected: true, attempt: 2 });
    // The run's record names a binding this deployment does not have, so the coordinator cannot
    // tell the agent anything: the socket closes and the notification waits for the alarm.
    await dispatch(RUN_ID, { agent: { binding: "MISSING_AGENT", name: AGENT_NAME } });

    const response = await upgrade(RUN_ID, "jti-1");
    const socket = response.webSocket;
    expect(socket).not.toBeNull();
    if (!socket) return;
    socket.accept();
    await waitFor(async () => (await notifications()).length === 1);
    const queued = await notifications();
    expect(queued[0]).toMatchObject({ run_id: RUN_ID, connected: false, attempts: 1 });
    expect(queued[0]?.next_at).toBeGreaterThan(Date.now());

    // The alarm retries it: the record now names the real agent, and the retry is due.
    await runInDurableObject(coordinator(), async (_instance, state) => {
      const kept = (await state.storage.get<StoredNotification[]>(NOTIFICATIONS_KEY)) ?? [];
      await state.storage.put(
        NOTIFICATIONS_KEY,
        kept.map((notification) => ({ ...notification, next_at: 0 })),
      );
      const held = await state.storage.get<CoordinatorState>(STATE_KEY);
      if (held !== undefined) {
        for (const run of held.pending) run.agent = AGENT;
        await state.storage.put(STATE_KEY, held);
      }
    });
    await runInDurableObject(coordinator(), async (instance) => {
      await instance.alarm();
    });

    // The agent took it, so nothing is owed any more, and the agent's stored flag says stopped.
    expect(await notifications()).toEqual([]);
    expect(await storedRunner()).toEqual({ runId: RUN_ID, connected: false, attempt: 2 });
  });
});
