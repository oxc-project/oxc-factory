/**
 * The sweep's stuck runs in workerd: the live path from a board's `status.json` and a build
 * agent's progress record, through the one filing helper (`src/filing/step.ts`), to the issue a
 * writer reads. What is shown here is that each stuck run of its own cause opens its own issue,
 * with no day's cap, and runs stuck in one stage share one; a repeat of the same run opens no
 * second issue; and the issue closes once every run it lists has ended, which is what the
 * object's record of the filed runs is for. With `agents.self_filing` off, a stuck run of another
 * repository still files its issue in the factory's own, and no write goes to the repository the
 * run is in.
 *
 * The rules themselves — each stage's limit, what a run waiting for a slot looks like, and the
 * tasks a `status.json` names — are unit-tested beside them (`src/sweep/stuck.test.ts`).
 */
import { env } from "cloudflare:workers";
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
import { buildAgent, filingAgent } from "../../agents.ts";
import type { RunProgress, TaskProgress } from "../../build/progress.ts";
import { ENVIRONMENT_PATH } from "../../environment.ts";
import type { FilingAgent } from "../../filing/agent.ts";
import { SELF_FILED_LABEL } from "../../filing/labels.ts";
import { reportKey, stuckRunReport } from "../../filing/report.ts";
import { sweepRunId } from "../../sweep/cron.ts";
import { startSweep } from "../../sweep/start.ts";
import type { SweepParams, SweepResult, SweptRepo } from "../../sweep/workflow.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes, trackRun, type RunHandle } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
/** The repository the sweep reads, when the factory's own repository is only installed beside it. */
const SWEPT = "oxc-project/oxc";
/** The cron tick the tests sweep for: Monday 2026-01-05 03:00 UTC, and each hour after it. */
const TICK = Date.UTC(2026, 0, 5, 3, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The one direction issue whose board the sweep reads. */
const BOARD = 7;
/** The approved board revision `status.json` names. */
const BOARD_SHA = "b".repeat(40);
/** The tasks the board is building: a build attempt, and a review's fix round. */
const BUILDING = "t01";
const FIXING = "t02";

/** The run `status.json` names for `task`, as `currentRunId()` derives it. */
function runOf(task: string): string {
  const tag = BOARD_SHA.slice(0, 12);
  return task === FIXING
    ? `build-${BOARD}-${task}-${tag}-a1-f1`
    : `build-${BOARD}-${task}-${tag}-a1`;
}

/** The repository's config, as the sweep reads it: self filing on, with its checks. */
function configText(): string {
  return JSON.stringify({
    setup: "vp install",
    agents: { self_filing: true },
    checks: {
      full: { command: "vp run ready", timeout_ms: 30 * MINUTE },
      fix: { command: "vp run ready:changed", timeout_ms: 20 * MINUTE },
    },
  });
}

/** The board's `status.json`: a build attempt on `t01`, and a review's fix round on `t02`. */
function statusText(): string {
  return JSON.stringify({
    board_sha: BOARD_SHA,
    state: "building",
    tasks: [
      {
        id: BUILDING,
        state: "building",
        attempt: 1,
        failures: 0,
        fix_rounds: 0,
        conflict_rounds: 0,
        fix_cause: null,
        pr: null,
        head: null,
        reason: null,
      },
      {
        id: FIXING,
        state: "fixing",
        attempt: 1,
        failures: 0,
        fix_rounds: 1,
        conflict_rounds: 0,
        fix_cause: "review",
        pr: 5,
        head: "c".repeat(40),
        reason: null,
      },
    ],
  });
}

/** The repository's config with `agents.self_filing` off, as the default leaves it. */
function offConfigText(): string {
  return JSON.stringify({
    setup: "vp install",
    agents: { self_filing: false },
    checks: {
      full: { command: "vp run ready", timeout_ms: 30 * MINUTE },
      fix: { command: "vp run ready:changed", timeout_ms: 20 * MINUTE },
    },
  });
}

/** The repository's filing records, as the sweep's steps reach them. */
function filing(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, REPO);
}

/** The swept repository's filing records, where the sweep keeps the board and its own record. */
function sweptFiling(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, SWEPT);
}

/** The writes the factory made to `repo`, as the fake recorded them: no reads. */
function writesTo(repo: string): { method: string; url: string }[] {
  return fakeGitHub().requests.filter(
    (one) => one.method !== "GET" && new URL(one.url).pathname.startsWith(`/repos/${repo}/`),
  );
}

/** How many issues the factory created in `repo`. */
function createdIn(repo: string): number {
  return fakeGitHub().requests.filter(
    (one) => one.method === "POST" && new URL(one.url).pathname === `/repos/${repo}/issues`,
  ).length;
}

/** Forgets the filing records: each test starts with no map, no ledger and no stuck record. */
async function wipeRecords(): Promise<void> {
  await runInDurableObject(filing(), async (_agent, state) => {
    await state.storage.deleteAll();
  });
}

/** Seeds the repository, its direction issue, and a first `main` commit carrying `config`. */
async function seedRepository(config: string): Promise<string> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedIssue({ number: BOARD, title: "A direction" });
  return await pushHead(config);
}

/**
 * A new default-branch head carrying `config`, with no `ci` check: the sweep reads main as
 * unknown, so it files no `main:red` and releases no hold.
 */
async function pushHead(config: string): Promise<string> {
  const github = fakeGitHub();
  const head = await github.seedCommit({
    message: "Head",
    files: { [ENVIRONMENT_PATH]: config },
  });
  github.seedBranch("main", head);
  return head;
}

/**
 * The board's branch, `factory/plan-7`, carrying `status.json` at its tip, and `board.json` when
 * the test gives one: its `source` is what the sweep judges the run's implement turn by.
 */
async function seedBoard(board?: string): Promise<void> {
  const github = fakeGitHub();
  const files: Record<string, string> = { "status.json": statusText() };
  if (board !== undefined) files["board.json"] = board;
  const tip = await github.seedCommit({ message: "The board", files });
  github.seedBranch(`factory/plan-${BOARD}`, tip);
}

/** A `board.json` whose `source` is `source`: a bump board's is the weekly upgrade's. */
function boardText(source: "bump" | "implement"): string {
  return JSON.stringify({ repo: REPO, issue: BOARD, source });
}

/** The direction issue as the App filed it: the weekly upgrade issue a bump board is planned on. */
function seedAppIssue(): void {
  fakeGitHub().seedIssue({
    number: BOARD,
    title: "Upgrade the dependencies",
    user: "oxc-factory[bot]",
    labels: [SELF_FILED_LABEL],
  });
}

/** The run `task` is in, as the build agent records it: in `stage` since `stageAt`. */
function running(task: string, overrides: Partial<RunProgress> = {}): RunProgress {
  const fix = task === FIXING;
  return {
    runId: runOf(task),
    attempt: 1,
    round: fix ? 1 : null,
    cause: fix ? "review" : null,
    startedAt: TICK - 5 * HOUR,
    stage: fix ? "verifying" : "implementing",
    stageAt: TICK - 4 * HOUR,
    updatedAt: TICK - 4 * HOUR,
    end: null,
    endedAt: null,
    ...overrides,
  };
}

/** Records `run` as the task's only run, as the build agent's progress step does. */
async function seedProgress(task: string, run: RunProgress, repo = REPO): Promise<void> {
  const progress: TaskProgress = {
    approvedSha: BOARD_SHA,
    title: `Task ${task}`,
    commentId: null,
    runs: [run],
  };
  const agent = await buildAgent(env, repo, BOARD, task);
  await runInDurableObject(agent, async (_object, state) => {
    await state.storage.put("progress", progress);
  });
}

/** The key the sweep's report of `task`'s run files under, in the repository the run is in. */
function keyOf(task: string, repo = REPO): string {
  return reportKey(stuckRunReport({ repo, issue: BOARD, task, run: runOf(task), agent: "build" }));
}

/** How many issues the fake GitHub has been asked to create. */
function created(): number {
  return fakeGitHub().requests.filter(
    (one) => one.method === "POST" && new URL(one.url).pathname.endsWith("/issues"),
  ).length;
}

describe("the sweep's stuck runs in workerd", () => {
  /** The runs each test started, stopped after it: none may keep running into the next test. */
  const opened: RunHandle[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    await wipeRecords();
  });
  afterEach(async () => {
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

  it("files each stuck run as its own issue, and closes both", async () => {
    // Two runs that will not finish: one issue each, with no day's cap.
    await seedRepository(configText());
    await filing().putBoard({ issue: BOARD, revision: 1, approved: BOARD_SHA });
    await seedBoard();
    await seedProgress(BUILDING, running(BUILDING));
    await seedProgress(FIXING, running(FIXING));

    const first = swept(await sweep(TICK));
    expect(first.stuck).toMatchObject({ closed: [] });
    expect(first.stuck.filed).toHaveLength(2);
    expect(created()).toBe(2);

    // Each run's key recorded the issue the factory filed for it, in its own words.
    const issues: number[] = [];
    for (const task of [BUILDING, FIXING]) {
      const record = await filing().keyed(keyOf(task));
      expect(record).toMatchObject({ repo: REPO });
      const issue = fakeGitHub().issue(record!.issue)!;
      expect(issue.state).toBe("open");
      expect(issue.title).toBe(`Factory: #${BOARD} ${task} run is stuck`);
      expect(issue.labels.map((label) => label.name)).toContain(SELF_FILED_LABEL);
      issues.push(record!.issue);
    }
    expect(first.stuck.filed).toEqual(issues);
    // The object keeps what it filed, so a later sweep can close it.
    expect(await filing().getRecord("stuck")).toEqual([
      { issue: BOARD, task: BUILDING, run: runOf(BUILDING) },
      { issue: BOARD, task: FIXING, run: runOf(FIXING) },
    ]);

    // A sweep that sees the same two runs again comments on their issues, and files nothing new:
    // the key is the run, so one stuck run is one issue however many sweeps see it.
    const repeated = swept(await sweep(TICK + HOUR));
    expect(repeated.stuck.filed).toEqual(issues);
    expect(created()).toBe(2);

    // Both runs end: the next sweep closes their issues, and forgets them.
    await seedProgress(
      BUILDING,
      running(BUILDING, {
        end: { kind: "failed", retry: true, why: { kind: "unknown" } },
        endedAt: TICK + HOUR,
      }),
    );
    await seedProgress(
      FIXING,
      running(FIXING, { end: { kind: "pr-opened", pr: 5 }, endedAt: TICK + HOUR }),
    );
    const ended = swept(await sweep(TICK + 2 * HOUR));
    expect(ended.stuck).toEqual({ filed: [], closed: issues });
    for (const issue of issues) {
      const closed = fakeGitHub().issue(issue)!;
      expect(closed.state).toBe("closed");
      expect(closed.stateReason).toBe("completed");
    }
    expect(await filing().getRecord("stuck")).toEqual([]);
  });

  it("files two runs stuck in one stage as one issue, and closes it once both have ended", async () => {
    // One cause, two runs: both sit in their implement turn, as a model outage leaves them.
    await seedRepository(configText());
    await filing().putBoard({ issue: BOARD, revision: 1, approved: BOARD_SHA });
    await seedBoard();
    await seedProgress(BUILDING, running(BUILDING));
    await seedProgress(FIXING, running(FIXING, { stage: "implementing" }));

    const first = swept(await sweep(TICK));
    expect(created()).toBe(1);
    expect(first.stuck.filed).toHaveLength(1);
    const [issue] = first.stuck.filed;
    for (const task of [BUILDING, FIXING]) {
      expect((await filing().keyed(keyOf(task)))?.issue).toBe(issue);
    }
    const filed = fakeGitHub().issue(issue!)!;
    expect(filed.title).toBe("Factory: several runs are stuck");
    expect(filed.body).toContain("Runs (2):");
    expect(filed.body).toContain(runOf(BUILDING));
    expect(filed.body).toContain(runOf(FIXING));
    expect(filed.comments).toHaveLength(0);

    // One run ends: the issue still lists a run that is stuck, so it stays open.
    await seedProgress(
      BUILDING,
      running(BUILDING, { end: { kind: "pr-opened", pr: 6 }, endedAt: TICK + HOUR }),
    );
    const half = swept(await sweep(TICK + HOUR));
    expect(half.stuck.closed).toEqual([]);
    expect(fakeGitHub().issue(issue!)!.state).toBe("open");

    // The other ends too: the next sweep closes the issue, once.
    await seedProgress(
      FIXING,
      running(FIXING, {
        stage: "implementing",
        end: { kind: "pr-opened", pr: 5 },
        endedAt: TICK + 2 * HOUR,
      }),
    );
    const ended = swept(await sweep(TICK + 2 * HOUR));
    expect(ended.stuck.closed).toEqual([issue]);
    expect(fakeGitHub().issue(issue!)!.state).toBe("closed");
    expect(await filing().getRecord("stuck")).toEqual([]);
  });

  it("leaves a bump board's own direction issue open once the run has ended", async () => {
    // A bump board's direction issue is the weekly upgrade issue the App filed itself, so the
    // no-chains rule comments the stuck report there instead of filing an issue of its own. That
    // issue is the board's: the sweep must never close it, or the board stops.
    await seedRepository(configText());
    seedAppIssue();
    await filing().putBoard({ issue: BOARD, revision: 1, approved: BOARD_SHA });
    await seedBoard(boardText("bump"));
    await seedProgress(BUILDING, running(BUILDING));

    const first = swept(await sweep(TICK));
    expect(first.stuck).toEqual({ filed: [BOARD], closed: [] });
    // The report is a comment on the direction issue: the factory created no issue.
    expect(created()).toBe(0);
    const direction = fakeGitHub().issue(BOARD)!;
    expect(direction.state).toBe("open");
    expect(direction.comments).toHaveLength(1);
    // The object's record still holds the run, so the sweep can judge it once it has ended.
    expect(await filing().getRecord("stuck")).toEqual([
      { issue: BOARD, task: BUILDING, run: runOf(BUILDING) },
    ]);

    // The run ends: the sweep closes nothing, and the board's direction issue stays open.
    await seedProgress(
      BUILDING,
      running(BUILDING, { end: { kind: "pr-opened", pr: 5 }, endedAt: TICK + HOUR }),
    );
    const ended = swept(await sweep(TICK + 2 * HOUR));
    expect(ended.stuck).toEqual({ filed: [], closed: [] });
    expect(fakeGitHub().issue(BOARD)!.state).toBe("open");
    expect(await filing().getRecord("stuck")).toEqual([]);
  });

  it("gives a bump board's run its three hours, so a healthy weekly upgrade is not stuck", async () => {
    await seedRepository(configText());
    await filing().putBoard({ issue: BOARD, revision: 1, approved: BOARD_SHA });
    await seedBoard(boardText("bump"));
    // Two and a half hours into the implement turn: past a build's limit, inside a bump's.
    await seedProgress(BUILDING, running(BUILDING, { stageAt: TICK - 2 * HOUR - 30 * MINUTE }));

    const inside = swept(await sweep(TICK));
    expect(inside.stuck).toEqual({ filed: [], closed: [] });
    expect(created()).toBe(0);

    // The same run an hour later is past the bump's three hours, and is reported.
    const past = swept(await sweep(TICK + HOUR));
    expect(past.stuck.filed).toHaveLength(1);
    expect(created()).toBe(1);
  });

  it("files a stuck run of another repository in the factory's own, whatever the switch says", async () => {
    // The swept repository is the fake's own, so its config is the only one served, and it leaves
    // `agents.self_filing` off. The factory's own repository is installed beside it: the sweep
    // lists only the swept one.
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc" });
    github.seedInstalledRepository(REPO);
    github.seedIssue({ number: BOARD, title: "A direction" });
    await pushHead(offConfigText());

    // The board, the runs' progress and the sweep's own record are the swept repository's.
    await sweptFiling().putBoard({ issue: BOARD, revision: 1, approved: BOARD_SHA });
    await seedBoard();
    await seedProgress(BUILDING, running(BUILDING), SWEPT);
    await seedProgress(FIXING, running(FIXING), SWEPT);

    const first = swept(await sweep(TICK));
    expect(first.repo).toBe(SWEPT);
    expect(first.stuck.filed).toHaveLength(2);
    // Each issue opened in the factory's own repository, and no write went to the swept one.
    expect(createdIn(REPO)).toBe(2);
    expect(createdIn(SWEPT)).toBe(0);
    expect(writesTo(SWEPT)).toEqual([]);
    const issues: number[] = [];
    for (const task of [BUILDING, FIXING]) {
      const record = await sweptFiling().keyed(keyOf(task, SWEPT));
      expect(record).toMatchObject({ repo: REPO });
      issues.push(record!.issue);
      expect(fakeGitHub().issue(record!.issue)!.state).toBe("open");
    }
    expect(first.stuck.filed).toEqual(issues);

    // Every run the two issues list has ended: the next sweep closes both, in the factory's own
    // repository, and writes nothing to the repository the runs are in.
    await seedProgress(
      BUILDING,
      running(BUILDING, {
        end: { kind: "failed", retry: true, why: { kind: "unknown" } },
        endedAt: TICK + HOUR,
      }),
      SWEPT,
    );
    await seedProgress(
      FIXING,
      running(FIXING, { end: { kind: "pr-opened", pr: 5 }, endedAt: TICK + HOUR }),
      SWEPT,
    );
    const ended = swept(await sweep(TICK + 2 * HOUR));
    expect(ended.stuck).toEqual({ filed: [], closed: issues });
    for (const issue of issues) {
      expect(fakeGitHub().issue(issue)!.state).toBe("closed");
    }
    expect(await sweptFiling().getRecord("stuck")).toEqual([]);
    expect(writesTo(SWEPT)).toEqual([]);
  });
});
