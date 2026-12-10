/**
 * The plan Workflow in workerd: full `plan: run`s from load-direction to cleanup, started the way
 * production starts them (through the plan agent, on the real `PLAN_WORKFLOW` binding), with every
 * step running over the real Workflows step machinery.
 *
 * This test pins F6 in workerd: `trackSteps()` (`src/plan/track-steps.ts`) used to call a step
 * method through `Function.prototype.apply`, which on the Workflows RPC stub names a remote
 * method `apply` and fails ("The RPC receiver does not implement the method \"apply\"") on the
 * first `step.do`, so the plan run never reached its board write. Restore that call in
 * `trackSteps()` and this test fails; the Node test beside `track-steps.ts` only simulates the
 * stub, while here the steps are the real Workflows ones.
 *
 * It also covers the questions round: a planner that asks a design question publishes a questions
 * revision and plans no task, and one that asks none plans the tasks in the same conversation. The
 * fakes answer the outside world: GitHub (`fakes/github.ts`), the model (`fakes/model.ts`) and the
 * sandbox container (`fakes/container.ts`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { BOARD_FILE } from "../../plan/board.ts";
import { planBranch } from "../../plan/branch.ts";
import { planRunId, statusMarker, type PlanTrigger } from "../../plan/webhook.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import { reset, setupFakes, startRun, teardownFakes } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const ISSUE = 7;
const API = "https://api.github.com";
/** A phrase of the questions step's prompt, which the plan step's turn follows in the conversation. */
const DESIGN_TEST = "decide whether the plan depends on a design decision";

/** A plan `checkPlan()` accepts: one small task, no questions, under the status comment's caps. */
const PLAN = {
  summary: "Add a page to the website.",
  tasks: [
    {
      id: "t01",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page.",
      done: ["the page is served"],
      size: "S" as const,
    },
  ],
  questions: [],
  out_of_scope: [],
};

/** The questions round the planner returns when the plan needs no design decision. */
const NO_QUESTIONS = { summary: "Add a page to the website.", questions: [], outline: [] };

/** The questions round it returns when a design decision decides the task list. */
const DESIGN_QUESTIONS = {
  summary: "Add a page to the website, once how it is served is decided.",
  questions: [
    {
      id: "q1",
      text: "Should the page be static or rendered on the server?",
      options: ["Static", "Server-rendered"],
      recommended: "a",
    },
  ],
  outline: ["Add the page's route", "Add the page's content"],
};

/** A plan run's trigger: one delivery per run, since a run id names its instance. */
function planTrigger(deliveryId: string): PlanTrigger {
  return { issue: ISSUE, kind: "plan", deliveryId, labeler: "maintainer" };
}

/** An approval run's trigger, as `plan: approved` added by the same writer would make it. */
function approveTrigger(deliveryId: string): PlanTrigger {
  return { issue: ISSUE, kind: "approve", deliveryId, labeler: "maintainer" };
}

// One delivery per run: a run id names its instance, and an instance runs once.
const TRIGGER = planTrigger("delivery-1");
const QUESTIONS_RUN = planTrigger("delivery-2");
const APPROVE_PLAN = planTrigger("delivery-3");
const APPROVE = approveTrigger("delivery-4");

describe("the plan Workflow", () => {
  let head = "";

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    head = await github.seedCommit({
      message: "Seed the repository",
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
        "apps/website/src/index.ts": "export {};\n",
      },
    });
    github.seedBranch("main", head);
    fakeSandbox().scriptPrepare({ headSha: head });
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: "A direction",
      body: "Plan this.",
      labels: ["plan: run"],
      events: [{ event: "labeled", label: "plan: run", actor: "maintainer" }],
    });
    // The questions round first, then the plan, as the run asks for them: `when` tells the two
    // turns apart, since the fake serves an answer with no `times` to every call it fits.
    fakeModel().answer(
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      {
        when: "Read the code you need, then return the plan.",
        toolCalls: [{ name: "think_final_answer", args: PLAN }],
      },
    );
  });

  it("runs a plan from load-direction to cleanup, and writes its board, status and labels", async () => {
    const run = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(TRIGGER),
      params: TRIGGER,
    });

    // load-direction reads the issue and its label from the fake GitHub. With F6's bug in
    // `trackSteps()`, this first step never finishes: the run errors on its own RPC call.
    const loaded = (await run.step("load-direction")) as {
      direction: { title: string; pin: { sha256: string } };
      boardTip: string | null;
    };
    expect(loaded.direction.title).toBe("A direction");
    expect(loaded.direction.pin.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(loaded.boardTip).toBeNull();
    // prepare cloned the default branch's head through the fake sandbox.
    expect(await run.step("prepare")).toEqual({ headSha: head, baseSha: head });
    expect(fakeSandbox().starts).toHaveLength(1);
    expect(fakeSandbox().ran(/ clone --depth=1 /)).toHaveLength(1);
    // The policy, root and skill are read through the API at that commit.
    expect(await run.step("read-policy")).toMatchObject({ ok: true });
    expect(await run.step("read-skill")).toContain("Plan it.");
    // The questions round: a real `step.prompt`, answered by the fake model, which asks no design
    // question, so the run goes on to the plan.
    expect(await run.step("questions:submit")).toEqual({ submissionId: expect.any(String) });
    expect(await run.step("validate-questions")).toMatchObject({ ok: true, revision: null });
    // The planner's turn: a real `step.prompt`, answered by the fake model.
    expect(await run.step("plan:submit")).toEqual({ submissionId: expect.any(String) });
    // validate-plan runs on the turn's answer: the model call the fake answered came first.
    expect(await run.step("validate-plan")).toMatchObject({ ok: true });
    // Both turns, in one conversation: the plan turn saw the questions round's prompt and answer.
    expect(fakeModel().requests).toHaveLength(2);
    const [asked, planned] = fakeModel().requests;
    expect(asked?.lastUserText).toContain(DESIGN_TEST);
    expect(planned?.lastUserText).toContain("A direction");
    expect(planned?.lastUserText).not.toContain(DESIGN_TEST);
    const messages = planned?.body.messages ?? [];
    expect(messages.length).toBeGreaterThan(asked?.body.messages?.length ?? 0);
    expect(messages.filter((message) => message.role === "user")).toHaveLength(2);
    const published = (await run.step("publish-board")) as { ok: boolean; sha: string };
    expect(published.ok).toBe(true);

    await run.waitForStatus("complete");
    expect(await run.output()).toEqual({
      status: "published",
      sha: published.sha,
      tasks: 1,
      comment: expect.any(String),
    });

    // The board branch holds the plan the fake model answered, on top of the head it planned.
    const board = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    expect(board).not.toBeNull();
    const written = JSON.parse(board ?? "") as {
      issue: number;
      plan_run: string;
      base_sha: string;
      phase?: string;
      tasks: { id: string }[];
    };
    expect(written).toMatchObject({ issue: ISSUE, plan_run: run.id, base_sha: head });
    expect(written.phase).toBeUndefined();
    expect(written.tasks.map((task) => task.id)).toEqual(["t01"]);
    expect(fakeGitHub().branchTip(planBranch(ISSUE))).toBe(published.sha);

    // The status comment and the run's own comment are on the issue, and the labels say it
    // waits for a person's approval.
    const issue = fakeGitHub().issue(ISSUE);
    const bodies = issue?.comments.map((comment) => comment.body).join("\n") ?? "";
    expect(bodies).toContain(statusMarker(ISSUE));
    // A board without the new fields renders as the tasks revision it is: the task table, the
    // quotable task line and how to approve it, and no outline.
    const status =
      issue?.comments.find((comment) => comment.body.includes(statusMarker(ISSUE)))?.body ?? "";
    expect(status).toContain("| Task | Title | Depends on | Size | Build | Merge |");
    expect(status).toContain("\n\nTask t01: Add the page\n\n");
    expect(status).toContain("To approve this revision, someone who can push adds the");
    expect(status).not.toContain("#### Outline");
    const labels = issue?.labels.map((label) => label.name) ?? [];
    expect(labels).toContain("plan: ready");
    expect(labels).not.toContain("plan: run");
    expect(labels).not.toContain("plan: planning");

    // Every write went through GitHub: the comment, the labels, and the branch move.
    const requests = fakeGitHub().requests;
    expect(requests).toContainEqual({
      method: "POST",
      url: `${API}/repos/${REPO}/issues/${ISSUE}/comments`,
    });
    expect(requests).toContainEqual({
      method: "POST",
      url: `${API}/repos/${REPO}/issues/${ISSUE}/labels`,
    });
    expect(requests).toContainEqual({ method: "POST", url: `${API}/graphql` });
    // Cleanup destroyed the sandbox prepare started.
    expect(fakeSandbox().destroys).toBe(1);

    await run.dispose();
  }, 90_000);

  it("publishes a questions revision when the planner asks a design question", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: DESIGN_QUESTIONS }] },
    ]);
    const run = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(QUESTIONS_RUN),
      params: QUESTIONS_RUN,
    });

    expect(await run.step("questions:submit")).toEqual({ submissionId: expect.any(String) });
    expect(await run.step("validate-questions")).toMatchObject({
      ok: true,
      revision: {
        summary: DESIGN_QUESTIONS.summary,
        outline: DESIGN_QUESTIONS.outline,
        questions_round: 1,
        questions: [
          {
            id: "q1",
            text: DESIGN_QUESTIONS.questions[0]!.text,
            options: { a: "Static", b: "Server-rendered" },
            recommended: "a",
            kind: "design",
          },
        ],
      },
    });
    const published = (await run.step("publish-board")) as { ok: boolean; sha: string };
    expect(published.ok).toBe(true);

    await run.waitForStatus("complete");
    // No task is planned: the questions come first, and no planner turn follows the round.
    expect(await run.output()).toEqual({
      status: "published",
      sha: published.sha,
      tasks: 0,
      comment: expect.any(String),
    });
    expect(fakeModel().requests).toHaveLength(1);
    expect(fakeModel().requests[0]?.lastUserText).toContain(DESIGN_TEST);

    // The board is a questions revision: its summary, outline, one design question, no tasks, and
    // the question's recommendation recorded as its answer.
    const board = JSON.parse(fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE) ?? "") as {
      phase?: string;
      questions_round?: number;
      outline?: string[];
      tasks: unknown[];
      questions: unknown[];
      answers: { question: string; kind: string; option: string; by: string | null }[];
    };
    expect(board.phase).toBe("questions");
    expect(board.questions_round).toBe(1);
    expect(board.outline).toEqual(DESIGN_QUESTIONS.outline);
    expect(board.tasks).toEqual([]);
    expect(board.questions).toEqual([
      {
        id: "q1",
        text: DESIGN_QUESTIONS.questions[0]!.text,
        options: { a: "Static", b: "Server-rendered" },
        recommended: "a",
        kind: "design",
      },
    ]);
    expect(board.answers).toEqual([
      {
        question: "q1",
        asked_at: expect.any(String),
        kind: "recommended",
        option: "a",
        text: null,
        by: null,
        at: null,
        comment: null,
      },
    ]);

    // It waits for answers, not for an approval: `plan: ready` is on, so answer triggers route.
    const issue = fakeGitHub().issue(ISSUE);
    const labels = issue?.labels.map((label) => label.name) ?? [];
    expect(labels).toContain("plan: ready");
    expect(labels).not.toContain("plan: run");
    const bodies = issue?.comments.map((comment) => comment.body).join("\n") ?? "";
    expect(bodies).toContain(statusMarker(ISSUE));
    expect(bodies).toContain("Question q1:");
    // The status comment shows the questions revision as it is: the summary, the outline and the
    // questions, and how a writer answers them — no task table, task line or approval.
    const status =
      issue?.comments.find((comment) => comment.body.includes(statusMarker(ISSUE)))?.body ?? "";
    expect(status).toContain(DESIGN_QUESTIONS.summary);
    expect(status).toContain("#### Outline");
    for (const line of DESIGN_QUESTIONS.outline) expect(status).toContain(`- ${line}`);
    expect(status).toContain(
      "\nQuestion q1: Should the page be static or rendered on the server?\n",
    );
    expect(status).toContain("- [x] **q1 a.** Static (recommended)");
    expect(status).toContain("The factory records each answer");
    expect(status).toContain("once every design question has a writer's answer");
    expect(status).not.toContain("| Task | Title |");
    expect(status).not.toContain("Task t01:");
    expect(status).not.toContain("To approve this revision");
    expect(status).not.toContain("plan: approved");

    await run.dispose();
  }, 90_000);

  it("refuses to approve a questions revision", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: DESIGN_QUESTIONS }] },
    ]);
    const plan = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(APPROVE_PLAN),
      params: APPROVE_PLAN,
    });
    await plan.waitForStatus("complete");
    await plan.dispose();

    // `plan: approved` added after the questions revision was committed, as a writer would.
    const issue = fakeGitHub().issue(ISSUE);
    if (issue === undefined) throw new Error("the issue is missing");
    issue.labels.push({ name: "plan: approved", color: "ededed", description: "" });
    issue.events.push({
      id: 999_999,
      event: "labeled",
      actor: { login: "maintainer", id: 1, type: "User" },
      createdAt: new Date(Date.now() + 60_000).toISOString(),
      label: "plan: approved",
    });

    const run = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(APPROVE),
      params: APPROVE,
    });
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({
      status: "label-refused",
      reason: "answer the questions; the factory plans the tasks next",
    });
    // The label goes, so the approval can be added again once the tasks are planned.
    const labels =
      fakeGitHub()
        .issue(ISSUE)
        ?.labels.map((label) => label.name) ?? [];
    expect(labels).not.toContain("plan: approved");
    // No approval was recorded on the board branch.
    expect(fakeGitHub().fileOn(planBranch(ISSUE), "approval.json")).toBeNull();
    const bodies = fakeGitHub()
      .issue(ISSUE)
      ?.comments.map((comment) => comment.body)
      .join("\n");
    expect(bodies).toContain("answer the questions; the factory plans the tasks next");

    await run.dispose();
  }, 120_000);
});
