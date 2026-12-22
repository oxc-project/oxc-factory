/**
 * The run queue in workerd: `QueuedSandboxAgent` (`src/run-queue.ts`) as the plan agent's Durable
 * Object, against its real storage and the real `WORKFLOW_PLAN` binding.
 *
 * The pure decisions are unit-tested in Node (`src/run-queue-decision.test.ts`); what is tested
 * here is the live object: which run the Workflows API says is active, what the queue keeps in
 * its Durable Object's storage, and the run it starts when a trigger's turn comes.
 *
 * A run is held active the way a slow GitHub holds one: its first step reads the direction issue,
 * and the fake GitHub holds that read (`hold()`), so the run is parked mid-step, in flight, until
 * the test releases it. Nothing waits on a clock or a retry's backoff, and nothing mocks a step: a
 * test that wants the run to end seeds the issue and releases the read, which then finds it, and
 * the run finishes.
 *
 * The run's held call and the queue's own live calls overlap, as they do in production, where the
 * steps and the Durable Objects share an isolate too. The last test checks that one run's call in
 * flight never stalls another's: the factory's GitHub clients share no state across requests
 * (`connectApp()` in `src/github.ts`).
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { filingAgent } from "../../agents.ts";
import type { CaptainAgent } from "../../captain/agent.ts";
import type { Trigger as CaptainTrigger } from "../../captain/webhook.ts";
import type { FilingAgent } from "../../filing/agent.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import type { ReviewAgent } from "../../review/agent.ts";
import type { Trigger as ReviewTrigger } from "../../review/webhook.ts";
import type { TriageAgent } from "../../triage/agent.ts";
import { triageRunId, type Trigger as TriageTrigger } from "../../triage/webhook.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";
import {
  REPO,
  runIsActive,
  runStatus,
  seedRepository,
  terminateRun,
  waitForRunStatus,
} from "./support.ts";

const API = "https://api.github.com";

/** `src/run-queue.ts`'s storage keys, which `enqueue()`'s answer alone does not show. */
const PENDING_KEY = "pendingTrigger";
const FAILURES_KEY = "pendingStartFailures";
const PENDING_ORDER_KEY = "pendingOrder";

/**
 * Holds the direction read of `issue`'s plan run, the first GitHub read of its first step: once
 * `reached()` resolves, the run is parked mid-step until `release()`.
 */
function holdDirection(issue: number): { reached: () => Promise<void>; release: () => void } {
  return fakeGitHub().hold("GET", `/repos/${REPO}/issues/${issue}`);
}

/** The plan agent of `issue`, as the webhook's queue reaches it. */
async function planAgent(issue: number): Promise<DurableObjectStub<PlanAgent>> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return await getAgentByName(namespace, `${REPO}#${issue}`);
}

/** The repository's filing records, as the queues reach them. */
function filing(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, REPO);
}

/** Forgets the filing records: each test starts with no recorded command. */
async function wipeFiling(): Promise<void> {
  await runInDurableObject(filing(), async (_agent, state) => {
    await state.storage.deleteAll();
  });
}

/** The review agent of `pr`, as the review webhook reaches it. */
async function reviewAgent(pr: number): Promise<DurableObjectStub<ReviewAgent>> {
  const namespace = env.REVIEW_AGENT as DurableObjectNamespace<ReviewAgent>;
  return await getAgentByName(namespace, `${REPO}#${pr}`);
}

/** The captain agent of `issue`, as the captain webhook reaches it. */
async function captainAgent(issue: number): Promise<DurableObjectStub<CaptainAgent>> {
  const namespace = env.CAPTAIN_AGENT as DurableObjectNamespace<CaptainAgent>;
  return await getAgentByName(namespace, `${REPO}#${issue}`);
}

/** The triage agent of `issue`, as the triage webhook reaches it. */
async function triageAgent(issue: number): Promise<DurableObjectStub<TriageAgent>> {
  const namespace = env.TRIAGE_AGENT as DurableObjectNamespace<TriageAgent>;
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
    await wipeFiling();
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
      started.push({ workflow: "WORKFLOW_PLAN", id: planRunId(trigger) });
    }
    const direction = holdDirection(issue);

    // Nothing is running: the first trigger starts, through the real Workflow binding, and its
    // run is parked on its direction read.
    expect(await stub.enqueue(planTrigger(issue, "d1", "maintainer"))).toEqual({
      disposition: "started",
      id: "plan-41-d1",
    });
    await direction.reached();
    expect(await runIsActive("WORKFLOW_PLAN", "plan-41-d1")).toBe(true);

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
    expect(await runStatus("WORKFLOW_PLAN", "advance-41-d2")).toBeNull();

    // A third untrusted trigger is dropped, and the one pending trigger stays: the queue holds
    // exactly one, never two.
    expect(await stub.enqueue(advanceTrigger(issue, "d3"))).toEqual({
      disposition: "dropped",
      id: "advance-41-d3",
    });
    expect(await queueStorage(stub)).toMatchObject({ pending: advanceTrigger(issue, "d2") });
    expect(await runStatus("WORKFLOW_PLAN", "advance-41-d3")).toBeNull();
  });

  it("checks a sender's write access live before their trigger takes the pending slot", async () => {
    const issue = 42;
    const stub = await planAgent(issue);
    for (const trigger of [
      planTrigger(issue, "d1"),
      planTrigger(issue, "d2"),
      planTrigger(issue, "d3"),
    ]) {
      started.push({ workflow: "WORKFLOW_PLAN", id: planRunId(trigger) });
    }
    const direction = holdDirection(issue);
    expect((await stub.enqueue(planTrigger(issue, "d1", "maintainer"))).disposition).toBe(
      "started",
    );
    await direction.reached();

    // A maintainer's trigger queues: the queue asked GitHub for their permission, live, while the
    // active run's own call is still in flight.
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
    started.push({ workflow: "WORKFLOW_PLAN", id: "plan-43-d1" });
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
    expect(await runStatus("WORKFLOW_PLAN", "plan-43-d1")).toBeNull();

    // The alarm the failed start scheduled calls this; the next start finds nothing active.
    await stub.retryPendingStart();
    expect(await runIsActive("WORKFLOW_PLAN", "plan-43-d1")).toBe(true);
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
      started.push({ workflow: "WORKFLOW_PLAN", id: planRunId(trigger) });
    }
    const direction = holdDirection(issue);
    expect((await stub.enqueue(planTrigger(issue, "d1", "maintainer"))).disposition).toBe(
      "started",
    );
    await direction.reached();
    expect((await stub.enqueue(advanceTrigger(issue, "d2"))).disposition).toBe("queued");

    // GitHub answers the direction read: the active run loads the issue, finds that no one the
    // issue's events name added the label, and ends — reporting its completion to the queue,
    // which starts the trigger it kept.
    fakeGitHub().seedIssue({ number: issue, title: "A direction" });
    direction.release();
    await waitForRunStatus("WORKFLOW_PLAN", "plan-44-d1", "complete");

    // The pending trigger's run is a real one: it starts, and runs to its own end.
    await waitForRunStatus("WORKFLOW_PLAN", "advance-44-d2", "complete");
    expect(await queueStorage(stub)).toMatchObject({ pending: undefined, failures: undefined });
  });

  it("lets another agent's run reach GitHub while one run's token request hangs", async () => {
    started.push({ workflow: "WORKFLOW_PLAN", id: "plan-45-d1" });
    started.push({ workflow: "WORKFLOW_PLAN", id: "plan-46-d1" });
    // The first run's installation token request gets no answer: a request torn down mid-call
    // (a run terminated mid-step) never gets one either.
    const token = fakeGitHub().hold("POST", "/app/installations/1/access_tokens");
    const first = await planAgent(45);
    expect((await first.enqueue(planTrigger(45, "d1", "maintainer"))).disposition).toBe("started");
    await token.reached();

    // Another issue's run, in the same isolate and the same installation, mints its own token and
    // runs to its end. A client state shared across requests (an isolate-wide rate limiter, an
    // isolate-wide in-flight token promise) would park it behind the first run's call, for good.
    fakeGitHub().seedIssue({ number: 46, title: "A direction" });
    const second = await planAgent(46);
    expect((await second.enqueue(planTrigger(46, "d1", "maintainer"))).disposition).toBe("started");
    await waitForRunStatus("WORKFLOW_PLAN", "plan-46-d1", "complete");
    expect(await runIsActive("WORKFLOW_PLAN", "plan-45-d1")).toBe(true);
  });

  it("records the review queue's accepted /fix and /review, and clears each when its run ends", async () => {
    const fix = 51;
    const command = 52;
    const fixStub = await reviewAgent(fix);
    const commandStub = await reviewAgent(command);
    started.push({ workflow: "WORKFLOW_REVIEW", id: "review-51-d1" });
    started.push({ workflow: "WORKFLOW_REVIEW", id: "review-52-d1" });
    const fixPull = fakeGitHub().hold("GET", `/repos/${REPO}/pulls/${fix}`);
    const commandPull = fakeGitHub().hold("GET", `/repos/${REPO}/pulls/${command}`);

    // A writer's /fix, and a /review that names no comment: each is recorded, with the run the
    // queue started for it.
    const fixTrigger: ReviewTrigger = {
      pr: fix,
      kind: "fix-command",
      deliveryId: "d1",
      commenter: "maintainer",
      comment: 7001,
    };
    expect(await fixStub.enqueue(fixTrigger)).toEqual({
      disposition: "started",
      id: "review-51-d1",
    });
    await fixPull.reached();
    const commandTrigger: ReviewTrigger = {
      pr: command,
      kind: "command",
      deliveryId: "d1",
      commenter: "maintainer",
    };
    expect(await commandStub.enqueue(commandTrigger)).toEqual({
      disposition: "started",
      id: "review-52-d1",
    });
    await commandPull.reached();
    expect(await filing().commands()).toMatchObject([
      {
        repo: REPO,
        issue: fix,
        comment: 7001,
        run: "review-51-d1",
        workflow: "WORKFLOW_REVIEW",
        agent: "review",
      },
      {
        repo: REPO,
        issue: command,
        comment: null,
        run: "review-52-d1",
        workflow: "WORKFLOW_REVIEW",
        agent: "review",
      },
    ]);

    // A push starts a run too, but it is no command: nothing is recorded for it.
    const pushed = 53;
    const pushStub = await reviewAgent(pushed);
    started.push({ workflow: "WORKFLOW_REVIEW", id: "review-53-d1" });
    const pushPull = fakeGitHub().hold("GET", `/repos/${REPO}/pulls/${pushed}`);
    const pushTrigger: ReviewTrigger = { pr: pushed, kind: "synchronize", deliveryId: "d1" };
    expect(await pushStub.enqueue(pushTrigger)).toEqual({
      disposition: "started",
      id: "review-53-d1",
    });
    await pushPull.reached();
    expect((await filing().commands()).map((one) => one.run)).toEqual([
      "review-51-d1",
      "review-52-d1",
    ]);

    // Each run's end clears its record: an answered command is never filed.
    await fixStub.onWorkflowComplete("WORKFLOW_REVIEW", "review-51-d1");
    expect((await filing().commands()).map((one) => one.run)).toEqual(["review-52-d1"]);
    await commandStub.onWorkflowComplete("WORKFLOW_REVIEW", "review-52-d1");
    expect(await filing().commands()).toEqual([]);
  });

  it("records a /fix that waits behind the pull request's active run", async () => {
    const pr = 54;
    const stub = await reviewAgent(pr);
    started.push({ workflow: "WORKFLOW_REVIEW", id: "review-54-d1" });
    started.push({ workflow: "WORKFLOW_REVIEW", id: "review-54-d2" });
    const pull = fakeGitHub().hold("GET", `/repos/${REPO}/pulls/${pr}`);
    const first: ReviewTrigger = {
      pr,
      kind: "fix-command",
      deliveryId: "d1",
      commenter: "maintainer",
      comment: 7010,
    };
    const second: ReviewTrigger = {
      pr,
      kind: "fix-command",
      deliveryId: "d2",
      commenter: "maintainer",
      comment: 7011,
    };

    expect(await stub.enqueue(first)).toEqual({ disposition: "started", id: "review-54-d1" });
    await pull.reached();
    // The second /fix waits in the queue's one pending slot, and is recorded all the same: its
    // record names the run that will answer it, which is not the one running now.
    expect(await stub.enqueue(second)).toEqual({ disposition: "queued", id: "review-54-d2" });
    expect(await filing().commands()).toMatchObject([
      { issue: pr, comment: 7010, run: "review-54-d1", workflow: "WORKFLOW_REVIEW" },
      { issue: pr, comment: 7011, run: "review-54-d2", workflow: "WORKFLOW_REVIEW" },
    ]);

    // The active run's end clears its own record only: the waiting command stays recorded until
    // the run that answers it ends.
    await stub.onWorkflowComplete("WORKFLOW_REVIEW", "review-54-d1");
    expect((await filing().commands()).map((one) => one.run)).toEqual(["review-54-d2"]);
    await stub.onWorkflowComplete("WORKFLOW_REVIEW", "review-54-d2");
    expect(await filing().commands()).toEqual([]);
  });

  it("records the captain's accepted mention, and clears it when its run ends", async () => {
    const issue = 53;
    const stub = await captainAgent(issue);
    started.push({ workflow: "WORKFLOW_CAPTAIN", id: "captain-53-d1" });
    const comment = fakeGitHub().hold("GET", `/repos/${REPO}/issues/comments/7002`);
    const trigger: CaptainTrigger = {
      issue,
      kind: "issue",
      comment: 7002,
      // The run parks on the comment's read, so it never compares the hash.
      bodyHash: "0".repeat(64),
      deliveryId: "d1",
      sender: "maintainer",
    };

    expect(await stub.enqueue(trigger)).toEqual({ disposition: "started", id: "captain-53-d1" });
    await comment.reached();
    expect(await filing().commands()).toMatchObject([
      {
        repo: REPO,
        issue,
        comment: 7002,
        run: "captain-53-d1",
        workflow: "WORKFLOW_CAPTAIN",
        agent: "captain",
      },
    ]);

    await stub.onWorkflowComplete("WORKFLOW_CAPTAIN", "captain-53-d1");
    expect(await filing().commands()).toEqual([]);
  });

  it("records nothing for the plan and triage queues, which take no command", async () => {
    // A plan run, from a maintainer's label, and a triage run, from a maintainer's /triage: both
    // are writer's commands, and neither queue records one.
    const plan = await planAgent(54);
    started.push({ workflow: "WORKFLOW_PLAN", id: "plan-54-d1" });
    const direction = holdDirection(54);
    expect((await plan.enqueue(planTrigger(54, "d1", "maintainer"))).disposition).toBe("started");
    await direction.reached();

    const triage = await triageAgent(55);
    started.push({ workflow: "WORKFLOW_TRIAGE", id: triageRunId({ issue: 55, deliveryId: "d1" }) });
    const triageTrigger: TriageTrigger = {
      issue: 55,
      kind: "command",
      deliveryId: "d1",
      commenter: "maintainer",
      command: "/triage",
    };
    expect((await triage.enqueue(triageTrigger)).disposition).toBe("started");

    expect(await filing().commands()).toEqual([]);
  });
});
