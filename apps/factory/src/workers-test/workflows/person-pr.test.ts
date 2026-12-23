/**
 * A person's merged pull request and the task its body names: in workerd, an advance reads the
 * pull request live and closes the task out with no tick, recording it as the task's own, and it
 * closes nothing when the merger cannot push, the body names no task of the board, the base is not
 * the default branch, or a dependency is not merged.
 *
 * Everything is seeded here, as in the closing test: the board branch's commits are the App's own
 * (`writeRevision()`, `writeStatus()` on `factory/plan-7`), and the pull requests, the issue and
 * who can push are the fake GitHub's. The advance is the `person-pr` trigger the relay routes a
 * merged pull request to, which the plan agent's queue starts as production starts it.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { reviewAgent } from "../../agents.ts";
import { buildBranch } from "../../branches.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { APPROVAL_FILE, BOARD_FILE, validatePlan } from "../../plan/board.ts";
import { planBranch, readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { BOARD_BUDGET_MS } from "../../plan/schedule.ts";
import { closingMarker, statusMarker } from "../../plan/report.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "../../plan/status.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { REVIEW_QUEUED } from "../../status/events.ts";
import { statusCommentMarker } from "../../status/owner.ts";
import { NO_POLICY } from "../../policy.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, startRun, teardownFakes, type RunHandle } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const ISSUE = 7;
/** The person's pull request, its head, and the open one a factory task has. */
const PERSON_PR = 11;
const PERSON_HEAD = "3".repeat(40);
const OPEN_PR = 4;
const OPEN_HEAD = "2".repeat(40);
const MAINTAINER = "maintainer";
/** Someone who can read the repository, but not push to it. */
const READER = "reader";
const AT = "2026-01-01T00:00:00Z";
const FIRST = "11111111-1111-4111-8111-111111111111";
const UNKNOWN_MERGER = "22222222-2222-4222-8222-222222222222";
const NO_LINE = "33333333-3333-4333-8333-333333333333";
const OTHER_BASE = "44444444-4444-4444-8444-444444444444";
const DEPENDENCY = "55555555-5555-4555-8555-555555555555";

/** A task of the seeded plan: its area, and the tasks it waits for. */
interface SeedTask {
  files: readonly string[];
  depends_on?: readonly string[];
}

/** A plan `checkPlan()` accepts, with each task's `files`, dependencies and no questions. */
function planText(tasks: readonly SeedTask[]): string {
  const checked = validatePlan(
    {
      summary: "Add a workflow to the repository.",
      tasks: tasks.map((task, index) => ({
        id: `t0${index + 1}`,
        title: index === 0 ? "Add the workflow" : "Wire the workflow",
        depends_on: [...(task.depends_on ?? [])],
        files: [...task.files],
        brief: "Add the workflow.",
        done: ["the workflow runs"],
        size: "S",
      })),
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

/** A task's `status.json` entry. */
function taskStatus(id: string, patch: Partial<TaskStatus> = {}): TaskStatus {
  return {
    id,
    state: "in-review",
    attempt: 1,
    failures: 0,
    fix_rounds: 0,
    conflict_rounds: 0,
    fix_rounds_given_back: 0,
    conflict_rounds_given_back: 0,
    fix_cause: null,
    pr: OPEN_PR,
    head: OPEN_HEAD,
    reason: null,
    ...patch,
  };
}

/**
 * Seeds the issue's approved board on `factory/plan-7`, in the App's own commits as the planner
 * and the approval leave it: `board.json`, then `approval.json` on top, then the status the
 * scheduler wrote.
 */
async function seedApprovedBoard(
  tasks: readonly SeedTask[],
  taskStatuses: () => TaskStatus[],
): Promise<{ approvedSha: string; tip: string }> {
  return await runInDurableObject(planAgent(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github, botLogin } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
    const board = planText(tasks);
    const approvedSha = await writeRevision(github, ref, {
      repositoryId,
      issue: ISSUE,
      from: null,
      parent: null,
      files: { [BOARD_FILE]: board },
      message: `Plan #${ISSUE}`,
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
    const status: BuildStatus = {
      version: 1,
      board_sha: approvedSha,
      state: "building",
      stopped: null,
      sandbox_ms: 0,
      budget_ms: BOARD_BUDGET_MS,
      // The approval this status was written under is the one already handled.
      handled_resume: 1,
      tasks: taskStatuses(),
    };
    await writeStatus(github, ref, {
      repositoryId,
      issue: ISSUE,
      read,
      parent: read.tip,
      policy: NO_POLICY,
      status,
      message: `Advance the build of #${ISSUE}`,
    });
    const tip = fakeGitHub().branchTip(planBranch(ISSUE));
    if (tip === null) throw new Error("The board branch has no tip");
    return { approvedSha, tip };
  });
}

/** The repository, its default branch, the issue the board is on, and who can push. */
async function seedRepository(): Promise<void> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission(MAINTAINER, "admin");
  github.seedPermission(READER, "read");
  const head = await github.seedCommit({
    message: "Seed the repository",
    files: { "AGENTS.md": "# Agents\n" },
  });
  github.seedBranch("main", head);
  github.seedBranch("release", head);
  github.seedIssue({
    number: ISSUE,
    title: "Add a workflow",
    body: "Plan this.",
    user: MAINTAINER,
  });
}

/** A build pull request from `factory/build-7-<task>`, opened by the App, at `headSha`. */
function seedBuildPull(number: number, task: string, headSha: string): void {
  fakeGitHub().seedPullRequest({
    number,
    title: `Build ${task}`,
    body: `Builds task \`${task}\` of the plan for #${ISSUE}.`,
    head: buildBranch(ISSUE, task),
    headSha,
  });
}

/** A person's own pull request, merged at `AT`, whose body is `body`. */
function seedPersonPull(options: { body: string; mergedBy?: string; base?: string }): void {
  fakeGitHub().seedPullRequest({
    number: PERSON_PR,
    title: "Add the workflow",
    body: options.body,
    head: "person/add-the-workflow",
    headSha: PERSON_HEAD,
    base: options.base ?? "main",
    state: "closed",
    merged: true,
    mergedAt: AT,
    ...(options.mergedBy === undefined ? {} : { mergedBy: options.mergedBy }),
  });
}

/** The line a person's pull request body names its task in. */
const LINE = `Builds #${ISSUE} t01`;

/** A `person-pr` advance trigger, as the relay routes a merged pull request. */
function personTrigger(deliveryId: string): PlanTrigger {
  return {
    issue: ISSUE,
    kind: "advance",
    reason: "person-pr",
    pr: PERSON_PR,
    deliveryId,
  };
}

/** The bodies of the comments the factory (`oxc-factory[bot]`) posted on `number`. */
function factoryComments(number: number): string[] {
  return (fakeGitHub().issue(number)?.comments ?? [])
    .filter((comment) => comment.user.type === "Bot")
    .map((comment) => comment.body);
}

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

/** The status the board branch holds after the advance. */
function boardStatus(): BuildStatus {
  return JSON.parse(fakeGitHub().fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}") as BuildStatus;
}

describe("a person's merged pull request", () => {
  /** The runs each test opened, released after it. */
  const opened: RunHandle[] = [];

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
  });

  /** `startRun()`, kept for the test's end. */
  async function openRun(trigger: PlanTrigger): Promise<RunHandle> {
    const run = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(trigger),
      params: trigger,
    });
    opened.push(run);
    return run;
  }

  /**
   * A board with one person's task, `t01`, waiting for them. Its area mixes `.github/` with
   * another path, so the factory never pushes it and a person builds it (a `.github/` area alone
   * is a draft).
   */
  async function seedPersonBoard(): Promise<void> {
    await seedRepository();
    await seedApprovedBoard([{ files: [".github/workflows/", "apps/website/src/"] }], () => [
      taskStatus("t01", { state: "person-builds", attempt: 0, pr: null, head: null }),
    ]);
  }

  it("writes no status comment on a person's pull request", async () => {
    await seedRepository();
    // A person's pull request, open, which a task's status names: the factory opened none.
    fakeGitHub().seedPullRequest({
      number: PERSON_PR,
      title: "Add the workflow",
      head: "person/add-the-workflow",
      headSha: PERSON_HEAD,
      user: MAINTAINER,
    });
    await seedApprovedBoard([{ files: ["apps/website/src/"] }], () => [
      taskStatus("t01", { state: "in-review", pr: PERSON_PR, head: PERSON_HEAD }),
    ]);
    // Its review agent holds a wait, as a review of it would: only the App-own check stops the
    // write, since a person's pull request gets no status comment (Q9 a).
    await (
      await reviewAgent(env, REPO, PERSON_PR)
    ).recordStatusEvent({
      runId: `review-${PERSON_PR}-1`,
      agent: "review",
      kind: "phase",
      phase: REVIEW_QUEUED,
      at: AT,
    });

    const run = await openRun(personTrigger("person-status-1"));
    expect(await run.step("advance")).toMatchObject({ kind: "ok" });
    await run.waitForStatus("complete");

    const marker = statusCommentMarker({ kind: "pull-request", repo: REPO, number: PERSON_PR });
    expect(
      (fakeGitHub().issue(PERSON_PR)?.comments ?? []).filter((comment) =>
        comment.body.includes(marker),
      ),
    ).toEqual([]);
  }, 120_000);

  it("closes the task out with no tick, and records the pull request", async () => {
    const github = fakeGitHub();
    await seedPersonBoard();
    seedPersonPull({ body: LINE, mergedBy: MAINTAINER });

    const run = await openRun(personTrigger(FIRST));
    const advanced = (await run.step("advance")) as { kind: string; status: BuildStatus };
    expect(advanced).toMatchObject({
      kind: "ok",
      status: {
        state: "done",
        tasks: [{ id: "t01", state: "merged", pr: PERSON_PR, head: PERSON_HEAD }],
      },
    });
    await run.waitForStatus("complete");

    // The status records the person's pull request and its head, which `parseStatus()` accepts.
    expect(boardStatus().tasks[0]).toMatchObject({
      state: "merged",
      pr: PERSON_PR,
      head: PERSON_HEAD,
    });
    // The status comment links the pull request in the task's state cell, and the closing
    // comment lists it; the issue closed.
    const pullLink = `[#${PERSON_PR}](https://github.com/${REPO}/pull/${PERSON_PR})`;
    const comments = factoryComments(ISSUE);
    const statusComment = comments.find((body) => body.includes(statusMarker(ISSUE)));
    expect(statusComment).toContain(`| merged ${pullLink} |`);
    const closing = comments.find((body) => body.includes(closingMarker(ISSUE)));
    expect(closing).toContain(pullLink);
    expect(closing).toContain("so the factory closed this issue as completed");
    expect(github.issue(ISSUE)!.state).toBe("closed");
  }, 90_000);

  it("closes nothing out when the merger cannot push", async () => {
    await seedPersonBoard();
    seedPersonPull({ body: LINE, mergedBy: READER });

    const run = await openRun(personTrigger(UNKNOWN_MERGER));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { state: "building", tasks: [{ id: "t01", state: "person-builds" }] },
    });
    await run.waitForStatus("complete");

    expect(boardStatus().tasks[0]).toMatchObject({ state: "person-builds", pr: null, head: null });
    expect(fakeGitHub().issue(ISSUE)!.state).toBe("open");
  }, 90_000);

  it("closes nothing out when the body names no task of the board", async () => {
    await seedPersonBoard();
    seedPersonPull({ body: "Fixes the page.", mergedBy: MAINTAINER });

    const run = await openRun(personTrigger(NO_LINE));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { state: "building", tasks: [{ id: "t01", state: "person-builds" }] },
    });
    await run.waitForStatus("complete");

    expect(boardStatus().tasks[0]).toMatchObject({ state: "person-builds", pr: null, head: null });
    expect(fakeGitHub().issue(ISSUE)!.state).toBe("open");
  }, 90_000);

  it("closes nothing out when the base is not the default branch", async () => {
    await seedPersonBoard();
    seedPersonPull({ body: LINE, mergedBy: MAINTAINER, base: "release" });

    const run = await openRun(personTrigger(OTHER_BASE));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { state: "building", tasks: [{ id: "t01", state: "person-builds" }] },
    });
    await run.waitForStatus("complete");

    expect(boardStatus().tasks[0]).toMatchObject({ state: "person-builds", pr: null, head: null });
    expect(fakeGitHub().issue(ISSUE)!.state).toBe("open");
  }, 90_000);

  it("closes nothing out while a dependency is not merged", async () => {
    await seedRepository();
    await seedApprovedBoard(
      [
        { files: ["apps/website/src/page.ts"] },
        { files: [".github/workflows/", "apps/website/src/route.ts"], depends_on: ["t01"] },
      ],
      () => [
        taskStatus("t01"),
        taskStatus("t02", { state: "person-builds", attempt: 0, pr: null, head: null }),
      ],
    );
    seedBuildPull(OPEN_PR, "t01", OPEN_HEAD);
    // The body names t02, the person's task, which waits for t01.
    seedPersonPull({ body: `Builds #${ISSUE} t02`, mergedBy: MAINTAINER });

    const run = await openRun(personTrigger(DEPENDENCY));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { state: "building", tasks: [{ id: "t01" }, { id: "t02", state: "person-builds" }] },
    });
    await run.waitForStatus("complete");

    expect(boardStatus().tasks[1]).toMatchObject({ state: "person-builds", pr: null, head: null });
    expect(fakeGitHub().issue(ISSUE)!.state).toBe("open");
  }, 90_000);
});
