/**
 * The amend run in workerd (#264 t05): a writer's `/plan` comment on an approved board, handled by
 * the plan Workflow's drain (`#drainAmends()` in `src/plan/workflow.ts`) over the fake GitHub, with
 * the real Workflows step machinery and the real plan agent's queue.
 *
 * Every test seeds an approved board with a status, as the approval and the scheduler leave it,
 * whose tasks the scheduler starts nothing for: `t01` is a person's task, the factory's waiting
 * tasks depend on it, and `t05` is in review on an open pull request. So the reconcile's advance
 * that ends every run changes no state, and what a test reads is what the amend did.
 *
 * A `/plan drop` removes its task with no planner and no sandbox, keeps every other task's status
 * and the approval, and shows the amend in the status comment. A task an amend added or edited
 * waits in `needs-confirm`, and a writer's `/plan confirm tNN` moves it to the state a fresh task
 * has, so the reconcile's advance starts the factory's task and leaves a person's to them. Every
 * `/plan` comment above the board's mark is handled once, in id order, by the amend run or by the
 * reconcile step that ends any other run, so a delivery the queue dropped loses nothing. Refusals
 * post one fixed note; a bot or someone who cannot push gets none.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { buildBranch } from "../../branches.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import { NO_POLICY } from "../../policy.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { planCommandSha256 } from "../../plan/amend-command.ts";
import { APPROVAL_FILE, BOARD_FILE, validatePlan } from "../../plan/board.ts";
import { planBranch, readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { directionHash } from "../../plan/direction.ts";
import { amendMarker } from "../../plan/report.ts";
import { BOARD_BUDGET_MS } from "../../plan/schedule.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "../../plan/status.ts";
import { planRunId, statusMarker, type PlanTrigger } from "../../plan/webhook.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub, type FakeComment } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import {
  reset,
  setupFakes,
  startRun,
  teardownFakes,
  trackRun,
  type RunHandle,
  type RunModifier,
} from "../fakes/runs.ts";
import { terminateRun, waitForRunStatus } from "../queues/support.ts";

const REPO = "oxc-project/oxc-factory";
const ISSUE = 7;
const TITLE = "A direction";
const BODY = "Plan this.";
/** When `plan: approved` was added: every comment a test writes comes after it. */
const APPROVED_AT = "2026-01-01T00:00:00Z";
/** `t05`'s pull request, in review. */
const PR = 40;

/**
 * The approved plan: `t01` is a person's (its area is under `.agents/`), `t02` and `t03` wait on
 * it, `t04` waits on `t03`, and `t05` stands alone, in review.
 */
const PLAN = {
  summary: "Add the pages.",
  tasks: [
    task("t01", "Write the notes", [".agents/notes/"], []),
    task("t02", "Add page b", ["apps/website/src/b/"], ["t01"]),
    task("t03", "Add page c", ["apps/website/src/c/"], ["t01"]),
    task("t04", "Add page d", ["apps/website/src/d/"], ["t03"]),
    task("t05", "Add page e", ["apps/website/src/e/"], []),
  ],
  questions: [],
  out_of_scope: [],
};

function task(id: string, title: string, files: string[], depends: string[]) {
  return {
    id,
    title,
    depends_on: depends,
    files,
    brief: `${title}.`,
    done: [`${title.toLowerCase()} is done`],
    size: "S" as const,
  };
}

/** A task's `status.json` entry, before a test bends it. */
function taskStatus(id: string, patch: Partial<TaskStatus> = {}): TaskStatus {
  return {
    id,
    state: "waiting",
    attempt: 0,
    failures: 0,
    fix_rounds: 0,
    conflict_rounds: 0,
    // As `parseStatus()` reads every entry, so the seeded status is the one the run keeps.
    fix_rounds_given_back: 0,
    conflict_rounds_given_back: 0,
    fix_cause: null,
    pr: null,
    head: null,
    reason: null,
    ...patch,
  };
}

/** The plan agent of the issue, as the webhook's queue reaches it. */
async function planAgent(): Promise<DurableObjectStub<PlanAgent>> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return await getAgentByName(namespace, `${REPO}#${ISSUE}`);
}

/** The amend trigger the route builds for `comment`: its id and its body's hash, never the body. */
function amendTrigger(deliveryId: string, comment: FakeComment): PlanTrigger {
  return {
    issue: ISSUE,
    kind: "amend",
    deliveryId,
    sender: comment.user.login,
    comment: comment.id,
    sha256: planCommandSha256(comment.body),
  };
}

/** The board branch's file `name` at its tip, parsed. */
function onBranch<T>(name: string): T {
  return JSON.parse(fakeGitHub().fileOn(planBranch(ISSUE), name) ?? "null") as T;
}

/** The factory's notes on the issue: the comments that answer a `/plan` comment. */
function notes(): FakeComment[] {
  return (fakeGitHub().issue(ISSUE)?.comments ?? []).filter((comment) =>
    comment.body.includes("oxc-factory:plan amend"),
  );
}

/** The factory's note on `comment`, if it posted one. */
function noteOn(comment: FakeComment): FakeComment | undefined {
  return notes().find((note) => note.body.includes(amendMarker(ISSUE, comment.id)));
}

type Seeded = { approvedSha: string; tip: string; status: BuildStatus };

/**
 * Seeds the approved board on `factory/plan-7` in the App's own commits: `board.json`, then
 * `approval.json`, then a status (unless `approve` is false, which leaves the board unapproved),
 * with `patch` bending the status.
 */
async function seedBoard(
  options: { approve?: boolean; patch?: (status: BuildStatus) => void } = {},
): Promise<Seeded> {
  const checked = validatePlan(PLAN, NO_POLICY);
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  const board = JSON.stringify({
    version: 1,
    repo: REPO,
    issue: ISSUE,
    direction: { title: TITLE, sha256: await directionHash(TITLE, BODY), updated_at: APPROVED_AT },
    base_sha: "c".repeat(40),
    plan_run: `plan-${ISSUE}-1`,
    planned_at: APPROVED_AT,
    ...checked.plan,
    answers: [],
    replan: false,
    answers_read_through: 0,
  });
  const head = fakeGitHub().branchTip("main")!;
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return await runInDurableObject(namespace.getByName(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github, botLogin } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
    const approvedSha = await writeRevision(github, ref, {
      repositoryId,
      issue: ISSUE,
      from: null,
      parent: null,
      files: { [BOARD_FILE]: board },
      message: `Plan #${ISSUE}`,
    });
    const status: BuildStatus = {
      version: 1,
      board_sha: approvedSha,
      state: "building",
      stopped: null,
      sandbox_ms: 0,
      budget_ms: BOARD_BUDGET_MS,
      handled_resume: 1,
      tasks: [
        taskStatus("t01", { state: "person-builds" }),
        taskStatus("t02"),
        taskStatus("t03"),
        taskStatus("t04"),
        taskStatus("t05", { state: "in-review", attempt: 1, pr: PR, head }),
      ],
    };
    if (options.approve === false) return { approvedSha, tip: approvedSha, status };
    await writeRevision(github, ref, {
      repositoryId,
      issue: ISSUE,
      from: approvedSha,
      parent: approvedSha,
      files: {
        [BOARD_FILE]: board,
        [APPROVAL_FILE]: JSON.stringify({
          approved_sha: approvedSha,
          by: "maintainer",
          event_id: 1,
          at: APPROVED_AT,
        }),
      },
      message: `Approve #${ISSUE}`,
    });
    const read = await readApprovedBoard(github, ref, ISSUE, botLogin);
    if (read.kind !== "approved") throw new Error(`Not an approved board: ${JSON.stringify(read)}`);
    options.patch?.(status);
    const tip = await writeStatus(github, ref, {
      repositoryId,
      issue: ISSUE,
      read,
      parent: read.tip,
      policy: NO_POLICY,
      status,
      message: `Advance the build of #${ISSUE}`,
    });
    return { approvedSha, tip, status };
  });
}

describe("the amend run", () => {
  /** The runs each test opened, released after it. */
  const opened: RunHandle[] = [];
  /** The runs the queue started, stopped after each test: none may run into the next. */
  const queued: string[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    github.seedPermission("outsider", "read");
    const head = await github.seedCommit({
      message: "Seed the repository",
      files: { "AGENTS.md": "# Agents\n", "apps/website/src/index.ts": "export {};\n" },
    });
    github.seedBranch("main", head);
    // `t05`'s pull request, which every advance reads: open, on its build branch, in review.
    github.seedBranch(buildBranch(ISSUE, "t05"), head);
    github.seedPullRequest({
      number: PR,
      title: "Add page e",
      head: buildBranch(ISSUE, "t05"),
      headSha: head,
      user: "oxc-factory[bot]",
    });
    github.seedIssue({
      number: ISSUE,
      title: TITLE,
      body: BODY,
      user: "maintainer",
      labels: ["plan: approved"],
      events: [{ event: "labeled", label: "plan: approved", actor: "maintainer" }],
    });
  });
  afterEach(async () => {
    for (const run of opened.splice(0)) {
      await run.terminate().catch(() => {
        // A run that never started has no instance to stop.
      });
      await run.dispose();
    }
    for (const id of queued.splice(0)) await terminateRun("PLAN_WORKFLOW", id);
  });

  /** Starts the amend run of `trigger` as the queue starts it, kept for the test's end. */
  async function amend(
    trigger: PlanTrigger,
    modify?: (m: RunModifier) => Promise<void>,
  ): Promise<RunHandle> {
    const run = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(trigger),
      params: trigger,
      modify,
    });
    opened.push(run);
    return run;
  }

  it("drops a waiting task with no dependants, with no planner, and the rest keep building", async () => {
    const seeded = await seedBoard();
    const approval = fakeGitHub().fileOn(planBranch(ISSUE), APPROVAL_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, { body: "/plan drop t02", user: "maintainer" });
    const trigger = amendTrigger("amend-1", comment);

    const run = await amend(trigger);
    const drained = (await run.step("amend-drain")) as {
      outcomes: { kind: string; comment: number; task?: string; tip?: string }[];
    };
    await run.waitForStatus("complete");
    const amendTip = drained.outcomes[0]!.tip!;
    expect(drained.outcomes).toEqual([
      { kind: "dropped", comment: comment.id, task: "t02", tip: amendTip },
    ]);
    expect(await run.output()).toEqual({
      status: "amended",
      tip: amendTip,
      task: "t02",
      comment: comment.id,
    });

    // The amend's own revision: the board without `t02`, its record naming the comment, its
    // author and the run, and the mark at the comment; every other task's status as it was.
    const board = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, amendTip) ?? "null") as {
      tasks: { id: string }[];
      amend: unknown[];
      plans_read_through: number;
    };
    expect(board.tasks.map((item) => item.id)).toEqual(["t01", "t03", "t04", "t05"]);
    expect(board.amend).toEqual([
      {
        comment: comment.id,
        by: "maintainer",
        run: planRunId(trigger),
        record: {
          named: ["t02"],
          follow_ons: [],
          adds: [],
          drops: [{ id: "t02", reason: "dropped by a writer's /plan drop" }],
        },
      },
    ]);
    expect(board.plans_read_through).toBe(comment.id);
    const status = JSON.parse(fakeGitHub().fileAt(STATUS_FILE, amendTip) ?? "null") as BuildStatus;
    expect(status.tasks).toEqual(seeded.status.tasks.filter((item) => item.id !== "t02"));
    expect(status.board_sha).toBe(seeded.approvedSha);

    // The board stays approved: the approval is the same blob, the label stays, and the
    // reconcile's advance reads the amended board and goes on building the others.
    expect(fakeGitHub().fileOn(planBranch(ISSUE), APPROVAL_FILE)).toBe(approval);
    expect(
      fakeGitHub()
        .issue(ISSUE)
        ?.labels.map((label) => label.name),
    ).toContain("plan: approved");
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { state: "building", tasks: status.tasks },
    });
    expect(onBranch<BuildStatus>(STATUS_FILE).tasks.map((item) => item.id)).toEqual([
      "t01",
      "t03",
      "t04",
      "t05",
    ]);

    // The status comment shows the amend: the comment, its author and what it changed.
    const shown = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((posted) => posted.body.includes(statusMarker(ISSUE)));
    expect(shown?.body).toContain("#### Amends");
    expect(shown?.body).toContain(`[Comment](#issuecomment-${comment.id}) by \`maintainer\``);
    expect(shown?.body).toContain("dropped `t02`");
    // No planner, no sandbox and no note.
    expect(fakeModel().requests).toHaveLength(0);
    expect(fakeSandbox().starts).toHaveLength(0);
    expect(notes()).toEqual([]);
  }, 90_000);

  /**
   * Seeds the board with the state an amend leaves: `t01`, a person's task, and `t05`, the
   * factory's, wait for a writer's confirm, the factory's keyed by the revision the amend named.
   */
  async function seedConfirming(): Promise<Seeded & { runKey: string }> {
    const runKey = fakeGitHub().branchTip("main")!;
    const seeded = await seedBoard({
      patch: (status) => {
        Object.assign(status.tasks[0]!, { state: "needs-confirm" });
        Object.assign(status.tasks[4]!, {
          state: "needs-confirm",
          attempt: 0,
          pr: null,
          head: null,
          run_key: runKey,
        });
      },
    });
    return { ...seeded, runKey };
  }

  it("starts nothing for a task an amend added or edited until a writer confirms it", async () => {
    await seedConfirming();
    // The task this comment names does not wait for a confirm: the drain answers it and writes no
    // status, so the board still waits for the two confirms.
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan confirm t02",
      user: "maintainer",
    });
    const run = await amend(amendTrigger("amend-confirm-0", comment));
    await run.waitForStatus("complete");

    const advanced = (await run.step("advance")) as {
      kind: string;
      status: BuildStatus;
      actions: { kind: string }[];
    };
    expect(advanced.kind).toBe("ok");
    // The advance starts neither task, and leaves both waiting for their confirm.
    expect(advanced.status.tasks.map((task) => task.state)).toEqual([
      "needs-confirm",
      "waiting",
      "waiting",
      "waiting",
      "needs-confirm",
    ]);
    expect(advanced.actions.filter((action) => action.kind === "build")).toEqual([]);
    expect(advanced.actions.filter((action) => action.kind === "fix")).toEqual([]);
    expect(fakeSandbox().starts).toHaveLength(0);
    // A confirm of a task that does not wait for one is refused in fixed words.
    expect(noteOn(comment)?.body).toContain("the task does not wait for a confirm");
  }, 90_000);

  it("confirms a task a writer names: a person's goes to person-builds and the factory's builds", async () => {
    const seeded = await seedConfirming();
    const github = fakeGitHub();
    const person = github.seedComment(ISSUE, { body: "/plan confirm t01", user: "maintainer" });
    const factory = github.seedComment(ISSUE, { body: "/plan confirm t05", user: "maintainer" });
    const notWaiting = github.seedComment(ISSUE, {
      body: "/plan confirm t02",
      user: "maintainer",
    });

    // The build itself is the build agent's run, which this test does not drive.
    const run = await amend(amendTrigger("amend-confirm-1", person), async (m) => {
      await m.mockStepResult({ name: "advance-dispatch" }, "mocked");
    });
    const drained = (await run.step("amend-drain")) as {
      outcomes: { kind: string; comment: number; task?: string; tip?: string }[];
    };
    await run.waitForStatus("complete");

    // Both confirms ran, in id order, and the third comment was refused.
    expect(drained.outcomes.map((outcome) => [outcome.kind, outcome.task ?? null])).toEqual([
      ["confirmed", "t01"],
      ["confirmed", "t05"],
      ["refused", null],
    ]);
    // The run's result is its own comment's: the first confirm's revision.
    expect(await run.output()).toEqual({
      status: "confirmed",
      tip: drained.outcomes[0]!.tip,
      task: "t01",
      comment: person.id,
    });
    // The confirm writes only the status: the task moves to the state a fresh task has, and keeps
    // the revision the amend named, so its runs are still keyed by it.
    const confirmed = JSON.parse(
      github.fileAt(STATUS_FILE, drained.outcomes[1]!.tip!) ?? "null",
    ) as BuildStatus;
    expect(confirmed.tasks[0]).toMatchObject({ state: "person-builds" });
    expect(confirmed.tasks[4]).toMatchObject({ state: "waiting", run_key: seeded.runKey });
    // The reconcile's advance starts the factory's task; the person's is theirs to build.
    expect(await run.step("advance-dispatch")).toBe("mocked");
    const built = onBranch<BuildStatus>(STATUS_FILE);
    expect(built.tasks[0]).toMatchObject({ state: "person-builds" });
    expect(built.tasks[4]).toMatchObject({ state: "building", attempt: 1, run_key: seeded.runKey });
    // The mark passed every comment, the refused one too, and no planner ran.
    expect(onBranch<{ plans_read_through: number }>(BOARD_FILE).plans_read_through).toBe(
      notWaiting.id,
    );
    expect(noteOn(notWaiting)?.body).toContain("the task does not wait for a confirm");
    // A confirmed comment is answered by the board it changed, never by a note.
    expect(noteOn(person)).toBeUndefined();
    expect(noteOn(factory)).toBeUndefined();
    expect(fakeSandbox().starts).toHaveLength(0);
    expect(fakeModel().requests).toHaveLength(0);
  }, 90_000);

  it("refuses what it cannot run with one fixed note each, and answers no bot or outsider", async () => {
    await seedBoard();
    const github = fakeGitHub();
    const before = github.fileOn(planBranch(ISSUE), BOARD_FILE);
    const dependedOn = github.seedComment(ISSUE, { body: "/plan drop t03", user: "maintainer" });
    const inReview = github.seedComment(ISSUE, { body: "/plan drop t05", user: "maintainer" });
    const edit = github.seedComment(ISSUE, {
      body: "/plan edit t02 Use the other layout",
      user: "maintainer",
    });
    const outsider = github.seedComment(ISSUE, { body: "/plan drop t02", user: "outsider" });
    const bot = github.seedComment(ISSUE, { body: "/plan drop t02", user: "ci[bot]" });

    // One run handles every comment above the mark, in id order: its own first.
    const run = await amend(amendTrigger("amend-2", dependedOn));
    await run.waitForStatus("complete");
    expect(await run.output()).toEqual({
      status: "refused",
      reason: "other tasks depend on the task: `t04`",
      comment: expect.stringContaining(`#issuecomment-`),
    });

    expect(noteOn(dependedOn)?.body).toContain("`t04` depends on the task");
    expect(noteOn(inReview)?.body).toContain("use /fix on its pull request");
    expect(noteOn(edit)?.body).toContain("it does not run `/plan edit` yet");
    // Nothing the writer wrote is echoed.
    expect(noteOn(edit)?.body).not.toContain("other layout");
    // Someone who cannot push, and a bot, get no reply at all.
    expect(noteOn(outsider)).toBeUndefined();
    expect(noteOn(bot)).toBeUndefined();
    expect(notes()).toHaveLength(3);

    // The board's tasks are as they were; only the mark moved, past the outsider's comment.
    const board = onBranch<{ tasks: { id: string }[]; plans_read_through: number }>(BOARD_FILE);
    expect(board.tasks.map((item) => item.id)).toEqual(
      (JSON.parse(before ?? "null") as { tasks: { id: string }[] }).tasks.map((item) => item.id),
    );
    expect(board.plans_read_through).toBe(outsider.id);

    // A second run handles none of them again.
    const again = await amend(amendTrigger("amend-3", dependedOn));
    await again.waitForStatus("complete");
    expect(await again.output()).toEqual({
      status: "skipped",
      reason: "the /plan comment was handled already",
    });
    expect(notes()).toHaveLength(3);
  }, 90_000);

  it("refuses a comment edited after its delivery", async () => {
    await seedBoard();
    const comment = fakeGitHub().seedComment(ISSUE, { body: "/plan drop t02", user: "maintainer" });
    const trigger = amendTrigger("amend-4", comment);
    // The writer edits the command after GitHub delivered it: the run never acts on words the
    // delivery did not carry.
    comment.body = "/plan drop t04";

    const run = await amend(trigger);
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({
      status: "refused",
      reason: "the /plan comment was edited after its delivery",
    });
    expect(noteOn(comment)?.body).toContain("edited after the factory received it");
    expect(onBranch<{ tasks: unknown[] }>(BOARD_FILE).tasks).toHaveLength(5);
  }, 90_000);

  it("refuses on an unapproved board, with a note and no write", async () => {
    const seeded = await seedBoard({ approve: false });
    const comment = fakeGitHub().seedComment(ISSUE, { body: "/plan drop t02", user: "maintainer" });

    const run = await amend(amendTrigger("amend-5", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({
      status: "refused",
      reason: "the issue has no approved board",
    });
    expect(noteOn(comment)?.body).toContain("no approved board");
    expect(fakeGitHub().branchTip(planBranch(ISSUE))).toBe(seeded.tip);
  }, 90_000);

  it("refuses on a stopped board, its budget included, and marks the comment handled", async () => {
    await seedBoard({
      patch: (status) => {
        status.state = "stopped";
        status.stopped = "budget";
      },
    });
    const comment = fakeGitHub().seedComment(ISSUE, { body: "/plan drop t02", user: "maintainer" });

    const run = await amend(amendTrigger("amend-6", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused", reason: "the board is stopped" });
    expect(noteOn(comment)?.body).toContain("budget ran out");
    const board = onBranch<{ tasks: unknown[]; plans_read_through: number }>(BOARD_FILE);
    expect(board.tasks).toHaveLength(5);
    expect(board.plans_read_through).toBe(comment.id);
  }, 90_000);

  it("refuses on a board on hold", async () => {
    const seeded = await seedBoard();
    // An invalid policy on the default branch puts every approved board on hold.
    const head = await fakeGitHub().seedCommit({
      message: "Break the policy",
      parents: [fakeGitHub().branchTip("main")!],
      files: { "AGENTS.md": "# Agents\n", ".agents/policy.json": "{ not json" },
    });
    fakeGitHub().seedBranch("main", head);
    const comment = fakeGitHub().seedComment(ISSUE, { body: "/plan drop t02", user: "maintainer" });

    const run = await amend(amendTrigger("amend-7", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused", reason: "the board is on hold" });
    expect(noteOn(comment)?.body).toContain("on hold");
    expect(fakeGitHub().fileAt(BOARD_FILE, fakeGitHub().branchTip(planBranch(ISSUE))!)).toBe(
      fakeGitHub().fileAt(BOARD_FILE, seeded.tip),
    );
  }, 90_000);

  it("refuses when the issue no longer matches the board's direction pin", async () => {
    await seedBoard();
    fakeGitHub().issue(ISSUE)!.body = "Plan this, and something else.";
    const comment = fakeGitHub().seedComment(ISSUE, { body: "/plan drop t02", user: "maintainer" });

    const run = await amend(amendTrigger("amend-8", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({
      status: "refused",
      reason: "the issue's title or body changed since the board was planned",
    });
    expect(noteOn(comment)?.body).toContain("title or body changed");
    expect(onBranch<{ tasks: unknown[] }>(BOARD_FILE).tasks).toHaveLength(5);
  }, 90_000);

  it("handles two quick /plan comments whose first delivery the queue dropped, in id order", async () => {
    await seedBoard();
    const github = fakeGitHub();
    const first = github.seedComment(ISSUE, { body: "/plan drop t02", user: "maintainer" });
    const second = github.seedComment(ISSUE, { body: "/plan drop t04", user: "maintainer" });
    const busy: PlanTrigger = {
      issue: ISSUE,
      kind: "advance",
      deliveryId: "busy-1",
      reason: "build",
    };
    const firstTrigger = amendTrigger("quick-1", first);
    const secondTrigger = amendTrigger("quick-2", second);
    for (const trigger of [busy, firstTrigger, secondTrigger]) queued.push(planRunId(trigger));
    const busyRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(busy));
    const secondRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(secondTrigger));
    opened.push(busyRun, secondRun);

    // A run holds the queue; the first comment's trigger waits, and the second's, a writer's
    // too, replaces it in the one pending slot.
    const held = github.hold("GET", `/repos/${REPO}/issues/${ISSUE}`);
    const stub = await planAgent();
    expect((await stub.enqueue(busy)).disposition).toBe("started");
    await held.reached();
    expect((await stub.enqueue(firstTrigger)).disposition).toBe("queued");
    expect((await stub.enqueue(secondTrigger)).disposition).toBe("queued");
    held.release();

    await busyRun.waitForStatus("complete");
    await secondRun.waitForStatus("complete");
    // The first comment's own run never started, and its comment landed all the same.
    expect(await secondRun.output()).toMatchObject({ status: "amended", task: "t04" });
    const board = onBranch<{
      tasks: { id: string }[];
      amend: { comment: number }[];
      plans_read_through: number;
    }>(BOARD_FILE);
    expect(board.tasks.map((item) => item.id)).toEqual(["t01", "t03", "t05"]);
    expect(board.amend.map((entry) => entry.comment)).toEqual([first.id, second.id]);
    expect(board.plans_read_through).toBe(second.id);
    expect(notes()).toEqual([]);
    await expect(
      waitForRunStatus("PLAN_WORKFLOW", planRunId(firstTrigger), "complete", 500),
    ).rejects.toThrow("is gone");
  }, 120_000);

  it("handles a /plan comment whose delivery a plan: run replaced, in that run's reconcile", async () => {
    await seedBoard();
    const github = fakeGitHub();
    const comment = github.seedComment(ISSUE, { body: "/plan drop t02", user: "maintainer" });
    const busy: PlanTrigger = {
      issue: ISSUE,
      kind: "advance",
      deliveryId: "busy-2",
      reason: "build",
    };
    const amendment = amendTrigger("replaced-1", comment);
    // `plan: run` added by a writer, whose events the run cannot find: it is refused, and ends
    // with the reconcile, which drains the comment.
    const plan: PlanTrigger = {
      issue: ISSUE,
      kind: "plan",
      deliveryId: "replaced-2",
      labeler: "maintainer",
    };
    for (const trigger of [busy, amendment, plan]) queued.push(planRunId(trigger));
    const busyRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(busy));
    const planRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(plan));
    opened.push(busyRun, planRun);

    const held = github.hold("GET", `/repos/${REPO}/issues/${ISSUE}`);
    const stub = await planAgent();
    expect((await stub.enqueue(busy)).disposition).toBe("started");
    await held.reached();
    expect((await stub.enqueue(amendment)).disposition).toBe("queued");
    expect((await stub.enqueue(plan)).disposition).toBe("queued");
    held.release();

    await busyRun.waitForStatus("complete");
    await planRun.waitForStatus("complete");
    const drained = (await planRun.step("reconcile-drain")) as {
      outcomes: { kind: string; comment: number; task?: string }[];
    };
    expect(drained.outcomes).toMatchObject([{ kind: "dropped", comment: comment.id, task: "t02" }]);
    const board = onBranch<{ tasks: { id: string }[]; amend: { run: string }[] }>(BOARD_FILE);
    expect(board.tasks.map((item) => item.id)).toEqual(["t01", "t03", "t04", "t05"]);
    expect(board.amend).toEqual([expect.objectContaining({ run: planRunId(plan) })]);
    expect(notes()).toEqual([]);
  }, 120_000);
});
