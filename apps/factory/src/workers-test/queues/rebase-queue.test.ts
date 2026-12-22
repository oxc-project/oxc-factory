/**
 * The rebase queue in workerd: `RebaseQueueAgent` (`src/rebase/queue.ts`), the repository's plain
 * Durable Object, against its real storage, the real `REBASE_WORKFLOW` binding and the fake
 * GitHub's live answers.
 *
 * The pure decisions are unit-tested in Node (`src/rebase/queue-decision.test.ts`); what is tested
 * here is the live object: the labeler's write access checked live before an entry is kept, the
 * entries and the head's run kept in Durable Object storage, the runs the queue starts, and the
 * review run it hands the head to.
 *
 * An entry's run is held active the way a slow GitHub holds one: the fake GitHub holds its first
 * step's (`load-pr`) read of the pull request (`hold()`), so the run stays parked mid-step, in
 * flight, for the rest of the test, with no clock or retry backoff involved. The queue's own live
 * checks overlap that call, as they do in production.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { filingAgent } from "../../agents.ts";
import type { FilingAgent } from "../../filing/agent.ts";
import type { QueueEntry } from "../../rebase/queue-decision.ts";
import type { RebaseQueueAgent } from "../../rebase/queue.ts";
import type { Trigger } from "../../rebase/webhook.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";
import {
  REPO,
  runIsActive,
  SECOND_REPO,
  runStatus,
  seedRepository,
  terminateRun,
} from "./support.ts";

const API = "https://api.github.com";
/** `src/rebase/queue.ts`'s storage keys, which `add()`'s answer alone does not show. */
const ENTRIES_KEY = "entries";
const WAIT_KEY = "wait";
const ENDS_KEY = "ends";

/** The head entry's run, as the queue records it (`Wait` in `src/rebase/queue.ts`). */
interface Wait {
  pr: number;
  workflow: "rebase" | "review";
  runId: string;
}

/** One end the queue recorded (`EndRecord` in `src/rebase/queue.ts`, without its time). */
interface EndRecord {
  pr: number;
  outcome: string;
}

/** `repository`'s rebase queue, as the webhook reaches it: one Durable Object per repository. */
async function rebaseQueue(
  repository: string = REPO,
): Promise<DurableObjectStub<RebaseQueueAgent>> {
  const namespace = env.REBASE_QUEUE_AGENT as DurableObjectNamespace<RebaseQueueAgent>;
  return namespace.getByName(repository);
}

/** The repository's filing records, as the queue reaches them. */
function filing(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, REPO);
}

/** A merge label's trigger, as `src/rebase/webhook.ts` builds it. */
function mergeLabel(pr: number, deliveryId: string, labeler: string): Trigger {
  return { pr, kind: "merge-label", deliveryId, labeler };
}

/** What the queue holds in its Durable Object's storage. */
async function queueStorage(
  queue: DurableObjectStub<RebaseQueueAgent>,
): Promise<{ entries: readonly QueueEntry[]; wait: Wait | null; ends: readonly EndRecord[] }> {
  return await runInDurableObject(queue, async (_agent, state) => ({
    entries: (await state.storage.get<QueueEntry[]>(ENTRIES_KEY)) ?? [],
    wait: (await state.storage.get<Wait>(WAIT_KEY)) ?? null,
    ends: (await state.storage.get<EndRecord[]>(ENDS_KEY)) ?? [],
  }));
}

describe("the rebase queue in workerd", () => {
  /** The runs each test started, stopped after it: none may keep running into the next test. */
  const started: { workflow: string; id: string }[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    await seedRepository();
    // One Durable Object per repository serves every test: each starts from an empty queue, as a
    // repository that never queued anything. `deleteAll()` takes the queue's alarm too.
    await runInDurableObject(await rebaseQueue(), async (_agent, state) => {
      await state.storage.deleteAll();
    });
    // The filing object keeps the recorded commands across tests: each starts with none.
    await runInDurableObject(filing(), async (_agent, state) => {
      await state.storage.deleteAll();
    });
  });
  afterEach(async () => {
    for (const run of started.splice(0)) await terminateRun(run.workflow, run.id);
  });

  it("admits a writer's entry, starts its run, and starts the next entry when the head ends", async () => {
    const queue = await rebaseQueue();
    for (const id of ["rebase-101-d1", "rebase-102-d1"]) {
      started.push({ workflow: "REBASE_WORKFLOW", id });
    }
    const pr = fakeGitHub().hold("GET", `/repos/${REPO}/pulls/101`);

    // The labeler can push, checked live, so the entry is kept and its run starts at once.
    expect(await queue.add(mergeLabel(101, "d1", "maintainer"))).toEqual({
      disposition: "started",
      id: "rebase-101-d1",
    });
    expect(await runIsActive("REBASE_WORKFLOW", "rebase-101-d1")).toBe(true);
    expect(await queueStorage(queue)).toMatchObject({
      entries: [{ pr: 101, deliveryId: "d1", labeler: "maintainer" }],
      wait: { pr: 101, workflow: "rebase", runId: "rebase-101-d1" },
    });

    // The head's run is parked on its pull request's read: the queue's next live check calls
    // GitHub while that call is in flight.
    await pr.reached();

    // A second writer's entry waits behind the head, and nothing of its own starts.
    expect(await queue.add(mergeLabel(102, "d1", "maintainer"))).toEqual({
      disposition: "queued",
      id: "rebase-102-d1",
    });
    expect(await queueStorage(queue)).toMatchObject({
      entries: [{ pr: 101 }, { pr: 102, deliveryId: "d1" }],
      wait: { pr: 101, workflow: "rebase", runId: "rebase-101-d1" },
    });
    expect(await runStatus("REBASE_WORKFLOW", "rebase-102-d1")).toBeNull();

    // The head's pull request ended: the entry behind it becomes the head, and its run starts.
    await queue.entryDone(101, "merged");
    expect(await queueStorage(queue)).toMatchObject({
      entries: [{ pr: 102, deliveryId: "d1" }],
      wait: { pr: 102, workflow: "rebase", runId: "rebase-102-d1" },
      ends: [{ pr: 101, outcome: "merged" }],
    });
    expect(await runIsActive("REBASE_WORKFLOW", "rebase-102-d1")).toBe(true);

    // A replayed report frees the head once, and starts nothing again.
    await queue.entryDone(101, "merged");
    const after = await queueStorage(queue);
    expect(after.entries).toHaveLength(1);
    expect(after.ends).toHaveLength(1);
    expect(after.wait).toMatchObject({ pr: 102, runId: "rebase-102-d1" });
  });

  it("gives an entry whose labeler cannot push no slot", async () => {
    const queue = await rebaseQueue();

    // The fake GitHub answers that the labeler may only read: the entry is refused outright.
    expect(await queue.add(mergeLabel(103, "d1", "outsider"))).toEqual({
      disposition: "refused",
      id: "rebase-103-d1",
      reason: "outsider, who added the label, cannot push to the repository",
    });
    expect(fakeGitHub().requests).toContainEqual({
      method: "GET",
      url: `${API}/repos/${REPO}/collaborators/outsider/permission`,
    });
    // It holds no slot, and nothing runs for it.
    expect(await queueStorage(queue)).toMatchObject({ entries: [], wait: null });
    expect(await runStatus("REBASE_WORKFLOW", "rebase-103-d1")).toBeNull();
  });

  it("hands the head entry to a review run, and frees it when the review reports", async () => {
    const queue = await rebaseQueue();
    started.push({ workflow: "REBASE_WORKFLOW", id: "rebase-106-d1" });
    expect((await queue.add(mergeLabel(106, "d1", "maintainer"))).disposition).toBe("started");

    // The rebase run handed the pull request to review: the queue waits for the review run now.
    await queue.withReview(106, "review-106-abc");
    expect((await queueStorage(queue)).wait).toMatchObject({
      pr: 106,
      workflow: "review",
      runId: "review-106-abc",
    });

    // A hand-over naming another pull request is late, and changes nothing.
    await queue.withReview(107, "review-107-abc");
    expect((await queueStorage(queue)).wait).toMatchObject({ pr: 106, runId: "review-106-abc" });

    // The review run reports the merge: the entry ends, and the queue is empty again.
    await queue.entryDone(106, "merged", { workflow: "review", runId: "review-106-abc" });
    expect(await queueStorage(queue)).toMatchObject({
      entries: [],
      wait: null,
      ends: [{ pr: 106, outcome: "merged" }],
    });
  });

  it("checks and starts on the repository its queue is named for", async () => {
    // The fake serves one repository at a time: this is the second repository the bindings list,
    // whose own queue is a Durable Object of its own.
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc" });
    github.seedPermission("maintainer", "admin");
    const queue = await rebaseQueue(SECOND_REPO);
    await runInDurableObject(queue, async (_agent, state) => {
      await state.storage.deleteAll();
    });
    started.push({ workflow: "REBASE_WORKFLOW", id: "rebase-201-d1" });
    const pr = github.hold("GET", `/repos/${SECOND_REPO}/pulls/201`);

    // The labeler is checked against the second repository, not the first the binding lists.
    expect(await queue.add(mergeLabel(201, "d1", "maintainer"))).toEqual({
      disposition: "started",
      id: "rebase-201-d1",
    });
    expect(github.requests).toContainEqual({
      method: "GET",
      url: `${API}/repos/${SECOND_REPO}/collaborators/maintainer/permission`,
    });
    expect(await queueStorage(queue)).toMatchObject({
      entries: [{ pr: 201, deliveryId: "d1" }],
      wait: { pr: 201, workflow: "rebase", runId: "rebase-201-d1" },
    });
    // The run it started works on the second repository: its first step reads the pull request
    // there, and the first repository's queue holds nothing of this entry.
    await pr.reached();
    expect(await runIsActive("REBASE_WORKFLOW", "rebase-201-d1")).toBe(true);
    expect(await queueStorage(await rebaseQueue())).toMatchObject({ entries: [], wait: null });
  });

  it("records a writer's /merge in the filing object, and clears it when the entry ends", async () => {
    const queue = await rebaseQueue();
    started.push({ workflow: "REBASE_WORKFLOW", id: "rebase-111-d1" });
    const pull = fakeGitHub().hold("GET", `/repos/${REPO}/pulls/111`);
    const command: Trigger = {
      pr: 111,
      kind: "merge-command",
      deliveryId: "d1",
      commenter: "maintainer",
      commentId: 8100,
    };

    expect(await queue.add(command)).toEqual({ disposition: "started", id: "rebase-111-d1" });
    await pull.reached();
    expect(await filing().commands()).toMatchObject([
      {
        repo: REPO,
        issue: 111,
        comment: 8100,
        run: "rebase-111-d1",
        workflow: "REBASE_WORKFLOW",
        agent: "rebase",
      },
    ]);

    // A label's entry is no command: nothing is recorded for it.
    started.push({ workflow: "REBASE_WORKFLOW", id: "rebase-112-d1" });
    expect((await queue.add(mergeLabel(112, "d1", "maintainer"))).disposition).toBe("queued");
    expect((await filing().commands()).map((one) => one.run)).toEqual(["rebase-111-d1"]);

    // The entry ends, and the merge it came from is answered: its record goes.
    await queue.entryDone(111, "merged", { workflow: "rebase", runId: "rebase-111-d1" });
    expect(await filing().commands()).toEqual([]);
  });

  it("records a /merge under the review run it hands the entry to", async () => {
    const queue = await rebaseQueue();
    started.push({ workflow: "REBASE_WORKFLOW", id: "rebase-113-d1" });
    const pull = fakeGitHub().hold("GET", `/repos/${REPO}/pulls/113`);
    const command: Trigger = {
      pr: 113,
      kind: "merge-command",
      deliveryId: "d1",
      commenter: "maintainer",
      commentId: 8101,
    };

    expect(await queue.add(command)).toEqual({ disposition: "started", id: "rebase-113-d1" });
    await pull.reached();
    expect((await filing().commands()).map((one) => one.workflow)).toEqual(["REBASE_WORKFLOW"]);

    // The rebase handed the pull request to its review run: the record moves to the run that now
    // answers the /merge, under the workflow the sweep reads that run's status through. A record
    // naming the rebase workflow would be looked up there, read as an ended run, and dropped.
    await queue.withReview(113, "review-113-abc");
    expect(await filing().commands()).toMatchObject([
      {
        repo: REPO,
        issue: 113,
        comment: 8101,
        run: "review-113-abc",
        workflow: "REVIEW_WORKFLOW",
        agent: "rebase",
      },
    ]);

    // The review run reports the merge: the entry ends, and the record goes with it.
    await queue.entryDone(113, "merged", { workflow: "review", runId: "review-113-abc" });
    expect(await filing().commands()).toEqual([]);
  });
});
