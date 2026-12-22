/**
 * A sibling's conflict, read on the advance that records a merge: in workerd, an advance started
 * for a merged build pull request re-reads its sibling's `mergeable`, which GitHub still computes
 * (`null`) right after a merge, within the same step, and starts that task's conflict round there.
 *
 * Everything is seeded here, as in the closing and `/fix` tests: the board branch's commits are
 * the App's own (`writeRevision()`, `writeStatus()` on `factory/plan-7`), and the two build pull
 * requests, the issue and who can push are the fake GitHub's. The first pull request is merged
 * through the fake's own merge endpoint, as a person's merge lands there; the sibling answers
 * `mergeable: null` twice and then `false`, as GitHub does while it computes it after a merge.
 * The advance is a plain `pr-closed` trigger, which the plan agent's queue starts as production
 * starts it (`routeBuildClosed()`).
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { buildBranch } from "../../branches.ts";
import { buildRunId, type BuildTrigger } from "../../build/trigger.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { APPROVAL_FILE, BOARD_FILE, validatePlan } from "../../plan/board.ts";
import { planBranch, readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { BOARD_BUDGET_MS, type Action } from "../../plan/schedule.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "../../plan/status.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { NO_POLICY } from "../../policy.ts";
import { fakeGitHub } from "../fakes/github.ts";
import {
  reset,
  setupFakes,
  startRun,
  teardownFakes,
  trackRun,
  type RunHandle,
  type RunModifier,
} from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const API = "https://api.github.com";
const ISSUE = 7;
/** The two tasks' build pull requests, merged first, and the sibling a conflict starts on. */
const MERGED_PR = 3;
const SIBLING_PR = 4;
const MERGED_HEAD = "1".repeat(40);
const MAINTAINER = "maintainer";
const AT = "2026-01-01T00:00:00Z";
const DELIVERY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

/** A plan `checkPlan()` accepts, with two tasks' `files` and no questions. */
function planText(tasks: readonly (readonly string[])[]): string {
  const checked = validatePlan(
    {
      summary: "Add a page to the website.",
      tasks: tasks.map((files, index) => ({
        id: `t0${index + 1}`,
        title: index === 0 ? "Add the page" : "Wire the page",
        depends_on: [],
        files: [...files],
        brief: "Add the page.",
        done: ["the page is served"],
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

/** A task's `status.json` entry: in review on its open pull request at `head`. */
function taskStatus(id: string, pr: number, head: string): TaskStatus {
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
    pr,
    head,
    reason: null,
  };
}

/**
 * Seeds the issue's approved board on `factory/plan-7`, in the App's own commits as the planner
 * and the approval leave it: `board.json`, then `approval.json` on top, then the status the
 * scheduler wrote with both tasks in review. Returns the approved revision the runs name.
 */
async function seedApprovedBoard(siblingHead: string): Promise<{ approvedSha: string }> {
  return await runInDurableObject(planAgent(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github, botLogin } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
    const board = planText([["apps/website/src/page.ts"], ["apps/website/src/route.ts"]]);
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
      tasks: [
        taskStatus("t01", MERGED_PR, MERGED_HEAD),
        taskStatus("t02", SIBLING_PR, siblingHead),
      ],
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
    return { approvedSha };
  });
}

/** The repository, its default branch, the issue the board is on, and who can push. */
async function seedRepository(): Promise<string> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission(MAINTAINER, "admin");
  const head = await github.seedCommit({
    message: "Seed the repository",
    files: { "AGENTS.md": "# Agents\n" },
  });
  github.seedBranch("main", head);
  github.seedIssue({ number: ISSUE, title: "Add a page", body: "Plan this.", user: MAINTAINER });
  return head;
}

/** A build pull request from `factory/build-7-<task>`, opened by the App, at `headSha`. */
function seedBuildPull(
  number: number,
  task: string,
  headSha: string,
  options: { mergeable?: boolean | null; mergeableNullReads?: number } = {},
): void {
  fakeGitHub().seedPullRequest({
    number,
    title: `Build ${task}`,
    body: `Builds task \`${task}\` of the plan for #${ISSUE}.`,
    head: buildBranch(ISSUE, task),
    headSha,
    ...options,
  });
}

/** The conflict round the scheduler dispatches for the sibling, on `board`. */
function conflictRound(board: string, head: string): BuildTrigger {
  return {
    issue: ISSUE,
    task: "t02",
    kind: "fix",
    attempt: 1,
    round: 1,
    cause: "conflict",
    pr: SIBLING_PR,
    head,
    board,
  };
}

/**
 * The plan advance's best-effort GitHub writes after the dispatch, mocked: the round's own first
 * step reads GitHub while they would call it, and this runtime refuses I/O created in another
 * request's context (`docs/workers-tests.md`).
 */
async function mockAfterDispatch(m: RunModifier): Promise<void> {
  await m.mockStepResult({ name: "advance-labels" }, "mocked");
  await m.mockStepResult({ name: "advance-closing" }, "mocked");
  await m.mockStepResult({ name: "advance-status" }, "https://example.test/status");
  await m.mockStepResult({ name: "minimize-asks" }, "mocked");
}

describe("a sibling's mergeable, read on the advance that records a merge", () => {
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

  /** `trackRun()`, kept for the test's end: for a run production starts itself. */
  async function openTracked<Params>(workflow: string, id: string): Promise<RunHandle> {
    const run = await trackRun<Params>(workflow, id);
    opened.push(run);
    return run;
  }

  it("starts the sibling's conflict round in the same advance", async () => {
    const github = fakeGitHub();
    const base = await seedRepository();
    // The sibling's head is a real commit, so the round's load-task can find its merge base.
    const siblingHead = await github.seedCommit({
      message: "Build t02",
      parents: [base],
      files: { "apps/website/src/route.ts": "export const route = 1;\n" },
    });
    const { approvedSha } = await seedApprovedBoard(siblingHead);
    seedBuildPull(MERGED_PR, "t01", MERGED_HEAD);
    seedBuildPull(SIBLING_PR, "t02", siblingHead, { mergeable: false, mergeableNullReads: 2 });

    // The first pull request merges, as a person's merge lands in the fake: its own endpoint, and
    // the merge commit on the default branch.
    const merged = await fetch(`${API}/repos/${REPO}/pulls/${MERGED_PR}/merge`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ merge_method: "squash" }),
    });
    expect(merged.status).toBe(200);
    expect(github.pullRequest(MERGED_PR)).toMatchObject({ merged: true, state: "closed" });

    const trigger: PlanTrigger = {
      issue: ISSUE,
      kind: "advance",
      reason: "pr-closed",
      pr: MERGED_PR,
      deliveryId: DELIVERY,
    };
    // The round's own run is opened first: the advance starts it, and the id `buildRunId()` names.
    const buildRun = await openTracked<BuildTrigger>(
      "BUILD_WORKFLOW",
      buildRunId(conflictRound(approvedSha, siblingHead)),
    );
    const planRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(trigger),
      params: trigger,
      modify: mockAfterDispatch,
    });
    opened.push(planRun);

    // The advance read the sibling's null mergeable twice within the step, then its computed
    // false: the conflict it found starts the sibling's conflict round in the same advance.
    const advanced = (await planRun.step("advance")) as {
      kind: string;
      status: BuildStatus;
      actions: Action[];
    };
    expect(advanced.kind).toBe("ok");
    expect(advanced.status.tasks[0]).toMatchObject({
      id: "t01",
      state: "merged",
      head: MERGED_HEAD,
    });
    expect(advanced.status.tasks[1]).toMatchObject({
      id: "t02",
      state: "fixing",
      fix_cause: "conflict",
      conflict_rounds: 1,
      fix_rounds_given_back: 0,
      conflict_rounds_given_back: 0,
      fix_rounds: 0,
      pr: SIBLING_PR,
      head: siblingHead,
    });
    expect(advanced.actions).toContainEqual({
      kind: "fix",
      task: "t02",
      attempt: 1,
      round: 1,
      cause: "conflict",
      pr: SIBLING_PR,
      head: siblingHead,
      board: approvedSha,
    });
    // Both null reads are spent, so the step read the sibling again rather than leaving it null.
    expect(github.pullRequest(SIBLING_PR)!.mergeableNullReads).toBe(0);
    const siblingReads = github.requests.filter(
      (request) =>
        request.method === "GET" && request.url === `${API}/repos/${REPO}/pulls/${SIBLING_PR}`,
    );
    // The advance's own reads, and later the round's load-task, which reads its pull request too.
    expect(siblingReads.length).toBeGreaterThanOrEqual(3);

    await planRun.waitForStatus("complete");

    // The status the advance wrote records the round, so a repeated dispatch starts nothing new.
    const status = JSON.parse(github.fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}") as BuildStatus;
    expect(status.tasks[1]).toMatchObject({
      state: "fixing",
      fix_cause: "conflict",
      conflict_rounds: 1,
      fix_rounds_given_back: 0,
      conflict_rounds_given_back: 0,
      fix_rounds: 0,
      pr: SIBLING_PR,
      head: siblingHead,
    });
    expect(status.tasks[0]).toMatchObject({ state: "merged" });

    // The round is the run `buildRunId()` names, and its load-task read the conflict it fixes.
    expect(await buildRun.step("load-task")).toMatchObject({
      kind: "ok",
      fix: { cause: "conflict", pr: SIBLING_PR, head: siblingHead },
    });
  }, 90_000);
});
