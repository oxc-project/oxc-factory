/**
 * A writer's `/fix` on a build pull request, in workerd, from the signed delivery to the build fix
 * round it starts.
 *
 * `POST /webhook` routes the comment to the pull request's review agent; its `fix-command` run
 * reads the comment live by id, checks its author's write access live, and hands the issue's plan
 * agent an advance (`reason: "fix-request"`). The scheduler's advance re-reads the comment and the
 * board, and only then dispatches the round on the task's build agent, under the id `buildRunId()`
 * names, with the writer cause and the comment the round reads again. What the scheduler refuses
 * starts nothing, and is answered on the pull request in a fixed phrase.
 *
 * Everything is seeded here: the board branch's commits are the App's own (`writeRevision()`,
 * `writeStatus()` on `factory/plan-7`), and the pull request, its head, the writer's comment and
 * the writer's permission are the fake GitHub's.
 *
 * The advance's GitHub writes after the dispatch are mocked, as the build test mocks its
 * progress writes: their calls overlap the round's own first step, and this runtime refuses I/O an
 * object created in another request's context. Every other step runs against the fakes, and the
 * round's own `load-task` is what shows the request it takes from the comment.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { buildBranch } from "../../branches.ts";
import { buildRunId, type BuildTrigger } from "../../build/trigger.ts";
import { fixRefusalBody } from "../../fix-command.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { APPROVAL_FILE, BOARD_FILE, validatePlan } from "../../plan/board.ts";
import { planBranch, readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { BOARD_BUDGET_MS, MAX_FIX_ROUNDS, type Action } from "../../plan/schedule.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "../../plan/status.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { NO_POLICY } from "../../policy.ts";
import { reviewRunId, type Trigger as ReviewTrigger } from "../../review/webhook.ts";
import { fakeGitHub } from "../fakes/github.ts";
import {
  reset,
  setupFakes,
  teardownFakes,
  trackAll,
  trackRun,
  type RunHandle,
  type RunModifier,
} from "../fakes/runs.ts";
import { type Delivery, post } from "../webhook/delivery.ts";

const REPO = "oxc-project/oxc-factory";
const API = "https://api.github.com";
const ISSUE = 7;
/** The task's build pull request, and the head the scheduler records for it. */
const PR = 3;
const BUILD_HEAD = "1".repeat(40);
/** A second build pull request, for a task `status.json` does not name. */
const OTHER_PR = 4;
const OTHER_HEAD = "2".repeat(40);
const MAINTAINER = { login: "maintainer", type: "User" };
const OUTSIDER = { login: "outsider", type: "User" };
const AT = "2026-01-01T00:00:00Z";
const FIX_TEXT = "rename the page";
const DELIVERY = "44444444-4444-4444-8444-444444444444";
const OUTSIDER_DELIVERY = "55555555-5555-4555-8555-555555555555";
const CAP_DELIVERY = "66666666-6666-4666-8666-666666666666";
const NO_TASK_DELIVERY = "77777777-7777-4777-8777-777777777777";
const HELD_DELIVERY = "88888888-8888-4888-8888-888888888888";
const ANSWERED_DELIVERY = "99999999-9999-4999-8999-999999999999";

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

/**
 * `board.json`: one small task the factory builds (`build: "factory"`), so a `/fix` on its pull
 * request is a fix round's to run. Built through `validatePlan()` with no repository policy, so the
 * `build` and `merge` it records are the ones `checkBoard()` checks an approval against.
 */
function boardText(): string {
  const checked = validatePlan(
    {
      summary: "Add a page to the website.",
      tasks: [
        {
          id: "t01",
          title: "Add the page",
          depends_on: [],
          files: ["apps/website/src/"],
          brief: "Add the page.",
          done: ["the page is served"],
          size: "S",
        },
      ],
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
  return JSON.stringify({ approved_sha: approvedSha, by: MAINTAINER.login, event_id: 1, at: AT });
}

/**
 * `status.json` for the approved revision `approvedSha`: its one task `in-review` on the build pull
 * request `PR` at `BUILD_HEAD`, as the scheduler records it once the build opened it. `overrides`
 * bends the task, for a round past the cap.
 */
function statusText(approvedSha: string, overrides: Partial<TaskStatus> = {}): BuildStatus {
  return {
    version: 1,
    board_sha: approvedSha,
    state: "building",
    stopped: null,
    sandbox_ms: 0,
    budget_ms: BOARD_BUDGET_MS,
    handled_resume: null,
    tasks: [
      {
        id: "t01",
        state: "in-review",
        attempt: 1,
        failures: 0,
        fix_rounds: 0,
        conflict_rounds: 0,
        fix_rounds_given_back: 0,
        conflict_rounds_given_back: 0,
        fix_cause: null,
        pr: PR,
        head: BUILD_HEAD,
        reason: null,
        ...overrides,
      },
    ],
  };
}

/**
 * Seeds the issue's approved board on `factory/plan-7`, in the App's own commits as the planner
 * and the approval leave it: `board.json`, then `approval.json` on top, then the status the
 * scheduler wrote. Returns the approved revision the scheduler and the build's runs name.
 */
async function seedApprovedBoard(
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
 * The repository, its default branch, the issue the board is on, and who can push: the maintainer
 * can, the outsider cannot. The default branch holds no `.agents/policy.json`, so the factory's
 * policy is its own.
 */
async function seedRepository(): Promise<void> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission(MAINTAINER.login, "admin");
  github.seedPermission(OUTSIDER.login, "read");
  const head = await github.seedCommit({
    message: "Seed the repository",
    files: { "AGENTS.md": "# Agents\n" },
  });
  github.seedBranch("main", head);
  github.seedIssue({
    number: ISSUE,
    title: "Add a page",
    body: "Plan this.",
    user: MAINTAINER.login,
  });
}

/** A build pull request from `factory/build-7-<task>`, opened by the App, at `headSha`. */
function seedBuildPull(number: number, task: string, headSha: string): void {
  fakeGitHub().seedPullRequest({
    number,
    title: `Build ${task}`,
    head: buildBranch(ISSUE, task),
    headSha,
    files: [
      {
        filename: "apps/website/src/page.ts",
        status: "added",
        additions: 1,
        deletions: 0,
        changes: 1,
      },
    ],
  });
}

/** An `issue_comment.created` delivery for `comment` on pull request `pr`, by `sender`. */
function fixDelivery(
  deliveryId: string,
  pr: number,
  comment: { id: number; body: string },
  sender: { login: string; type: string },
): Delivery {
  return {
    event: "issue_comment",
    deliveryId,
    payload: {
      action: "created",
      sender,
      repository: { full_name: REPO },
      issue: { number: pr, state: "open", user: MAINTAINER, labels: [], pull_request: {} },
      comment: { id: comment.id, body: comment.body, user: sender },
    },
  };
}

/** The review run's trigger for a `/fix` delivery (`route()` in `src/review/webhook.ts`). */
function fixTrigger(
  deliveryId: string,
  pr: number,
  comment: number,
  commenter: string,
): ReviewTrigger {
  return { pr, kind: "fix-command", deliveryId, commenter, comment };
}

/** The advance the review run hands the issue's plan agent (`#fixCommand()` in `src/review/workflow.ts`). */
function advanceTrigger(reviewRun: string, pr: number, comment: number): PlanTrigger {
  return {
    issue: ISSUE,
    kind: "advance",
    reason: "fix-request",
    sender: MAINTAINER.login,
    comment,
    pr,
    deliveryId: `${reviewRun}-fix`,
  };
}

/** The fix round the scheduler dispatches for the writer's `/fix` on `PR`. */
function writerRound(approvedSha: string, comment: number): BuildTrigger {
  return {
    issue: ISSUE,
    task: "t01",
    kind: "fix",
    attempt: 1,
    round: 1,
    cause: "writer",
    comment,
    pr: PR,
    head: BUILD_HEAD,
    board: approvedSha,
  };
}

/** The bodies of the comments the factory (`oxc-factory[bot]`) posted on `number`. */
function factoryComments(number: number): string[] {
  return (fakeGitHub().issue(number)?.comments ?? [])
    .filter((comment) => comment.user.type === "Bot")
    .map((comment) => comment.body);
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
  // The advance hides the earlier notices once nothing is asked; a write after the dispatch too.
  await m.mockStepResult({ name: "minimize-asks" }, "mocked");
}

describe("a writer's /fix on a build pull request", () => {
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

  /** `trackRun()`, kept for the test's end. */
  async function openRun<Params>(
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

  it("starts the build's writer fix round: review routes it, the scheduler grants it", async () => {
    const github = fakeGitHub();
    await seedRepository();
    const { approvedSha } = await seedApprovedBoard((sha) => statusText(sha));
    seedBuildPull(PR, "t01", BUILD_HEAD);
    const comment = github.seedComment(PR, { body: `/fix ${FIX_TEXT}`, user: MAINTAINER.login });

    const review = fixTrigger(DELIVERY, PR, comment.id, MAINTAINER.login);
    const advance = advanceTrigger(reviewRunId(review), PR, comment.id);
    const reviewRun = await openRun<ReviewTrigger>("REVIEW_WORKFLOW", reviewRunId(review));
    const planRun = await openRun<PlanTrigger>(
      "PLAN_WORKFLOW",
      planRunId(advance),
      mockAfterDispatch,
    );
    const buildRun = await openRun<BuildTrigger>(
      "BUILD_WORKFLOW",
      buildRunId(writerRound(approvedSha, comment.id)),
    );

    const response = await post(fixDelivery(DELIVERY, PR, comment, MAINTAINER));

    // The delivery reached the pull request's review agent, which started the run its trigger names.
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ disposition: "started", id: reviewRunId(review) });

    // The review run read the pull request and the comment live, and handed the board an advance.
    await reviewRun.waitForStatus("complete");
    expect(await reviewRun.output()).toEqual({
      status: "fix",
      outcome: "routed",
      reason: `handed to #${ISSUE} t01`,
    });

    // The scheduler's advance named the round: the writer's cause, the comment the round must read
    // again, and the pull request at the head it recorded.
    const advanced = (await planRun.step("advance")) as { kind: string; actions: Action[] };
    expect(advanced).toMatchObject({
      kind: "ok",
      actions: [
        {
          kind: "fix",
          task: "t01",
          attempt: 1,
          round: 1,
          cause: "writer",
          comment: comment.id,
          pr: PR,
          head: BUILD_HEAD,
          board: approvedSha,
        },
      ],
    });
    await planRun.step("advance-dispatch");
    await planRun.waitForStatus("complete");

    // The round is the run `buildRunId()` names, and its load-task read the writer's request again.
    expect(await buildRun.step("load-task")).toMatchObject({
      kind: "ok",
      fix: { cause: "writer", pr: PR, head: BUILD_HEAD, request: FIX_TEXT },
    });

    // The status the advance wrote records the round, so a repeated dispatch starts nothing new.
    const status = JSON.parse(github.fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}") as BuildStatus;
    expect(status.tasks[0]).toMatchObject({
      state: "fixing",
      attempt: 1,
      fix_rounds: 1,
      fix_cause: "writer",
      pr: PR,
      head: BUILD_HEAD,
    });
    // The comment was read by id from GitHub, never taken from the delivery's copy.
    expect(github.requests).toContainEqual({
      method: "GET",
      url: `${API}/repos/${REPO}/issues/comments/${comment.id}`,
    });

    // Its sandbox is not scripted: the round is stopped where the test read it.
    await buildRun.terminate();
  }, 90_000);

  it("starts no fix round for a /fix from someone who cannot push", async () => {
    const github = fakeGitHub();
    await seedRepository();
    await seedApprovedBoard((sha) => statusText(sha));
    seedBuildPull(PR, "t01", BUILD_HEAD);
    const comment = github.seedComment(PR, { body: `/fix ${FIX_TEXT}`, user: OUTSIDER.login });

    const review = fixTrigger(OUTSIDER_DELIVERY, PR, comment.id, OUTSIDER.login);
    const reviewRun = await openRun<ReviewTrigger>("REVIEW_WORKFLOW", reviewRunId(review));
    const plans = await openAll("PLAN_WORKFLOW");
    const builds = await openAll("BUILD_WORKFLOW");

    await post(fixDelivery(OUTSIDER_DELIVERY, PR, comment, OUTSIDER));

    // The live check on the comment's author refused the request: the review run answered on the
    // pull request, and the board was never handed an advance, so no round starts. (An idle review
    // queue starts the trigger and its run makes the check; the queue's own check drops a `/fix`
    // while it holds a run, which `decide()`'s unit tests show.)
    await reviewRun.waitForStatus("complete");
    expect(await reviewRun.output()).toMatchObject({
      status: "fix",
      outcome: "answered",
      reason: expect.stringContaining("cannot push"),
    });
    expect(await plans.get()).toHaveLength(0);
    expect(await builds.get()).toHaveLength(0);

    // The check was live, and the answer is the fixed phrase: never the writer's words.
    expect(github.requests).toContainEqual({
      method: "GET",
      url: `${API}/repos/${REPO}/collaborators/${OUTSIDER.login}/permission`,
    });
    const answered = factoryComments(PR).join("\n");
    expect(answered).toContain(fixRefusalBody("no-push"));
    expect(answered).not.toContain(FIX_TEXT);
  }, 60_000);

  it("starts nothing for a /fix past MAX_FIX_ROUNDS, and answers on the pull request", async () => {
    const github = fakeGitHub();
    await seedRepository();
    await seedApprovedBoard((sha) => statusText(sha, { fix_rounds: MAX_FIX_ROUNDS }));
    seedBuildPull(PR, "t01", BUILD_HEAD);
    const comment = github.seedComment(PR, { body: `/fix ${FIX_TEXT}`, user: MAINTAINER.login });

    const review = fixTrigger(CAP_DELIVERY, PR, comment.id, MAINTAINER.login);
    const advance = advanceTrigger(reviewRunId(review), PR, comment.id);
    const reviewRun = await openRun<ReviewTrigger>("REVIEW_WORKFLOW", reviewRunId(review));
    const planRun = await openRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(advance));
    const builds = await openAll("BUILD_WORKFLOW");

    await post(fixDelivery(CAP_DELIVERY, PR, comment, MAINTAINER));

    await reviewRun.waitForStatus("complete");
    // The scheduler read the task's status, found its rounds used, and refused the request.
    expect(await planRun.step("advance")).toMatchObject({
      kind: "ok",
      actions: [{ kind: "fix-refused", pr: PR, reason: "cap" }],
    });
    await planRun.waitForStatus("complete");
    expect(await builds.get()).toHaveLength(0);

    const answered = factoryComments(PR).join("\n");
    expect(answered).toContain(fixRefusalBody("cap"));
    expect(answered).not.toContain(FIX_TEXT);
  }, 90_000);

  it("starts nothing for a /fix on a pull request the status does not name", async () => {
    const github = fakeGitHub();
    await seedRepository();
    await seedApprovedBoard((sha) => statusText(sha));
    seedBuildPull(PR, "t01", BUILD_HEAD);
    // Another build pull request, from a task the board does not have: no status names it.
    seedBuildPull(OTHER_PR, "t02", OTHER_HEAD);
    const comment = github.seedComment(OTHER_PR, {
      body: `/fix ${FIX_TEXT}`,
      user: MAINTAINER.login,
    });

    const review = fixTrigger(NO_TASK_DELIVERY, OTHER_PR, comment.id, MAINTAINER.login);
    const advance = advanceTrigger(reviewRunId(review), OTHER_PR, comment.id);
    const reviewRun = await openRun<ReviewTrigger>("REVIEW_WORKFLOW", reviewRunId(review));
    const planRun = await openRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(advance));
    const builds = await openAll("BUILD_WORKFLOW");

    await post(fixDelivery(NO_TASK_DELIVERY, OTHER_PR, comment, MAINTAINER));

    await reviewRun.waitForStatus("complete");
    expect(await planRun.step("advance")).toMatchObject({
      kind: "ok",
      actions: [{ kind: "fix-refused", pr: OTHER_PR, reason: "no-task" }],
    });
    await planRun.waitForStatus("complete");
    expect(await builds.get()).toHaveLength(0);

    const answered = factoryComments(OTHER_PR).join("\n");
    expect(answered).toContain(fixRefusalBody("no-task"));
    expect(answered).not.toContain(FIX_TEXT);
  }, 90_000);

  it("answers held to a /fix on a held task that links nothing", async () => {
    const github = fakeGitHub();
    await seedRepository();
    seedBuildPull(PR, "t01", BUILD_HEAD);
    // The writer's request comes before the comment that holds the task, so it answers nothing.
    const comment = github.seedComment(PR, { body: `/fix ${FIX_TEXT}`, user: MAINTAINER.login });
    const holding = github.seedComment(ISSUE, { body: "Hold: t01", user: MAINTAINER.login });
    await seedApprovedBoard((sha) =>
      statusText(sha, {
        held: { comment: holding.id, author: MAINTAINER.login, outcome: null },
      }),
    );

    const review = fixTrigger(HELD_DELIVERY, PR, comment.id, MAINTAINER.login);
    const advance = advanceTrigger(reviewRunId(review), PR, comment.id);
    const reviewRun = await openRun<ReviewTrigger>("REVIEW_WORKFLOW", reviewRunId(review));
    const planRun = await openRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(advance));
    const builds = await openAll("BUILD_WORKFLOW");

    await post(fixDelivery(HELD_DELIVERY, PR, comment, MAINTAINER));

    await reviewRun.waitForStatus("complete");
    // The scheduler read the task's hold, and answered the request in its own phrase.
    expect(await planRun.step("advance")).toMatchObject({
      kind: "ok",
      actions: [{ kind: "fix-refused", pr: PR, reason: "held" }],
    });
    await planRun.waitForStatus("complete");
    expect(await builds.get()).toHaveLength(0);
    // The hold stands, and the task is still in review.
    const status = JSON.parse(github.fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}") as BuildStatus;
    expect(status.tasks[0]).toMatchObject({
      state: "in-review",
      held: { comment: holding.id, outcome: null },
    });

    const answered = factoryComments(PR).join("\n");
    expect(answered).toContain(fixRefusalBody("held"));
    expect(answered).not.toContain(FIX_TEXT);
  }, 90_000);

  it("lifts a hold for a /fix written after the comment that holds the task", async () => {
    const github = fakeGitHub();
    await seedRepository();
    seedBuildPull(PR, "t01", BUILD_HEAD);
    // The holding comment comes first: the writer's `/fix` answers it, so the round runs.
    const holding = github.seedComment(ISSUE, { body: "Hold: t01", user: MAINTAINER.login });
    const comment = github.seedComment(PR, { body: `/fix ${FIX_TEXT}`, user: MAINTAINER.login });
    const { approvedSha } = await seedApprovedBoard((sha) =>
      statusText(sha, {
        held: { comment: holding.id, author: MAINTAINER.login, outcome: null },
      }),
    );

    const review = fixTrigger(ANSWERED_DELIVERY, PR, comment.id, MAINTAINER.login);
    const advance = advanceTrigger(reviewRunId(review), PR, comment.id);
    const reviewRun = await openRun<ReviewTrigger>("REVIEW_WORKFLOW", reviewRunId(review));
    const planRun = await openRun<PlanTrigger>(
      "PLAN_WORKFLOW",
      planRunId(advance),
      mockAfterDispatch,
    );
    const buildRun = await openRun<BuildTrigger>(
      "BUILD_WORKFLOW",
      buildRunId(writerRound(approvedSha, comment.id)),
    );

    await post(fixDelivery(ANSWERED_DELIVERY, PR, comment, MAINTAINER));

    await reviewRun.waitForStatus("complete");
    // The hold lifts for the advance that reads the request, and the writer's round starts.
    expect(await planRun.step("advance")).toMatchObject({
      kind: "ok",
      actions: [
        {
          kind: "fix",
          task: "t01",
          attempt: 1,
          round: 1,
          cause: "writer",
          comment: comment.id,
          pr: PR,
          head: BUILD_HEAD,
          board: approvedSha,
        },
      ],
    });
    await planRun.step("advance-dispatch");
    await planRun.waitForStatus("complete");
    expect(await buildRun.step("load-task")).toMatchObject({
      kind: "ok",
      fix: { cause: "writer", pr: PR, head: BUILD_HEAD, request: FIX_TEXT },
    });
    const status = JSON.parse(github.fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}") as BuildStatus;
    expect(status.tasks[0]).toMatchObject({ state: "fixing", fix_cause: "writer", pr: PR });
    // No refusal was posted: the request was answered by the round it asked for.
    expect(factoryComments(PR).join("\n")).not.toContain(fixRefusalBody("held"));
    await buildRun.terminate();
  }, 90_000);
});
