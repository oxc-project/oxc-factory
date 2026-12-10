/**
 * The run queue in workerd: `QueuedSandboxAgent` (`src/run-queue.ts`) as the plan agent's Durable
 * Object, against its real storage and the real `PLAN_WORKFLOW` binding.
 *
 * The pure decisions are unit-tested in Node (`src/run-queue-decision.test.ts`); what is tested
 * here is the live object: which run the Workflows API says is active, what the queue keeps in
 * its Durable Object's storage, and the run it starts when a trigger's turn comes.
 *
 * A run is held active the way production holds one: its first step reads the direction issue,
 * which the fake GitHub has not been given, so the step fails and retries on `GITHUB_RETRY`'s
 * backoff (5 tries, 10 seconds apart) and the run stays in flight for minutes. Nothing here mocks
 * a step or gates a request. A test that wants the run to end seeds the issue instead: the retry
 * reads it and the run finishes.
 *
 * The Workflow's steps and the queue's Durable Object run in one isolate here, and the runtime
 * refuses I/O an object created in another request's context: a GitHub call the queue makes while
 * the run's own call is in flight hangs. So a test that makes the queue check a sender's access
 * live first waits for the run's first attempt to be answered (`waitForGitHub()`).
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import type { PlanAgent } from "../../plan/agent.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";
import {
  REPO,
  runIsActive,
  runStatus,
  seedRepository,
  terminateRun,
  waitForGitHub,
  waitForRunStatus,
} from "./support.ts";

const API = "https://api.github.com";
/** `src/run-queue.ts`'s storage keys, which `enqueue()`'s answer alone does not show. */
const PENDING_KEY = "pendingTrigger";
const FAILURES_KEY = "pendingStartFailures";
const PENDING_ORDER_KEY = "pendingOrder";

/** The plan agent of `issue`, as the webhook's queue reaches it. */
async function planAgent(issue: number): Promise<DurableObjectStub<PlanAgent>> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return await getAgentByName(namespace, `${REPO}#${issue}`);
}

/** A `plan: run` label's trigger, as `src/plan/webhook.ts` builds it. */
function planTrigger(issue: number, deliveryId: string, labeler?: string): PlanTrigger {
  const trigger: PlanTrigger = { issue, kind: "plan", deliveryId };
  if (labeler !== undefined) trigger.labeler = labeler;
  return trigger;
}

/**
 * An advance (a close-out tick, a closed build pull request), which the queue never trusts: it
 * takes the pending slot only while it is empty, and makes no live check of its own.
 */
function advanceTrigger(issue: number, deliveryId: string): PlanTrigger {
  return { issue, kind: "advance", deliveryId, reason: "close-out" };
}

/** What the queue holds in its Durable Object's storage. */
async function queueStorage(stub: DurableObjectStub<PlanAgent>): Promise<{
  pending: PlanTrigger | undefined;
  failures: number | undefined;
  pendingOrder: number | undefined;
}> {
  return await runInDurableObject(stub, async (_agent, state) => ({
    pending: await state.storage.get<PlanTrigger>(PENDING_KEY),
    failures: await state.storage.get<number>(FAILURES_KEY),
    pendingOrder: await state.storage.get<number>(PENDING_ORDER_KEY),
  }));
}

/**
 * Makes the agent's next start throw, as a Workflows outage does. `enqueue()` retries only a
 * start that throws, and the patch is on the live object — reached with `runInDurableObject` — so
 * the queue's own storage, failure count and retry are the production ones.
 */
async function failNextStart(stub: DurableObjectStub<PlanAgent>): Promise<void> {
  await runInDurableObject(stub, (agent: PlanAgent) => {
    const start = agent.runWorkflow.bind(agent);
    let failing = true;
    agent.runWorkflow = async (workflowName, params, options) => {
      if (failing) {
        failing = false;
        throw new Error("The Workflows service is unavailable.");
      }
      return await start(workflowName, params, options);
    };
  });
}

describe("the run queue in workerd", () => {
  /** The runs each test started, stopped after it: none may keep running into the next test. */
  const started: { workflow: string; id: string }[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    await seedRepository();
  });
  afterEach(async () => {
    for (const run of started.splice(0)) await terminateRun(run.workflow, run.id);
  });

  it("queues a second trigger behind the active run, in its one pending slot", async () => {
    const issue = 41;
    const stub = await planAgent(issue);
    for (const trigger of [
      planTrigger(issue, "d1"),
      advanceTrigger(issue, "d2"),
      advanceTrigger(issue, "d3"),
    ]) {
      started.push({ workflow: "PLAN_WORKFLOW", id: planRunId(trigger) });
    }

    // Nothing is running: the first trigger starts, through the real Workflow binding.
    expect(await stub.enqueue(planTrigger(issue, "d1", "maintainer"))).toEqual({
      disposition: "started",
      id: "plan-41-d1",
    });
    expect(await runIsActive("PLAN_WORKFLOW", "plan-41-d1")).toBe(true);

    // The second waits for it: one active run, one pending trigger, and nothing started beside it.
    expect(await stub.enqueue(advanceTrigger(issue, "d2"))).toEqual({
      disposition: "queued",
      id: "advance-41-d2",
    });
    // An untrusted trigger keeps no arrival order: only a trusted one can outrank a later one.
    expect(await queueStorage(stub)).toMatchObject({
      pending: advanceTrigger(issue, "d2"),
      pendingOrder: undefined,
      failures: undefined,
    });
    expect(await runStatus("PLAN_WORKFLOW", "advance-41-d2")).toBeNull();

    // A third untrusted trigger is dropped, and the one pending trigger stays: the queue holds
    // exactly one, never two.
    expect(await stub.enqueue(advanceTrigger(issue, "d3"))).toEqual({
      disposition: "dropped",
      id: "advance-41-d3",
    });
    expect(await queueStorage(stub)).toMatchObject({ pending: advanceTrigger(issue, "d2") });
    expect(await runStatus("PLAN_WORKFLOW", "advance-41-d3")).toBeNull();
  });

  it("checks a sender's write access live before their trigger takes the pending slot", async () => {
    const issue = 42;
    const stub = await planAgent(issue);
    for (const trigger of [
      planTrigger(issue, "d1"),
      planTrigger(issue, "d2"),
      planTrigger(issue, "d3"),
    ]) {
      started.push({ workflow: "PLAN_WORKFLOW", id: planRunId(trigger) });
    }
    expect((await stub.enqueue(planTrigger(issue, "d1", "maintainer"))).disposition).toBe(
      "started",
    );
    await waitForGitHub(`${API}/repos/${REPO}/issues/${issue}`);

    // A maintainer's trigger queues: the queue asked GitHub for their permission, live.
    expect(await stub.enqueue(planTrigger(issue, "d2", "maintainer"))).toEqual({
      disposition: "queued",
      id: "plan-42-d2",
    });
    expect(fakeGitHub().requests).toContainEqual({
      method: "GET",
      url: `${API}/repos/${REPO}/collaborators/maintainer/permission`,
    });

    // Someone who cannot push takes no slot, and does not displace the pending trigger.
    expect(await stub.enqueue(planTrigger(issue, "d3", "outsider"))).toEqual({
      disposition: "dropped",
      id: "plan-42-d3",
    });
    expect(await queueStorage(stub)).toMatchObject({ pending: planTrigger(issue, "d2") });
  });

  it("keeps a trigger whose start failed pending, and starts it on the retry", async () => {
    const issue = 43;
    const stub = await planAgent(issue);
    started.push({ workflow: "PLAN_WORKFLOW", id: "plan-43-d1" });
    await failNextStart(stub);

    // Nothing is active, so the trigger is tried at once; its start throws, so it is kept, and
    // the failure is counted for the retry the queue schedules.
    expect(await stub.enqueue(planTrigger(issue, "d1", "maintainer"))).toEqual({
      disposition: "queued",
      id: "plan-43-d1",
    });
    expect(await queueStorage(stub)).toMatchObject({
      pending: planTrigger(issue, "d1"),
      failures: 1,
    });
    expect(await runStatus("PLAN_WORKFLOW", "plan-43-d1")).toBeNull();

    // The alarm the failed start scheduled calls this; the next start finds nothing active.
    await stub.retryPendingStart();
    expect(await runIsActive("PLAN_WORKFLOW", "plan-43-d1")).toBe(true);
    expect(await queueStorage(stub)).toMatchObject({
      pending: undefined,
      failures: undefined,
      pendingOrder: undefined,
    });
  });

  it("starts the pending run when the active one completes", async () => {
    const issue = 44;
    const stub = await planAgent(issue);
    for (const trigger of [planTrigger(issue, "d1"), advanceTrigger(issue, "d2")]) {
      started.push({ workflow: "PLAN_WORKFLOW", id: planRunId(trigger) });
    }
    expect((await stub.enqueue(planTrigger(issue, "d1", "maintainer"))).disposition).toBe(
      "started",
    );
    expect((await stub.enqueue(advanceTrigger(issue, "d2"))).disposition).toBe("queued");

    // GitHub starts answering the direction read: the active run's retry loads the issue, finds
    // that no one the issue's events name added the label, and ends — reporting its completion to
    // the queue, which starts the trigger it kept.
    fakeGitHub().seedIssue({ number: issue, title: "A direction" });
    await waitForRunStatus("PLAN_WORKFLOW", "plan-44-d1", "complete");

    // The pending trigger's run is a real one: it starts, and runs to its own end.
    await waitForRunStatus("PLAN_WORKFLOW", "advance-44-d2", "complete");
    expect(await queueStorage(stub)).toMatchObject({ pending: undefined, failures: undefined });
  });
});
