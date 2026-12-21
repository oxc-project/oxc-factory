/**
 * The runner coordinator in workerd: `RunnerCoordinator` (`src/runner/coordinator.ts`), the
 * repository's plain Durable Object, reached through the real `RUNNER_COORDINATOR` binding and its
 * real storage, with GitHub answered by the fake's network.
 *
 * The pure decisions are unit-tested in Node (`src/runner/coordinator-state.test.ts`); what is
 * tested here is the live object: the slots taken before a dispatch and freed after it, the
 * pending records the route reads, the App bot's id cached in storage, the one atomic claim, the
 * connection budget, and the alarm's settling of a slot from what GitHub says about its run.
 *
 * A test adds the three GitHub reads the coordinator makes — the bot's account, a run's state, and
 * a run's cancel — to the fake's network (`network.use()`), since the fake's own repository has no
 * Actions API. `fakeGitHub()` still answers the App's installation and its token.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { runnerCoordinator } from "../../agents.ts";
import {
  RELAY_JTI_HEADER,
  RELAY_PATH,
  RELAY_RUN_HEADER,
  type RunnerCoordinator,
} from "../../runner/coordinator.ts";
import {
  HARD_CAP_MS,
  LEASE_MS,
  MAX_CONNECTIONS,
  type CoordinatorState,
  type PendingRunInput,
} from "../../runner/coordinator-state.ts";
import { network } from "../fakes/network.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";
import { REPO, seedRepository } from "../queues/support.ts";

const API = "https://api.github.com";
/** `src/runner/coordinator.ts`'s one storage key, which no answer alone shows. */
const STATE_KEY = "coordinator";

/** The repository the coordinator serves: its numeric id, which is the object's name. */
const REPOSITORY_ID = "1234";
/**
 * Another repository the deployment serves. `REPO` is what `PLAN_REPO` names in the workers-test
 * config, so a run recorded for this one pins that the coordinator asks about the run's own
 * repository and not the deployment's plan repository.
 */
const OTHER_REPOSITORY = "oxc-project/oxc";
const OWNER_ID = "99";
const WORKFLOW_SHA = "a".repeat(40);
/** The App bot's numeric id the fake GitHub answers with. */
const ACTOR_ID = 4242;

/** What the fake GitHub says about each run id, scripted per test. */
let runStates = new Map<number, { status: string; conclusion: string | null }>();
/** How often the fake GitHub was asked for the bot's account. */
let actorLookups = 0;
/** The logins the fake GitHub was asked about. */
let actorLogins: string[] = [];
/** The run ids the fake GitHub was asked to cancel. */
let cancelled: number[] = [];
/** The `owner/repo`s the coordinator asked about a run's state, in order. */
let statusRepositories: string[] = [];
/** The `owner/repo`s the coordinator asked to cancel a run on, in order. */
let cancelRepositories: string[] = [];
/** The `owner/repo`s the coordinator asked for the App's installation, in order. */
let installationRepositories: string[] = [];

/** The repository's coordinator, as the route reaches it. */
function coordinator(repositoryId = REPOSITORY_ID): DurableObjectStub<RunnerCoordinator> {
  return runnerCoordinator(env, repositoryId);
}

/** A pending record, as the dispatcher records one for `runId`. */
function pendingRun(runId: string, overrides: Partial<PendingRunInput> = {}): PendingRunInput {
  return {
    run_id: runId,
    repository_id: REPOSITORY_ID,
    repository: REPO,
    repository_owner_id: OWNER_ID,
    agent: { binding: "BUILD_AGENT", name: "oxc-project/oxc-factory#236/t05" },
    workflow_sha: WORKFLOW_SHA,
    attempt: 2,
    expires_at: Date.now() + 60_000,
    ...overrides,
  };
}

/** Takes a slot and records `runId` on it, as a dispatch does: returns the slot's id. */
async function dispatch(
  object: DurableObjectStub<RunnerCoordinator>,
  runId: string,
  maxJobs = 8,
  overrides: Partial<PendingRunInput> = {},
): Promise<string> {
  const reserved = await object.reserve(maxJobs);
  if (!reserved.ok) throw new Error(`The test could not take a slot: ${reserved.reason}`);
  const recorded = await object.record(reserved.slot, pendingRun(runId, overrides));
  if (!recorded.ok) throw new Error(`The test could not record the run: ${recorded.reason}`);
  return reserved.slot;
}

/** What the coordinator holds in its Durable Object's storage. */
async function coordinatorState(
  object: DurableObjectStub<RunnerCoordinator>,
): Promise<CoordinatorState> {
  return await runInDurableObject(object, async (_instance, state) => {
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

/** Whether the repository's slot is still held, read by whether another one can be taken. */
async function slotIsHeld(
  object: DurableObjectStub<RunnerCoordinator>,
  maxJobs: number,
): Promise<boolean> {
  const taken = await object.reserve(maxJobs);
  if (!taken.ok) return true;
  await object.release(taken.slot);
  return false;
}

describe("the runner coordinator in workerd", () => {
  beforeAll(async () => {
    await setupFakes();
    // The GitHub calls the coordinator makes, answered before the fake's own handlers.
    network.use(
      // The App's installation on the repository the caller names: the coordinator's calls to
      // GitHub are made through it, so recording it pins which repository it asked about.
      http.get(`${API}/repos/:owner/:repo/installation`, ({ params }) => {
        installationRepositories.push(`${params.owner}/${params.repo}`);
        return HttpResponse.json({ id: 1, app_slug: "oxc-factory", app_id: 1 });
      }),
      http.get(`${API}/users/:username`, ({ params }) => {
        actorLookups++;
        actorLogins.push(decodeURIComponent(String(params.username)));
        return HttpResponse.json({
          id: ACTOR_ID,
          login: decodeURIComponent(String(params.username)),
          type: "Bot",
        });
      }),
      http.get(`${API}/repos/:owner/:repo/actions/runs/:run_id`, ({ params }) => {
        statusRepositories.push(`${params.owner}/${params.repo}`);
        const state = runStates.get(Number(params.run_id));
        if (state === undefined) return new HttpResponse(null, { status: 404 });
        return HttpResponse.json({
          id: Number(params.run_id),
          status: state.status,
          conclusion: state.conclusion,
        });
      }),
      http.post(`${API}/repos/:owner/:repo/actions/runs/:run_id/cancel`, ({ params }) => {
        cancelRepositories.push(`${params.owner}/${params.repo}`);
        cancelled.push(Number(params.run_id));
        return new HttpResponse(null, { status: 202 });
      }),
    );
  });
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    await seedRepository();
    runStates = new Map();
    actorLookups = 0;
    actorLogins = [];
    cancelled = [];
    statusRepositories = [];
    cancelRepositories = [];
    installationRepositories = [];
    // One Durable Object per repository serves every test: each starts empty, as a repository
    // that never dispatched a run. `deleteAll()` takes the coordinator's alarm too.
    await runInDurableObject(coordinator(), async (_instance, state) => {
      await state.storage.deleteAll();
    });
  });

  it("takes a slot before the dispatch, refuses over max_jobs, and frees one at once on failure", async () => {
    const object = coordinator();
    const first = await object.reserve(2);
    const second = await object.reserve(2);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.reserved_until).toBeGreaterThan(Date.now());

    // Nothing is dispatched over the cap, whatever the agent.
    expect(await object.reserve(2)).toEqual({
      ok: false,
      reason: "the repository's 2 runner slots are taken",
    });

    // The dispatch failed: its slot is free at once, without waiting for any TTL.
    expect(await object.release(first.slot)).toBe(true);
    expect((await object.reserve(2)).ok).toBe(true);
    // Releasing a slot that is already gone changes nothing.
    expect(await object.release(first.slot)).toBe(false);
  });

  it("lets a reserved slot with no run id yet lapse, so a crashed dispatch cannot hold one", async () => {
    const object = coordinator();
    const reserved = await object.reserve(1);
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(await object.reserve(1)).toMatchObject({ ok: false });
    expect((await coordinatorState(object)).slots).toHaveLength(1);

    // Nothing recorded a run: the alarm frees the reservation once its short TTL is past.
    expect(await object.settle(reserved.reserved_until)).toMatchObject({
      released: [reserved.slot],
    });
    expect((await coordinatorState(object)).slots).toEqual([]);
    expect((await object.reserve(1)).ok).toBe(true);
  });

  it("records the pending run, reads it between the two passes, and refuses another repository's", async () => {
    const object = coordinator();
    const expiresAt = Date.now() + 60_000;
    const slot = await dispatch(object, "101", 1, { expires_at: expiresAt });

    expect(await object.pending("101")).toEqual({
      ok: true,
      run: {
        run_id: "101",
        repository_id: REPOSITORY_ID,
        repository: REPO,
        repository_owner_id: OWNER_ID,
        agent: { binding: "BUILD_AGENT", name: "oxc-project/oxc-factory#236/t05" },
        workflow_sha: WORKFLOW_SHA,
        attempt: 2,
        expires_at: expiresAt,
        claimed_at: null,
      },
    });
    expect((await coordinatorState(object)).slots).toMatchObject([{ id: slot, run_id: "101" }]);

    // The read is from the coordinator the verified repository id names: one keyed by another id
    // holds nothing, and a record another repository dispatched is refused.
    expect(await coordinator("5678").pending("101")).toEqual({
      ok: false,
      reason: "no pending run with that id",
    });
    await runInDurableObject(object, async (_instance, state) => {
      const held = await state.storage.get<CoordinatorState>(STATE_KEY);
      if (held) {
        held.pending.push({ ...pendingRun("102", { repository_id: "5678" }), claimed_at: null });
        await state.storage.put(STATE_KEY, held);
      }
    });
    expect(await object.pending("102")).toEqual({
      ok: false,
      reason: "the record is another repository's",
    });
  });

  it("fetches the bot's numeric actor id once and caches it", async () => {
    const object = coordinator();
    expect(await object.botActorId(OTHER_REPOSITORY)).toBe(String(ACTOR_ID));
    expect(await object.botActorId(REPO)).toBe(String(ACTOR_ID));
    expect(actorLookups).toBe(1);
    expect(actorLogins).toEqual(["oxc-factory[bot]"]);
    // The client was asked about the repository the caller verified the token for, once.
    expect(installationRepositories).toEqual([OTHER_REPOSITORY]);
    expect((await coordinatorState(object)).actor_id).toBe(String(ACTOR_ID));
  });

  it("asks GitHub about a run in the repository the run's own record names", async () => {
    const object = coordinator();
    await dispatch(object, "77", 1, { repository: OTHER_REPOSITORY });
    runStates.set(77, { status: "completed", conclusion: "success" });

    expect(await object.settle(Date.now() + LEASE_MS + 60_000)).toMatchObject({
      released: ["77"],
    });
    // Not the deployment's plan repository: the run's record names its own.
    expect(statusRepositories).toEqual([OTHER_REPOSITORY]);
    expect(installationRepositories).toEqual([OTHER_REPOSITORY]);
  });

  it("claims a pending run id once and a jti once", async () => {
    const object = coordinator();
    await dispatch(object, "101", 2);
    await dispatch(object, "102", 2);

    expect(await object.claim("101", "jti-1")).toMatchObject({
      ok: true,
      run: { run_id: "101" },
    });
    expect(await object.claim("101", "jti-2")).toEqual({
      ok: false,
      reason: "the run is already claimed",
    });
    expect(await object.claim("102", "jti-1")).toEqual({
      ok: false,
      reason: "the token was already used",
    });
    expect(await object.claim("102", "jti-3")).toMatchObject({ ok: true });
  });

  it("counts verified connections against the budget, and junk tokens spend none of it", async () => {
    const object = coordinator();
    // GitHub's run ids are numbers, so each slot holds one the coordinator can ask about.
    const runs = Array.from({ length: MAX_CONNECTIONS + 1 }, (_, index) => String(100 + index));
    for (const runId of runs) await dispatch(object, runId, MAX_CONNECTIONS + 1);

    // A junk token names no run: it claims nothing, so the budget is untouched.
    expect(await object.claim("999", "jti-junk")).toEqual({
      ok: false,
      reason: "no pending run with that id",
    });
    expect((await coordinatorState(object)).connections).toEqual([]);

    for (let index = 0; index < MAX_CONNECTIONS; index++) {
      expect(await object.claim(runs[index] ?? "", `jti-${index}`)).toMatchObject({ ok: true });
    }
    expect(await object.claim(runs[MAX_CONNECTIONS] ?? "", "jti-last")).toEqual({
      ok: false,
      reason: `the repository holds its ${MAX_CONNECTIONS} connections`,
    });

    // The run ends: its connection comes back, and the budget is free again.
    for (const [index, runId] of runs.entries()) {
      runStates.set(
        Number(runId),
        index === 0
          ? { status: "completed", conclusion: "success" }
          : { status: "in_progress", conclusion: null },
      );
    }
    expect(await object.settle(Date.now() + LEASE_MS + 60_000)).toMatchObject({
      released: [runs[0]],
    });
    expect(await object.claim(runs[MAX_CONNECTIONS] ?? "", "jti-last")).toMatchObject({ ok: true });
  });

  it("keeps a connected job's slot past start_timeout_ms, and a cancelled job's", async () => {
    const object = coordinator();
    await dispatch(object, "101", 1, { expires_at: Date.now() + 60_000 });
    expect(await object.claim("101", "jti-1")).toMatchObject({ ok: true });

    // The relay's protocol renews the lease while its socket stays open; an unknown run has none.
    expect(await object.renew("101")).toBe(true);
    expect(await object.renew("999")).toBe(false);

    // The run is still running long past the deadline it had to connect by: its slot stays.
    runStates.set(101, { status: "in_progress", conclusion: null });
    expect(await object.settle(Date.now() + LEASE_MS + 60_000)).toMatchObject({
      released: [],
      kept: ["101"],
    });
    expect(await slotIsHeld(object, 1)).toBe(true);

    // A job cancelled while still queued keeps its slot too.
    runStates.set(101, { status: "completed", conclusion: "cancelled" });
    expect(await object.settle(Date.now() + 2 * (LEASE_MS + 60_000))).toMatchObject({
      released: [],
      kept: ["101"],
    });
    expect(await slotIsHeld(object, 1)).toBe(true);

    // Only a run GitHub reports completed frees it.
    runStates.set(101, { status: "completed", conclusion: "success" });
    expect(await object.settle(Date.now() + 3 * (LEASE_MS + 60_000))).toMatchObject({
      released: ["101"],
    });
    expect(await object.pending("101")).toMatchObject({ ok: false });
    expect(await slotIsHeld(object, 1)).toBe(false);
  });

  it("frees a slot past the hard cap, whatever GitHub says about the run", async () => {
    const object = coordinator();
    await dispatch(object, "101", 1);
    runStates.set(101, { status: "queued", conclusion: null });

    expect(await object.settle(Date.now() + HARD_CAP_MS + 60_000)).toMatchObject({
      released: ["101"],
    });
    expect(await slotIsHeld(object, 1)).toBe(false);
  });

  it("cancels only the run ids the factory recorded as its own, on their own repositories", async () => {
    const object = coordinator();
    await dispatch(object, "41", 2);
    await dispatch(object, "42", 2, { repository: OTHER_REPOSITORY });

    // A run id the coordinator never dispatched is not cancelled, so no other run is stopped.
    expect(await object.cancel(["41", "42", "43"])).toEqual(["41", "42"]);
    expect(cancelled).toEqual([41, 42]);
    expect(cancelRepositories).toEqual([REPO, OTHER_REPOSITORY]);
  });

  it("records a relay upgrade and closes it, refusing a replayed or unknown token", async () => {
    const object = coordinator();
    await dispatch(object, "101", 1);

    const upgrade = (runId: string, jti: string) =>
      object.fetch(
        new Request(`https://coordinator.test${RELAY_PATH}`, {
          headers: {
            upgrade: "websocket",
            [RELAY_RUN_HEADER]: runId,
            [RELAY_JTI_HEADER]: jti,
          },
        }),
      );

    const response = await upgrade("101", "jti-1");
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    expect(socket).not.toBeNull();
    if (!socket) return;
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    socket.accept();
    expect(await closed).toBe(1000);
    expect((await coordinatorState(object)).connections).toEqual(["101"]);

    // The first valid connection won: a second token for the run is refused, and so is a junk one.
    expect((await upgrade("101", "jti-2")).status).toBe(403);
    expect((await upgrade("999", "jti-3")).status).toBe(403);
    expect((await object.pending("101")).ok).toBe(true);

    // Anything that is not the relay's upgrade path is not served.
    const plain = await object.fetch(new Request(`https://coordinator.test${RELAY_PATH}`));
    expect(plain.status).toBe(426);
    const elsewhere = await object.fetch(new Request("https://coordinator.test/other"));
    expect(elsewhere.status).toBe(404);
  });
});
