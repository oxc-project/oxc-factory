/**
 * The sweep's commands with no answer and idle pull requests in workerd (`t12`): the live path
 * from a queue's record in the filing object, or from a pull request's own activity, through the
 * one filing helper (`src/filing/step.ts`), to the issue a writer reads.
 *
 * What is shown here is the live path: the captain queue records a maintainer's mention in the
 * real filing object, the sweep judges it by the run's Workflow status and its own limits, files
 * the one nobody answered once, and drops the record of a run that ended; and a planned task's
 * pull request in review that a person has not touched for a day is filed, while one whose task
 * waits for a person's merge is never judged. With `agents.self_filing` off, a command of another
 * repository still files its issue in the factory's own, and an idle pull request files nothing.
 * The rules themselves are unit-tested beside them (`src/sweep/idle.test.ts`,
 * `src/filing/command.test.ts`).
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
import { captainAgent, filingAgent } from "../../agents.ts";
import type { CaptainAgent } from "../../captain/agent.ts";
import type { Trigger as CaptainTrigger } from "../../captain/webhook.ts";
import { ENVIRONMENT_PATH } from "../../environment.ts";
import type { FilingAgent } from "../../filing/agent.ts";
import { COMMAND_GRACE_MS, type CommandRecord } from "../../filing/command.ts";
import { SELF_FILED_LABEL } from "../../filing/labels.ts";
import { idlePullRequestReport, reportKey, unansweredCommandReport } from "../../filing/report.ts";
import { sweepRunId } from "../../sweep/cron.ts";
import { startSweep } from "../../sweep/start.ts";
import type { SweepParams, SweepResult, SweptRepo } from "../../sweep/workflow.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes, trackRun, type RunHandle } from "../fakes/runs.ts";
import { terminateRun } from "../queues/support.ts";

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
/** The command's own limit, as a queue records it: its run's timeouts plus its queue wait. */
const LIMIT = 150 * MINUTE;
/** The pull requests the board names: one in review, one that waits for a person's merge. */
const IN_REVIEW = 12;
const READY = 13;

/** The repository's config, as the sweep reads it: self filing on. */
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

/** The repository's config with `agents.self_filing` off, as the default leaves it. */
function offConfigText(): string {
  return JSON.stringify({ setup: "vp install", agents: { self_filing: false } });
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

/** Forgets the filing records: each test starts with no map, no ledger and no command. */
async function wipeRecords(): Promise<void> {
  await runInDurableObject(filing(), async (_agent, state) => {
    await state.storage.deleteAll();
  });
}

/** Seeds the repository, its direction issue, and a first `main` commit carrying the config. */
async function seedRepository(): Promise<string> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission("maintainer", "admin");
  github.seedIssue({ number: BOARD, title: "A direction" });
  return await pushHead();
}

/** A new default-branch head carrying `config`, with no `ci` check: main reads unknown. */
async function pushHead(config = configText()): Promise<string> {
  const github = fakeGitHub();
  const head = await github.seedCommit({
    message: "Head",
    files: { [ENVIRONMENT_PATH]: config },
  });
  github.seedBranch("main", head);
  return head;
}

/** The board's branch, `factory/plan-7`, carrying `status` at its tip. */
async function seedBoard(status: unknown): Promise<void> {
  const github = fakeGitHub();
  const tip = await github.seedCommit({
    message: "The board",
    files: { "status.json": JSON.stringify(status) },
  });
  github.seedBranch(`factory/plan-${BOARD}`, tip);
}

/** How many issues the fake GitHub has been asked to create. */
function created(): number {
  return fakeGitHub().requests.filter(
    (one) => one.method === "POST" && new URL(one.url).pathname.endsWith("/issues"),
  ).length;
}

/** A recorded command, as a queue writes one, aged past its limits and the margin at the tick. */
function overdue(overrides: Partial<CommandRecord> = {}): CommandRecord {
  return {
    repo: REPO,
    issue: 7,
    comment: 7002,
    run: "captain-7-d1",
    workflow: "CAPTAIN_WORKFLOW",
    agent: "captain",
    at: TICK - LIMIT - COMMAND_GRACE_MS - MINUTE,
    limit: LIMIT,
    ...overrides,
  };
}

/** The captain agent of `issue`, as the captain's webhook reaches it. */
async function captain(issue: number): Promise<DurableObjectStub<CaptainAgent>> {
  return await captainAgent(env, REPO, issue);
}

/** A maintainer's `@oxc-captain` mention on `issue`, as the captain's webhook builds it. */
function mention(issue: number, comment: number, deliveryId: string): CaptainTrigger {
  // The run parks on the comment's read, so it never compares the hash.
  return {
    issue,
    kind: "issue",
    comment,
    bodyHash: "0".repeat(64),
    deliveryId,
    sender: "maintainer",
  };
}

/**
 * Starts a captain run the way the queue does, parked on its comment's read: the run is live for
 * as long as the test needs, so the sweep reads it as a run that has not ended.
 */
async function liveCaptainRun(
  issue: number,
  comment: number,
  deliveryId: string,
): Promise<{ reached: () => Promise<void>; release: () => void }> {
  const read = fakeGitHub().hold("GET", `/repos/${REPO}/issues/comments/${comment}`);
  const stub = await captain(issue);
  expect(await stub.enqueue(mention(issue, comment, deliveryId))).toMatchObject({
    disposition: "started",
  });
  await read.reached();
  return read;
}

/** The idle issue the sweep's report of `pr` files under. */
function idleKey(pr: number): string {
  return reportKey(idlePullRequestReport({ repo: REPO, pr }));
}

describe("the sweep's commands and idle pull requests in workerd", () => {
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
    await terminateRun("CAPTAIN_WORKFLOW", "captain-7-d1").catch(() => undefined);
    await terminateRun("CAPTAIN_WORKFLOW", "captain-8-d1").catch(() => undefined);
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

  it("files a command past its run's limits once, and drops the record of a run that ended", async () => {
    await seedRepository();
    // A maintainer's mention the captain queue took, whose run is still live, and a second one
    // whose run ended without answering.
    await liveCaptainRun(7, 7002, "d1");
    await liveCaptainRun(8, 7003, "d1");
    await terminateRun("CAPTAIN_WORKFLOW", "captain-8-d1");
    // The captain queue recorded both; the test ages them, so both are past their limits.
    await filing().recordCommand(overdue());
    await filing().recordCommand(overdue({ issue: 8, comment: 7003, run: "captain-8-d1" }));

    const first = swept(await sweep(TICK));
    // The live run's command is filed once; the ended run's is not filed at all.
    expect(first.commands.filed).toHaveLength(1);
    expect(created()).toBe(1);
    const key = reportKey(
      unansweredCommandReport({ repo: REPO, issue: 7, comment: 7002, run: "captain-7-d1" }),
    );
    const record = await filing().keyed(key);
    expect(record).toMatchObject({ repo: REPO });
    const issue = fakeGitHub().issue(record!.issue)!;
    expect(issue.state).toBe("open");
    expect(issue.title).toBe("Factory: #7 a command has no answer");
    expect(issue.labels.map((label) => label.name)).toContain(SELF_FILED_LABEL);
    expect(first.commands.filed).toEqual([record!.issue]);
    // Both records are gone: one filed, one dropped because its run ended.
    expect(await filing().commands()).toEqual([]);

    // A later sweep files nothing more: one command is one issue.
    const repeated = swept(await sweep(TICK + HOUR));
    expect(repeated.commands.filed).toEqual([]);
    expect(created()).toBe(1);
  });

  it("keeps the record of a command whose run has not started, and files it once past its limits", async () => {
    await seedRepository();
    // A review queue took this `/fix` behind the pull request's active run: the record names the
    // run that will answer it, which has no instance yet (`enqueue()` answers `queued`).
    await filing().recordCommand(
      overdue({
        issue: 9,
        comment: 7010,
        run: "review-9-d2",
        workflow: "REVIEW_WORKFLOW",
        agent: "review",
        at: TICK,
      }),
    );

    // No instance answers by its id, and its limits have not passed: the sweep keeps the record,
    // so the command is still watched.
    const waiting = swept(await sweep(TICK));
    expect(waiting.commands.filed).toEqual([]);
    expect(await filing().commands()).toMatchObject([{ run: "review-9-d2" }]);

    // Its run never starts: once the limits and the margin past them pass, the sweep files it, once.
    const filed = swept(await sweep(TICK + LIMIT + COMMAND_GRACE_MS + MINUTE));
    expect(filed.commands.filed).toHaveLength(1);
    expect(await filing().commands()).toEqual([]);
  });

  it("files a pull request a person has not touched for a day, and never one waiting for a merge", async () => {
    await seedRepository();
    await filing().putBoard({ issue: BOARD, revision: 1, approved: BOARD_SHA });
    await seedBoard({
      board_sha: BOARD_SHA,
      state: "building",
      tasks: [
        {
          id: "t01",
          state: "in-review",
          attempt: 1,
          fix_rounds: 0,
          conflict_rounds: 0,
          pr: IN_REVIEW,
        },
        { id: "t02", state: "ready", attempt: 1, fix_rounds: 0, conflict_rounds: 0, pr: READY },
      ],
    });
    // Each pull request is the App's own, and a person pushed to it a day and an hour ago: only
    // the task in review may be filed.
    for (const [pr, task] of [
      [IN_REVIEW, "t01"],
      [READY, "t02"],
    ] as const) {
      const pushed = new Date(TICK - 25 * HOUR).toISOString();
      const head = await fakeGitHub().seedCommit({
        message: "A person's push",
        author: { name: "Maintainer", email: "maintainer@example.com", date: pushed },
        authorLogin: "maintainer",
        files: { "AGENTS.md": "# Agents\n" },
      });
      fakeGitHub().seedPullRequest({
        number: pr,
        title: `Build ${task}`,
        head: `factory/build-${BOARD}-${task}`,
        headSha: head,
        commits: [head],
      });
    }

    const first = swept(await sweep(TICK));
    expect(first.idle.filed).toHaveLength(1);
    expect(created()).toBe(1);
    const record = await filing().keyed(idleKey(IN_REVIEW));
    expect(record).toMatchObject({ repo: REPO });
    expect(fakeGitHub().issue(record!.issue)!.title).toBe(
      `Factory: #${IN_REVIEW} App pull request is idle`,
    );
    expect(await filing().keyed(idleKey(READY))).toBeNull();

    // A person's comment moves the clock: a sweep an hour later finds nothing idle.
    fakeGitHub().seedComment(IN_REVIEW, {
      body: "Still on it",
      user: "maintainer",
      createdAt: new Date(TICK + 30 * MINUTE).toISOString(),
    });
    const later = swept(await sweep(TICK + HOUR));
    expect(later.idle.filed).toEqual([]);
    expect(created()).toBe(1);
  });

  it("files a command of another repository in the factory's own, and an idle pull request nowhere", async () => {
    // The swept repository is the fake's own, so its config is the only one served, and it leaves
    // `agents.self_filing` off. The factory's own repository is installed beside it: the sweep
    // lists only the swept one.
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc" });
    github.seedInstalledRepository(REPO);
    github.seedIssue({ number: BOARD, title: "A direction" });
    await pushHead(offConfigText());

    // A planned task's pull request in review, a day and an hour past a person's push: the switch
    // decides the kinds that open in the repository itself, so the sweep judges none of it.
    await sweptFiling().putBoard({ issue: BOARD, revision: 1, approved: BOARD_SHA });
    await seedBoard({
      board_sha: BOARD_SHA,
      state: "building",
      tasks: [
        {
          id: "t01",
          state: "in-review",
          attempt: 1,
          fix_rounds: 0,
          conflict_rounds: 0,
          pr: IN_REVIEW,
        },
      ],
    });
    const pushed = new Date(TICK - 25 * HOUR).toISOString();
    const head = await fakeGitHub().seedCommit({
      message: "A person's push",
      author: { name: "Maintainer", email: "maintainer@example.com", date: pushed },
      authorLogin: "maintainer",
      files: { "AGENTS.md": "# Agents\n" },
    });
    fakeGitHub().seedPullRequest({
      number: IN_REVIEW,
      title: "Build t01",
      head: `factory/build-${BOARD}-t01`,
      headSha: head,
      commits: [head],
    });
    // A command the swept repository's queue took, whose run never started: unanswered.
    await sweptFiling().recordCommand(
      overdue({
        repo: SWEPT,
        issue: 9,
        comment: 7010,
        run: "review-9-d2",
        workflow: "REVIEW_WORKFLOW",
        agent: "review",
      }),
    );

    const first = swept(await sweep(TICK));
    expect(first.repo).toBe(SWEPT);
    expect(first.idle).toEqual({ filed: [] });

    // The command's issue opened in the factory's own repository, and names the repository it is
    // about in code; no write went to the swept one.
    expect(first.commands.filed).toHaveLength(1);
    const key = reportKey(
      unansweredCommandReport({
        repo: SWEPT,
        issue: 9,
        comment: 7010,
        run: "review-9-d2",
        agent: "review",
      }),
    );
    const record = await sweptFiling().keyed(key);
    expect(record).toMatchObject({ repo: REPO });
    expect(first.commands.filed).toEqual([record!.issue]);
    const issue = fakeGitHub().issue(record!.issue)!;
    expect(issue.state).toBe("open");
    expect(issue.title).toBe("Factory: `oxc-project/oxc#9` a command has no answer");
    expect(createdIn(REPO)).toBe(1);
    expect(createdIn(SWEPT)).toBe(0);
    expect(writesTo(SWEPT)).toEqual([]);
    expect(await sweptFiling().commands()).toEqual([]);
  });
});
