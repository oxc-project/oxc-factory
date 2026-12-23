/**
 * A fix round that failed with a retry, in workerd: the round's own run stops its sandbox mid-turn
 * and records `failed` with `retry: true` in the task's build agent (`BuildAgent.recordResult()`),
 * and the scheduler's next advance reads that record through `Builder.outcome()`, observes the
 * pull request again, and starts the next round on the same head (`nextActions()`,
 * `plan/schedule.ts`). A round that fails in a way a retry cannot change, or with no rounds left,
 * hands the task to a person instead.
 *
 * Everything is seeded as `fix-command.test.ts` seeds it: the board branch's commits are the App's
 * own (`writeRevision()`, `writeStatus()` on `factory/plan-7`), and the pull request, its head and
 * the review's recorded verdict are the fakes'. The round's own steps run against the fakes,
 * except the ones this runtime cannot run beside another run's first step: its `load-task` (the
 * approved board the test seeded), its progress writes and its hand-back, and the advance's two
 * GitHub writes after the dispatch. This runtime refuses I/O an object created in another
 * request's context (`docs/workers-tests.md`).
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { buildBranch } from "../../branches.ts";
import { buildRunId, type BuildTrigger } from "../../build/trigger.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { APPROVAL_FILE, BOARD_FILE, validatePlan, type BoardTask } from "../../plan/board.ts";
import { planBranch, readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { BOARD_BUDGET_MS, MAX_FIX_ROUNDS, type Action } from "../../plan/schedule.ts";
import { problemMarker, renderPlanInvalid, renderRefused, runMarker } from "../../plan/report.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "../../plan/status.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { NO_POLICY } from "../../policy.ts";
import type { ReviewAgent } from "../../review/agent.ts";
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
const ISSUE = 7;
/** The task's build pull request, and the head both rounds run on. */
const PR = 3;
const HEAD = "1".repeat(40);
const MAINTAINER = "maintainer";
const AT = "2026-01-01T00:00:00Z";
/** What the review asked the fix rounds to address (`FixFindings`). */
const FINDINGS = {
  summary: "Rename the page's heading.",
  findings: [
    {
      path: "apps/website/src/page.ts",
      line: 1,
      severity: "minor",
      body: "Rename the heading to Page.",
    },
  ],
};

/** The board's one task: a small one the factory builds, so it has fix rounds at all. */
const TASK: BoardTask = {
  id: "t01",
  title: "Add the page",
  depends_on: [],
  files: ["apps/website/src/"],
  brief: "Add the page.",
  done: ["the page is served"],
  size: "S",
  build: "factory",
  merge: "person",
};

/** A valid report, as the implementer's report tool takes it. */
const REPORT = { implemented: true, reason: "", summary: "Adds the page.", tests: [] };

/** The task as a planner reports it, before `validatePlan()` sets who builds and merges it. */
const PLANNED_TASK = {
  id: TASK.id,
  title: TASK.title,
  depends_on: TASK.depends_on,
  files: TASK.files,
  brief: TASK.brief,
  done: TASK.done,
  size: TASK.size,
};

/** `board.json`: built through `validatePlan()` with no repository policy, as a planner's is. */
function boardText(): string {
  const checked = validatePlan(
    {
      summary: "Add a page to the website.",
      tasks: [PLANNED_TASK],
      questions: [],
      out_of_scope: [],
    },
    NO_POLICY,
  );
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  return JSON.stringify({
    version: 1,
    repo: REPO,
    issue: ISSUE,
    direction: { title: "A direction", sha256: "b".repeat(64), updated_at: AT },
    base_sha: "c".repeat(40),
    plan_run: `plan-${ISSUE}-1`,
    planned_at: AT,
    ...checked.plan,
    answers: [],
    replan: false,
    answers_read_through: 0,
  });
}

/** `approval.json` for the board revision `approvedSha`. */
function approvalText(approvedSha: string): string {
  return JSON.stringify({ approved_sha: approvedSha, by: MAINTAINER, event_id: 1, at: AT });
}

/**
 * `status.json` for the approved revision `approvedSha`: its one task is `fixing` round 1 of
 * attempt 1 (a review's round), on the build pull request at `HEAD`, with one round of
 * `MAX_FIX_ROUNDS` left. `overrides` bends the task, for a board whose rounds are used up.
 */
function statusText(approvedSha: string, overrides: Partial<TaskStatus> = {}): BuildStatus {
  return {
    version: 1,
    board_sha: approvedSha,
    state: "building",
    stopped: null,
    sandbox_ms: 0,
    budget_ms: BOARD_BUDGET_MS,
    handled_resume: 1,
    tasks: [
      {
        id: TASK.id,
        state: "fixing",
        attempt: 1,
        failures: 0,
        fix_rounds: 1,
        conflict_rounds: 0,
        fix_rounds_given_back: 0,
        conflict_rounds_given_back: 0,
        fix_cause: "review",
        pr: PR,
        head: HEAD,
        reason: null,
        ...overrides,
      },
    ],
  };
}

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

/** The pull request's review agent: a real Durable Object, whose `env` is the Worker's. */
function reviewAgent(): DurableObjectStub<ReviewAgent> {
  const namespace = env.REVIEW_AGENT as DurableObjectNamespace<ReviewAgent>;
  return namespace.getByName(`${REPO}#${PR}`);
}

/**
 * Seeds the issue's approved board on `factory/plan-7`, in the App's own commits as the planner
 * and the approval leave it: `board.json`, then `approval.json` on top, then the status the
 * scheduler wrote. Returns the approved revision the scheduler and the build's runs name.
 *
 * `revision` names the board's first commit, so each test's approved revision, and with it every
 * build run id (`buildRunId()`), is its own. The agents' Durable Object storage carries over from
 * one test to the next in this file, so the build agent still tracks the runs an earlier test
 * started; and a commit's time is the second it was made, so without a name of its own two tests
 * within one second would seed the same revision and start a run id already tracked.
 */
async function seedApprovedBoard(
  revision: string,
  status: (approvedSha: string) => BuildStatus,
): Promise<{ approvedSha: string }> {
  return await runInDurableObject(planAgent(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github, botLogin } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
    const board = boardText();
    const approvedSha = await writeRevision(github, ref, {
      repositoryId,
      issue: ISSUE,
      from: null,
      parent: null,
      files: { [BOARD_FILE]: board },
      message: `Plan #${ISSUE} (${revision})`,
    });
    await writeRevision(github, ref, {
      repositoryId,
      issue: ISSUE,
      from: approvedSha,
      parent: approvedSha,
      files: { [BOARD_FILE]: board, [APPROVAL_FILE]: approvalText(approvedSha) },
      message: `Approve #${ISSUE}`,
    });
    const read = await readApprovedBoard(github, ref, ISSUE, [botLogin]);
    if (read.kind !== "approved") {
      throw new Error(`The seeded board is not an approved one: ${JSON.stringify(read)}`);
    }
    await writeStatus(github, ref, {
      repositoryId,
      issue: ISSUE,
      read,
      parent: read.tip,
      policy: NO_POLICY,
      status: status(approvedSha),
      message: `Advance the build of #${ISSUE}`,
    });
    return { approvedSha };
  });
}

/**
 * The repository, its default branch, the issue the board is on, and who can push: the
 * maintainer. The default branch holds no `.agents/policy.json`, so the factory's policy is its
 * own. Returns the default branch's head.
 */
async function seedRepository(): Promise<string> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission(MAINTAINER, "admin");
  const head = await github.seedCommit({
    message: "Seed the repository",
    files: {
      "AGENTS.md": "# Agents\n",
      ".agents/skills/build/SKILL.md": "---\nname: build\ndescription: build\n---\nBuild.\n",
      "apps/website/src/page.ts": "export {};\n",
    },
  });
  github.seedBranch("main", head);
  github.seedIssue({ number: ISSUE, title: "Add a page", body: "Plan this.", user: MAINTAINER });
  return head;
}

/** The build pull request from `factory/build-7-t01`, opened by the App, at `HEAD`. */
function seedBuildPull(): void {
  fakeGitHub().seedPullRequest({
    number: PR,
    title: `Build ${TASK.id}`,
    head: buildBranch(ISSUE, TASK.id),
    headSha: HEAD,
    files: [
      {
        filename: "apps/website/src/page.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
      },
    ],
  });
}

/**
 * The verdict a review of `HEAD` recorded, as `Builder.review()` and the round's `load-task` read
 * it: changes requested, with the findings a fix round is shown.
 */
async function seedVerdict(): Promise<void> {
  await runInDurableObject(reviewAgent(), async (agent: ReviewAgent) => {
    await agent.recordVerdict(HEAD, {
      verdict: "request-changes",
      runId: `review-${PR}-delivery-1`,
      fix: FINDINGS,
    });
  });
}

/** The trigger of fix round `round` of the task's attempt 1: a review's, on `HEAD`. */
function reviewRound(approvedSha: string, round: number): BuildTrigger {
  return {
    issue: ISSUE,
    task: TASK.id,
    kind: "fix",
    attempt: 1,
    round,
    cause: "review",
    pr: PR,
    head: HEAD,
    board: approvedSha,
  };
}

/** The trigger the scheduler's advance hands the issue's plan agent (`Builder.dispatch()`). */
function advanceTrigger(deliveryId: string): PlanTrigger {
  return { issue: ISSUE, kind: "advance", reason: "build", deliveryId };
}

/** load-task's result: the approved board the test seeded, and what the fix round fixes. */
function loaded(approvedSha: string, fix: unknown = null) {
  return {
    kind: "ok",
    task: TASK,
    summary: "Add a page to the website.",
    answers: [],
    source: null,
    approvedSha,
    fix,
  };
}

/**
 * Mocks load-task's result and the steps whose GitHub writes and `advance`s would outlive or
 * overlap this test, as the build test mocks its own: the round's progress writes and hand-back.
 */
async function mockOutside(m: RunModifier, result: unknown): Promise<void> {
  await m.mockStepResult({ name: "load-task" }, result);
  for (const name of ["progress-preparing", "progress-implementing", "progress-end", "hand-back"]) {
    await m.mockStepResult({ name }, "mocked");
  }
}

/**
 * The advance's best-effort GitHub writes after the dispatch, mocked, but not its status write:
 * what the owner writes and minimizes is what this test reads.
 */
async function mockBeforeStatus(m: RunModifier): Promise<void> {
  await m.mockStepResult({ name: "advance-labels" }, "mocked");
  await m.mockStepResult({ name: "advance-closing" }, "mocked");
  await m.mockStepResult({ name: "minimize-asks" }, "mocked");
}

/** The advance's best-effort GitHub writes after the dispatch, mocked (`fix-command.test.ts`). */
async function mockAfterDispatch(m: RunModifier): Promise<void> {
  await m.mockStepResult({ name: "advance-labels" }, "mocked");
  await m.mockStepResult({ name: "advance-closing" }, "mocked");
  await m.mockStepResult({ name: "advance-status" }, "https://example.test/status");
  // The advance hides the earlier notices once nothing is asked; a write after the dispatch too.
  await m.mockStepResult({ name: "minimize-asks" }, "mocked");
}

/** The bodies of the comments the factory (`oxc-factory[bot]`) posted on the issue. */
function factoryComments(): string[] {
  return (fakeGitHub().issue(ISSUE)?.comments ?? [])
    .filter((comment) => comment.user.type === "Bot")
    .map((comment) => comment.body);
}

describe("a fix round whose run failed with a retry", () => {
  /** The runs each test opened, released after it: none may keep its introspector into the next. */
  const opened: RunHandle[] = [];
  const introspectors: Awaited<ReturnType<typeof trackAll>>[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(() => {
    reset();
  });
  afterEach(async () => {
    for (const run of opened.splice(0)) {
      await run.terminate().catch(() => {
        // A run that never started has no instance to stop.
      });
      await run.dispose();
    }
    for (const introspector of introspectors.splice(0)) await introspector.dispose();
  });

  /** `startRun()`, kept for the test's end. */
  async function start<Params>(
    workflow: string,
    agent: { binding: string; name: string },
    id: string,
    params: Params,
    modify?: (m: RunModifier) => Promise<void>,
  ): Promise<RunHandle> {
    const run = await startRun({ workflow, agent, id, params, modify });
    opened.push(run);
    return run;
  }

  /** `trackRun()`, kept for the test's end. */
  async function open<Params>(
    workflow: string,
    id: string,
    modify?: (m: RunModifier) => Promise<void>,
  ): Promise<RunHandle> {
    const run = await trackRun<Params>(workflow, id, modify);
    opened.push(run);
    return run;
  }

  /** `trackAll()`, kept for the test's end. */
  async function openAll(workflow: string): Promise<Awaited<ReturnType<typeof trackAll>>> {
    const introspector = await trackAll(workflow);
    introspectors.push(introspector);
    return introspector;
  }

  /**
   * Runs fix round `round` of `approvedSha`'s board to its end, with its sandbox stopped under the
   * implementer's turn as a lost container stops it (`build.test.ts`): the run records `failed`
   * with `retry: true` in the task's build agent. Returns the run, once it ended.
   */
  async function failRound(head: string, approvedSha: string, round: number): Promise<RunHandle> {
    const fix = { cause: "review", pr: PR, head: HEAD, review: FINDINGS };
    fakeSandbox()
      .scriptPrepare({
        headSha: head,
        revisions: { [`refs/remotes/origin/pull/${PR}`]: HEAD, [HEAD]: HEAD },
      })
      .also([{ command: "vp run ready", answer: { stops: true } }]);
    // The implementer runs the gate, which takes the sandbox down; its next command finds the
    // sandbox gone, and it then reports the task not built, blaming the sandbox.
    fakeModel().answer(
      {
        toolCalls: [{ name: "run_command", args: { command: "vp run ready" } }],
        times: 1,
      },
      {
        toolCalls: [{ name: "run_command", args: { command: "git status" } }],
        times: 1,
      },
      {
        toolCalls: [
          {
            name: "think_final_answer",
            args: {
              ...REPORT,
              implemented: false,
              reason:
                "The sandbox was lost mid-verification: 'The sandbox stopped since prepare(); its workspace is gone. Rerun the workflow.'",
            },
          },
        ],
      },
    );
    const run = await start<BuildTrigger>(
      "BUILD_WORKFLOW",
      { binding: "BUILD_AGENT", name: `${REPO}#${ISSUE}/${TASK.id}` },
      buildRunId(reviewRound(approvedSha, round)),
      reviewRound(approvedSha, round),
      async (m) => {
        await mockOutside(m, loaded(approvedSha, fix));
      },
    );
    await run.step("prepare");
    // The factory's own record of the tool error, never the report's text.
    expect(await run.step("implement-sandbox")).toBe(true);
    expect(await run.step("record")).toMatchObject({ status: "failed", retry: true });
    await run.waitForStatus("complete");
    return run;
  }

  it("takes another round on the same head while rounds are left", async () => {
    const head = await seedRepository();
    const { approvedSha } = await seedApprovedBoard("rounds left", (sha) => statusText(sha));
    seedBuildPull();
    await seedVerdict();
    await failRound(head, approvedSha, 1);

    // The next round the advance may start, watched before it exists.
    const retry = await open<BuildTrigger>(
      "BUILD_WORKFLOW",
      buildRunId(reviewRound(approvedSha, 2)),
    );
    const advance = advanceTrigger("retry-1");
    const planRun = await start<PlanTrigger>(
      "PLAN_WORKFLOW",
      { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      planRunId(advance),
      advance,
      mockAfterDispatch,
    );

    // The advance read the round's record, observed the pull request again (the review still asks
    // for changes), and started round 2 on the head round 1 ran on: no notice, no person.
    const advanced = (await planRun.step("advance")) as {
      kind: string;
      actions: Action[];
      status: BuildStatus;
    };
    expect(advanced.kind).toBe("ok");
    expect(advanced.actions).toEqual([
      {
        kind: "fix",
        task: TASK.id,
        attempt: 1,
        round: 2,
        cause: "review",
        pr: PR,
        head: HEAD,
        board: approvedSha,
      },
    ]);
    expect(advanced.status.tasks[0]).toMatchObject({
      id: TASK.id,
      state: "fixing",
      fix_rounds: 2,
      fix_cause: "review",
      pr: PR,
      head: HEAD,
      reason: null,
    });
    await planRun.step("advance-dispatch");
    await planRun.waitForStatus("complete");

    // The round's own run is the one `buildRunId()` names, and its load-task names round 2 of the
    // same head, with the review's findings.
    expect(await retry.step("load-task")).toMatchObject({
      kind: "ok",
      fix: { cause: "review", pr: PR, head: HEAD, review: FINDINGS },
    });
    // The status the advance wrote records the round, so a repeated dispatch starts nothing new.
    const status = JSON.parse(
      fakeGitHub().fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}",
    ) as BuildStatus;
    expect(status.tasks[0]).toMatchObject({
      state: "fixing",
      fix_rounds: 2,
      fix_cause: "review",
      pr: PR,
      head: HEAD,
    });
    expect(factoryComments()).toEqual([]);
    // Its sandbox is not scripted: the round is stopped where the test read it.
    await retry.terminate();
  }, 120_000);

  it("hands the task to a person once its rounds are used up", async () => {
    const head = await seedRepository();
    const { approvedSha } = await seedApprovedBoard("rounds used up", (sha) =>
      statusText(sha, { fix_rounds: MAX_FIX_ROUNDS }),
    );
    seedBuildPull();
    await seedVerdict();
    await failRound(head, approvedSha, MAX_FIX_ROUNDS);

    // No round is left, so the failed one hands the task over instead of starting another.
    const builds = await openAll("BUILD_WORKFLOW");
    const advance = advanceTrigger("retry-2");
    const planRun = await start<PlanTrigger>(
      "PLAN_WORKFLOW",
      { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      planRunId(advance),
      advance,
      mockAfterDispatch,
    );
    const advanced = (await planRun.step("advance")) as {
      kind: string;
      actions: Action[];
      status: BuildStatus;
    };
    expect(advanced.actions).toEqual([
      {
        kind: "notify",
        notice: {
          kind: "needs-person",
          task: TASK.id,
          reason: `fix round ${MAX_FIX_ROUNDS} failed`,
        },
      },
    ]);
    expect(advanced.status.tasks[0]).toMatchObject({
      state: "needs-person",
      reason: `fix round ${MAX_FIX_ROUNDS} failed`,
    });
    await planRun.waitForStatus("complete");
    // Nothing was dispatched, and the notice was posted on the issue for a person to read.
    expect(await builds.get()).toHaveLength(0);
    expect(factoryComments()).toHaveLength(1);
  }, 120_000);

  it("gates a review's round with the repository's ready:changed, on the round's whole change", async () => {
    const head = await seedRepository();
    const { approvedSha } = await seedApprovedBoard("ready:changed", (sha) => statusText(sha));
    seedBuildPull();
    await seedVerdict();
    const fix = { cause: "review", pr: PR, head: HEAD, review: FINDINGS };
    fakeSandbox()
      .scriptPrepare({
        headSha: head,
        revisions: { [`refs/remotes/origin/pull/${PR}`]: HEAD, [HEAD]: HEAD },
      })
      .also([
        {
          command: /^git diff --cached --raw /,
          answer: {
            stdout: `:000000 100644 ${"0".repeat(40)} ${"a".repeat(40)} A\0apps/website/src/page.ts\0`,
          },
        },
        {
          command: "cat package.json",
          answer: { stdout: JSON.stringify({ scripts: { "ready:changed": "vp run check" } }) },
        },
      ]);
    fakeModel().answer({ toolCalls: [{ name: "think_final_answer", args: REPORT }] });
    const run = await start<BuildTrigger>(
      "BUILD_WORKFLOW",
      { binding: "BUILD_AGENT", name: `${REPO}#${ISSUE}/${TASK.id}` },
      buildRunId(reviewRound(approvedSha, 1)),
      reviewRound(approvedSha, 1),
      async (m) => {
        await mockOutside(m, loaded(approvedSha, fix));
      },
    );
    expect(await run.step("verify")).toEqual({ ok: true, command: "vp run ready:changed" });

    // HEAD moved to the commit the round's change is made on (the fake's prepare reads HEAD as
    // the clone's), so the change is all uncommitted; then the repository's own incremental gate
    // ran instead of the whole `ready`.
    const lines = fakeSandbox().commands.map((command) => command.line);
    const reset = lines.indexOf(`git reset --soft --quiet ${head}`);
    expect(reset).toBeGreaterThan(-1);
    expect(lines.indexOf("vp run ready:changed")).toBeGreaterThan(reset);
    expect(lines).not.toContain("vp run ready");
  }, 120_000);

  it("minimizes only the comments the factory stopped writing, never an ask", async () => {
    const head = await seedRepository();
    const { approvedSha } = await seedApprovedBoard("minimize", (sha) => statusText(sha));
    seedBuildPull();
    await seedVerdict();
    await failRound(head, approvedSha, MAX_FIX_ROUNDS);

    // The comments the factory stopped writing, and the ones it still writes: the owner's write
    // reads each body and hides only the first three.
    const bot = "oxc-factory[bot]";
    const dead = (body: string) => fakeGitHub().seedComment(ISSUE, { body, user: bot });
    const problem = dead(
      `${problemMarker(ISSUE)}\nBuilding is on hold: the branch is not a board.`,
    );
    const notes = dead(`${runMarker("plan-9-answers")}\nSome answers were not recorded:`);
    const failure = dead(
      `${runMarker("plan-8")}\nThis plan run failed at step \`plan\`: the model timed out.`,
    );
    const refusal = dead(
      renderRefused({ runId: "plan-7", what: "Planning", reason: "the labeler cannot push" }),
    );
    const invalid = dead(renderPlanInvalid("plan-6", ["t01: files: `x`"], 2));
    const fixRefusal = dead(
      `${runMarker("advance-5-fix-refused-3")}\nThe /fix request no longer stands.`,
    );
    const ask = dead(`${runMarker("plan-4")}\n> [!IMPORTANT]\n> Plan ready: approve the board.`);

    const advance = advanceTrigger("minimize-1");
    const planRun = await start<PlanTrigger>(
      "PLAN_WORKFLOW",
      { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      planRunId(advance),
      advance,
      mockBeforeStatus,
    );
    await planRun.step("advance");
    await planRun.waitForStatus("complete");

    expect(problem.minimized).toBe(true);
    expect(notes.minimized).toBe(true);
    expect(failure.minimized).toBe(true);
    expect(refusal.minimized ?? false).toBe(false);
    expect(invalid.minimized ?? false).toBe(false);
    expect(fixRefusal.minimized ?? false).toBe(false);
    expect(ask.minimized ?? false).toBe(false);
  }, 120_000);
});
