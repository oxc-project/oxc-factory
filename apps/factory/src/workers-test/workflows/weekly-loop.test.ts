/**
 * The weekly dependency upgrade's whole loop in workerd (#208): the Monday cron files the week's
 * issue (`src/filing/weekly-workflow.ts`), the plan run the trigger starts writes the one-task
 * bump board and approves it as the factory's own hand-off (`PlanWorkflow#bump()`), the
 * scheduler's advance starts the build, the build agent upgrades the dependencies within
 * bump-deps' rules and opens the pull request (`src/build/bump.ts`), the review approves it and
 * merges it under the policy's `auto_merge["bump-deps"]` (`src/review/bump.ts`), and the advance
 * the merge hands back records the task done and closes the issue.
 *
 * The second case is a bump task's review finding: the review records `request-changes`, the
 * advance starts a fix round, and the fix round's settings edit to `pnpm-workspace.yaml` fails
 * the build's own bump check before it commits anything (`bumpChangeRefusal()`, rule `manifest`).
 *
 * The build's own `request-review` hand-over is mocked, and the test hands the pull request to
 * the review agent as that step does (`handOverId("build", head)`, `#requestReview()`): the
 * review reads the pull request's entry in `status.json`, which the advance the build hands back
 * writes, so a review started in the same breath as the pull request would read it before the
 * scheduler recorded it. Everything else runs against the fakes.
 */
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { buildAgent } from "../../agents.ts";
import type { BuildAgent } from "../../build/agent.ts";
import type { TaskProgress } from "../../build/progress.ts";
import { buildBranch } from "../../branches.ts";
import { weekBody, weekTitle, weeklyRunId } from "../../filing/weekly.ts";
import type { WeeklyResult } from "../../filing/weekly-workflow.ts";
import { BUMP_HAND_OFF, bumpBoard } from "../../plan/implement.ts";
import { APPROVAL_FILE, BOARD_FILE, type Board } from "../../plan/board.ts";
import { directionHash } from "../../plan/direction.ts";
import { planBranch, readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import { BOARD_BUDGET_MS } from "../../plan/schedule.ts";
import { STATUS_FILE, type BuildStatus } from "../../plan/status.ts";
import { PLAN_LABELS } from "../../plan/webhook.ts";
import { NO_POLICY } from "../../policy.ts";
import { handOverId, reviewRunId, type Trigger as ReviewTrigger } from "../../review/webhook.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import {
  reset,
  setupFakes,
  startRun,
  teardownFakes,
  trackAll,
  trackRun,
  type RunHandle,
  type RunModifier,
} from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const WEEK = "2026-12-21";
const TASK = "t01";
const BOT = "oxc-factory[bot]";

/** The text that tells the review turn's prompt from the build's, for the fake model's `when`. */
const REVIEW_ASK = "Review it as the skill says:";
const BUILD_ASK = "Build it as the skill says";

/**
 * The two root manifests, as the repository commits them and as the upgrade moves them: the
 * workspace catalogue's entry, and the dependency pinned to an exact version, re-pinned.
 */
const PACKAGE_JSON = `${JSON.stringify(
  { name: "repo", private: true, dependencies: { zod: "4.0.0" } },
  null,
  2,
)}\n`;
const PACKAGE_JSON_BUMPED = `${JSON.stringify(
  { name: "repo", private: true, dependencies: { zod: "4.0.1" } },
  null,
  2,
)}\n`;
const WORKSPACE = "catalog:\n  zod: 4.0.0\n";
const WORKSPACE_BUMPED = "catalog:\n  zod: 4.0.1\n";
/** A settings edit, which no bump task may make: only the catalogues' versions may move. */
const WORKSPACE_SETTINGS = "catalog:\n  zod: 4.0.1\nonlyBuiltDependencies:\n  - esbuild\n";

/** The policy that lets the weekly upgrade merge: every path it changes is listed. */
const POLICY = JSON.stringify({
  auto_merge: { "bump-deps": ["package.json", "pnpm-workspace.yaml"] },
});

/** A valid report, as the implementer's report tool takes it. */
const REPORT = { implemented: true, reason: "", summary: "Moves every version.", tests: [] };

/** The week's issue number the second test seeds: the build branch and the board name it. */
const SEEDED_ISSUE = 41;
const SEEDED_PR = 42;
const SEEDED_HEAD = "a".repeat(40);

/** Seeds the repository the weekly upgrade runs in. Returns the default branch's head. */
async function seedRepository(): Promise<string> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  const head = await github.seedCommit({
    message: "Seed the repository",
    files: {
      "AGENTS.md": "# Agents\n",
      ".agents/policy.json": POLICY,
      ".agents/skills/build/SKILL.md": "---\nname: build\ndescription: build\n---\nBuild.\n",
      ".agents/skills/bump-deps/SKILL.md":
        "---\nname: bump-deps\ndescription: bump\n---\nMove every version.\n",
      ".agents/skills/review/SKILL.md": "---\nname: review\ndescription: review\n---\nReview.\n",
      "package.json": PACKAGE_JSON,
      "pnpm-workspace.yaml": WORKSPACE,
    },
  });
  github.seedBranch("main", head);
  return head;
}

/** Delivers the Monday cron to the Worker's `scheduled()` handler. */
async function cron(week = WEEK): Promise<void> {
  // The Worker's own fetcher runs `scheduled()` too, but its type names only `fetch()`.
  const worker = exports.default as unknown as {
    scheduled(options: { scheduledTime: Date; cron: string }): Promise<unknown>;
  };
  await worker.scheduled({ scheduledTime: new Date(`${week}T02:00:00Z`), cron: "0 2 * * 1" });
}

/** The scripted change the implementer's turn leaves in the sandbox, one entry per file. */
function scriptChange(files: readonly { path: string; content: string }[]): void {
  const blobs = new Map<string, string>();
  const entries: string[] = [];
  files.forEach((file, index) => {
    const oldBlob = `${index + 1}`.repeat(40);
    const newBlob = `${index + 5}`.repeat(40);
    blobs.set(newBlob, file.content);
    entries.push(`:100644 100644 ${oldBlob} ${newBlob} M\0${file.path}\0`);
  });
  fakeSandbox().also([
    { command: /^git diff --cached --raw /, answer: { stdout: entries.join("") } },
    {
      command: /^bash -c .*git cat-file blob/,
      answer: (argv) => ({ stdout: `${btoa(blobs.get(argv.at(-1) ?? "") ?? "")}\n` }),
    },
  ]);
}

/** A file on the issue's board branch, as the plan runs leave it. */
function boardFile(issue: number, path: string): string | null {
  return fakeGitHub().fileOn(planBranch(issue), path);
}

/** The issues the factory filed as the week's upgrade. */
function weekIssues(): number[] {
  const numbers: number[] = [];
  for (let number = 1; number <= 50; number++) {
    const issue = fakeGitHub().issue(number);
    if (issue?.title === weekTitle(WEEK)) numbers.push(number);
  }
  return numbers;
}

/** The board's `status.json`, as the scheduler last wrote it. */
function statusOf(issue: number): BuildStatus | null {
  const text = boardFile(issue, STATUS_FILE);
  return text === null ? null : (JSON.parse(text) as BuildStatus);
}

/** The task's progress record in its build agent. */
async function buildProgress(issue: number): Promise<TaskProgress | null> {
  const agent = await buildAgent(env, REPO, issue, TASK);
  return await runInDurableObject(agent, async (instance: BuildAgent) => instance.readProgress());
}

/** Waits for `check` to answer something other than null, or fails after `timeoutMs`. */
async function eventually<T>(
  what: string,
  check: () => Promise<T | null> | T | null,
  timeoutMs = 60_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The advance's best-effort writes after a dispatch, mocked as `fix-command.test.ts` mocks them. */
async function mockAfterDispatch(m: RunModifier): Promise<void> {
  for (const name of ["advance-labels", "advance-closing", "advance-status", "minimize-asks"]) {
    await m.mockStepResult({ name }, "mocked");
  }
}

/** The review turn's answer, which the fake model gives only to the review's prompt. */
function answerReview(args: unknown): void {
  fakeModel().answer({
    when: REVIEW_ASK,
    toolCalls: [{ name: "think_final_answer", args }],
  });
}

/** The review the second test's model posts: one blocking finding, so no merge. */
const REVIEW_FINDING = {
  verdict: "request-changes",
  summary:
    "The upgrade changes a pnpm setting, which a bump task may not, so a person must merge this one by hand.",
  findings: [
    {
      path: "pnpm-workspace.yaml",
      line: 0,
      severity: "blocking",
      body: "Only the catalogues' versions may move.",
    },
  ],
  checks: [],
};

/** The review the first test's model posts: an approval with nothing to fix. */
const REVIEW_APPROVED = {
  verdict: "approve",
  summary:
    "Every version moved within the bump rules, and the lockfile follows from them, so this merges as it stands.",
  findings: [],
  checks: ["vp run ready passed"],
};

/** The pull request's review trigger, as the build's `request-review` hands one over. */
function reviewTrigger(pr: number, head: string): ReviewTrigger {
  return { pr, kind: "build", deliveryId: handOverId("build", head) };
}

describe("the weekly dependency upgrade's loop", () => {
  /** The runs and introspectors each test opened, released after it. */
  const runs: RunHandle[] = [];
  const introspectors: Awaited<ReturnType<typeof trackAll>>[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(() => {
    reset();
  });

  afterEach(async () => {
    for (const run of runs.splice(0)) {
      await run.terminate().catch(() => {
        // A run that never started has no instance to stop.
      });
      await run.dispose();
    }
    for (const introspector of introspectors.splice(0)) await introspector.dispose();
  });

  /** `trackRun()`, kept for the test's end. */
  async function openRun<Params>(
    workflow: string,
    id: string,
    modify?: (m: RunModifier) => Promise<void>,
  ): Promise<RunHandle> {
    const run = await trackRun<Params>(workflow, id, modify);
    runs.push(run);
    return run;
  }

  /** `trackAll()`, kept for the test's end. */
  async function openAll(
    workflow: string,
    modify?: (m: RunModifier) => Promise<void>,
  ): Promise<Awaited<ReturnType<typeof trackAll>>> {
    const introspector = await trackAll(workflow, modify);
    introspectors.push(introspector);
    return introspector;
  }

  it("walks the week's upgrade from the cron to the merged pull request", async () => {
    const head = await seedRepository();
    fakeSandbox().scriptPrepare({ headSha: head });
    scriptChange([
      { path: "package.json", content: PACKAGE_JSON_BUMPED },
      { path: "pnpm-workspace.yaml", content: WORKSPACE_BUMPED },
    ]);
    fakeModel().answer({
      when: BUILD_ASK,
      toolCalls: [{ name: "think_final_answer", args: REPORT }],
    });
    fakeModel().answer({
      when: "review your own change as the repository's review agent would",
      toolCalls: [{ name: "think_final_answer", args: REPORT }],
    });
    answerReview(REVIEW_APPROVED);

    const weekly = await openRun<unknown>("WEEKLY_WORKFLOW", weeklyRunId(REPO, WEEK));
    // The bump plan run's id names the issue the cron files, so every plan run is tracked; the
    // advance's writes after a dispatch are mocked, as its own run would outlive the test.
    await openAll("PLAN_WORKFLOW", mockAfterDispatch);
    // The build's own hand-over is mocked: this test hands the pull request over itself, once
    // the scheduler recorded it (`reviewTrigger()`).
    await openAll("BUILD_WORKFLOW", async (m) => {
      await m.mockStepResult({ name: "request-review" }, "mocked");
    });

    await cron();
    await weekly.waitForStatus("complete");
    const started = await weekly.output<WeeklyResult>();
    expect(started.status).toBe("started");
    if (started.status !== "started") throw new Error("the cron filed no issue");
    const issue = started.issue;
    expect(fakeGitHub().issue(issue)?.title).toBe(weekTitle(WEEK));
    expect(fakeGitHub().issue(issue)?.body.startsWith(weekBody(WEEK))).toBe(true);
    // A re-delivered cron joins the run it started, and files no second issue.
    await cron();
    expect(weekIssues()).toEqual([issue]);

    // The plan run wrote the bump board on the issue's branch and approved it as the hand-off's
    // own: the approval names no person, and the issue carries the label the run added.
    const approval = await eventually("the bump board's approval", () => {
      const text = boardFile(issue, APPROVAL_FILE);
      return text === null ? null : (JSON.parse(text) as { by: string; approved_sha: string });
    });
    expect(approval.by).toBe(BUMP_HAND_OFF);
    const board = JSON.parse(boardFile(issue, BOARD_FILE) ?? "{}") as Board;
    expect(board.source).toBe("bump");
    expect(board.tasks.map((task) => task.id)).toEqual([TASK]);
    expect(
      fakeGitHub()
        .issue(issue)
        ?.labels.map((label) => label.name),
    ).toContain(PLAN_LABELS.approved.name);

    // The build moved both manifests within the bump rules, passed its gate and opened the pull
    // request from the task's build branch.
    const opened = await eventually("the build's pull request", async () => {
      const end = (await buildProgress(issue))?.runs.at(-1)?.end ?? null;
      return end?.kind === "pr-opened" ? end : null;
    });
    const pull = fakeGitHub().pullRequest(opened.pr);
    if (pull === undefined) throw new Error("the build opened no pull request");
    expect(pull.head.ref).toBe(buildBranch(issue, TASK));
    expect(pull.files.map((file) => file.filename).sort()).toEqual([
      "package.json",
      "pnpm-workspace.yaml",
    ]);
    expect(pull.body).toContain("Verified: `vp run ready` passed");

    // The advance the build hands back records the pull request, which the review reads.
    await eventually("the scheduler's record of the pull request", () => {
      const status = statusOf(issue);
      const task = status?.tasks.find((one) => one.id === TASK);
      return task?.pr === pull.number ? status : null;
    });

    // The review of the pulled head approves it, and merges it under auto_merge["bump-deps"].
    fakeSandbox().scriptPrepare({
      headSha: head,
      revisions: { [`refs/remotes/origin/pull/${pull.number}`]: pull.head.sha },
    });
    const trigger = reviewTrigger(pull.number, pull.head.sha);
    const review = await startRun<ReviewTrigger>({
      workflow: "REVIEW_WORKFLOW",
      agent: { binding: "REVIEW_AGENT", name: `${REPO}#${pull.number}` },
      id: reviewRunId(trigger),
      params: trigger,
      // The advance the review hands back would run beside its merge; the merge's own hand-back
      // is the one that records the merge.
      modify: async (m) => {
        await m.mockStepResult({ name: "hand-back-review" }, "mocked");
      },
    });
    runs.push(review);
    await review.waitForStatus("complete");
    expect(await review.output()).toMatchObject({
      status: "reviewed",
      verdict: "approve",
      merge: { status: "merged" },
    });
    expect(fakeGitHub().pullRequest(pull.number)?.merged).toBe(true);

    // The merge hands the board back, and the advance records the task done and closes the issue.
    const closed = await eventually("the issue to close", () => {
      const issueState = fakeGitHub().issue(issue)?.state;
      return issueState === "closed" ? issueState : null;
    });
    expect(closed).toBe("closed");
    const done = statusOf(issue);
    expect(done?.state).toBe("done");
    // A task whose pull request merged is the done one, and the board is done with every task so.
    const task = done?.tasks.find((one) => one.id === TASK);
    expect(task?.state).toBe("merged");
    expect(task?.pr).toBe(pull.number);
  }, 180_000);

  it("starts a fix round on a review finding, and fails a change outside the bump rules", async () => {
    const head = await seedRepository();
    const github = fakeGitHub();
    github.seedIssue({
      number: SEEDED_ISSUE,
      title: weekTitle(WEEK),
      body: weekBody(WEEK),
      user: BOT,
    });
    // The pull request the first build opened: its commit moves both manifests, and the board's
    // status names it in review, as the advance leaves them.
    await github.seedCommit({
      sha: SEEDED_HEAD,
      message: `Upgrade dependencies\n\nAutomated by the oxc-factory build agent (build-${SEEDED_ISSUE}-${TASK}-1) for ${TASK} of #${SEEDED_ISSUE}.`,
      parents: [head],
      // The App's own commit, as the build pushes one: the scheduler reads another author as
      // someone else's work on the task's branch.
      authorLogin: BOT,
      committerLogin: "web-flow",
      files: { "package.json": PACKAGE_JSON_BUMPED, "pnpm-workspace.yaml": WORKSPACE_BUMPED },
    });
    github.seedBranch(buildBranch(SEEDED_ISSUE, TASK), SEEDED_HEAD);
    github.seedPullRequest({
      number: SEEDED_PR,
      title: `Upgrade dependencies: week of ${WEEK}`,
      head: buildBranch(SEEDED_ISSUE, TASK),
      headSha: SEEDED_HEAD,
      base: "main",
      files: [
        { filename: "package.json", status: "modified", additions: 1, deletions: 1, changes: 2 },
        {
          filename: "pnpm-workspace.yaml",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
        },
      ],
    });
    const approvedSha = await seedApprovedBumpBoard(SEEDED_ISSUE, head, SEEDED_PR, SEEDED_HEAD);

    // The fix round's change is a settings edit, and its gate would pass: the bump check is what
    // refuses it.
    fakeSandbox().scriptPrepare({
      headSha: head,
      revisions: { [`refs/remotes/origin/pull/${SEEDED_PR}`]: SEEDED_HEAD },
    });
    scriptChange([{ path: "pnpm-workspace.yaml", content: WORKSPACE_SETTINGS }]);
    fakeModel().answer({
      when: BUILD_ASK,
      toolCalls: [{ name: "think_final_answer", args: REPORT }],
    });
    answerReview(REVIEW_FINDING);

    // The review's hand-back advance starts the fix round; its own writes after the dispatch are
    // mocked, as in the loop's test.
    await openAll("PLAN_WORKFLOW", mockAfterDispatch);
    await openAll("BUILD_WORKFLOW", async (m) => {
      await m.mockStepResult({ name: "request-review" }, "mocked");
    });
    const trigger = reviewTrigger(SEEDED_PR, SEEDED_HEAD);
    const review = await startRun<ReviewTrigger>({
      workflow: "REVIEW_WORKFLOW",
      agent: { binding: "REVIEW_AGENT", name: `${REPO}#${SEEDED_PR}` },
      id: reviewRunId(trigger),
      params: trigger,
    });
    runs.push(review);
    await review.waitForStatus("complete");
    expect(await review.output()).toMatchObject({
      status: "reviewed",
      verdict: "request-changes",
      merge: { status: "not-eligible" },
    });

    // The scheduler granted the review's round, and its status records it on the same board.
    const fixing = await eventually("the fix round's status", () => {
      const status = statusOf(SEEDED_ISSUE);
      const task = status?.tasks.find((one) => one.id === TASK);
      return task?.fix_rounds === 1 ? status : null;
    });
    expect(fixing.board_sha).toBe(approvedSha);

    // The round's settings edit fails the build's bump check before it commits anything: the
    // manifest rule, naming the one file, and no retry.
    const round = await eventually("the fix round's end", async () => {
      const progress = await buildProgress(SEEDED_ISSUE);
      const run = progress?.runs.find((one) => one.cause === "review") ?? null;
      return run?.end === null || run?.end === undefined ? null : run;
    });
    expect(round.end).toEqual({
      kind: "failed",
      retry: false,
      why: {
        kind: "bump",
        rule: "manifest",
        paths: { shown: ["pnpm-workspace.yaml"], total: 1 },
      },
    });
    // The pull request was never moved: the round committed nothing.
    expect(github.pullRequest(SEEDED_PR)?.head.sha).toBe(SEEDED_HEAD);
  }, 180_000);
});

/**
 * Seeds the issue's approved bump board on `factory/plan-<n>`, in the App's own commits as the
 * plan run leaves it, with `status.json` naming `pr` at `head` in review.
 */
async function seedApprovedBumpBoard(
  issue: number,
  baseSha: string,
  pr: number,
  head: string,
): Promise<string> {
  const board = bumpBoard({
    repo: REPO,
    issue,
    week: WEEK,
    direction: {
      title: weekTitle(WEEK),
      sha256: await directionHash(weekTitle(WEEK), weekBody(WEEK)),
      updated_at: "2026-12-21T02:00:00Z",
    },
    baseSha,
    runId: `plan-${issue}-${WEEK}`,
    plannedAt: "2026-12-21T02:00:00Z",
  });
  const text = `${JSON.stringify(board, null, 2)}\n`;
  const ref = parseRepo(REPO);
  const { github, botLogin } = await connectApp(appCredentials(env), ref);
  const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
  const approvedSha = await writeRevision(github, ref, {
    repositoryId,
    issue,
    from: null,
    parent: null,
    files: { [BOARD_FILE]: text },
    message: `Plan #${issue}`,
  });
  await writeRevision(github, ref, {
    repositoryId,
    issue,
    from: approvedSha,
    parent: approvedSha,
    files: {
      [BOARD_FILE]: text,
      [APPROVAL_FILE]: JSON.stringify({
        approved_sha: approvedSha,
        by: BUMP_HAND_OFF,
        event_id: 1,
        at: "2026-12-21T02:00:00Z",
      }),
    },
    message: `Approve #${issue}`,
  });
  const read = await readApprovedBoard(github, ref, issue, [botLogin]);
  if (read.kind !== "approved") {
    throw new Error(`The seeded bump board is not approved: ${JSON.stringify(read)}`);
  }
  const status: BuildStatus = {
    version: 1,
    board_sha: approvedSha,
    state: "building",
    stopped: null,
    sandbox_ms: 0,
    budget_ms: BOARD_BUDGET_MS,
    handled_resume: null,
    tasks: [
      {
        id: TASK,
        state: "in-review",
        attempt: 1,
        failures: 0,
        fix_rounds: 0,
        conflict_rounds: 0,
        fix_rounds_given_back: 0,
        conflict_rounds_given_back: 0,
        fix_cause: null,
        pr,
        head,
        reason: null,
      },
    ],
  };
  await writeStatus(github, ref, {
    repositoryId,
    issue,
    read,
    parent: read.tip,
    policy: NO_POLICY,
    status,
    message: `Advance the build of #${issue}`,
  });
  return approvedSha;
}
