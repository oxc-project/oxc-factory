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
import { buildBranch } from "../../branches.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import { NO_POLICY } from "../../policy.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { planCommandSha256 } from "../../plan/amend-command.ts";
import { APPROVAL_FILE, BOARD_FILE, MAX_TASKS, validatePlan } from "../../plan/board.ts";
import { planBranch, readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { directionHash } from "../../plan/direction.ts";
import { amendMarker } from "../../plan/report.ts";
import { BOARD_BUDGET_MS } from "../../plan/schedule.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "../../plan/status.ts";
import { planRunId, statusMarker, type PlanTrigger } from "../../plan/webhook.ts";
import { TOOL_CALL_NUDGE } from "../../tool-choice.ts";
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

/** A plan of `MAX_TASKS` tasks, none overlapping: a board an `add` has no room for. */
function fullPlan() {
  return {
    summary: "Add the pages.",
    tasks: Array.from({ length: MAX_TASKS }, (_, index) => {
      const id = `t${String(index + 1).padStart(2, "0")}`;
      return task(
        id,
        `Add page ${id}`,
        [index === 0 ? ".agents/notes/" : `apps/website/src/${id}/`],
        // Every factory task waits on the person's, so the advance starts nothing for them.
        index === 0 ? [] : ["t01"],
      );
    }),
    questions: [],
    out_of_scope: [],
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

/** The issues the factory created through `POST /issues`, which a failure files its report on. */
function createdIssues(): readonly { method: string; url: string }[] {
  return fakeGitHub().requests.filter(
    (request) =>
      request.method === "POST" && request.url === `https://api.github.com/repos/${REPO}/issues`,
  );
}

type Seeded = { approvedSha: string; tip: string; status: BuildStatus };

/**
 * Seeds the approved board on `factory/plan-7` in the App's own commits: `board.json`, then
 * `approval.json`, then a status (unless `approve` is false, which leaves the board unapproved),
 * with `patch` bending the status and `patchBoard` the board. `plan` is the plan the board is
 * checked from, when a test needs another shape.
 */
async function seedBoard(
  options: {
    approve?: boolean;
    patch?: (status: BuildStatus) => void;
    patchBoard?: (board: Record<string, unknown>) => void;
    plan?: unknown;
  } = {},
): Promise<Seeded> {
  const checked = validatePlan(options.plan ?? PLAN, NO_POLICY);
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  const written: Record<string, unknown> = {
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
  };
  options.patchBoard?.(written);
  const board = JSON.stringify(written);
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
      tasks: checked.plan.tasks.map((task) =>
        task.id === "t01"
          ? taskStatus("t01", { state: "person-builds" })
          : task.id === "t05"
            ? taskStatus("t05", { state: "in-review", attempt: 1, pr: PR, head })
            : taskStatus(task.id),
      ),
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
    const read = await readApprovedBoard(github, ref, ISSUE, [botLogin]);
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
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
        "apps/website/src/index.ts": "export {};\n",
      },
    });
    github.seedBranch("main", head);
    // The amend's planner turn prepares a sandbox at the head it reads, as a plan run does.
    fakeSandbox().scriptPrepare({ headSha: head });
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
      body: "/plan edit t05 Use the other layout",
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
    expect(noteOn(edit)?.body).toContain("use /fix on its pull request");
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

  it("posts one on-hold ask per reason, and posts again only when its text differs", async () => {
    // A board whose last re-plan recorded reasons, on a default branch whose policy is invalid:
    // the advance cannot build it, and no status can show the Plan changes lines.
    await seedBoard({
      patchBoard: (board) => {
        board.what_changed = {
          previous_sha: "a".repeat(40),
          summary: false,
          tasks: [{ id: "t02", fields: ["brief"], reason: "The module moved." }],
          added: [{ id: "t06", title: "Add page f", reason: "The work split in two." }],
          dropped: [{ id: "t07", title: "Add page g", reason: "The work is done already." }],
          questions: [],
          follow_ons: [],
        };
      },
    });
    const head = await fakeGitHub().seedCommit({
      message: "Break the policy",
      parents: [fakeGitHub().branchTip("main")!],
      files: { "AGENTS.md": "# Agents\n", ".agents/policy.json": "{ not json" },
    });
    fakeGitHub().seedBranch("main", head);

    /** The factory's on-hold asks on the issue. */
    const asks = () =>
      (fakeGitHub().issue(ISSUE)?.comments ?? []).filter((comment) =>
        comment.body.includes("the factory cannot build this plan"),
      );

    const first = fakeGitHub().seedComment(ISSUE, { body: "/plan drop t04", user: "maintainer" });
    const firstRun = await amend(amendTrigger("hold-1", first));
    await firstRun.waitForStatus("complete");
    expect(asks()).toHaveLength(1);
    const body = asks()[0]!.body;
    expect(body).toContain("Needs a writer: the factory cannot build this plan");
    // One line per reason the board's last re-plan recorded.
    expect(body).toContain("- The module moved.");
    expect(body).toContain("- The work split in two.");
    expect(body).toContain("- The work is done already.");

    // A second run says the same words: nothing new is posted, and the ask stays as it is.
    const second = fakeGitHub().seedComment(ISSUE, { body: "/plan drop t03", user: "maintainer" });
    const secondRun = await amend(amendTrigger("hold-2", second));
    await secondRun.waitForStatus("complete");
    expect(asks()).toHaveLength(1);
    expect(asks()[0]!.body).toBe(body);
  }, 120_000);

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

  /** The amend turn's prompt, which no other planner turn carries. */
  const AMEND_TEST = "return the change the command asks for";
  /** The amend fix round's prompt. */
  const AMEND_FIX_TEST = "The factory refused the change you planned";

  /**
   * The planner's answer to a `/plan add`: one new task in `adds`, and nothing else. `t06`'s area
   * shares nothing with the board's tasks, so no other task is in reach.
   */
  function addPage(id = "t06", brief = "Add page f.") {
    return {
      tasks: [],
      adds: [
        {
          id,
          title: "Add page f",
          depends_on: [],
          files: [`apps/website/src/${id}/`],
          brief,
          done: ["the page is served"],
          size: "S" as const,
          reason: "The instruction asks for one more page.",
        },
      ],
      drops: [],
    };
  }

  /**
   * The planner's answer to a `/plan edit t03`: `t03` itself, and `t04` as its one-hop follow-on
   * (it depends on `t03`), with the reason a follow-on needs.
   */
  const EDIT_PAGES = {
    tasks: [
      {
        id: "t03",
        by: "feedback" as const,
        title: "Add page c",
        depends_on: ["t01"],
        files: ["apps/website/src/c/"],
        brief: "Add page c, with a heading.",
        done: ["add page c is done"],
        size: "S" as const,
      },
      {
        id: "t04",
        by: "follow-on" as const,
        reason: "Page d links to page c, so its brief follows c's heading.",
        title: "Add page d",
        depends_on: ["t03"],
        files: ["apps/website/src/d/"],
        brief: "Add page d, linking to c's heading.",
        done: ["add page d is done"],
        size: "S" as const,
      },
    ],
    adds: [],
    drops: [],
  };

  /** A planner's answer that changes `t03`, which a `/plan edit t02` does not name or reach. */
  const UNREACHABLE = {
    tasks: [
      {
        id: "t03",
        by: "feedback" as const,
        title: "Add page c",
        depends_on: ["t01"],
        files: ["apps/website/src/c/"],
        brief: "Add page c, with a heading.",
        done: ["add page c is done"],
        size: "S" as const,
      },
    ],
    adds: [],
    drops: [],
  };

  /** The planner's answer when the instruction needs more than an amend may change. */
  const BROADER = {
    tasks: [],
    adds: [],
    drops: [],
    broader: { reason: "The instruction changes the direction the board was approved for." },
  };

  /** Scripts the amend turn, and its fix round when the checks refuse it. */
  function scriptAmend(answer: unknown, fixed: unknown = answer): void {
    fakeModel().answers([
      { when: AMEND_TEST, toolCalls: [{ name: "think_final_answer", args: answer }] },
      { when: AMEND_FIX_TEST, toolCalls: [{ name: "think_final_answer", args: fixed }] },
    ]);
  }

  /** An ask's prompt when the report it asked again did not match the schema. */
  const ASK_INVALID = "Your report did not match the schema the factory reads";
  /** An ask's prompt when the turn it asked again ended without a report. */
  const ASK_NO_REPORT = "You ended the turn without sending your report";
  /** A value only a refused report holds: no ask, and no warning, may repeat it. */
  const MARKER = "SECRET-MARKER-4c1d";

  /** An amend the schema refuses: `drops` is not the list it asks for. */
  const BAD_AMEND = { ...addPage(), summary: `${MARKER} one more page.`, drops: MARKER };

  /** The edit's change with an area pattern that is no path: `checkCarry()` takes it. */
  const BAD_PATTERN_EDIT = {
    ...EDIT_PAGES,
    tasks: [{ ...EDIT_PAGES.tasks[0]!, files: ["apps/[x]/"] }, ...EDIT_PAGES.tasks.slice(1)],
  };

  /** The amend's answer that changes nothing an `add` may: the base turn's, before a fix turn. */
  const SUMMARY_ONLY = {
    summary: "Add the pages, with settings.",
    tasks: [],
    adds: [],
    drops: [],
  };

  it("adds one task with a new id, and keeps every other task, answer and status", async () => {
    const seeded = await seedBoard();
    const approval = fakeGitHub().fileOn(planBranch(ISSUE), APPROVAL_FILE);
    const before = onBranch<{ tasks: unknown[]; answers: unknown[] }>(BOARD_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page for the settings screen.",
      user: "maintainer",
    });
    scriptAmend(addPage());

    const run = await amend(amendTrigger("amend-add-1", comment));
    const drained = (await run.step("amend-drain")) as { pending: { comment: number } | null };
    // The drain stops at the comment: its planner turn is the run's, and the comment waits.
    expect(drained.pending?.comment).toBe(comment.id);
    expect(await run.step(`amend-drain-${comment.id}-amend:submit`)).toEqual({
      submissionId: expect.any(String),
    });
    await run.waitForStatus("complete");

    const published = (await run.output()) as {
      status: string;
      tip: string;
      task: string;
      comment: number;
    };
    expect(published).toMatchObject({ status: "amended", task: "t06", comment: comment.id });

    // The board: the new task, and every other task, question and answer as they were.
    const board = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, published.tip) ?? "null") as {
      tasks: { id: string; brief: string }[];
      answers: unknown[];
      amend: { comment: number; by: string; run: string; record: unknown }[];
      plans_read_through: number;
    };
    expect(board.tasks.map((item) => item.id)).toEqual(["t01", "t02", "t03", "t04", "t05", "t06"]);
    expect(board.tasks.slice(0, 5)).toEqual(before.tasks);
    expect(board.tasks[5]?.brief).toBe("Add page f.");
    expect(board.answers).toEqual(before.answers);
    expect(board.amend).toEqual([
      {
        comment: comment.id,
        by: "maintainer",
        run: planRunId(amendTrigger("amend-add-1", comment)),
        record: {
          named: [],
          follow_ons: [],
          adds: [{ id: "t06", reason: "The instruction asks for one more page." }],
          drops: [],
        },
      },
    ]);
    expect(board.plans_read_through).toBe(comment.id);

    // The new task waits for a writer's confirm, keyed by the revision the amend wrote on; every
    // other task's status is the one it had.
    const status = JSON.parse(fakeGitHub().fileAt(STATUS_FILE, published.tip) ?? "null") as {
      tasks: TaskStatus[];
    };
    expect(status.tasks.slice(0, 5)).toEqual(seeded.status.tasks);
    expect(status.tasks[5]).toMatchObject({
      id: "t06",
      state: "needs-confirm",
      attempt: 0,
      pr: null,
      run_key: seeded.tip,
    });

    // The board stays approved, and the status comment shows the amend.
    expect(fakeGitHub().fileOn(planBranch(ISSUE), APPROVAL_FILE)).toBe(approval);
    const shown = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((posted) => posted.body.includes(statusMarker(ISSUE)));
    expect(shown?.body).toContain("added `t06`");
    // The planner's one turn read the writer's instruction as data.
    const turns = fakeModel().requests;
    expect(turns).toHaveLength(1);
    expect(turns[0]?.lastUserText).toContain("Add a page for the settings screen.");
    expect(turns[0]?.lastUserText).toContain('<comment command="add">');
    // The advance starts nothing for a task that waits for its confirm.
    const advanced = (await run.step("advance")) as { actions: { kind: string }[] };
    expect(advanced.actions.filter((action) => action.kind === "build")).toEqual([]);
  }, 120_000);

  it("edits a waiting task and its one-hop follow-on, and no other task", async () => {
    const seeded = await seedBoard();
    const before = onBranch<{ tasks: { id: string; brief: string }[] }>(BOARD_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan edit t03 Add a heading to page c.",
      user: "maintainer",
    });
    scriptAmend(EDIT_PAGES);

    const run = await amend(amendTrigger("amend-edit-1", comment));
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string; tip: string; task: string };
    expect(published).toMatchObject({ status: "amended", task: "t03" });

    const board = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, published.tip) ?? "null") as {
      tasks: { id: string; brief: string }[];
      amend: { record: unknown }[];
      plans_read_through: number;
    };
    expect(board.tasks.map((item) => item.id)).toEqual(["t01", "t02", "t03", "t04", "t05"]);
    // Only the edited task and its follow-on changed.
    for (const id of ["t01", "t02", "t05"]) {
      expect(board.tasks.find((item) => item.id === id)).toEqual(
        before.tasks.find((item) => item.id === id),
      );
    }
    expect(board.tasks.find((item) => item.id === "t03")?.brief).toBe(
      "Add page c, with a heading.",
    );
    expect(board.tasks.find((item) => item.id === "t04")?.brief).toBe(
      "Add page d, linking to c's heading.",
    );
    expect(board.amend).toEqual([
      expect.objectContaining({
        record: {
          named: ["t03"],
          follow_ons: [
            { id: "t04", reason: "Page d links to page c, so its brief follows c's heading." },
          ],
          adds: [],
          drops: [],
        },
      }),
    ]);
    expect(board.plans_read_through).toBe(comment.id);

    // Both changed tasks wait for a confirm; the others keep the status they had.
    const status = JSON.parse(fakeGitHub().fileAt(STATUS_FILE, published.tip) ?? "null") as {
      tasks: TaskStatus[];
    };
    expect(status.tasks[0]).toEqual(seeded.status.tasks[0]);
    expect(status.tasks[1]).toEqual(seeded.status.tasks[1]);
    expect(status.tasks[4]).toEqual(seeded.status.tasks[4]);
    expect(status.tasks[2]).toMatchObject({ state: "needs-confirm", run_key: seeded.tip });
    expect(status.tasks[3]).toMatchObject({ state: "needs-confirm", run_key: seeded.tip });

    const shown = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((posted) => posted.body.includes(statusMarker(ISSUE)));
    expect(shown?.body).toContain("changed `t03`");
    expect(shown?.body).toContain("changed as a follow-on `t04`");
    const turns = fakeModel().requests;
    expect(turns).toHaveLength(1);
    expect(turns[0]?.lastUserText).toContain('<comment command="edit" task="t03">');
  }, 120_000);

  it("refuses a change beyond one hop, naming the task, and writes nothing", async () => {
    await seedBoard();
    const before = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan edit t02 Use the other layout.",
      user: "maintainer",
    });
    // `t03` is no task the edit names and no one hop from `t02`: no dependency either way, and
    // areas that cannot overlap. The fix round returns the same, so the amend is refused.
    scriptAmend(UNREACHABLE);

    const run = await amend(amendTrigger("amend-far-1", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused" });
    const note = noteOn(comment)?.body ?? "";
    expect(note).toContain("t03");
    expect(note).toContain("is not one hop from a task the feedback names as a whole");
    // Nothing the writer wrote is echoed, and the board stands as it was.
    expect(note).not.toContain("other layout");
    expect(onBranch<{ tasks: unknown[] }>(BOARD_FILE).tasks).toEqual(
      (JSON.parse(before ?? "null") as { tasks: unknown[] }).tasks,
    );
    // The base turn and its three fix turns ran, and no turn follows a refusal: each turn's check
    // refused the change, under a step name of its own.
    expect(fakeModel().requests).toHaveLength(4);
    expect(note).toContain("failed the factory's checks 4 times");
    for (const n of ["", "-fixed", "-fixed-2", "-fixed-3"]) {
      expect(await run.step(`amend-drain-${comment.id}-validate${n}`)).toMatchObject({
        ok: false,
      });
    }
  }, 180_000);

  it("refuses a follow-on that has started work, naming it (q2)", async () => {
    await seedBoard({
      patch: (status) => {
        // `t04` is the one-hop follow-on an edit of `t03` may change, and its build is running.
        Object.assign(status.tasks[3]!, { state: "building", attempt: 1 });
      },
    });
    const before = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan edit t03 Add a heading to page c.",
      user: "maintainer",
    });
    scriptAmend(EDIT_PAGES);

    const run = await amend(amendTrigger("amend-started-1", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused" });
    const note = noteOn(comment)?.body ?? "";
    expect(note).toContain("`t04`");
    expect(note).toContain("has started work");
    expect(note).not.toContain("Add a heading");
    expect(fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE)).toBe(before);
    // One turn: the change is refused before any fix round.
    expect(fakeModel().requests).toHaveLength(1);
  }, 120_000);

  it("refuses a broader change with a note, and leaves the board as it stands", async () => {
    const seeded = await seedBoard();
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Change every task's area.",
      user: "maintainer",
    });
    scriptAmend(BROADER);

    const run = await amend(amendTrigger("amend-broader-1", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused" });
    expect(noteOn(comment)?.body).toContain("needs a broader change");
    expect(noteOn(comment)?.body).toContain(
      "The instruction changes the direction the board was approved for.",
    );
    expect(onBranch<{ tasks: unknown[] }>(BOARD_FILE).tasks).toHaveLength(5);
    expect(seeded.status.tasks).toHaveLength(5);
  }, 120_000);

  it("refuses an add on a full board, with no planner turn", async () => {
    const full = await seedBoard({ plan: fullPlan() });
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add One more page.",
      user: "maintainer",
    });

    const run = await amend(amendTrigger("amend-full-1", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused" });
    expect(noteOn(comment)?.body).toContain(`the board already holds ${MAX_TASKS} tasks`);
    // No sandbox, no planner, and the board's tasks are as they were; only the mark moved.
    expect(fakeModel().requests).toHaveLength(0);
    expect(fakeSandbox().starts).toHaveLength(0);
    const board = onBranch<{ tasks: unknown[]; plans_read_through: number }>(BOARD_FILE);
    expect(board.tasks).toHaveLength(MAX_TASKS);
    expect(board.plans_read_through).toBe(comment.id);
    expect(full.status.tasks).toHaveLength(MAX_TASKS);
  }, 120_000);

  it("refuses an add whose id the board has used, and one a build branch or pull names", async () => {
    // A board whose amend record lists `t06`: an earlier amend added it, so the id is used even
    // though no task holds it now.
    const seeded = await seedBoard({
      patchBoard: (board) => {
        board.amend = [
          {
            comment: 3,
            by: "maintainer",
            run: "plan-7-earlier",
            record: {
              named: [],
              follow_ons: [],
              adds: [{ id: "t06", reason: "An earlier amend added it." }],
              drops: [],
            },
          },
        ];
        board.plans_read_through = 3;
      },
    });
    // A build branch and a pull request that name `t07`: a task built it already.
    const head = fakeGitHub().branchTip("main")!;
    fakeGitHub().seedBranch(buildBranch(ISSUE, "t07"), head);
    fakeGitHub().seedPullRequest({
      number: 41,
      title: "Add page g",
      head: buildBranch(ISSUE, "t07"),
      headSha: head,
      user: "oxc-factory[bot]",
    });
    const used = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page f for settings.",
      user: "maintainer",
    });
    const taken = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page g for billing.",
      user: "maintainer",
    });
    // Each turn answers its own instruction, so the two comments get their own id back.
    fakeModel().answers([
      {
        when: "Add a page f for settings.",
        toolCalls: [{ name: "think_final_answer", args: addPage("t06") }],
      },
      {
        when: "Add a page g for billing.",
        toolCalls: [{ name: "think_final_answer", args: addPage("t07") }],
      },
    ]);

    const run = await amend(amendTrigger("amend-used-1", used));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused" });
    expect(noteOn(used)?.body).toContain("`t06`");
    expect(noteOn(used)?.body).toContain("was used on this board before");
    // The second comment is drained after the first turn, and its id names a build.
    expect(noteOn(taken)?.body).toContain("`t07`");
    expect(noteOn(taken)?.body).toContain("names an existing build branch or pull request");
    // Neither comment changed the board, and its amend record is the earlier one's.
    const board = onBranch<{ tasks: unknown[]; amend: { comment: number }[] }>(BOARD_FILE);
    expect(board.tasks).toHaveLength(5);
    expect(board.amend.map((entry) => entry.comment)).toEqual([3]);
    expect(seeded.status.tasks).toHaveLength(5);
  }, 180_000);

  it("refuses a summary-only answer as invalid, so the fix round can return the task", async () => {
    await seedBoard();
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page for the settings screen.",
      user: "maintainer",
    });
    // `summary` is the re-plan schema's first field, and an answer that returns only it changes
    // nothing an `add` may. The check refuses it as invalid, so the fix round gets the error and
    // returns the new task, instead of the run failing on an id the answer does not have.
    scriptAmend(
      { summary: "Add the pages, with settings.", tasks: [], adds: [], drops: [] },
      addPage(),
    );

    const run = await amend(amendTrigger("amend-summary-1", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "amended", task: "t06" });
    // The fix round read the error, never the writer's instruction. The fix round's prompt is
    // the only one that names the refusal, so a run another test left behind cannot answer here.
    const fixes = fakeModel().requests.filter((request) =>
      request.lastUserText.includes("The factory refused the change you planned"),
    );
    expect(fixes).toHaveLength(1);
    expect(fixes[0]?.lastUserText).toContain("an amend keeps the approved board's summary");
    expect(fixes[0]?.lastUserText).not.toContain("settings screen");
    // The board keeps its own summary, and holds the task the fix round returned.
    const board = onBranch<{ summary: string; tasks: { id: string }[] }>(BOARD_FILE);
    expect(board.summary).toBe("Add the pages.");
    expect(board.tasks.map((item) => item.id)).toEqual(["t01", "t02", "t03", "t04", "t05", "t06"]);
  }, 120_000);

  it("refuses an edit that adds a task, as invalid", async () => {
    await seedBoard();
    const before = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan edit t03 Add a heading to page c.",
      user: "maintainer",
    });
    // An `edit` changes the task it names and its follow-ons, and adds none. The fix round returns
    // the same answer, so the comment gets one note naming the task it tried to add.
    scriptAmend({ ...EDIT_PAGES, adds: addPage("t07").adds });

    const run = await amend(amendTrigger("amend-edit-add-1", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused" });
    const note = noteOn(comment)?.body ?? "";
    expect(note).toContain("t07");
    expect(note).toContain(
      "changes only the task it names and its follow-ons, and never adds a task",
    );
    expect(note).not.toContain("Add a heading");
    expect(fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE)).toBe(before);
    // The fix round read the error, never the instruction.
    const fixes = fakeModel().requests.filter((request) =>
      request.lastUserText.includes("The factory refused the change you planned"),
    );
    expect(fixes).toHaveLength(3);
    expect(fixes[0]?.lastUserText).toContain("never adds a task");
  }, 120_000);

  it("refuses an add that returns two tasks, as invalid", async () => {
    await seedBoard();
    const before = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page f for settings.",
      user: "maintainer",
    });
    // An `add` returns exactly one new task, and this answer returns two.
    scriptAmend({
      tasks: [],
      adds: [...addPage("t06").adds, ...addPage("t07").adds],
      drops: [],
    });

    const run = await amend(amendTrigger("amend-add-two-1", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused" });
    const note = noteOn(comment)?.body ?? "";
    expect(note).toContain("returns exactly one new task, and this returns 2");
    expect(note).not.toContain("page f for settings");
    expect(fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE)).toBe(before);
  }, 120_000);

  it("asks for the amend's report again when its fields are wrong, and writes as today", async () => {
    await seedBoard();
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
      warnings.push(entry as Record<string, unknown>);
    });
    try {
      const comment = fakeGitHub().seedComment(ISSUE, {
        body: "/plan add Add a page for the settings screen.",
        user: "maintainer",
      });
      // The first report misses the schema (`drops` is not a list); the ask's matches.
      fakeModel().answers([
        { when: AMEND_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_AMEND }] },
        { when: ASK_INVALID, toolCalls: [{ name: "think_final_answer", args: addPage() }] },
      ]);
      const run = await amend(amendTrigger("amend-ask-1", comment));
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "amended", task: "t06" });
      // The ask names the field the schema refused, in the same conversation, and the warning the
      // refused turn logged names it too: the schema's words, never the report's.
      const ask = fakeModel().requests.find((request) =>
        request.lastUserText.includes(ASK_INVALID),
      );
      expect(ask?.lastUserText).toContain("drops: expected array");
      expect(ask?.lastUserText).not.toContain(MARKER);
      const [warning] = warnings.filter((entry) => entry.event === "report-invalid");
      expect(warning).toMatchObject({ step: `amend-drain-${comment.id}-amend` });
      expect(String(warning?.fields)).toBe("drops: expected array");
      expect(String(warning?.fields)).not.toContain(MARKER);
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);

  it("fails when the amend's report is wrong three times, and names the step", async () => {
    await seedBoard();
    const before = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page for the settings screen.",
      user: "maintainer",
    });
    // The base turn and both asks miss the schema, so the run fails on the last ask.
    fakeModel().answers([
      { when: AMEND_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_AMEND }] },
      { when: ASK_INVALID, toolCalls: [{ name: "think_final_answer", args: BAD_AMEND }] },
    ]);
    const run = await amend(amendTrigger("amend-ask-2", comment));
    await run.waitForStatus("errored");
    const notice =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.find((item) => item.body.includes("this amend run failed at step"))?.body ?? "";
    expect(notice).toContain(`\`amend-drain-${comment.id}-amend-ask-2\``);
    // Nothing changed the board.
    expect(fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE)).toBe(before);
  }, 120_000);

  it("asks for the amend's report again when the turn sends none, and writes as today", async () => {
    await seedBoard();
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page for the settings screen.",
      user: "maintainer",
    });
    fakeModel().answers([
      { when: AMEND_TEST, text: "The change is ready." },
      { when: TOOL_CALL_NUDGE, text: "The change is ready." },
      { when: ASK_NO_REPORT, toolCalls: [{ name: "think_final_answer", args: addPage() }] },
    ]);
    const run = await amend(amendTrigger("amend-ask-3", comment));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "amended", task: "t06" });
    // The turn that sent no report made three calls: its prompt's, then the two nudges.
    expect(
      fakeModel().requests.filter((request) => request.lastUserText.includes(TOOL_CALL_NUDGE)),
    ).toHaveLength(2);
    expect(
      fakeModel().requests.some((request) => request.lastUserText.includes(ASK_NO_REPORT)),
    ).toBe(true);
  }, 120_000);

  it("fails when the amend's turn sends no report three times, and names the step", async () => {
    await seedBoard();
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page for the settings screen.",
      user: "maintainer",
    });
    fakeModel().answers([
      { when: AMEND_TEST, text: "The change is ready." },
      { when: TOOL_CALL_NUDGE, text: "The change is ready." },
      { when: ASK_NO_REPORT, text: "The change is ready." },
    ]);
    const run = await amend(amendTrigger("amend-ask-4", comment));
    await run.waitForStatus("errored");
    const notice =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.find((item) => item.body.includes("this amend run failed at step"))?.body ?? "";
    expect(notice).toContain(`\`amend-drain-${comment.id}-amend-ask-2\``);
  }, 120_000);

  it("writes an amend whose first fix turn fails the checks and whose second passes", async () => {
    await seedBoard();
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page for the settings screen.",
      user: "maintainer",
    });
    // The base turn returns only the summary, and the first fix turn changes a task the command
    // does not reach: the second fix turn returns the task, and the amend is written.
    fakeModel().answers([
      { when: AMEND_TEST, toolCalls: [{ name: "think_final_answer", args: SUMMARY_ONLY }] },
      {
        when: AMEND_FIX_TEST,
        times: 1,
        toolCalls: [{ name: "think_final_answer", args: UNREACHABLE }],
      },
      { when: AMEND_FIX_TEST, toolCalls: [{ name: "think_final_answer", args: addPage() }] },
    ]);
    const run = await amend(amendTrigger("amend-later-1", comment));
    const prefix = `amend-drain-${comment.id}`;
    expect(await run.step(`${prefix}-validate-fixed`)).toMatchObject({ ok: false });
    expect(await run.step(`${prefix}-validate-fixed-2`)).toMatchObject({ ok: true });
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "amended", task: "t06" });
    // Every step of the third turn ran under a name of its own.
    expect(await run.step(`${prefix}-merge-fixed-2`)).toMatchObject({
      tasks: expect.any(Array),
    });
    expect(await run.step(`${prefix}-count-fixed-2`)).toMatchObject({
      counts: expect.any(Object),
    });
    expect(await run.step(`${prefix}-ids-fixed-2`)).toEqual([]);
    expect(await run.step(`${prefix}-check-fixed-2`)).toEqual([]);
    expect(await run.step(`${prefix}-write-fixed-2`)).toMatchObject({ kind: "written" });
    expect(
      onBranch<{ tasks: { id: string }[] }>(BOARD_FILE).tasks.map((item) => item.id),
    ).toContain("t06");
  }, 180_000);

  it("ends with its invalid note when every turn's change fails the board's check", async () => {
    await seedBoard();
    const before = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan edit t03 Add a heading to page c.",
      user: "maintainer",
    });
    // `checkCarry()` takes the change, and the board's check refuses its area pattern on every
    // turn: the base turn and its three fix turns.
    fakeModel().answers([
      { when: AMEND_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_PATTERN_EDIT }] },
      {
        when: AMEND_FIX_TEST,
        toolCalls: [{ name: "think_final_answer", args: BAD_PATTERN_EDIT }],
      },
    ]);
    const run = await amend(amendTrigger("amend-check-1", comment));
    const prefix = `amend-drain-${comment.id}`;
    for (const n of ["", "-fixed", "-fixed-2", "-fixed-3"]) {
      const errors = (await run.step(`${prefix}-check${n}`)) as string[];
      expect(errors.join("\n")).toContain("supports only");
    }
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "refused" });
    const note = noteOn(comment)?.body ?? "";
    expect(note).toContain("failed the factory's checks 4 times");
    expect(note).toContain("supports only");
    expect(fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE)).toBe(before);
    // Every step of the third and fourth turns ran under a name of its own.
    for (const n of ["-2", "-3"]) {
      expect(await run.step(`${prefix}-merge-fixed${n}`)).toMatchObject({
        tasks: expect.any(Array),
      });
      expect(await run.step(`${prefix}-count-fixed${n}`)).toMatchObject({
        counts: expect.any(Object),
      });
      expect(await run.step(`${prefix}-ids-fixed${n}`)).toEqual([]);
    }
  }, 180_000);

  it("gets the amend failure notice and files nothing when a later turn's step fails", async () => {
    // The repository files the factory's own reports, so a failure that is the planner's would
    // show here: an amend's turn is not the planner's, so nothing is filed.
    const config = await fakeGitHub().seedCommit({
      message: "Turn self-filing on",
      parents: [fakeGitHub().branchTip("main")!],
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/environment.json": JSON.stringify({
          setup: "vp install",
          agents: { self_filing: true },
        }),
        ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
        "apps/website/src/index.ts": "export {};\n",
      },
    });
    fakeGitHub().seedBranch("main", config);
    fakeSandbox().scriptPrepare({ headSha: config });
    await seedBoard();
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page for the settings screen.",
      user: "maintainer",
    });
    // The base turn and the first fix turn are refused by the checks; the second fix turn's model
    // call fails, so the run fails on a step the amend had no name for before.
    fakeModel().answers([
      { when: AMEND_TEST, toolCalls: [{ name: "think_final_answer", args: SUMMARY_ONLY }] },
      {
        when: AMEND_FIX_TEST,
        times: 1,
        toolCalls: [{ name: "think_final_answer", args: UNREACHABLE }],
      },
      { when: AMEND_FIX_TEST, errorStatus: 413, errorMessage: "The prompt is too long" },
    ]);
    const run = await amend(amendTrigger("amend-new-step-1", comment));
    await run.waitForStatus("errored");
    const notice =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.find((item) => item.body.includes("this amend run failed at step"))?.body ?? "";
    expect(notice).toContain(`\`amend-drain-${comment.id}-fix-amend-2\``);
    // Nothing was filed, and the board stands as it was.
    expect(createdIssues()).toEqual([]);
    expect(onBranch<{ tasks: unknown[] }>(BOARD_FILE).tasks).toHaveLength(5);
  }, 180_000);

  it("takes the planning label off when the amend's setup fails", async () => {
    await seedBoard();
    // An empty plan skill on the default branch: the setup's read-skills step fails after the
    // turn put `plan: planning` on, and the turn's own cleanup takes it off again, so the issue's
    // next run is not held by a label nothing removes.
    const bare = await fakeGitHub().seedCommit({
      message: "Empty the skill",
      parents: [fakeGitHub().branchTip("main")!],
      files: { "AGENTS.md": "# Agents\n", ".agents/skills/plan/SKILL.md": "\n" },
    });
    fakeGitHub().seedBranch("main", bare);
    fakeSandbox().scriptPrepare({ headSha: bare });
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "/plan add Add a page for the settings screen.",
      user: "maintainer",
    });
    scriptAmend(addPage());

    const run = await amend(amendTrigger("amend-setup-failed-1", comment));
    await run.waitForStatus("errored");
    // The run failed in the setup's own step, not in a planner turn.
    const notice =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.find((item) => item.body.includes("failed at step"))?.body ?? "";
    expect(notice).toContain("`amend-drain-read-skills`");
    const labels =
      fakeGitHub()
        .issue(ISSUE)
        ?.labels.map((label) => label.name) ?? [];
    expect(labels).not.toContain("plan: planning");
    // The sandbox the setup started ended, and the board stands as it was.
    expect(fakeSandbox().destroys).toBeGreaterThan(0);
    expect(onBranch<{ tasks: unknown[] }>(BOARD_FILE).tasks).toHaveLength(5);
    expect(notes()).toEqual([]);
  }, 120_000);
});
