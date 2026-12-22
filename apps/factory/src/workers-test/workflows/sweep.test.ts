/**
 * The hourly sweep in workerd: the run the cron starts (`startSweep()`), reading the default
 * branch's own checks through t05's reader, keeping the red-main record the build hold is judged
 * by, and filing what it finds through the one filing helper (`src/filing/step.ts`).
 *
 * What is shown here is the live path: the checks reader against the fake GitHub's check runs and
 * branch protection, the record in `FilingAgent`'s real storage, the hold released by two green
 * sweeps in a row and never by an advance's green read, a red head filed as `main:red` and the
 * issue closed once the hold is released, an env:broken report filed beside it with no day's cap, and
 * the release's advance to every board in the registry, which never takes a busy queue's pending
 * slot. With `agents.self_filing` off the sweep keeps the same record and release, and files
 * nothing in the repository itself; a repository that runs triage only is not swept at all. The
 * rules themselves are unit-tested beside them (`src/sweep/`, `src/filing/`).
 */
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { filingAgent, planAgent } from "../../agents.ts";
import { ENVIRONMENT_PATH, environmentSnapshotName } from "../../environment.ts";
import type { FilingAgent } from "../../filing/agent.ts";
import { SELF_FILED_LABEL } from "../../filing/labels.ts";
import { mainRedReport, reportKey } from "../../filing/report.ts";
import { weeklyRunId } from "../../filing/weekly.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { snapshotRegistry } from "../../snapshots.ts";
import { SWEEP_CRON, sweepRunId } from "../../sweep/cron.ts";
import { startSweep } from "../../sweep/start.ts";
import type { SweepParams, SweepResult, SweptRepo } from "../../sweep/workflow.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes, trackRun, type RunHandle } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
/** The first cron tick the tests sweep for: Monday 2026-01-05 03:00 UTC, and each hour after it. */
const TICK = Date.UTC(2026, 0, 5, 3, 0);
const HOUR = 3_600_000;
/** The two direction issues whose boards the release wakes. */
const BOARD = 7;
const OTHER_BOARD = 8;
/** The `main:red` issue the sweep filed while the repository's switch was on. */
const MAIN_RED = 21;
/** A third direction issue, whose board no earlier test's queue has touched. */
const THIRD_BOARD = 9;
/** The plan agent's storage key for its one pending trigger (`src/run-queue.ts`). */
const PENDING_KEY = "pendingTrigger";

/** The repository's config, as the sweep reads it: self filing on. */
function configText(): string {
  return JSON.stringify({ setup: "vp install", agents: { self_filing: true } });
}

/** The repository's config with `agents.self_filing` off, as the default leaves it. */
function offConfigText(): string {
  return JSON.stringify({ setup: "vp install", agents: { self_filing: false } });
}

/** The config of a repository that runs triage only, in shadow mode. */
function triageOnlyConfigText(): string {
  return JSON.stringify({
    setup: "vp install",
    agents: {
      build: false,
      "bump-deps": false,
      captain: false,
      plan: false,
      rebase: false,
      review: false,
      triage: true,
      self_filing: false,
    },
    triage: { shadow: true },
  });
}

/** How many issues the fake GitHub has been asked to create. */
function created(): number {
  return fakeGitHub().requests.filter(
    (one) => one.method === "POST" && new URL(one.url).pathname.endsWith("/issues"),
  ).length;
}

/** The repository's filing records, as the sweep's steps reach them. */
function filing(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, REPO);
}

/** Forgets the filing records: each test starts with no hold, no map and no ledger. */
async function wipeRecords(): Promise<void> {
  await runInDurableObject(filing(), async (_agent, state) => {
    await state.storage.deleteAll();
  });
}

/** Seeds the repository, its two direction issues, and a first `main` commit carrying `config`. */
async function seedRepository(config: string): Promise<string> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedIssue({ number: BOARD, title: "A direction" });
  github.seedIssue({ number: OTHER_BOARD, title: "Another direction" });
  github.seedBranchProtection("main", {
    required_status_checks: { enforcement_level: "everyone", contexts: ["ci"] },
  });
  return await pushHead(config, null);
}

/**
 * A new default-branch head carrying `config`, and its required `ci` check as `conclusion` says:
 * `success`, `failure`, or none at all (null), which reads as unknown.
 */
async function pushHead(config: string, conclusion: "success" | "failure" | null): Promise<string> {
  const github = fakeGitHub();
  const head = await github.seedCommit({
    message: `Head ${conclusion ?? "unknown"}`,
    files: { [ENVIRONMENT_PATH]: config },
  });
  github.seedBranch("main", head);
  if (conclusion !== null) github.seedCheckRun({ sha: head, name: "ci", conclusion });
  return head;
}

/** Stops a plan run this test started outside `trackRun()`, as a board's own run is. */
async function terminatePlan(id: string): Promise<void> {
  const instance = await env.PLAN_WORKFLOW.get(id);
  const { status } = await instance.status();
  if (status === "complete" || status === "errored" || status === "terminated") return;
  await instance.terminate();
}

describe("the sweep Workflow in workerd", () => {
  /** The runs each test started, stopped after it: none may keep running into the next test. */
  const opened: RunHandle[] = [];
  const planRuns: string[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    await wipeRecords();
  });
  afterEach(async () => {
    for (const id of planRuns.splice(0)) await terminatePlan(id).catch(() => undefined);
    for (const run of opened.splice(0)) {
      await run.terminate().catch(() => undefined);
      await run.dispose();
    }
    vi.restoreAllMocks();
  });

  /** Runs one sweep for `tick`, as the cron starts it, and answers its output. */
  async function sweep(tick: number): Promise<SweepResult> {
    const run = await trackRun<SweepParams>("SWEEP_WORKFLOW", sweepRunId(tick));
    opened.push(run);
    await startSweep(env, tick);
    await run.waitForStatus("complete");
    return (await run.output()) as SweepResult;
  }

  /** The one repository the test's sweep serves, as its sweep reported it. */
  function swept(result: SweepResult): SweptRepo {
    expect(result.repos).toHaveLength(1);
    return result.repos[0]!;
  }

  it("starts a sweep from the hourly cron, and no weekly upgrade", async () => {
    await seedRepository(configText());
    const tick = TICK + 5 * HOUR;
    const run = await trackRun<SweepParams>("SWEEP_WORKFLOW", sweepRunId(tick));
    opened.push(run);
    // The Worker's own fetcher runs `scheduled()` too, but its type names only `fetch()`.
    const worker = exports.default as unknown as {
      scheduled(options: { scheduledTime: Date; cron: string }): Promise<unknown>;
    };
    await worker.scheduled({ scheduledTime: new Date(tick), cron: SWEEP_CRON });
    await run.waitForStatus("complete");
    // The hourly tick ran the sweep, and only the sweep: the head has no required check reading.
    expect(swept(await run.output<SweepResult>())).toMatchObject({
      state: "unknown",
      current: true,
    });
    // The week's upgrade starts from the Monday cron alone, so this tick started none.
    const week = new Date(tick).toISOString().slice(0, 10);
    await expect(env.WEEKLY_WORKFLOW.get(weeklyRunId(REPO, week))).rejects.toThrow();
  });

  it("records main's checks, and releases the hold only after two green sweeps in a row", async () => {
    await seedRepository(configText());

    // A red head starts the hold, and the sweep records its own read.
    const red = await pushHead(configText(), "failure");
    expect(swept(await sweep(TICK))).toMatchObject({
      head: red,
      state: "red",
      current: true,
      held: true,
      released: false,
    });
    expect(await filing().main()).toMatchObject({
      sha: red,
      state: "red",
      reader: "sweep",
      greenSweeps: 0,
      held: true,
    });

    // One green sweep does not release it.
    const green = await pushHead(configText(), "success");
    expect(swept(await sweep(TICK + HOUR))).toMatchObject({
      head: green,
      state: "green",
      held: true,
      released: false,
    });
    expect(await filing().main()).toMatchObject({ greenSweeps: 1, held: true });

    // A green read an advance makes neither releases the hold nor counts toward the release.
    await filing().recordMain({
      head: green,
      sha: green,
      state: "green",
      reader: "advance",
      now: Date.now(),
    });
    expect(await filing().mainHeld()).toBe(true);
    expect(await filing().main()).toMatchObject({ reader: "advance", greenSweeps: 1, held: true });

    // A read that says nothing (a required check still pending) starts the count over.
    const unknown = await pushHead(configText(), null);
    expect(swept(await sweep(TICK + 2 * HOUR))).toMatchObject({
      head: unknown,
      state: "unknown",
      held: true,
      released: false,
    });
    expect(await filing().main()).toMatchObject({ greenSweeps: 0, held: true });

    // Two green sweeps in a row release it.
    const greenAgain = await pushHead(configText(), "success");
    expect(swept(await sweep(TICK + 3 * HOUR))).toMatchObject({
      head: greenAgain,
      held: true,
      released: false,
    });
    expect(swept(await sweep(TICK + 4 * HOUR))).toMatchObject({ held: false, released: true });
    expect(await filing().main()).toMatchObject({ greenSweeps: 2, held: false });
  });

  it("counts a tick's read once when its step runs again, so two sweeps still release", async () => {
    await seedRepository(configText());

    // A red head starts the hold.
    await pushHead(configText(), "failure");
    await sweep(TICK);

    // The first green sweep's step wrote the record, and its answer was lost: the step runs again
    // for the same tick, and `sweepMainRead()` keys the read to the tick, so it writes nothing.
    const green = await pushHead(configText(), "success");
    await filing().recordMain({
      head: green,
      sha: green,
      state: "green",
      reader: "sweep",
      now: TICK + HOUR,
    });
    expect(await filing().main()).toMatchObject({ at: TICK + HOUR, greenSweeps: 1, held: true });

    const again = swept(await sweep(TICK + HOUR));
    expect(again).toMatchObject({ head: green, state: "green", held: true, released: false });
    expect(await filing().main()).toMatchObject({ at: TICK + HOUR, greenSweeps: 1, held: true });

    // The next sweep is the second green one in a row, and releases the hold.
    expect(swept(await sweep(TICK + 2 * HOUR))).toMatchObject({ held: false, released: true });
  });

  it("files main:red and env:broken with no day's cap, and closes main:red on release", async () => {
    await seedRepository(configText());
    // Two failed environment builds in a row, as `SnapshotRegistry` stores them.
    await snapshotRegistry(env).putBuildFailure(environmentSnapshotName("build", REPO), {
      key: "k".repeat(64),
      at: TICK,
      count: 2,
    });

    await pushHead(configText(), "failure");
    const first = swept(await sweep(TICK));
    expect(first).toMatchObject({ state: "red" });
    expect(first.mainIssue).not.toBeNull();
    // No day's cap: the broken environment is an issue of its own beside main:red.
    expect(first.envIssue).not.toBeNull();
    expect(first.envIssue).not.toBe(first.mainIssue);

    // The filing helper opened the issue the red read files, in the factory's own words.
    const key = reportKey(mainRedReport(REPO));
    const record = await filing().keyed(key);
    expect(record).toMatchObject({ repo: REPO, issue: first.mainIssue });
    const issue = fakeGitHub().issue(record!.issue)!;
    expect(issue.state).toBe("open");
    expect(issue.title).toBe("Factory: the default branch is red");
    expect(issue.labels.map((label) => label.name)).toContain(SELF_FILED_LABEL);

    const envIssue = fakeGitHub().issue(first.envIssue!)!;
    expect(envIssue.title).toBe("Factory: the environment is broken");
    expect(envIssue.labels.map((label) => label.name)).toContain(SELF_FILED_LABEL);

    // Two green sweeps release the hold, and the release closes the issue the red read filed.
    await pushHead(configText(), "success");
    await sweep(TICK + HOUR);
    await pushHead(configText(), "success");
    expect(swept(await sweep(TICK + 2 * HOUR))).toMatchObject({
      released: true,
      closedIssue: record!.issue,
    });
    const closed = fakeGitHub().issue(record!.issue)!;
    expect(closed.state).toBe("closed");
    expect(closed.stateReason).toBe("completed");
  });

  it("sends an advance to every registry board on release, and takes only an empty pending slot", async () => {
    await seedRepository(configText());
    await filing().putBoard({ issue: BOARD, revision: 1, approved: "a".repeat(40) });
    await filing().putBoard({ issue: OTHER_BOARD, revision: 1, approved: "b".repeat(40) });

    // The first board's queue is not idle: its run is parked mid-step, and an advance waits in
    // its one pending slot, which no release may take or displace.
    const parked = fakeGitHub().hold("GET", `/repos/${REPO}/issues/${BOARD}`);
    planRuns.push(planRunId({ issue: BOARD, kind: "plan", deliveryId: "parked" }));
    await (
      await planAgent(env, REPO, BOARD)
    ).enqueue({
      issue: BOARD,
      kind: "plan",
      deliveryId: "parked",
    });
    await parked.reached();
    await (
      await planAgent(env, REPO, BOARD)
    ).enqueue({
      issue: BOARD,
      kind: "advance",
      deliveryId: "waiting",
    });
    // The advance the release should start: its run id names the tick, as the trigger does.
    const advanceId = `advance-${OTHER_BOARD}-${sweepRunId(TICK + 2 * HOUR)}`;
    planRuns.push(advanceId);

    await pushHead(configText(), "failure");
    await sweep(TICK);
    await pushHead(configText(), "success");
    await sweep(TICK + HOUR);
    await pushHead(configText(), "success");
    const released = await sweep(TICK + 2 * HOUR);
    expect(swept(released)).toMatchObject({
      released: true,
      boards: { started: [OTHER_BOARD], busy: [BOARD], failed: [] },
    });

    // The idle board's advance carries the sweep's run id, so one tick is one advance of a board.
    await expect(env.PLAN_WORKFLOW.get(advanceId)).resolves.toBeDefined();
    // The busy board got no advance of the release at all.
    await expect(
      env.PLAN_WORKFLOW.get(`advance-${BOARD}-${sweepRunId(TICK + 2 * HOUR)}`),
    ).rejects.toThrow();

    // The busy board's own pending advance is still there: the release took nothing from it.
    const agent = await planAgent(env, REPO, BOARD);
    expect(
      await runInDurableObject(agent, async (_object, state) =>
        state.storage.get<PlanTrigger>(PENDING_KEY),
      ),
    ).toMatchObject({ issue: BOARD, deliveryId: "waiting" });
  });

  it("keeps the hold with self filing off, files nothing in the repository, and closes main:red", async () => {
    await seedRepository(offConfigText());
    // The `main:red` issue the sweep filed while the switch was on: its key records it, so the
    // release still closes it.
    fakeGitHub().seedIssue({
      number: MAIN_RED,
      title: "Factory: the default branch is red",
      user: "oxc-factory[bot]",
      labels: [SELF_FILED_LABEL],
    });
    await filing().filed({
      key: reportKey(mainRedReport(REPO)),
      repo: REPO,
      issue: MAIN_RED,
      now: TICK - HOUR,
    });
    // Two failed environment builds in a row: `env:broken` would file one issue with the switch on.
    await snapshotRegistry(env).putBuildFailure(environmentSnapshotName("build", REPO), {
      key: "k".repeat(64),
      at: TICK,
      count: 2,
    });
    fakeGitHub().seedIssue({ number: THIRD_BOARD, title: "A third direction" });
    await filing().putBoard({ issue: THIRD_BOARD, revision: 1, approved: "a".repeat(40) });
    planRuns.push(`advance-${THIRD_BOARD}-${sweepRunId(TICK + 2 * HOUR)}`);

    // A red head starts the hold and is recorded, and the sweep opens no issue of its own.
    const red = await pushHead(offConfigText(), "failure");
    expect(swept(await sweep(TICK))).toMatchObject({
      head: red,
      state: "red",
      held: true,
      released: false,
      mainIssue: null,
      envIssue: null,
    });
    expect(await filing().main()).toMatchObject({
      sha: red,
      state: "red",
      reader: "sweep",
      greenSweeps: 0,
      held: true,
    });
    expect(created()).toBe(0);

    // Two green sweeps in a row release the hold, wake the registry's board, and close the issue
    // the red read filed while the switch was on.
    await pushHead(offConfigText(), "success");
    expect(swept(await sweep(TICK + HOUR))).toMatchObject({ held: true, released: false });
    await pushHead(offConfigText(), "success");
    expect(swept(await sweep(TICK + 2 * HOUR))).toMatchObject({
      held: false,
      released: true,
      closedIssue: MAIN_RED,
      boards: { started: [THIRD_BOARD], busy: [], failed: [] },
    });
    expect(await filing().main()).toMatchObject({ greenSweeps: 2, held: false });
    expect(fakeGitHub().issue(MAIN_RED)!.state).toBe("closed");
  });

  it("does not sweep a repository that runs triage only, in shadow mode", async () => {
    // The fake's own repository is the only one whose config it serves, and that config leaves the
    // plan agent off: the sweep's list names no repository, though main reads red.
    fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    fakeGitHub().seedBranchProtection("main", {
      required_status_checks: { enforcement_level: "everyone", contexts: ["ci"] },
    });
    await pushHead(triageOnlyConfigText(), "failure");

    expect((await sweep(TICK)).repos).toEqual([]);
    // Nothing is read, recorded or filed: the red-main record the hold is judged by stays empty.
    expect(await filing().main()).toBeNull();
    expect(created()).toBe(0);
  });
});
