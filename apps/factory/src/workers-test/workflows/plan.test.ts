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
 *
 * And the runs' filing (`src/filing/`), on a repository that turns `agents.self_filing` on and on
 * one that leaves it off: the advance's filing step files a task it gave up on through the one
 * helper and reports the issue back, every advance keeps its board in the filing object's registry
 * until the board is done or its issue is closed, a planner failure files once from mark-failed,
 * and a filing error is logged and fails nothing.
 *
 * And the settled list (`carrySettled()`): an answered question rides `settled` while `questions`
 * asks only what is still open, a quote-reply of a settled line reopens it in place and re-plans
 * (alone, and beside a detail tick in one run), the plan step refuses a reword no writer's comment
 * asked for, and an unrecorded reopen blocks an approval. A re-plan of an approved board settles
 * its remaining recommendations as the approver's `accepted` answers, at the approval time, and
 * both prompts say the board was approved: an approval recorded by this run's own approval run,
 * and one whose `approval.json` predates the carry, settle the same way.
 *
 * And the picks (`carriedPicks()`): a plan's own pick is stamped with the board's `planned_at` as
 * its `asked_at` and shown in the status comment, a writer's quote-reply of its line records the
 * value with `replan: true`, the comment re-renders with the answer, and the re-plan carries the
 * answered pick onto a tasks revision and onto a questions revision. An unrecorded pick answer
 * blocks an approval, which names the pick.
 */
import { loadSkillCatalog } from "agents/skills";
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
import { filingAgent, reviewAgent } from "../../agents.ts";
import type { CaptainAgent } from "../../captain/agent.ts";
import { captainDeliveryId, captainProof } from "../../captain/command.ts";
import { replyMarker } from "../../captain/report.ts";
import { sha256Hex } from "../../captain/webhook.ts";
import type { BuildAgent } from "../../build/agent.ts";
import type { BuildResult } from "../../build/outcome.ts";
import type { FailureWhy, TaskProgress } from "../../build/progress.ts";
import { currentRunId } from "../../build/trigger.ts";
import type { FilingAgent } from "../../filing/agent.ts";
import { SELF_FILED_LABEL } from "../../filing/labels.ts";
import {
  buildFailureReport,
  mainRedReport,
  planFailureReport,
  reportKey,
} from "../../filing/report.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { planBoxLine, type Choice, type Tick } from "../../plan/answers.ts";
import { APPROVAL_FILE, BOARD_FILE, checkBoard, validatePlan } from "../../plan/board.ts";
import { NO_POLICY } from "../../policy.ts";
import { TOOL_CALL_NUDGE } from "../../tool-choice.ts";
import {
  planBranch,
  readApprovedBoard,
  readHistory,
  writeRevision,
  writeStatus,
} from "../../plan/branch.ts";
import { BOARD_BUDGET_MS, MAX_RETRIES } from "../../plan/schedule.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "../../plan/status.ts";
import { BUG_HAND_OFF } from "../../plan/implement.ts";
import { planRunId, statusMarker, type BugTrigger, type PlanTrigger } from "../../plan/webhook.ts";
import { REVIEW_QUEUED } from "../../status/events.ts";
import { statusCommentMarker } from "../../status/owner.ts";
import { buildBranch } from "../../branches.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub, type FakeComment } from "../fakes/github.ts";
import { fakeModel, systemText } from "../fakes/model.ts";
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
const ISSUE = 7;
/** The bug issue the triage agent hands over: no `plan:` label, no board branch. */
const BUG_ISSUE = 78;
const BUG_TITLE = "The logs script crashes with --dry-run";
const BUG_SUMMARY = "The logs script crashes when it is asked for a dry run.";
const BUG_EVIDENCE = "TypeError: Cannot read properties of undefined (reading 'length')";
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

/**
 * A plan `checkPlan()` accepts that carries the answered design question as the tasks run's
 * planner re-asks it: the same words, with its kind, and the tasks planned on its answer.
 */
const TASKS_PLAN = {
  summary: "Add a page to the website, served statically.",
  tasks: [
    {
      id: "t01",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page, served statically.",
      done: ["the page is served"],
      size: "S" as const,
    },
  ],
  questions: [
    {
      id: "q1",
      text: DESIGN_QUESTIONS.questions[0]!.text,
      options: ["Static", "Server-rendered"],
      recommended: "a" as const,
      kind: "design" as const,
    },
  ],
  out_of_scope: [],
};

/**
 * A plan `checkPlan()` accepts whose one detail question names t01: its brief follows the
 * question ("per q1") rather than baking the recommendation in, so a writer's answer is what the
 * build reads.
 */
const DETAIL_PLAN = {
  summary: "Add a page to the website.",
  tasks: [
    {
      id: "t01",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page, its route named per q1.",
      done: ["the page is served"],
      size: "S" as const,
    },
  ],
  questions: [
    {
      id: "q1",
      text: "Which name should the page's route use?",
      options: ["/about", "/team"],
      recommended: "a" as const,
      kind: "detail" as const,
      tasks: ["t01"],
    },
  ],
  out_of_scope: [],
};

/**
 * The value a planner picked for an open ask it could not ask about: one of `PlanPick`, which a
 * writer answers by quote-replying its line.
 */
const PICK = {
  id: "p1",
  task: "t01",
  value: "/about",
  follows: "the page's route, which the direction leaves open",
  reason: "the direction's example names /about",
};

/** A plan `checkPlan()` accepts whose one task carries the value the planner picked. */
const PICK_PLAN = { ...PLAN, picks: [PICK] };

/**
 * `PICK_PLAN` planned on the value a writer gave p1: the plan returns no pick again, and the
 * factory carries the answered one onto the revision.
 */
const PICK_ANSWERED_PLAN = {
  ...PLAN,
  summary: "Add a page to the website at /contact.",
  tasks: [{ ...PLAN.tasks[0]!, brief: "Add the page at /contact." }],
};

/** The line the status comment shows a pick's value on, which a writer quote-replies to answer. */
const PICK_LINE = `Pick p1: t01 — /about (from ${PICK.follows}): ${PICK.reason}`;

/** A second round's design question, asked over a board whose q1 a writer answered. */
const SECOND_ROUND = {
  summary: "Add a page to the website, once its route is decided.",
  questions: [
    {
      id: "q2",
      text: "Which route should the page use?",
      options: ["/page", "/pages"],
      recommended: "a",
    },
  ],
  outline: ["Add the page's route"],
};

/** A first round's three design questions: as many as a round may ask. */
const ROUND_ONE = {
  summary: "Add a page to the website, once three decisions are made.",
  questions: [
    {
      id: "q1",
      text: "Should the page be static or rendered?",
      options: ["Static", "Rendered"],
      recommended: "a",
    },
    {
      id: "q2",
      text: "Which route should the page use?",
      options: ["/page", "/pages"],
      recommended: "a",
    },
    {
      id: "q3",
      text: "Which title should the page show?",
      options: ["Page", "Pages"],
      recommended: "a",
    },
  ],
  outline: ["Add the page"],
};

/** A second round's two more design questions, over a board whose first three are answered. */
const ROUND_TWO = {
  summary: "Add a page to the website, once two more decisions are made.",
  questions: [
    {
      id: "q4",
      text: "Should the page link the docs?",
      options: ["Link", "No link"],
      recommended: "a",
    },
    {
      id: "q5",
      text: "Should the page show a date?",
      options: ["Date", "No date"],
      recommended: "a",
    },
  ],
  outline: ["Add the page", "Add the page's docs link"],
};

/**
 * A plan over a board whose five design questions a writer answered: it asks a sixth, detail, and
 * lets the answered five ride the settled list.
 */
const SIXTH_PLAN = {
  summary: "Add a page to the website, served statically.",
  tasks: [
    {
      id: "t01",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page, its route named per q6.",
      done: ["the page is served"],
      size: "S" as const,
    },
  ],
  questions: [
    {
      id: "q6",
      text: "Which name should the page's route use?",
      options: ["/about", "/team"],
      recommended: "a" as const,
      kind: "detail" as const,
      tasks: ["t01"],
    },
  ],
  out_of_scope: [],
};

/**
 * `TASKS_PLAN`, its answered question asked in other words: a reword no writer's comment asked
 * for, which the plan step refuses.
 */
const REWORDED_PLAN = {
  ...TASKS_PLAN,
  questions: [
    {
      ...TASKS_PLAN.questions[0]!,
      text: "Should the page be served statically, or rendered on each request?",
    },
  ],
};

/**
 * A plan that carries the answered design question as it was asked and adds a detail question on
 * t01, so a writer can tick one while another reopens the settled question.
 */
const SETTLED_AND_DETAIL_PLAN = {
  summary: "Add a page to the website, served statically.",
  tasks: [
    {
      id: "t01",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page, its route named per q2.",
      done: ["the page is served"],
      size: "S" as const,
    },
  ],
  questions: [
    {
      id: "q1",
      text: DESIGN_QUESTIONS.questions[0]!.text,
      options: ["Static", "Server-rendered"],
      recommended: "a" as const,
      kind: "design" as const,
    },
    {
      id: "q2",
      text: "Which name should the page's route use?",
      options: ["/about", "/team"],
      recommended: "a" as const,
      kind: "detail" as const,
      tasks: ["t01"],
    },
  ],
  out_of_scope: [],
};

/**
 * A plan `checkPlan()` accepts with three tasks: t02 depends on t01, and t03 shares no path with
 * either, so a carry re-plan whose feedback names t01 reaches t02 and never t03. Its one question
 * is a detail question, answered by the planner's recommendation.
 */
const CARRY_PLAN = {
  summary: "Add the page, its test and its docs.",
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
    {
      id: "t02",
      title: "Test the page",
      depends_on: ["t01"],
      files: ["apps/website/test/"],
      brief: "Test the page.",
      done: ["the page's test passes"],
      size: "S" as const,
    },
    {
      id: "t03",
      title: "Write the page's docs",
      depends_on: [],
      files: ["apps/website/docs/"],
      brief: "Write the page's docs.",
      done: ["the docs name the page"],
      size: "S" as const,
    },
  ],
  questions: [
    {
      id: "q1",
      text: "Which route should the page use?",
      options: ["/page", "/pages"],
      recommended: "a" as const,
      kind: "detail" as const,
      tasks: ["t01"],
    },
  ],
  out_of_scope: [],
};

/**
 * The carry turn's answer to a writer's feedback on t01: t01 itself, and t02 as its one-hop
 * follow-on (it depends on t01), with the reason a follow-on needs.
 */
const CARRY_CHANGES = {
  tasks: [
    {
      id: "t01",
      by: "feedback",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page, smaller.",
      done: ["the page is served"],
      size: "S" as const,
    },
    {
      id: "t02",
      by: "follow-on",
      reason: "The page's test follows the page's brief.",
      title: "Test the page",
      depends_on: ["t01"],
      files: ["apps/website/test/"],
      brief: "Test the smaller page.",
      done: ["the page's test passes"],
      size: "S" as const,
    },
  ],
  adds: [],
  drops: [],
};

/** The carry turn's answer to a writer's feedback on t01, on a board whose only task it is. */
const CARRY_T01 = {
  tasks: [
    {
      id: "t01",
      by: "feedback",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page, smaller.",
      done: ["the page is served"],
      size: "S" as const,
    },
  ],
  adds: [],
  drops: [],
};

/** The carry turn's answer when the feedback needs a broader change than a carry may make. */
const CARRY_BROADER = {
  tasks: [],
  adds: [],
  drops: [],
  broader: { reason: "The feedback needs a design question the board never asked." },
};

/**
 * The carry turn's answer that changes t03: no feedback names it, it is no follow-on of t01, and
 * no broader change is declared, so `checkCarry()` refuses it.
 */
const CARRY_UNREACHABLE = {
  tasks: [
    {
      id: "t03",
      by: "feedback",
      title: "Write the page's docs",
      depends_on: [],
      files: ["apps/website/docs/"],
      brief: "Write shorter docs.",
      done: ["the docs name the page"],
      size: "S" as const,
    },
  ],
  adds: [],
  drops: [],
};

/** The status comment the factory renders on the issue, as GitHub has it now. */
function statusComment(): FakeComment {
  const comment = fakeGitHub()
    .issue(ISSUE)
    ?.comments.find((candidate) => candidate.body.includes(statusMarker(ISSUE)));
  if (comment === undefined) throw new Error("the issue has no status comment");
  return comment;
}

/** The answer trigger a writer's edit of the status comment makes. */
function answerTrigger(
  deliveryId: string,
  edit: { comment: number; revision: string; ticks: Tick[]; at: string },
): PlanTrigger {
  return { issue: ISSUE, kind: "answer", deliveryId, sender: "maintainer", edit };
}

/** The tasks trigger an answer run starts for the questions revision `tip`. */
function tasksTrigger(answer: PlanTrigger, tip: string): PlanTrigger {
  return {
    issue: ISSUE,
    kind: "tasks",
    deliveryId: `${planRunId(answer)}-tasks`,
    tip,
  };
}

/** The parts of `board.json` these tests read. */
interface WrittenBoard {
  phase?: string;
  questions_round?: number;
  planned_at: string;
  replan: boolean;
  tasks: { id: string; brief?: string }[];
  questions: { id: string; text: string; kind?: string }[];
  settled?: SettledBoardEntry[];
  picks?: WrittenPick[];
  answers: unknown[];
  carry?: unknown;
}

/** One pick of `board.json`: the planner's fields, its stamp, and a writer's answer. */
interface WrittenPick {
  id: string;
  task: string;
  value: string;
  follows: string;
  reason: string;
  asked_at?: string;
  answer?: { text: string; by: string; at: string; comment: number };
}

/** One settled entry of `board.json`: a question whole, with the answer it got. */
interface SettledBoardEntry {
  id: string;
  text: string;
  options: Record<string, string>;
  recommended: string;
  kind?: string;
  answer: {
    question: string;
    asked_at: string;
    kind: string;
    option: string | null;
    text: string | null;
    by: string | null;
    at: string | null;
    comment: number | null;
  };
}

/** Publishes a questions revision: one plan run, whose one planner turn asks q1. */
async function publishQuestions(
  deliveryId: string,
): Promise<{ sha: string; comment: FakeComment }> {
  fakeModel().answers([
    { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: DESIGN_QUESTIONS }] },
  ]);
  const trigger = planTrigger(deliveryId);
  const run = await startRun<PlanTrigger>({
    workflow: "PLAN_WORKFLOW",
    agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
    id: planRunId(trigger),
    params: trigger,
  });
  await run.waitForStatus("complete");
  const published = (await run.output()) as { sha: string };
  await run.dispose();
  return { sha: published.sha, comment: statusComment() };
}

/**
 * A writer's edit of the status comment that ticks `choice` for `question` on `revision`, as
 * GitHub's edit event gives it.
 */
function tickAnswer(
  deliveryId: string,
  comment: FakeComment,
  revision: string,
  question: string,
  choice: Choice,
  at: string,
): PlanTrigger {
  comment.body = comment.body
    .replace(`- [x] **${question} a.**`, `- [ ] **${question} a.**`)
    .replace(`- [ ] **${question} b.**`, `- [x] **${question} b.**`);
  return answerTrigger(deliveryId, {
    comment: comment.id,
    revision,
    ticks: [{ kind: "option", question, choice }],
    at,
  });
}

/**
 * The tasks revision a writer's answer of q1 on the questions revision `sha` leads to: the answer
 * run records the tick and starts the tasks run, whose questions round asks nothing new and whose
 * plan turn answers `plan`. Returns the tasks board's revision.
 */
async function tasksBoardAfterAnswer(input: {
  deliveryId: string;
  sha: string;
  comment: FakeComment;
  plan: unknown;
  at: string;
}): Promise<string> {
  const answer = tickAnswer(input.deliveryId, input.comment, input.sha, "q1", "b", input.at);
  const tasks = tasksTrigger(answer, input.sha);
  const tasksRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(tasks));
  fakeModel().answers([
    { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
    { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: input.plan }] },
  ]);
  const answerRun = await startRun<PlanTrigger>({
    workflow: "PLAN_WORKFLOW",
    agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
    id: planRunId(answer),
    params: answer,
  });
  await answerRun.waitForStatus("complete");
  await answerRun.dispose();
  await tasksRun.waitForStatus("complete");
  const published = (await tasksRun.output()) as { sha: string };
  await tasksRun.dispose();
  return published.sha;
}

/**
 * The revision a writer's tick of the plan box on the questions revision `sha` leads to: the
 * answer run records every recommendation as accepted and starts the tasks run, whose questions
 * turn answers `round` and whose plan turn answers `plan`. Returns the revision that run
 * published.
 */
async function planBoxAndTasks(input: {
  deliveryId: string;
  sha: string;
  at: string;
  round: unknown;
  plan?: unknown;
}): Promise<string> {
  const comment = statusComment();
  const box = planBoxLine();
  comment.body = comment.body.replace(box, box.replace("- [ ]", "- [x]"));
  const answer = answerTrigger(input.deliveryId, {
    comment: comment.id,
    revision: input.sha,
    ticks: [{ kind: "plan" }],
    at: input.at,
  });
  const tasks = tasksTrigger(answer, input.sha);
  const tasksRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(tasks));
  fakeModel().answers([
    { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: input.round }] },
    ...(input.plan === undefined
      ? []
      : [{ when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: input.plan }] }]),
  ]);
  const answerRun = await startRun<PlanTrigger>({
    workflow: "PLAN_WORKFLOW",
    agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
    id: planRunId(answer),
    params: answer,
  });
  await answerRun.waitForStatus("complete");
  expect(await answerRun.output()).toMatchObject({
    status: "answers-recorded",
    tasks: planRunId(tasks),
  });
  await answerRun.dispose();
  await tasksRun.waitForStatus("complete");
  const published = (await tasksRun.output()) as { status: string; sha: string };
  expect(published.status).toBe("published");
  await tasksRun.dispose();
  return published.sha;
}

/** The tasks run's two planner turns: no new design question, then the tasks on the answer. */
function scriptTasksRun(): void {
  fakeModel().answers([
    { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
    {
      when: "Read the code you need, then return the plan.",
      toolCalls: [{ name: "think_final_answer", args: TASKS_PLAN }],
    },
  ]);
}

/** The carry turn's prompt, which the plan's and the questions round's prompts do not carry. */
const CARRY_TEST = "A maintainer gave task feedback on the plan for the direction below";
/** The carry fix round's prompt. */
const CARRY_FIX_TEST = "The factory refused your re-plan";
/** The plan turn's prompt, which the questions round's and the fix round's do not carry. */
const PLAN_TEST = "Read the code you need, then return the plan.";
/** The plan fix round's prompt. */
const PLAN_FIX_TEST = "The factory refused your plan:";
/**
 * An ask's prompt when the report it asked again did not match the schema: the factory asks in
 * the same conversation instead of ending the run (`promptReportAgain()`, `../report-again.ts`).
 */
const ASK_INVALID = "Your report did not match the schema the factory reads";
/** An ask's prompt when the turn it asked again ended without a report. */
const ASK_NO_REPORT = "You ended the turn without sending your report";
/** A value only the refused report holds: no ask, and no warning, may repeat it. */
const MARKER = "SECRET-MARKER-7f3a";

/** The questions round the schema refuses: `questions` is not the list it asks for. */
const BAD_QUESTIONS = { ...NO_QUESTIONS, summary: `${MARKER} add a page.`, questions: MARKER };

/** A plan the schema refuses: `size` is none of the values it allows. */
const BAD_PLAN = {
  ...PLAN,
  summary: `${MARKER} add a page.`,
  tasks: [{ ...PLAN.tasks[0]!, size: "XL" }],
};

/** A plan the schema takes and `checkPlan()` refuses: one done item past its 300 characters. */
const LONG_DONE_PLAN = { ...PLAN, tasks: [{ ...PLAN.tasks[0]!, done: ["x".repeat(301)] }] };

/** A carry re-plan the schema refuses: `drops` is not the list it asks for. */
const BAD_CARRY = { ...CARRY_T01, summary: `${MARKER} a smaller page.`, drops: MARKER };

/** A carry re-plan the checks take and `checkPlan()` refuses: an area pattern that is no path. */
const BAD_PATTERN_CARRY = {
  tasks: [{ ...CARRY_T01.tasks[0]!, files: ["apps/[x]/"] }],
  adds: [],
  drops: [],
};

/** The warnings a test collected, for one event. */
function logged(entries: { event?: unknown }[], event: string): Record<string, unknown>[] {
  return entries.filter((entry) => entry.event === event) as Record<string, unknown>[];
}

/** The plan agent of an issue: a real Durable Object, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

/**
 * Starts a plan run of `trigger`, as the webhook or the queue starts it. `modify` mocks steps of
 * the run before it starts, such as the advance that would start a build this test does not drive.
 */
function startPlan(
  trigger: PlanTrigger,
  modify?: (m: RunModifier) => Promise<void>,
): Promise<RunHandle> {
  return startRun<PlanTrigger>({
    workflow: "PLAN_WORKFLOW",
    agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
    id: planRunId(trigger),
    params: trigger,
    modify,
  });
}

/**
 * Publishes `CARRY_PLAN`'s board: one plan run, whose questions round asks no design question, so
 * it plans the tasks in the same conversation.
 */
async function publishCarryBoard(deliveryId: string): Promise<string> {
  fakeModel().answers([
    { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
    {
      when: "Read the code you need, then return the plan.",
      toolCalls: [{ name: "think_final_answer", args: CARRY_PLAN }],
    },
  ]);
  const run = await startPlan(planTrigger(deliveryId));
  await run.waitForStatus("complete");
  const published = (await run.output()) as { sha: string };
  await run.dispose();
  return published.sha;
}

/** A writer's quote-reply of t01's line, made after the board was planned. */
function seedFeedback(
  body = "> Task t01: Add the page\nMake it smaller.",
  at = "2030-01-01T00:00:00Z",
): FakeComment {
  return fakeGitHub().seedComment(ISSUE, { body, user: "maintainer", createdAt: at });
}

/** The answer trigger a writer's quote-reply comment makes. */
function feedbackTrigger(deliveryId: string, comment: FakeComment): PlanTrigger {
  return {
    issue: ISSUE,
    kind: "answer",
    deliveryId,
    sender: "maintainer",
    comment: comment.id,
  };
}

/** The carry turn, and nothing else: a carry asks no questions prompt. */
function scriptCarry(answer: unknown = CARRY_CHANGES): void {
  fakeModel().answers([
    { when: CARRY_TEST, toolCalls: [{ name: "think_final_answer", args: answer }] },
  ]);
}

/**
 * The whole plan's two turns: the questions round asks nothing, then the plan itself — `plan`
 * unless a test gives the planner another output, as one with a comment's outcome does.
 */
function scriptFullPlan(plan: unknown = PLAN): void {
  fakeModel().answers([
    { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
    {
      when: "Read the code you need, then return the plan.",
      toolCalls: [{ name: "think_final_answer", args: plan }],
    },
  ]);
}

/** `board.json` at `sha`, as a plain object: these tests read a few of its fields. */
function boardAt(sha: string): Record<string, unknown> {
  return JSON.parse(fakeGitHub().fileAt(BOARD_FILE, sha) ?? "{}") as Record<string, unknown>;
}

/**
 * Rewrites `board.json` at `sha` as `board`, in the App's own commit on the plan branch, as a
 * plan run of that board would leave it. A board planned before the settled list existed is the
 * same board with the key gone.
 */
async function writeBoardAt(sha: string, board: Record<string, unknown>): Promise<string> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return await runInDurableObject(namespace.getByName(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
    return await writeRevision(github, ref, {
      repositoryId,
      issue: ISSUE,
      from: sha,
      parent: sha,
      files: { [BOARD_FILE]: `${JSON.stringify(board, null, 2)}\n` },
      message: `Plan #${ISSUE}`,
    });
  });
}

/**
 * A writer's `plan: approved` on the issue, as their label and its event leave it: the label,
 * and the time the approval run records. Returns that time.
 */
function approveBoard(): string {
  const issue = fakeGitHub().issue(ISSUE);
  if (issue === undefined) throw new Error("the issue is missing");
  const at = new Date(Date.now() + 60_000).toISOString();
  issue.labels.push({ name: "plan: approved", color: "ededed", description: "" });
  issue.events.push({
    id: 999_996,
    event: "labeled",
    actor: { login: "maintainer", id: 1, type: "User" },
    createdAt: at,
    label: "plan: approved",
  });
  return at;
}

/**
 * Whether the plan run's two prompts, from request `asked` on, both name the approval at `at`:
 * the questions round's and the plan's. Read by their own phrases, since a build run the fakes
 * started may add requests of its own beside them.
 */
function approvalPrompts(asked: number, at: string): boolean {
  const turns = fakeModel()
    .requests.slice(asked)
    .map((turn) => turn.lastUserText);
  const line = `The previous plan was approved by maintainer at ${at}`;
  return [DESIGN_TEST, PLAN_TEST].every((phrase) =>
    turns.some((text) => text.includes(phrase) && text.includes(line)),
  );
}

/** The issue's board branch as the factory's own reader reads it now. */
async function readBranchNow(): Promise<Awaited<ReturnType<typeof readApprovedBoard>>> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return await runInDurableObject(namespace.getByName(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github, botLogin } = await connectApp(appCredentials(env), ref);
    return await readApprovedBoard(github, ref, ISSUE, [botLogin]);
  });
}

/**
 * Seeds an approved board on `factory/plan-7` as one approved before the carry settled its
 * recommendations leaves it: `board.json` with a recommended answer and no settled list, and
 * `approval.json` on top, by `maintainer` at `at`. No `status.json`: nothing builds yet, so a
 * writer's `plan: run` may re-plan it. Returns the approved revision.
 */
async function seedOldApprovedBoard(at: string): Promise<string> {
  const checked = validatePlan(DETAIL_PLAN, NO_POLICY);
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  const plannedAt = "2026-01-01T00:00:00Z";
  // A board as one planned before the settled list existed left it: its question answered by the
  // planner's recommendation, and no `settled` key at all.
  const board = `${JSON.stringify(
    {
      version: 1,
      repo: REPO,
      issue: ISSUE,
      direction: { title: "A direction", sha256: "b".repeat(64), updated_at: plannedAt },
      base_sha: "c".repeat(40),
      plan_run: `plan-${ISSUE}-1`,
      planned_at: plannedAt,
      ...checked.plan,
      answers: [
        {
          question: "q1",
          asked_at: plannedAt,
          kind: "recommended",
          option: "a",
          text: null,
          by: null,
          at: null,
          comment: null,
        },
      ],
      replan: false,
      answers_read_through: 0,
    },
    null,
    2,
  )}\n`;
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return await runInDurableObject(namespace.getByName(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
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
      files: {
        [BOARD_FILE]: board,
        [APPROVAL_FILE]: JSON.stringify({
          approved_sha: approvedSha,
          by: "maintainer",
          event_id: 1,
          at,
        }),
      },
      message: `Approve #${ISSUE}`,
    });
    return approvedSha;
  });
}

/** A plan run's trigger: one delivery per run, since a run id names its instance. */
function planTrigger(deliveryId: string): PlanTrigger {
  return { issue: ISSUE, kind: "plan", deliveryId, labeler: "maintainer" };
}

/** A writer's `plan: run` on the issue again, as their label and its event leave it. */
function planAgain(deliveryId: string): PlanTrigger {
  const issue = fakeGitHub().issue(ISSUE);
  if (issue === undefined) throw new Error("the issue is missing");
  issue.labels.push({ name: "plan: run", color: "ededed", description: "" });
  issue.events.push({
    id: 999_997,
    event: "labeled",
    actor: { login: "maintainer", id: 1, type: "User" },
    createdAt: new Date(Date.now() + 60_000).toISOString(),
    label: "plan: run",
  });
  return planTrigger(deliveryId);
}

/** An approval run's trigger, as `plan: approved` added by the same writer would make it. */
function approveTrigger(deliveryId: string): PlanTrigger {
  return { issue: ISSUE, kind: "approve", deliveryId, labeler: "maintainer" };
}

/**
 * A bug hand-off's trigger, as the triage run enqueues it: the triage run's id as the delivery,
 * the capped investigation, and whether the hand-off approves the board (`BugHandOff.approved`,
 * which triage sets where the repository's config opts in: `triage.fast_path`).
 */
function bugTrigger(deliveryId: string, approved: boolean): BugTrigger {
  return {
    issue: BUG_ISSUE,
    kind: "bug",
    deliveryId,
    bug: {
      summary: BUG_SUMMARY,
      steps: "node scripts/logs.js --dry-run",
      evidence: BUG_EVIDENCE,
      rootCause: "The flag is read before it is parsed, in scripts/logs.ts:42.",
      files: ["scripts/logs.ts"],
      approved,
    },
  };
}

/** Seeds the bug issue the hand-off is about, as triage leaves it. */
function seedBug(number = BUG_ISSUE, title = BUG_TITLE): void {
  fakeGitHub().seedIssue({
    number,
    title,
    body: "Run `node scripts/logs.js --dry-run` and it crashes.",
  });
}

// One delivery per run: a run id names its instance, and an instance runs once.
const TRIGGER = planTrigger("delivery-1");
const QUESTIONS_RUN = planTrigger("delivery-2");
const APPROVE_PLAN = planTrigger("delivery-3");
const APPROVE = approveTrigger("delivery-4");
const BUG_READY = bugTrigger("triage-78-run-1", false);
const BUG_APPROVED = bugTrigger("triage-78-run-2", true);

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
    // No config, so prepare builds no environment and starts the one sandbox this test counts.
    // The run starts here, not from a delivery, and nothing in it reads an agent's switch.
    fakeGitHub().seedNoConfig();
    // An earlier run's ask to approve its board, which this run's board supersedes.
    const earlier = fakeGitHub().seedComment(ISSUE, {
      body: "<!-- oxc-factory:plan run=plan-earlier -->\nPlan ready: `abc`. A writer reviews it.",
      user: "oxc-factory[bot]",
      createdAt: "2026-01-01T00:00:00Z",
    });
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
    // The policy, root and skills are read through the API at that commit: the core skill's text,
    // which the prompts carry, and the index of extras, which this repository has none of.
    expect(await run.step("read-policy")).toMatchObject({ ok: true });
    const skills = (await run.step("read-skills")) as { core: string };
    expect(skills.core).toContain("Plan it.");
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
      settled?: unknown[];
    };
    expect(written).toMatchObject({ issue: ISSUE, plan_run: run.id, base_sha: head });
    expect(written.phase).toBeUndefined();
    expect(written.tasks.map((task) => task.id)).toEqual(["t01"]);
    // Every revision the plan run writes names its settled list, empty here.
    expect(written.settled).toEqual([]);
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
    // The earlier ask is minimized as outdated; this run's own stays.
    expect(earlier.minimized).toBe(true);
    const own = issue?.comments.find((comment) => comment.body.includes(`plan run=${run.id} `));
    expect(own?.body).toContain("> [!IMPORTANT]\n> **Plan ready:** ");
    expect(own?.minimized).not.toBe(true);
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

  it("writes a bug hand-off's board, which waits for a writer's plan: approved", async () => {
    seedBug();
    const run = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${BUG_ISSUE}` },
      id: planRunId(BUG_READY),
      params: BUG_READY,
    });

    // load-bug reads the issue live and writes the board from the trigger's investigation.
    const loaded = (await run.step("load-bug")) as { text: string };
    expect(loaded.text).toContain('"source": "bug"');
    const published = (await run.step("publish-board")) as { ok: boolean; sha: string };
    expect(published.ok).toBe(true);

    await run.waitForStatus("complete");
    expect(await run.output()).toEqual({
      status: "bug-ready",
      sha: published.sha,
      comment: expect.any(String),
    });

    // The board: one task, the bug's title, the investigation as its brief, every path as its
    // area, built by the factory.
    const written = JSON.parse(fakeGitHub().fileOn(planBranch(BUG_ISSUE), BOARD_FILE) ?? "") as {
      source?: string;
      issue: number;
      tasks: { id: string; title: string; files: string[]; brief: string; build: string }[];
    };
    expect(written.source).toBe("bug");
    expect(written.issue).toBe(BUG_ISSUE);
    expect(written.tasks).toHaveLength(1);
    expect(written.tasks[0]).toMatchObject({
      id: "t01",
      title: BUG_TITLE,
      files: ["**"],
      build: "factory",
    });
    expect(written.tasks[0]!.brief).toContain(BUG_SUMMARY);
    expect(written.tasks[0]!.brief).toContain(BUG_EVIDENCE);
    expect(fakeGitHub().branchTip(planBranch(BUG_ISSUE))).toBe(published.sha);
    // No approval was recorded: a writer's `plan: approved` starts the build.
    expect(fakeGitHub().fileOn(planBranch(BUG_ISSUE), APPROVAL_FILE)).toBeNull();

    const issue = fakeGitHub().issue(BUG_ISSUE);
    const labels = issue?.labels.map((label) => label.name) ?? [];
    expect(labels).toContain("plan: ready");
    expect(labels).not.toContain("plan: approved");
    const bodies = issue?.comments.map((comment) => comment.body).join("\n") ?? "";
    expect(bodies).toContain(statusMarker(BUG_ISSUE));
    expect(bodies).toContain("A writer's `plan: approved` starts it");
    // The bug run needs no sandbox and no model turn.
    expect(fakeSandbox().starts).toHaveLength(0);
    expect(fakeModel().requests).toHaveLength(0);

    await run.dispose();
  }, 90_000);

  it("approves a bug board the hand-off approves, and the reconcile starts the build", async () => {
    seedBug();
    const run = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${BUG_ISSUE}` },
      id: planRunId(BUG_APPROVED),
      params: BUG_APPROVED,
      // The build itself is the build agent's run, which this test does not drive.
      modify: async (m) => {
        await m.mockStepResult({ name: "advance-dispatch" }, "mocked");
      },
    });

    const published = (await run.step("publish-board")) as { ok: boolean; sha: string };
    expect(published.ok).toBe(true);
    // The label the run adds is the approval's event: its id is read from the issue's events.
    const labeled = (await run.step("approve-bug")) as { eventId: number; at: string };
    expect(labeled.eventId).toBeGreaterThan(0);

    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({
      status: "bug-building",
      sha: published.sha,
      by: BUG_HAND_OFF,
    });

    // The approval names the hand-off, not a person, and the label's own event.
    const approval = JSON.parse(
      fakeGitHub().fileOn(planBranch(BUG_ISSUE), APPROVAL_FILE) ?? "",
    ) as { approved_sha: string; by: string; event_id: number };
    expect(approval).toMatchObject({
      approved_sha: published.sha,
      by: BUG_HAND_OFF,
      event_id: labeled.eventId,
    });

    // The reconcile read the approved board and started the build.
    expect(await run.step("advance-dispatch")).toBe("mocked");
    const issue = fakeGitHub().issue(BUG_ISSUE);
    const labels = issue?.labels.map((label) => label.name) ?? [];
    expect(labels).toContain("plan: approved");
    expect(labels).toContain("plan: building");
    const bodies = issue?.comments.map((comment) => comment.body).join("\n") ?? "";
    expect(bodies).toContain("approved it as the hand-off's own");
    expect(bodies).toContain("this repository's config builds a reproduced, unassigned bug");
    expect(fakeSandbox().starts).toHaveLength(0);
    expect(fakeModel().requests).toHaveLength(0);

    await run.dispose();
  }, 90_000);

  it("refuses a bug hand-off whose issue has a board, or whose policy is invalid, with no board", async () => {
    // An issue that already has a board branch: the hand-off writes nothing.
    seedBug();
    const board = await fakeGitHub().seedCommit({
      message: "A board",
      files: { [BOARD_FILE]: "{}\n" },
    });
    fakeGitHub().seedBranch(planBranch(BUG_ISSUE), board);
    const withBoard = bugTrigger("triage-78-run-3", true);
    const first = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${BUG_ISSUE}` },
      id: planRunId(withBoard),
      params: withBoard,
    });
    await first.waitForStatus("complete");
    expect(await first.output()).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("already has a plan board"),
    });
    expect(fakeGitHub().branchTip(planBranch(BUG_ISSUE))).toBe(board);
    const firstBodies =
      fakeGitHub()
        .issue(BUG_ISSUE)
        ?.comments.map((comment) => comment.body)
        .join("\n") ?? "";
    expect(firstBodies).toContain("already has a plan board");
    await first.dispose();

    // An issue whose default-branch policy is invalid: nothing is written from it either.
    seedBug(BUG_ISSUE + 1);
    const broken = await fakeGitHub().seedCommit({
      message: "Break the policy",
      parents: [head],
      files: { ".agents/policy.json": "{" },
    });
    fakeGitHub().seedBranch("main", broken);
    const trigger = { ...bugTrigger("triage-79-run-1", false), issue: BUG_ISSUE + 1 };
    const second = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${BUG_ISSUE + 1}` },
      id: planRunId(trigger),
      params: trigger,
    });
    await second.waitForStatus("complete");
    expect(await second.output()).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("policy"),
    });
    expect(fakeGitHub().fileOn(planBranch(BUG_ISSUE + 1), BOARD_FILE)).toBeNull();
    await second.dispose();
  }, 120_000);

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

  it("records an answer on a questions revision without planning, and starts the tasks run", async () => {
    const { sha, comment } = await publishQuestions("delivery-5");
    // The questions run is the only run so far: one planner turn, one sandbox.
    expect(fakeModel().requests).toHaveLength(1);
    expect(fakeSandbox().starts).toHaveLength(1);
    scriptTasksRun();

    // The writer ticks q1's other option; GitHub's edit event gives the old body, the new one,
    // who ticked it and when.
    const at = "2026-12-10T10:00:00Z";
    comment.body = comment.body
      .replace("- [x] **q1 a.**", "- [ ] **q1 a.**")
      .replace("- [ ] **q1 b.**", "- [x] **q1 b.**");
    const answer = answerTrigger("delivery-6", {
      comment: comment.id,
      revision: sha,
      ticks: [{ kind: "option", question: "q1", choice: "b" }],
      at,
    });
    const tasks = tasksTrigger(answer, sha);
    const tasksRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(tasks));
    const answerRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(answer),
      params: answer,
    });

    // The answer is recorded in a revision of its own: no prepare step, so no sandbox is
    // started, and no planner turn runs.
    expect(await answerRun.step("load-answers")).toMatchObject({ kind: "record", tip: sha });
    const recorded = (await answerRun.step("record-answers")) as string;
    expect(await answerRun.step("start-tasks")).toEqual({
      disposition: "queued",
      id: planRunId(tasks),
    });
    expect(fakeSandbox().starts).toHaveLength(1);
    expect(fakeModel().requests).toHaveLength(1);

    await answerRun.waitForStatus("complete");
    expect(await answerRun.output()).toEqual({
      status: "answers-recorded",
      sha: recorded,
      tasks: planRunId(tasks),
      comment: null,
    });
    // The revision keeps the questions phase, waits for no re-plan and holds the answer.
    const questions = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, recorded) ?? "") as WrittenBoard;
    expect(questions.phase).toBe("questions");
    expect(questions.replan).toBe(false);
    expect(questions.questions_round).toBe(1);
    expect(questions.tasks).toEqual([]);
    // The answer is recorded in place on the question the board asks, which moves nowhere.
    expect(questions.settled).toEqual([]);
    expect(questions.answers).toEqual([
      {
        question: "q1",
        asked_at: expect.any(String),
        kind: "option",
        option: "b",
        text: null,
        by: "maintainer",
        at,
        comment: null,
      },
    ]);
    // The status comment is rendered from the board again, with the recorded answer.
    expect(statusComment().body).toContain(
      "- [x] **q1 b.** Server-rendered (answered by `maintainer`",
    );
    await answerRun.dispose();

    // The tasks run plans the tasks on the answer, through plan-started, the planning label and
    // plan-ended, as a plan run does.
    expect(await tasksRun.step("load-tasks")).toMatchObject({ kind: "ok", tip: recorded });
    await tasksRun.step("plan-started");
    await tasksRun.step("planning-label-on");
    const published = (await tasksRun.step("publish-board")) as { ok: boolean; sha: string };
    expect(published.ok).toBe(true);
    await tasksRun.step("plan-ended");
    await tasksRun.step("cleanup");
    await tasksRun.waitForStatus("complete");
    expect(await tasksRun.output()).toEqual({
      status: "published",
      sha: published.sha,
      tasks: 1,
      comment: expect.any(String),
    });

    // The tasks revision carries the answered design question on its settled list, whole with its
    // kind and its answer, and the round that asked it, so the cap holds and the question is not
    // asked again.
    const revision = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, published.sha) ?? "",
    ) as WrittenBoard;
    expect(revision.phase).toBeUndefined();
    expect(revision.questions_round).toBe(1);
    expect(revision.questions).toEqual([]);
    expect(revision.answers).toEqual([]);
    expect(revision.settled).toEqual([
      {
        id: "q1",
        text: DESIGN_QUESTIONS.questions[0]!.text,
        options: { a: "Static", b: "Server-rendered" },
        recommended: "a",
        kind: "design",
        answer: {
          question: "q1",
          asked_at: expect.any(String),
          kind: "option",
          option: "b",
          text: null,
          by: "maintainer",
          at,
          comment: null,
        },
      },
    ]);
    expect(revision.tasks.map((task) => task.id)).toEqual(["t01"]);
    // The planner read the answered question in the previous board; one questions turn and one
    // plan turn, in the tasks run.
    expect(fakeModel().requests).toHaveLength(3);
    expect(fakeModel().requests[2]?.lastUserText).toContain('"by": "maintainer"');
    expect(fakeModel().requests[2]?.lastUserText).toContain('"kind": "design"');
    // The tasks wait for a writer's approval, and the planning label is gone.
    const labels =
      fakeGitHub()
        .issue(ISSUE)
        ?.labels.map((label) => label.name) ?? [];
    expect(labels).toContain("plan: ready");
    expect(labels).not.toContain("plan: planning");
    await tasksRun.dispose();
  }, 120_000);

  it("plans the tasks when the questions turn asks only questions a writer already answered", async () => {
    const { sha, comment } = await publishQuestions("delivery-30");
    // The tasks run's planner asks the answered design question again, in the same words (#176):
    // it is settled, so the run plans the tasks instead of publishing another questions revision.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: DESIGN_QUESTIONS }] },
      {
        when: "Read the code you need, then return the plan.",
        toolCalls: [{ name: "think_final_answer", args: TASKS_PLAN }],
      },
    ]);
    comment.body = comment.body
      .replace("- [x] **q1 a.**", "- [ ] **q1 a.**")
      .replace("- [ ] **q1 b.**", "- [x] **q1 b.**");
    const answer = answerTrigger("delivery-31", {
      comment: comment.id,
      revision: sha,
      ticks: [{ kind: "option", question: "q1", choice: "b" }],
      at: "2026-12-10T10:00:00Z",
    });
    const tasks = tasksTrigger(answer, sha);
    const tasksRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(tasks));
    const answerRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(answer),
      params: answer,
    });
    await answerRun.waitForStatus("complete");
    await answerRun.dispose();

    expect(await tasksRun.step("validate-questions")).toEqual({ ok: true, revision: null });
    const published = (await tasksRun.step("publish-board")) as { ok: boolean; sha: string };
    expect(published.ok).toBe(true);
    await tasksRun.waitForStatus("complete");
    expect(await tasksRun.output()).toMatchObject({ status: "published", tasks: 1 });
    const revision = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, published.sha) ?? "",
    ) as WrittenBoard;
    expect(revision.phase).toBeUndefined();
    expect(revision.questions_round).toBe(1);
    expect(revision.tasks.map((task) => task.id)).toEqual(["t01"]);
    // The answered design question the planner re-asked in the same words rides the settled list,
    // so the board asks nothing open and keeps the answer.
    expect(revision.questions).toEqual([]);
    expect(revision.answers).toEqual([]);
    expect(revision.settled).toMatchObject([
      { id: "q1", kind: "design", answer: { question: "q1", kind: "option", option: "b" } },
    ]);
    await tasksRun.dispose();
  }, 120_000);

  it("takes the plan box's recommendations as accepted, and starts the tasks run", async () => {
    const { sha, comment } = await publishQuestions("delivery-7");
    scriptTasksRun();
    const at = "2026-12-10T11:00:00Z";
    const box = planBoxLine();
    comment.body = comment.body.replace(box, box.replace("- [ ]", "- [x]"));
    const answer = answerTrigger("delivery-8", {
      comment: comment.id,
      revision: sha,
      ticks: [{ kind: "plan" }],
      at,
    });
    const tasks = tasksTrigger(answer, sha);
    const tasksRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(tasks));
    const answerRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(answer),
      params: answer,
    });

    const recorded = (await answerRun.step("record-answers")) as string;
    await answerRun.waitForStatus("complete");
    expect(await answerRun.output()).toMatchObject({
      status: "answers-recorded",
      tasks: planRunId(tasks),
    });
    // The recommendation no one had answered is the writer's, as accepted.
    const questions = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, recorded) ?? "") as WrittenBoard;
    expect(questions.answers).toEqual([
      {
        question: "q1",
        asked_at: expect.any(String),
        kind: "accepted",
        option: "a",
        text: null,
        by: "maintainer",
        at,
        comment: null,
      },
    ]);
    // The re-render ticks the recommendation the writer took.
    expect(statusComment().body).toContain(
      "- [x] **q1 a.** Static (recommended) (answered by `maintainer`",
    );
    await answerRun.dispose();

    // The plan box starts the tasks run too, and its revision settles the accepted answer.
    await tasksRun.waitForStatus("complete");
    expect(await tasksRun.output()).toMatchObject({ status: "published", tasks: 1 });
    const revision = JSON.parse(
      fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE) ?? "",
    ) as WrittenBoard;
    expect(revision.questions).toEqual([]);
    expect(revision.answers).toEqual([]);
    expect(revision.settled).toEqual([
      {
        id: "q1",
        text: DESIGN_QUESTIONS.questions[0]!.text,
        options: { a: "Static", b: "Server-rendered" },
        recommended: "a",
        kind: "design",
        answer: {
          question: "q1",
          asked_at: expect.any(String),
          kind: "accepted",
          option: "a",
          text: null,
          by: "maintainer",
          at,
          comment: null,
        },
      },
    ]);
    await tasksRun.dispose();
  }, 120_000);

  it("carries the questions round when an answer on the tasks revision re-plans task feedback", async () => {
    const { sha, comment } = await publishQuestions("delivery-12");
    scriptTasksRun();
    // A writer answers q1: the answer run records it and starts the tasks run, which publishes
    // the tasks revision with the round that asked the question.
    const at = "2026-12-10T12:00:00Z";
    comment.body = comment.body
      .replace("- [x] **q1 a.**", "- [ ] **q1 a.**")
      .replace("- [ ] **q1 b.**", "- [x] **q1 b.**");
    const answer = answerTrigger("delivery-13", {
      comment: comment.id,
      revision: sha,
      ticks: [{ kind: "option", question: "q1", choice: "b" }],
      at,
    });
    const tasks = tasksTrigger(answer, sha);
    const tasksRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(tasks));
    const answerRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(answer),
      params: answer,
    });
    await answerRun.step("record-answers");
    await answerRun.waitForStatus("complete");
    await answerRun.dispose();
    await tasksRun.waitForStatus("complete");
    const published = (await tasksRun.output()) as { sha: string };
    await tasksRun.dispose();
    const tasksRevision = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, published.sha) ?? "",
    ) as WrittenBoard;
    expect(tasksRevision.questions_round).toBe(1);

    // A writer's feedback on t01: this answer run records it and carries the board in the same
    // run, so its only planner turn is the carry turn.
    const feedback = seedFeedback();
    scriptCarry(CARRY_T01);
    const second: PlanTrigger = {
      issue: ISSUE,
      kind: "answer",
      deliveryId: "delivery-14",
      sender: "maintainer",
      comment: feedback.id,
    };
    const asked = fakeModel().requests.length;
    const secondRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(second),
      params: second,
    });
    const recorded = (await secondRun.step("record-answers")) as string;
    expect(await secondRun.step("validate-carry")).toMatchObject({ ok: true });
    await secondRun.waitForStatus("complete");

    // The revision the answer run wrote keeps the round, so the cap is not reset by recording an
    // answer on a tasks revision, and the merge keeps it.
    const recordedBoard = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, recorded) ?? "",
    ) as WrittenBoard;
    expect(recordedBoard.phase).toBeUndefined();
    expect(recordedBoard.replan).toBe(true);
    expect(recordedBoard.questions_round).toBe(1);
    const replanned = (await secondRun.output()) as { status: string; sha: string };
    expect(replanned.status).toBe("published");
    const revision = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, replanned.sha) ?? "",
    ) as WrittenBoard;
    expect(revision.questions_round).toBe(1);
    // The merge keeps the board's settled list, so the answered question stays settled.
    expect(revision.questions).toEqual([]);
    expect(revision.settled).toMatchObject([
      {
        id: "q1",
        kind: "design",
        answer: { question: "q1", kind: "option", option: "b", at },
      },
    ]);
    // The carry turn is the run's only model call: no questions prompt, no whole plan.
    const carryTurns = fakeModel().requests.slice(asked);
    expect(carryTurns).toHaveLength(1);
    expect(carryTurns[0]?.lastUserText).toContain(CARRY_TEST);
    expect(carryTurns[0]?.lastUserText).not.toContain(DESIGN_TEST);
    await secondRun.dispose();
  }, 180_000);

  it("carries an answered question onto a questions revision's settled list, and asks only the new one", async () => {
    const { sha, comment } = await publishQuestions("delivery-60");
    const at = "2026-12-11T10:00:00Z";
    const tasks = await tasksBoardAfterAnswer({
      deliveryId: "delivery-61",
      sha,
      comment,
      plan: TASKS_PLAN,
      at,
    });
    const planned = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, tasks) ?? "") as WrittenBoard;
    expect(planned.settled).toMatchObject([{ id: "q1", answer: { kind: "option", option: "b" } }]);

    // A writer plans again: the round asks a new design question, and the answered one rides the
    // settled list, so the revision asks only what is still open.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: SECOND_ROUND }] },
    ]);
    const replan = await startPlan(planAgain("delivery-62"));
    await replan.waitForStatus("complete");
    const output = (await replan.output()) as { status: string; sha: string };
    expect(output.status).toBe("published");
    await replan.dispose();

    const revision = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, output.sha) ?? "") as WrittenBoard;
    expect(revision.phase).toBe("questions");
    expect(revision.questions_round).toBe(2);
    expect(revision.questions).toEqual([
      {
        id: "q2",
        text: SECOND_ROUND.questions[0]!.text,
        options: { a: "/page", b: "/pages" },
        recommended: "a",
        kind: "design",
      },
    ]);
    expect(revision.answers).toEqual([
      {
        question: "q2",
        asked_at: expect.any(String),
        kind: "recommended",
        option: "a",
        text: null,
        by: null,
        at: null,
        comment: null,
      },
    ]);
    expect(revision.settled).toEqual([
      {
        id: "q1",
        text: DESIGN_QUESTIONS.questions[0]!.text,
        options: { a: "Static", b: "Server-rendered" },
        recommended: "a",
        kind: "design",
        answer: {
          question: "q1",
          asked_at: expect.any(String),
          kind: "option",
          option: "b",
          text: null,
          by: "maintainer",
          at,
          comment: null,
        },
      },
    ]);
    // The status comment shows the settled answer, and asks only the new question.
    const status = statusComment().body;
    expect(status).toContain("#### Settled");
    expect(status).toContain("Question q2:");
  }, 180_000);

  it("holds five answered questions in settled and asks a sixth", async () => {
    // Round 1 asks three design questions, as many as a round may ask.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: ROUND_ONE }] },
    ]);
    const firstRun = await startPlan(planTrigger("delivery-70"));
    await firstRun.waitForStatus("complete");
    const first = (await firstRun.output()) as { sha: string };
    await firstRun.dispose();

    // The writer takes round 1's three recommendations, and the tasks run's own round asks two
    // more, which ride beside the three settled answers.
    const second = await planBoxAndTasks({
      deliveryId: "delivery-71",
      sha: first.sha,
      at: "2026-12-12T10:00:00Z",
      round: ROUND_TWO,
    });
    const roundTwo = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, second) ?? "") as WrittenBoard;
    expect(roundTwo.phase).toBe("questions");
    expect(roundTwo.settled?.map((entry) => entry.id)).toEqual(["q1", "q2", "q3"]);
    expect(roundTwo.questions.map((question) => question.id)).toEqual(["q4", "q5"]);

    // The writer takes those two as well: five questions are settled, and the plan asks a sixth,
    // which the open questions' cap could not hold beside five answered ones before the carry.
    const third = await planBoxAndTasks({
      deliveryId: "delivery-72",
      sha: second,
      at: "2026-12-12T11:00:00Z",
      round: NO_QUESTIONS,
      plan: SIXTH_PLAN,
    });
    const revision = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, third) ?? "") as WrittenBoard;
    expect(revision.questions.map((question) => question.id)).toEqual(["q6"]);
    expect(revision.settled?.map((entry) => entry.id)).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    expect(revision.settled?.every((entry) => entry.answer.kind === "accepted")).toBe(true);
    expect(revision.answers).toMatchObject([{ question: "q6", kind: "recommended", option: "a" }]);
    expect(revision.tasks.map((task) => task.id)).toEqual(["t01"]);
  }, 180_000);

  it("refuses a plan that rewords an answered question, with the plan-invalid comment", async () => {
    const { sha, comment } = await publishQuestions("delivery-80");
    // The tasks run's plan asks q1 in other words: no writer's comment asked for it, so the plan
    // would drop the answer, and both turns are refused.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: REWORDED_PLAN }] },
      { when: PLAN_FIX_TEST, toolCalls: [{ name: "think_final_answer", args: REWORDED_PLAN }] },
    ]);
    const answer = tickAnswer("delivery-81", comment, sha, "q1", "b", "2026-12-13T10:00:00Z");
    const tasks = tasksTrigger(answer, sha);
    const tasksRun = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(tasks));
    const answerRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(answer),
      params: answer,
    });
    await answerRun.waitForStatus("complete");
    const recorded = (await answerRun.output()) as { sha: string };
    await answerRun.dispose();

    expect(await tasksRun.step("validate-plan")).toMatchObject({ ok: false });
    expect(await tasksRun.step("validate-fixed-plan")).toMatchObject({ ok: false });
    await tasksRun.waitForStatus("complete");
    const output = (await tasksRun.output()) as { status: string; errors: string[] };
    expect(output.status).toBe("plan-invalid");
    expect(output.errors.join("\n")).toContain(
      "q1: is answered, but the re-plan asks it in other words",
    );
    // Nothing was published, and the plan-invalid comment counts the four turns it checked.
    expect(fakeGitHub().branchTip(planBranch(ISSUE))).toBe(recorded.sha);
    const bodies =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.map((entry) => entry.body)
        .join("\n") ?? "";
    expect(bodies).toContain("failed the factory's checks 4 times");
    await tasksRun.dispose();
  }, 180_000);

  it("reopens a settled question in place, and re-plans, alone and beside a detail tick", async () => {
    const { sha, comment } = await publishQuestions("delivery-90");
    const at = "2026-12-14T10:00:00Z";
    // The tasks revision keeps q1 settled and asks a detail question on t01.
    const tasks = await tasksBoardAfterAnswer({
      deliveryId: "delivery-91",
      sha,
      comment,
      plan: SETTLED_AND_DETAIL_PLAN,
      at,
    });
    const planned = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, tasks) ?? "") as WrittenBoard;
    expect(planned.settled?.map((entry) => entry.id)).toEqual(["q1"]);
    expect(planned.questions.map((question) => question.id)).toEqual(["q2"]);

    // A writer quote-replies the settled question's line: the answer run reopens it in place and
    // plans again, never patching.
    const reopened = fakeGitHub().seedComment(ISSUE, {
      body: "> Question q1: Should the page be static or rendered on the server?\nRender it on the server.",
      user: "maintainer",
      createdAt: "2030-01-01T00:00:00Z",
    });
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      {
        when: PLAN_TEST,
        toolCalls: [{ name: "think_final_answer", args: SETTLED_AND_DETAIL_PLAN }],
      },
    ]);
    const reopenRun = await startPlan(feedbackTrigger("delivery-92", reopened));
    const recorded = (await reopenRun.step("record-answers")) as string;
    const recordedBoard = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, recorded) ?? "",
    ) as WrittenBoard;
    expect(recordedBoard.replan).toBe(true);
    expect(recordedBoard.settled).toEqual([
      {
        id: "q1",
        text: DESIGN_QUESTIONS.questions[0]!.text,
        options: { a: "Static", b: "Server-rendered" },
        recommended: "a",
        kind: "design",
        answer: {
          question: "q1",
          asked_at: expect.any(String),
          kind: "other",
          option: null,
          text: "Render it on the server.",
          by: "maintainer",
          at: "2030-01-01T00:00:00Z",
          comment: reopened.id,
        },
      },
    ]);
    // Not a patch: the run plans again, and the re-plan carries the reopened answer.
    await reopenRun.step("plan-started");
    await reopenRun.waitForStatus("complete");
    const replanned = (await reopenRun.output()) as { status: string; sha: string };
    expect(replanned.status).toBe("published");
    await reopenRun.dispose();
    const revision = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, replanned.sha) ?? "",
    ) as WrittenBoard;
    expect(revision.settled).toMatchObject([
      { id: "q1", answer: { kind: "other", text: "Render it on the server." } },
    ]);

    // A detail tick beside an unread reopen in one run: the tick alone would patch, but the
    // reopen changed a settled answer, so the run plans again too.
    const beside = fakeGitHub().seedComment(ISSUE, {
      body: "> Question q1: Should the page be static or rendered on the server?\nServe it from the edge.",
      user: "maintainer",
      createdAt: "2030-02-01T00:00:00Z",
    });
    const status = statusComment();
    status.body = status.body
      .replace("- [x] **q2 a.**", "- [ ] **q2 a.**")
      .replace("- [ ] **q2 b.**", "- [x] **q2 b.**");
    const both = answerTrigger("delivery-93", {
      comment: status.id,
      revision: replanned.sha,
      ticks: [{ kind: "option", question: "q2", choice: "b" }],
      at: "2030-02-02T00:00:00Z",
    });
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      {
        when: PLAN_TEST,
        toolCalls: [{ name: "think_final_answer", args: SETTLED_AND_DETAIL_PLAN }],
      },
    ]);
    const bothRun = await startPlan(both);
    const bothRecorded = (await bothRun.step("record-answers")) as string;
    const bothBoard = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, bothRecorded) ?? "",
    ) as WrittenBoard;
    expect(bothBoard.replan).toBe(true);
    expect(bothBoard.settled).toMatchObject([
      { id: "q1", answer: { kind: "other", text: "Serve it from the edge.", comment: beside.id } },
    ]);
    expect(bothBoard.answers).toMatchObject([{ question: "q2", kind: "option", option: "b" }]);
    await bothRun.step("plan-started");
    await bothRun.waitForStatus("complete");
    expect(await bothRun.output()).toMatchObject({ status: "published" });
    await bothRun.dispose();
  }, 240_000);

  it("refuses to approve a board whose reopen of a settled question is not recorded", async () => {
    const { sha, comment } = await publishQuestions("delivery-95");
    const at = "2026-12-15T10:00:00Z";
    await tasksBoardAfterAnswer({
      deliveryId: "delivery-96",
      sha,
      comment,
      plan: TASKS_PLAN,
      at,
    });

    // A writer quote-replies the settled question's line, and no answer run has recorded it.
    const reopen = fakeGitHub().seedComment(ISSUE, {
      body: "> Question q1: Should the page be static or rendered on the server?\nRender it on the server.",
      user: "maintainer",
      createdAt: "2030-03-01T00:00:00Z",
    });
    const issue = fakeGitHub().issue(ISSUE);
    if (issue === undefined) throw new Error("the issue is missing");
    issue.labels.push({ name: "plan: approved", color: "ededed", description: "" });
    issue.events.push({
      id: 999_998,
      event: "labeled",
      actor: { login: "maintainer", id: 1, type: "User" },
      createdAt: new Date(Date.now() + 60_000).toISOString(),
      label: "plan: approved",
    });

    const run = await startPlan(approveTrigger("delivery-97"));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({
      status: "label-refused",
      reason: expect.stringContaining("are not all recorded on"),
    });
    // The unrecorded reopen is named, and no approval was recorded.
    const bodies =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.map((entry) => entry.body)
        .join("\n") ?? "";
    expect(bodies).toContain(`quote-replies not recorded yet (comments ${reopen.id})`);
    expect(fakeGitHub().fileOn(planBranch(ISSUE), APPROVAL_FILE)).toBeNull();
    await run.dispose();
  }, 180_000);

  it("publishes a plan's pick, records a writer's answer with a re-plan, and carries it onto both revisions", async () => {
    // A plan with one value the planner picked for an open ask it could not ask about.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: PICK_PLAN }] },
    ]);
    const planRun = await startPlan(planTrigger("delivery-200"));
    await planRun.waitForStatus("complete");
    const published = (await planRun.output()) as { status: string; sha: string };
    expect(published.status).toBe("published");
    await planRun.dispose();

    // The published board stamps the pick with its own `planned_at` as the pick's `asked_at`, as
    // it stamps a question's, and the status comment shows the line a writer quote-replies.
    const planned = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, published.sha) ?? "",
    ) as WrittenBoard;
    expect(planned.picks).toEqual([{ ...PICK, asked_at: planned.planned_at }]);
    expect(statusComment().body).toContain(PICK_LINE);

    // A writer quote-replies the pick's line with a value: the answer run records it on the pick
    // and plans again, since a pick has no patch path.
    const answer = fakeGitHub().seedComment(ISSUE, {
      body: `> ${PICK_LINE}\nUse /contact instead.`,
      user: "maintainer",
      createdAt: "2030-01-01T00:00:00Z",
    });
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: PICK_ANSWERED_PLAN }] },
    ]);
    const answerRun = await startPlan(feedbackTrigger("delivery-201", answer));
    const recorded = (await answerRun.step("record-answers")) as string;
    const recordedBoard = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, recorded) ?? "",
    ) as WrittenBoard;
    expect(recordedBoard.replan).toBe(true);
    expect(recordedBoard.picks).toEqual([
      {
        ...PICK,
        asked_at: planned.planned_at,
        answer: {
          text: "Use /contact instead.",
          by: "maintainer",
          at: "2030-01-01T00:00:00Z",
          comment: answer.id,
        },
      },
    ]);
    // The status comment is re-rendered with the answer, and the run plans again from this
    // revision, which the previous board the planner reads holds.
    await answerRun.step("status-answers");
    const rerendered = statusComment().body;
    expect(rerendered).toContain("Pick p1:");
    expect(rerendered).toContain("answered by `maintainer`");
    expect(rerendered).toContain("Use /contact instead.");
    await answerRun.step("plan-started");
    await answerRun.waitForStatus("complete");
    const replanned = (await answerRun.output()) as { status: string; sha: string };
    expect(replanned.status).toBe("published");
    await answerRun.dispose();
    const revision = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, replanned.sha) ?? "",
    ) as WrittenBoard;
    expect(revision.picks).toEqual(recordedBoard.picks);
    expect(revision.tasks[0]?.brief).toBe("Add the page at /contact.");

    // A second answer to the same pick, on the tasks revision the re-plan published: its re-plan
    // asks a design question, so the questions revision carries the answered pick too.
    const second = fakeGitHub().seedComment(ISSUE, {
      body: `> ${PICK_LINE}\nServe /contact from a redirect.`,
      user: "maintainer",
      createdAt: "2030-02-01T00:00:00Z",
    });
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: DESIGN_QUESTIONS }] },
    ]);
    const questionsRun = await startPlan(feedbackTrigger("delivery-202", second));
    await questionsRun.waitForStatus("complete");
    const asked = (await questionsRun.output()) as { status: string; sha: string };
    expect(asked.status).toBe("published");
    await questionsRun.dispose();
    const questionsBoard = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, asked.sha) ?? "",
    ) as WrittenBoard;
    expect(questionsBoard.phase).toBe("questions");
    expect(questionsBoard.picks).toEqual([
      {
        ...PICK,
        asked_at: planned.planned_at,
        answer: {
          text: "Serve /contact from a redirect.",
          by: "maintainer",
          at: "2030-02-01T00:00:00Z",
          comment: second.id,
        },
      },
    ]);
  }, 240_000);

  it("refuses to approve a board whose pick answer is not recorded", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: PICK_PLAN }] },
    ]);
    const planRun = await startPlan(planTrigger("delivery-210"));
    await planRun.waitForStatus("complete");
    expect(await planRun.output()).toMatchObject({ status: "published" });
    await planRun.dispose();

    // A writer quote-replies the pick's line, and no answer run has recorded it.
    const answer = fakeGitHub().seedComment(ISSUE, {
      body: `> ${PICK_LINE}\nUse /contact instead.`,
      user: "maintainer",
      createdAt: "2030-03-01T00:00:00Z",
    });
    approveBoard();

    const run = await startPlan(approveTrigger("delivery-211"));
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({
      status: "label-refused",
      reason: expect.stringContaining("are not all recorded on"),
    });
    // The unrecorded pick answer is named, and no approval was recorded.
    const bodies =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.map((entry) => entry.body)
        .join("\n") ?? "";
    expect(bodies).toContain("pick p1: a quote-reply answers it, which the board does not record");
    expect(bodies).toContain(`quote-replies not recorded yet (comments ${answer.id})`);
    expect(fakeGitHub().fileOn(planBranch(ISSUE), APPROVAL_FILE)).toBeNull();
    await run.dispose();
  }, 180_000);

  it("settles an approved board's recommendations as its approver's accepted answers, and names the approval", async () => {
    // A board with one detail question, answered by the planner's recommendation.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: DETAIL_PLAN }] },
    ]);
    const run = await startPlan(planTrigger("delivery-120"));
    await run.waitForStatus("complete");
    const published = (await run.output()) as { sha: string };
    await run.dispose();
    const planned = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, published.sha) ?? "",
    ) as WrittenBoard;
    expect(planned.answers).toMatchObject([{ question: "q1", kind: "recommended", option: "a" }]);
    expect(planned.settled).toEqual([]);

    // A writer approves it. The run is stopped at the approval commit, before its reconcile
    // writes a status: no task builds, so the re-plan below is not refused for one.
    const at = approveBoard();
    const approval = await startPlan(approveTrigger("delivery-121"));
    const approvalCommit = (await approval.step("record")) as string;
    await approval.terminate();
    await approval.dispose();
    expect(approvalCommit).not.toBe(published.sha);
    // The branch's trees are still the factory's, and the approval changed no board: the
    // approved commit holds board.json alone, the approval commit the same board.json and the
    // record (approvedTreeProblem(), through readApprovedBoard()).
    const read = await readBranchNow();
    expect(read).toMatchObject({
      kind: "approved",
      approvedSha: published.sha,
      tip: approvalCommit,
    });
    expect(read.kind === "approved" ? read.approvedBoard : null).toBe(
      fakeGitHub().fileAt(BOARD_FILE, published.sha),
    );

    // A writer plans again: the recommendation the approval took is that approver's accepted
    // answer, at the approval time, and both prompts say the board was approved.
    const asked = fakeModel().requests.length;
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: DETAIL_PLAN }] },
    ]);
    const replan = await startPlan(planAgain("delivery-122"));
    await replan.waitForStatus("complete");
    const output = (await replan.output()) as { status: string; sha: string };
    expect(output.status).toBe("published");
    await replan.dispose();
    const revision = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, output.sha) ?? "") as WrittenBoard;
    expect(revision.questions).toEqual([]);
    expect(revision.settled).toEqual([
      {
        id: "q1",
        text: DETAIL_PLAN.questions[0]!.text,
        options: { a: "/about", b: "/team" },
        recommended: "a",
        kind: "detail",
        answer: {
          question: "q1",
          asked_at: expect.any(String),
          kind: "accepted",
          option: "a",
          text: null,
          by: "maintainer",
          at,
          comment: null,
        },
      },
    ]);
    // Both prompts name the approval: the questions round's, and the plan's.
    expect(approvalPrompts(asked, at)).toBe(true);
  }, 240_000);

  it("refuses a re-plan that rewords an approved recommendation no writer's comment reopened", async () => {
    const at = "2026-12-20T09:00:00Z";
    await seedOldApprovedBoard(at);
    // The approved board as the branch holds it, before the run.
    const approvedText = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    expect(approvedText).toContain(`"recommended": "a"`);
    const reworded = {
      ...DETAIL_PLAN,
      questions: [
        {
          ...DETAIL_PLAN.questions[0]!,
          text: "Which path should the page's route use?",
        },
      ],
    };

    // A re-plan that asks the question in other words would drop the answer the approval took,
    // and no writer's comment asks for it: both turns are refused.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: reworded }] },
      { when: PLAN_FIX_TEST, toolCalls: [{ name: "think_final_answer", args: reworded }] },
    ]);
    const refused = await startPlan(planTrigger("delivery-123"), async (m) => {
      // The branch still holds the approval, so the refused run's reconcile would start the
      // approved board's build. That build is the build agent's run, which this test does not
      // drive: left running, it calls the model beside later tests in this file.
      await m.mockStepResult({ name: "advance-dispatch" }, "mocked");
    });
    await refused.waitForStatus("complete");
    const output = (await refused.output()) as { status: string; errors: string[] };
    expect(output.status).toBe("plan-invalid");
    expect(output.errors.join("\n")).toContain(
      "q1: is answered, but the re-plan asks it in other words",
    );
    // The plan-invalid comment counts the four turns it checked, and nothing was published.
    const bodies =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.map((comment) => comment.body)
        .join("\n") ?? "";
    expect(bodies).toContain("failed the factory's checks 4 times");
    // Nothing was published: the branch still holds the approved board as it was (the mocked
    // advance writes nothing, and an advance never writes a board).
    expect(fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE)).toBe(approvedText);
    await refused.dispose();
    // The run ended, so the reconcile's status write shows the task that builds, not the run.
    expect(statusComment().body).toContain("**Now:** The factory builds t01.");
  }, 240_000);

  it("settles an approved board whose approval.json predates the carry the same way", async () => {
    const at = "2026-12-20T09:00:00Z";
    const approved = await seedOldApprovedBoard(at);
    // The board as it was approved: a recommended answer, and no settled list.
    const old = boardAt(approved) as { settled?: unknown };
    expect(old.settled).toBeUndefined();

    const asked = fakeModel().requests.length;
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: DETAIL_PLAN }] },
    ]);
    const replan = await startPlan(planTrigger("delivery-124"));
    await replan.waitForStatus("complete");
    const output = (await replan.output()) as { status: string; sha: string };
    expect(output.status).toBe("published");
    await replan.dispose();
    const revision = JSON.parse(fakeGitHub().fileAt(BOARD_FILE, output.sha) ?? "") as WrittenBoard;
    expect(revision.questions).toEqual([]);
    expect(revision.settled).toMatchObject([
      { id: "q1", answer: { kind: "accepted", option: "a", by: "maintainer", at } },
    ]);
    expect(approvalPrompts(asked, at)).toBe(true);
  }, 180_000);

  it("carries a feedback-only re-plan, keeping every unnamed task, question and answer as it was", async () => {
    const before = await publishCarryBoard("delivery-40");
    const previous = boardAt(before) as {
      tasks: { id: string; brief: string }[];
      questions: unknown[];
      answers: unknown[];
    };
    expect(previous.tasks.map((task) => task.id)).toEqual(["t01", "t02", "t03"]);
    // The first plan had no previous tasks board to compare with, so it stores no list.
    expect((previous as { what_changed?: unknown }).what_changed).toBeUndefined();
    const asked = fakeModel().requests.length;

    const feedback = seedFeedback();
    scriptCarry();
    const run = await startPlan(feedbackTrigger("delivery-41", feedback));
    expect(await run.step("load-answers")).toMatchObject({ kind: "record" });
    const recorded = (await run.step("record-answers")) as string;
    expect(await run.step("validate-carry")).toMatchObject({ ok: true });
    expect(await run.step("check-carry")).toMatchObject({ ok: true });
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string; sha: string; tasks: number };
    expect(published).toMatchObject({ status: "published", tasks: 3 });
    expect(published.sha).not.toBe(recorded);

    // The carry turn is the run's only model call: it asks no design question at all.
    const carryTurns = fakeModel().requests.slice(asked);
    expect(carryTurns).toHaveLength(1);
    expect(carryTurns[0]?.lastUserText).toContain(CARRY_TEST);
    expect(carryTurns[0]?.lastUserText).toContain("Make it smaller.");

    // Every task the feedback does not reach, and the board's questions and answers, land in the
    // new board exactly as they were.
    const board = boardAt(published.sha) as {
      tasks: { id: string; brief: string }[];
      questions: unknown[];
      answers: unknown[];
      replan: boolean;
      feedback?: unknown;
      carry?: unknown;
      what_changed?: unknown;
    };
    expect(board.tasks.find((task) => task.id === "t03")).toEqual(
      previous.tasks.find((task) => task.id === "t03"),
    );
    expect(board.questions).toEqual(previous.questions);
    expect(board.answers).toEqual(previous.answers);
    // The feedback's task changed, and its one-hop follow-on with the reason the record keeps.
    expect(board.tasks.find((task) => task.id === "t01")?.brief).toBe("Add the page, smaller.");
    expect(board.tasks.find((task) => task.id === "t02")?.brief).toBe("Test the smaller page.");
    expect(board.carry).toEqual({
      named: ["t01"],
      follow_ons: [{ id: "t02", reason: "The page's test follows the page's brief." }],
      adds: [],
      drops: [],
    });
    // The new board waits for no re-plan, and holds no feedback of its own.
    expect(board.replan).toBe(false);
    expect(board.feedback).toBeUndefined();
    // It stores what the re-plan changed, field by field, against the board the run read: t01's
    // brief, and t02's as its follow-on with the reason. Neither a summary nor a task was added
    // or dropped.
    const changes = board.what_changed as {
      previous_sha: string;
      summary: boolean;
      tasks: { id: string; fields: string[] }[];
      added: unknown[];
      dropped: unknown[];
      questions: unknown[];
      follow_ons: { id: string; reason: string }[];
    };
    expect(changes.previous_sha).toBe(recorded);
    expect(changes).toMatchObject({
      summary: false,
      tasks: [
        { id: "t01", fields: ["brief"] },
        { id: "t02", fields: ["brief"] },
      ],
      added: [],
      dropped: [],
      questions: [],
      follow_ons: [{ id: "t02", reason: "The page's test follows the page's brief." }],
    });
    // The status comment shows the same list, with a compare link between the two revisions.
    const status = statusComment().body;
    expect(status).toContain("#### What changed");
    expect(status).toContain(`https://github.com/${REPO}/compare/${recorded}...${published.sha}`);
    expect(status).toContain("- t01: brief.");
    expect(status).toContain("- t02: brief. Follow-on: The page's test follows the page's brief.");
    // A later run, an approval or an answer, reads the same list back through `checkBoard()`, and
    // renders it as it was.
    const reread = checkBoard(
      fakeGitHub().fileAt(BOARD_FILE, published.sha) ?? "",
      { repo: REPO, issue: ISSUE },
      NO_POLICY,
    );
    expect(reread.ok && reread.board.what_changed).toEqual(changes);
    await run.dispose();
  }, 120_000);

  it("names the settled list on a feedback carry of a board planned before the list existed", async () => {
    const before = await publishCarryBoard("delivery-38");
    // A board planned before the settled list existed holds no `settled` key: #261's own board is
    // one. Put that board back, and let a writer's feedback carry it.
    const legacy = boardAt(before);
    delete legacy.settled;
    const stripped = await writeBoardAt(before, legacy);
    expect(boardAt(stripped).settled).toBeUndefined();

    const feedback = seedFeedback();
    scriptCarry();
    const run = await startPlan(feedbackTrigger("delivery-39", feedback));
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string; sha: string };
    expect(published.status).toBe("published");
    // The merge keeps what the board it read had, and the board it read had no list: the revision
    // still names one, empty, so every `board.json` the plan workflow writes holds the key.
    expect(published.sha).not.toBe(stripped);
    expect(boardAt(published.sha).settled).toEqual([]);
    await run.dispose();
  }, 120_000);

  it("refuses a broader change with a comment, and leaves the board as it stands", async () => {
    await publishCarryBoard("delivery-42");
    const feedback = seedFeedback();
    const commentsBefore = fakeGitHub().issue(ISSUE)?.comments.length ?? 0;
    scriptCarry(CARRY_BROADER);
    const run = await startPlan(feedbackTrigger("delivery-43", feedback));
    const recorded = (await run.step("record-answers")) as string;
    await run.waitForStatus("complete");
    const output = (await run.output()) as { status: string; reason: string; comment: string };
    expect(output.status).toBe("refused");
    expect(output.reason).toBe("The feedback needs a design question the board never asked.");

    // No revision was written: the board branch is still where the answers were recorded.
    expect(fakeGitHub().branchTip(planBranch(ISSUE))).toBe(recorded);
    const kept = boardAt(recorded) as { replan: boolean };
    expect(kept.replan).toBe(true);

    // The refusal comment is the only comment the run posts, and it names the ways forward.
    const comments = fakeGitHub().issue(ISSUE)?.comments ?? [];
    expect(comments).toHaveLength(commentsBefore + 1);
    const refusal = comments.find((comment) =>
      comment.body.includes("To make the change, someone who can push can either:"),
    );
    expect(refusal?.body).toContain("The feedback needs a design question the board never asked.");
    expect(refusal?.body).toContain("quote-reply the `Task tNN:` line");
    // The status comment shows the board as it stands, and no longer says the factory is planning
    // again; the planning label is gone.
    const status = statusComment().body;
    expect(status).not.toContain("the factory is planning again");
    expect(status).toContain(
      "The re-plan was refused: the task feedback needs a broader change than a re-plan driven by feedback may make",
    );
    const labels =
      fakeGitHub()
        .issue(ISSUE)
        ?.labels.map((label) => label.name) ?? [];
    expect(labels).not.toContain("plan: planning");
    await run.dispose();
    const { runs } = await planAgent(`${REPO}#${ISSUE}`).statusState();
    expect(runs.at(-1)).toMatchObject({
      ended: true,
      result: "refused; the run's comment says why",
    });
  }, 120_000);

  it("ends plan-invalid when the carry and all three fix turns fail the checks, and says four times", async () => {
    await publishCarryBoard("delivery-44");
    const feedback = seedFeedback();
    // The base turn and each of the three fix turns change a task no feedback names, so every
    // turn's check refuses it.
    fakeModel().answers([
      { when: CARRY_TEST, toolCalls: [{ name: "think_final_answer", args: CARRY_UNREACHABLE }] },
      {
        when: CARRY_FIX_TEST,
        toolCalls: [{ name: "think_final_answer", args: CARRY_UNREACHABLE }],
      },
    ]);
    const run = await startPlan(feedbackTrigger("delivery-45", feedback));
    const recorded = (await run.step("record-answers")) as string;
    expect(await run.step("validate-carry")).toMatchObject({ ok: false });
    expect(await run.step("validate-fixed-carry")).toMatchObject({ ok: false });
    expect(await run.step("validate-fixed-carry-2")).toMatchObject({ ok: false });
    expect(await run.step("validate-fixed-carry-3")).toMatchObject({ ok: false });
    await run.waitForStatus("complete");
    const output = (await run.output()) as { status: string; errors: string[]; comment: string };
    expect(output.status).toBe("plan-invalid");
    const errors = output.errors.join("\n");
    expect(errors).toContain("t03");
    expect(errors).toContain("broader change");
    // Nothing was published, and the run says why on the issue: the base turn and its three fix
    // turns, four in all.
    expect(fakeGitHub().branchTip(planBranch(ISSUE))).toBe(recorded);
    expect(
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.some((comment) => comment.body.includes("failed the factory's checks 4 times")),
    ).toBe(true);
    // Each fix turn was prompted with the errors the last one left.
    const fixes = fakeModel().requests.filter((request) =>
      request.lastUserText.includes(CARRY_FIX_TEST),
    );
    expect(fixes).toHaveLength(3);
    expect(fixes[2]?.lastUserText).toContain("broader change");
    await run.dispose();
  }, 180_000);

  it("plans the whole board when a writer edited an older comment since it was planned", async () => {
    await publishCarryBoard("delivery-46");
    // An older comment, edited after the board was planned: it may say something else than the
    // planner read, so the re-plan may not carry, and plans the whole board.
    const older = fakeGitHub().seedComment(ISSUE, {
      body: "Please keep the docs short.",
      user: "maintainer",
      createdAt: "2020-01-01T00:00:00Z",
    });
    older.updatedAt = "2030-06-01T00:00:00Z";
    const feedback = seedFeedback();
    // No plan recorded the older comment, and the answer run gives it no outcome, so its mark
    // stays below it: the re-plan says what it did with it.
    scriptFullPlan({
      ...PLAN,
      comments: [{ comment: older.id, outcome: "declined", reason: "The docs stay short." }],
    });
    const asked = fakeModel().requests.length;
    const run = await startPlan(feedbackTrigger("delivery-47", feedback));
    expect(await run.step("questions:submit")).toEqual({ submissionId: expect.any(String) });
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string; sha: string };
    expect(published.status).toBe("published");

    // The questions round and the plan ran, and no carry did.
    const turns = fakeModel().requests.slice(asked);
    expect(turns).toHaveLength(2);
    expect(turns[0]?.lastUserText).toContain(DESIGN_TEST);
    expect(turns[1]?.lastUserText).toContain("Read the code you need, then return the plan.");
    const board = boardAt(published.sha) as {
      tasks: { id: string }[];
      carry?: unknown;
      what_changed?: {
        previous_sha: string;
        summary: boolean;
        tasks: unknown[];
        added: unknown[];
        dropped: { id: string; title: string }[];
        follow_ons: unknown[];
      };
    };
    expect(board.carry).toBeUndefined();
    expect(board.tasks.map((task) => task.id)).toEqual(["t01"]);
    // The whole re-plan's board stores what it changed against the tasks board before it: the
    // summary, and the two tasks it dropped, by id and title.
    expect(board.what_changed).toMatchObject({
      summary: true,
      tasks: [],
      added: [],
      dropped: [
        { id: "t02", title: "Test the page" },
        { id: "t03", title: "Write the page's docs" },
      ],
      follow_ons: [],
    });
    expect(board.what_changed?.previous_sha).toMatch(/^[0-9a-f]{40}$/);
    const status = statusComment().body;
    expect(status).toContain("- The summary changed.");
    expect(status).toContain("- t02 dropped: Test the page");
    expect(status).toContain(
      `https://github.com/${REPO}/compare/${board.what_changed?.previous_sha}...${published.sha}`,
    );
    await run.dispose();
  }, 120_000);

  it("plans the whole board when plan: run is added after a writer's feedback", async () => {
    await publishCarryBoard("delivery-48");
    // Feedback no run has recorded: the label plans the whole board, as it always has.
    const feedback = seedFeedback();
    fakeGitHub().labelIssue(ISSUE, "plan: run", { actor: "maintainer" });
    // The board records no comment, so the planner gives the writer's comment an outcome.
    scriptFullPlan({
      ...PLAN,
      comments: [{ comment: feedback.id, outcome: "applied", tasks: ["t01"], direction: false }],
    });
    const asked = fakeModel().requests.length;
    const run = await startPlan(planTrigger("delivery-49"));
    expect(await run.step("questions:submit")).toEqual({ submissionId: expect.any(String) });
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string; sha: string };
    expect(published.status).toBe("published");
    const turns = fakeModel().requests.slice(asked);
    expect(turns).toHaveLength(2);
    expect(turns[0]?.lastUserText).toContain(DESIGN_TEST);
    const board = boardAt(published.sha) as {
      tasks: { id: string }[];
      carry?: unknown;
      comments?: { id: number; by: string; sha256: string; outcome: unknown }[];
      comments_read_through?: number;
    };
    expect(board.carry).toBeUndefined();
    expect(board.tasks.map((task) => task.id)).toEqual(["t01"]);
    // The board records the comment it read, with its author, its body's hash and its outcome,
    // and the mark moves to the last comment the run read.
    expect(board.comments).toEqual([
      {
        id: feedback.id,
        by: "maintainer",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        outcome: { kind: "applied", tasks: ["t01"], direction: false },
      },
    ]);
    expect(board.comments_read_through).toBe(feedback.id);
    const labels =
      fakeGitHub()
        .issue(ISSUE)
        ?.labels.map((label) => label.name) ?? [];
    expect(labels).not.toContain("plan: run");
    await run.dispose();
  }, 120_000);

  it("refuses an answer run past the comment limit, and records nothing", async () => {
    const before = await publishCarryBoard("delivery-100");
    // Two plain comments past the limit a run reads, and a quote-reply the run would record: it
    // refuses rather than read a cut, so nothing is recorded and no revision is written.
    fakeGitHub().seedComment(ISSUE, { body: "x".repeat(65_000), user: "maintainer" });
    fakeGitHub().seedComment(ISSUE, { body: "y".repeat(65_000), user: "maintainer" });
    const feedback = seedFeedback();
    scriptCarry();
    const run = await startPlan(feedbackTrigger("delivery-101", feedback));
    await run.waitForStatus("complete");
    const output = (await run.output()) as { status: string; reason: string; comment: string };
    expect(output.status).toBe("refused");
    expect(output.reason).toContain("over the 120,000 a run reads");
    // The comment says why in the factory's own words, and names each comment that does not fit
    // by its id, its author and its length — never its text.
    const refusal = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((comment) => comment.body.includes("over the 120,000 a run reads"));
    expect(refusal?.body).toContain("refuses rather than plan on a cut");
    expect(refusal?.body).toContain("comment ");
    expect(refusal?.body).toContain("characters");
    expect(refusal?.body).not.toContain("xxxxx");
    // Nothing was recorded: the branch is still the board the run read, with no comment record.
    expect(fakeGitHub().branchTip(planBranch(ISSUE))).toBe(before);
    expect(boardAt(before).comments).toBeUndefined();
    await run.dispose();
  }, 120_000);

  it("records each quote-reply's outcome, and the next full re-plan gives a plain comment its own", async () => {
    await publishCarryBoard("delivery-102");
    const feedback = seedFeedback();
    scriptCarry();
    const run = await startPlan(feedbackTrigger("delivery-103", feedback));
    const recorded = (await run.step("record-answers")) as string;
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string; sha: string };
    expect(published.status).toBe("published");
    // The revision the run records holds the feedback's outcome, with its author and its body's
    // hash, and the mark stops at it: a comment it gave no outcome stays above it.
    const board = boardAt(recorded) as {
      comments?: { id: number; by: string; sha256: string; outcome: unknown }[];
      comments_read_through?: number;
    };
    expect(board.comments).toEqual([
      {
        id: feedback.id,
        by: "maintainer",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        outcome: { kind: "applied", tasks: ["t01"], direction: false },
      },
    ]);
    expect(board.comments_read_through).toBe(feedback.id);
    // The carry publishes the same record.
    const carried = boardAt(published.sha) as typeof board;
    expect(carried.comments).toEqual(board.comments);
    expect(carried.comments_read_through).toBe(feedback.id);

    // A plain comment after the board was planned is no quote-reply, so no run has given it an
    // outcome yet: it blocks the carry, and the label's full re-plan records its outcome beside
    // the one the answer run recorded.
    const plain = fakeGitHub().seedComment(ISSUE, {
      body: "Please keep the docs short.",
      user: "maintainer",
      createdAt: "2030-06-01T00:00:00Z",
    });
    expect(plain.id).toBeGreaterThan(feedback.id);
    fakeGitHub().labelIssue(ISSUE, "plan: run", { actor: "maintainer" });
    scriptFullPlan({
      ...PLAN,
      comments: [{ comment: plain.id, outcome: "declined", reason: "The docs stay short." }],
    });
    const again = await startPlan(planTrigger("delivery-104"));
    await again.waitForStatus("complete");
    const replanned = (await again.output()) as { status: string; sha: string };
    expect(replanned.status).toBe("published");
    const next = boardAt(replanned.sha) as typeof board;
    expect(next.comments?.map((comment) => comment.id)).toEqual([feedback.id, plain.id]);
    expect(next.comments?.[1]?.outcome).toEqual({
      kind: "declined",
      reason: "The docs stay short.",
    });
    expect(next.comments_read_through).toBe(plain.id);
    await run.dispose();
    await again.dispose();
  }, 120_000);

  it("keeps the mark below a plain comment that comes before a recorded quote-reply", async () => {
    await publishCarryBoard("delivery-107");
    // A plain comment, then a quote-reply: the answer run gives the quote-reply its outcome and
    // none to the plain comment, so the mark stops just below the plain comment instead of
    // jumping it with the quote-reply's id.
    const plain = fakeGitHub().seedComment(ISSUE, {
      body: "Please keep the docs short.",
      user: "maintainer",
      createdAt: "2030-01-01T00:00:00Z",
    });
    const feedback = seedFeedback(
      "> Task t01: Add the page\nMake it smaller.",
      "2030-01-02T00:00:00Z",
    );
    expect(feedback.id).toBeGreaterThan(plain.id);
    // The plain comment blocks the carry, so the run plans the whole board, and the plan's check
    // wants the plain comment's outcome: the planner gives it one.
    scriptFullPlan({
      ...PLAN,
      comments: [{ comment: plain.id, outcome: "declined", reason: "The docs stay short." }],
    });
    const asked = fakeModel().requests.length;
    const run = await startPlan(feedbackTrigger("delivery-108", feedback));
    const recorded = (await run.step("record-answers")) as string;
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string; sha: string };
    expect(published.status).toBe("published");

    const board = boardAt(recorded) as {
      comments?: { id: number; outcome: unknown }[];
      comments_read_through?: number;
    };
    expect(board.comments?.map((comment) => comment.id)).toEqual([feedback.id]);
    expect(board.comments_read_through).toBe(plain.id - 1);
    // The planner read the plain comment as one no plan has recorded, beside the quote-reply's
    // recorded outcome.
    const plan = fakeModel()
      .requests.slice(asked)
      .find((turn) => turn.lastUserText.includes("Read the code you need, then return the plan."));
    expect(plan?.lastUserText).toContain(`<comment id="${plain.id}"`);
    expect(plan?.lastUserText).toMatch(
      new RegExp(`<comment id="${plain.id}"[^>]*outcome="not read yet">`),
    );
    expect(plan?.lastUserText).toMatch(
      new RegExp(`<comment id="${feedback.id}"[^>]*outcome="applied \\(t01\\)">`),
    );
    // The full re-plan records the plain comment's outcome, keeps the quote-reply's, and moves
    // the mark past both.
    const next = boardAt(published.sha) as typeof board;
    expect(next.comments?.map((comment) => comment.id)).toEqual([plain.id, feedback.id]);
    expect(next.comments?.[0]?.outcome).toEqual({
      kind: "declined",
      reason: "The docs stay short.",
    });
    expect(next.comments_read_through).toBe(feedback.id);
    await run.dispose();
  }, 120_000);

  it("records a quote-reply the answer run skips as not read, with the factory's reason", async () => {
    await publishCarryBoard("delivery-105");
    const feedback = seedFeedback();
    // A quote-reply of a task the board does not have: the run reads it and records nothing, and
    // its note says why in the factory's own words.
    const unknown = fakeGitHub().seedComment(ISSUE, {
      body: "> Task t09: No such task\nDo something else.",
      user: "maintainer",
      createdAt: "2030-01-03T00:00:00Z",
    });
    scriptCarry();
    const run = await startPlan(feedbackTrigger("delivery-106", feedback));
    const recorded = (await run.step("record-answers")) as string;
    await run.waitForStatus("complete");
    const board = boardAt(recorded) as {
      comments?: { id: number; outcome: unknown }[];
      comments_read_through?: number;
    };
    expect(board.comments).toEqual([
      {
        id: feedback.id,
        outcome: { kind: "applied", tasks: ["t01"], direction: false },
        by: "maintainer",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      {
        id: unknown.id,
        outcome: {
          kind: "not read",
          reason: expect.stringContaining("the board has no such task"),
        },
        by: "maintainer",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
    // The mark moves over both: the run gave each of them an outcome.
    expect(board.comments_read_through).toBe(unknown.id);
    await run.dispose();
  }, 120_000);

  it("lists each writer comment's outcome under the board, and a comment after the read as not read yet", async () => {
    // A writer's comment before the run reads the direction: the planner gives it an outcome.
    const early = fakeGitHub().seedComment(ISSUE, {
      body: "Please keep the docs short.",
      user: "maintainer",
      createdAt: "2030-01-01T00:00:00Z",
    });
    scriptFullPlan({
      ...PLAN,
      comments: [{ comment: early.id, outcome: "declined", reason: "The docs stay short." }],
    });
    const run = await startPlan(planTrigger("delivery-220"));
    // A writer comments again once the run has read the direction, so no run reads it before the
    // status comment is rendered: it shows as not read yet.
    await run.step("load-direction");
    const late = fakeGitHub().seedComment(ISSUE, {
      body: "And add a test.",
      user: "maintainer",
      createdAt: "2030-01-02T00:00:00Z",
    });
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string; sha: string };
    expect(published.status).toBe("published");
    const statusOf = () =>
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.find((comment) => comment.body.includes(statusMarker(ISSUE)))?.body ?? "";
    expect(statusOf()).toContain("#### Writer comments");
    expect(statusOf()).toContain(
      `- [Comment](#issuecomment-${early.id}) by \`maintainer\`: declined (The docs stay short.).`,
    );
    expect(statusOf()).toContain(
      `- [Comment](#issuecomment-${late.id}) by \`maintainer\`: not read yet.`,
    );
    // The late comment sits above the board's mark, so the next run reads it as new.
    expect(boardAt(published.sha).comments_read_through).toBe(early.id);
    await run.dispose();

    // A plain comment above the mark blocks no approval: the board is approved and recorded. The
    // run is stopped at the approval commit, before its reconcile starts a build.
    approveBoard();
    const approval = await startPlan(approveTrigger("delivery-221"));
    const approvalCommit = (await approval.step("record")) as string;
    expect(approvalCommit).not.toBe(published.sha);
    await approval.terminate();
    await approval.dispose();
  }, 240_000);

  it("names the planner's cause when a carry turn's output does not fit the carry schema", async () => {
    await publishCarryBoard("delivery-50");
    const feedback = seedFeedback();
    // `broader` is not the object the carry schema takes, so the turn fails its schema, and so
    // does each of the carry's two asks: the run fails on the second one, and the notice names it.
    const bad = { tasks: [], adds: [], drops: [], broader: "no" };
    fakeModel().answers([
      { when: CARRY_TEST, toolCalls: [{ name: "think_final_answer", args: bad }] },
      { when: ASK_INVALID, toolCalls: [{ name: "think_final_answer", args: bad }] },
    ]);
    const run = await startPlan(feedbackTrigger("delivery-51", feedback));
    await run.waitForStatus("errored");
    const notice = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((comment) => comment.body.includes("failed at step `carry-ask-2`"));
    expect(notice?.body).toContain("the planner did not finish");
    expect(notice?.body).toContain("the plan did not match its schema");
    expect(notice?.body).toContain("`broader`");
    await run.dispose();
  }, 120_000);

  it("asks for the carry's report again when its fields are wrong, and lands as today", async () => {
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
      warnings.push(entry as Record<string, unknown>);
    });
    try {
      await publishCarryBoard("delivery-310");
      const feedback = seedFeedback();
      // The first report misses the schema (`drops` is not a list); the ask's matches.
      fakeModel().answers([
        { when: CARRY_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_CARRY }] },
        { when: ASK_INVALID, toolCalls: [{ name: "think_final_answer", args: CARRY_T01 }] },
      ]);
      const run = await startPlan(feedbackTrigger("delivery-311", feedback));
      expect(await run.step("validate-carry")).toMatchObject({ ok: true });
      await run.waitForStatus("complete");
      const published = (await run.output()) as { status: string };
      expect(published.status).toBe("published");
      // The ask names the field the schema refused, in the same conversation, and the warning the
      // refused turn logged names it too: the schema's words, never the report's.
      const ask = fakeModel().requests.find((request) =>
        request.lastUserText.includes(ASK_INVALID),
      );
      expect(ask?.lastUserText).toContain("drops: expected array");
      expect(ask?.lastUserText).not.toContain(MARKER);
      const [warning] = logged(warnings, "report-invalid");
      expect(warning).toMatchObject({ step: "carry" });
      expect(String(warning?.fields)).toBe("drops: expected array");
      expect(String(warning?.fields)).not.toContain(MARKER);
      await run.dispose();
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);

  it("asks for the carry's report again when the turn sends none, and lands as today", async () => {
    await publishCarryBoard("delivery-312");
    const feedback = seedFeedback();
    fakeModel().answers([
      { when: CARRY_TEST, text: "The re-plan is ready." },
      { when: TOOL_CALL_NUDGE, text: "The re-plan is ready." },
      { when: ASK_NO_REPORT, toolCalls: [{ name: "think_final_answer", args: CARRY_T01 }] },
    ]);
    const run = await startPlan(feedbackTrigger("delivery-313", feedback));
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string };
    expect(published.status).toBe("published");
    expect(await run.step("validate-carry")).toMatchObject({ ok: true });
    // The turn that sent no report made three calls: its prompt's, then the two nudges.
    expect(
      fakeModel().requests.filter((request) => request.lastUserText.includes(TOOL_CALL_NUDGE)),
    ).toHaveLength(2);
    expect(
      fakeModel().requests.some((request) => request.lastUserText.includes(ASK_NO_REPORT)),
    ).toBe(true);
    await run.dispose();
  }, 120_000);

  it("fails when the carry's turn sends no report three times, and names the step", async () => {
    await publishCarryBoard("delivery-314");
    const feedback = seedFeedback();
    fakeModel().answers([
      { when: CARRY_TEST, text: "The re-plan is ready." },
      { when: TOOL_CALL_NUDGE, text: "The re-plan is ready." },
      { when: ASK_NO_REPORT, text: "The re-plan is ready." },
    ]);
    const run = await startPlan(feedbackTrigger("delivery-315", feedback));
    await run.waitForStatus("errored");
    // The base turn and its two asks sent none, so the run fails on the last ask.
    const notice = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((comment) => comment.body.includes("failed at step `carry-ask-2`"));
    expect(notice?.body).toContain("the model ended its turn without returning the plan");
    await run.dispose();
  }, 120_000);

  it("runs every step of the carry's third and fourth turns under a name of its own", async () => {
    await publishCarryBoard("delivery-316");
    const feedback = seedFeedback();
    // The change passes `checkCarry()`, and the merged board fails `checkPlan()`: its area
    // pattern is no path. So every turn reaches the merge, the count and the check, and each
    // fix turn runs them under names of its own.
    fakeModel().answers([
      { when: CARRY_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_PATTERN_CARRY }] },
      {
        when: CARRY_FIX_TEST,
        toolCalls: [{ name: "think_final_answer", args: BAD_PATTERN_CARRY }],
      },
    ]);
    const run = await startPlan(feedbackTrigger("delivery-317", feedback));
    for (const n of ["", "-2", "-3"]) {
      expect(await run.step(`validate-fixed-carry${n}`)).toMatchObject({ ok: true });
      expect(await run.step(`merge-fixed-carry${n}`)).toMatchObject({ tasks: expect.any(Array) });
      expect(await run.step(`count-fixed-carry-files${n}`)).toMatchObject({
        counts: expect.any(Object),
      });
      expect(await run.step(`check-fixed-carry${n}`)).toMatchObject({ ok: false });
    }
    await run.waitForStatus("complete");
    const output = (await run.output()) as { status: string; errors: string[] };
    expect(output.status).toBe("plan-invalid");
    expect(output.errors.join("\n")).toContain("supports only");
    await run.dispose();
  }, 180_000);

  it("asks for the questions round's report again when its fields are wrong, and publishes as today", async () => {
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
      warnings.push(entry as Record<string, unknown>);
    });
    try {
      // The first report misses the schema (`questions` is not a list); the ask's matches.
      fakeModel().answers([
        { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_QUESTIONS }] },
        { when: ASK_INVALID, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
        { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: PLAN }] },
      ]);
      const run = await startPlan(planTrigger("delivery-300"));
      await run.waitForStatus("complete");
      const published = (await run.output()) as { status: string };
      expect(published.status).toBe("published");
      // The ask names the field the schema refused, in the same conversation, and the warning the
      // refused turn logged names it too: the schema's words, never the report's.
      const ask = fakeModel().requests[1]?.lastUserText ?? "";
      expect(ask).toContain(ASK_INVALID);
      expect(ask).toContain("questions: expected array");
      expect(ask).not.toContain(MARKER);
      const [warning] = logged(warnings, "report-invalid");
      expect(warning).toMatchObject({ step: "questions" });
      expect(String(warning?.fields)).toBe("questions: expected array");
      expect(String(warning?.fields)).not.toContain(MARKER);
      await run.dispose();
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);

  it("asks for the plan's report again when its fields are wrong, and publishes as today", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_PLAN }] },
      { when: ASK_INVALID, toolCalls: [{ name: "think_final_answer", args: PLAN }] },
    ]);
    const run = await startPlan(planTrigger("delivery-301"));
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string };
    expect(published.status).toBe("published");
    const ask = fakeModel().requests[2]?.lastUserText ?? "";
    expect(ask).toContain(ASK_INVALID);
    expect(ask).toContain("tasks[0].size: one of S, M, L");
    expect(ask).not.toContain(MARKER);
    expect(await run.step("validate-plan")).toMatchObject({ ok: true });
    await run.dispose();
  }, 120_000);

  it("fails when the plan's report is wrong three times, and names the step and the field", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_PLAN }] },
      { when: ASK_INVALID, toolCalls: [{ name: "think_final_answer", args: BAD_PLAN }] },
    ]);
    const run = await startPlan(planTrigger("delivery-302"));
    await run.waitForStatus("errored");
    // The base turn and its two asks: the second ask is the step the run failed on.
    const turns = fakeModel().requests.filter(
      (request) =>
        request.lastUserText.includes(PLAN_TEST) || request.lastUserText.includes(ASK_INVALID),
    );
    expect(turns).toHaveLength(3);
    const notice = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((comment) => comment.body.includes("failed at step `plan-ask-2`"));
    expect(notice?.body).toContain("the planner did not finish");
    expect(notice?.body).toContain("`tasks[0].size`");
    expect(notice?.body).not.toContain(MARKER);
    await run.dispose();
  }, 120_000);

  it("ends plan-invalid when the plan and all three fix turns fail the checks, and says four times", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: LONG_DONE_PLAN }] },
      { when: PLAN_FIX_TEST, toolCalls: [{ name: "think_final_answer", args: LONG_DONE_PLAN }] },
    ]);
    const run = await startPlan(planTrigger("delivery-303"));
    expect(await run.step("validate-plan")).toMatchObject({ ok: false });
    expect(await run.step("validate-fixed-plan")).toMatchObject({ ok: false });
    expect(await run.step("validate-fixed-plan-2")).toMatchObject({ ok: false });
    expect(await run.step("validate-fixed-plan-3")).toMatchObject({ ok: false });
    await run.waitForStatus("complete");
    const output = (await run.output()) as { status: string; errors: string[] };
    expect(output.status).toBe("plan-invalid");
    expect(output.errors.join("\n")).toContain("the limit is 300");
    const bodies =
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.map((comment) => comment.body)
        .join("\n") ?? "";
    expect(bodies).toContain("failed the factory's checks 4 times");
    await run.dispose();
    const { runs } = await planAgent(`${REPO}#${ISSUE}`).statusState();
    expect(runs.at(-1)).toMatchObject({
      ended: true,
      result: "the plan failed the factory's checks",
    });
  }, 180_000);

  it("publishes a plan over one limit once a later fix turn fixes it", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: LONG_DONE_PLAN }] },
      {
        when: PLAN_FIX_TEST,
        toolCalls: [{ name: "think_final_answer", args: LONG_DONE_PLAN }],
        times: 2,
      },
      { when: PLAN_FIX_TEST, toolCalls: [{ name: "think_final_answer", args: PLAN }] },
    ]);
    const run = await startPlan(planTrigger("delivery-304"));
    expect(await run.step("validate-fixed-plan-2")).toMatchObject({ ok: false });
    expect(await run.step("validate-fixed-plan-3")).toMatchObject({ ok: true });
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string };
    expect(published.status).toBe("published");
    // Each fix turn is prompted with the errors the last one left.
    const fixes = fakeModel().requests.filter((request) =>
      request.lastUserText.includes(PLAN_FIX_TEST),
    );
    expect(fixes).toHaveLength(3);
    expect(fixes[2]?.lastUserText).toContain("the limit is 300");
    await run.dispose();
  }, 180_000);

  it("asks for the questions round's report again when the turn sends none, and publishes as today", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, text: "The plan is ready." },
      { when: TOOL_CALL_NUDGE, text: "The plan is ready." },
      { when: ASK_NO_REPORT, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: PLAN }] },
    ]);
    const run = await startPlan(planTrigger("delivery-305"));
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string };
    expect(published.status).toBe("published");
    // The turn that sent no report made three calls: its prompt's, then the two nudges.
    expect(
      fakeModel().requests.filter((request) => request.lastUserText.includes(TOOL_CALL_NUDGE)),
    ).toHaveLength(2);
    expect(
      fakeModel().requests.some((request) => request.lastUserText.includes(ASK_NO_REPORT)),
    ).toBe(true);
    await run.dispose();
  }, 120_000);

  it("fails when the plan's turn sends no report three times, and names the step", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, text: "The plan is ready." },
      { when: TOOL_CALL_NUDGE, text: "The plan is ready." },
      { when: ASK_NO_REPORT, text: "The plan is ready." },
    ]);
    const run = await startPlan(planTrigger("delivery-306"));
    await run.waitForStatus("errored");
    const notice = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((comment) => comment.body.includes("failed at step `plan-ask-2`"));
    expect(notice?.body).toContain("the model ended its turn without returning the plan");
    await run.dispose();
  }, 120_000);

  it("asks for the plan's report again when the turn sends none, and publishes as today", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, text: "The plan is ready." },
      { when: TOOL_CALL_NUDGE, text: "The plan is ready." },
      { when: ASK_NO_REPORT, toolCalls: [{ name: "think_final_answer", args: PLAN }] },
    ]);
    const run = await startPlan(planTrigger("delivery-307"));
    await run.waitForStatus("complete");
    const published = (await run.output()) as { status: string };
    expect(published.status).toBe("published");
    // The plan the ask sent is the one the run counted, checked and published.
    expect(await run.step("validate-plan")).toMatchObject({ ok: true });
    // The turn that sent no report made three calls: its prompt's, then the two nudges.
    expect(
      fakeModel().requests.filter((request) => request.lastUserText.includes(TOOL_CALL_NUDGE)),
    ).toHaveLength(2);
    expect(
      fakeModel().requests.some((request) => request.lastUserText.includes(ASK_NO_REPORT)),
    ).toBe(true);
    await run.dispose();
  }, 120_000);

  it("fails when the questions round's turn sends no report three times, and names the step", async () => {
    fakeModel().answers([
      { when: DESIGN_TEST, text: "The plan is ready." },
      { when: TOOL_CALL_NUDGE, text: "The plan is ready." },
      { when: ASK_NO_REPORT, text: "The plan is ready." },
    ]);
    const run = await startPlan(planTrigger("delivery-308"));
    await run.waitForStatus("errored");
    // The round's base turn and its two asks sent none, so the run fails on the last ask.
    const notice = fakeGitHub()
      .issue(ISSUE)
      ?.comments.find((comment) => comment.body.includes("failed at step `questions-ask-2`"));
    expect(notice?.body).toContain("the model ended its turn without returning the plan");
    await run.dispose();
  }, 120_000);

  it("refuses a tasks run unless its questions revision is the tip and fully answered", async () => {
    const { sha } = await publishQuestions("delivery-9");
    expect(fakeSandbox().starts).toHaveLength(1);

    // A revision still on its recommendation is not answered: nothing is planned, and no
    // sandbox starts.
    const unanswered: PlanTrigger = {
      issue: ISSUE,
      kind: "tasks",
      deliveryId: "delivery-10",
      tip: sha,
    };
    const run = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(unanswered),
      params: unanswered,
    });
    await run.waitForStatus("complete");
    expect(await run.output()).toEqual({
      status: "skipped",
      reason: `the questions at ${sha} are not all answered`,
    });
    expect(fakeSandbox().starts).toHaveLength(1);
    expect(fakeModel().requests).toHaveLength(1);
    await run.dispose();

    // A tip that has moved: the revision the run was started for is no longer the branch's.
    const stale: PlanTrigger = {
      issue: ISSUE,
      kind: "tasks",
      deliveryId: "delivery-11",
      tip: "0".repeat(40),
    };
    const staleRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(stale),
      params: stale,
    });
    await staleRun.waitForStatus("complete");
    expect(await staleRun.output()).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("not the questions revision"),
    });
    expect(fakeSandbox().starts).toHaveLength(1);
    await staleRun.dispose();
  }, 120_000);

  it("records a detail question's tick as a patch, with no sandbox and no planner", async () => {
    // A plan run with no design question plans the tasks in the same conversation, its one
    // detail question naming t01.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      {
        when: "Read the code you need, then return the plan.",
        toolCalls: [{ name: "think_final_answer", args: DETAIL_PLAN }],
      },
    ]);
    const plan = planTrigger("delivery-15");
    const planRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(plan),
      params: plan,
    });
    await planRun.waitForStatus("complete");
    const published = (await planRun.output()) as { status: string; sha: string };
    expect(published.status).toBe("published");
    await planRun.dispose();
    // One planner conversation, one sandbox: the plan run's.
    expect(fakeModel().requests).toHaveLength(2);
    expect(fakeSandbox().starts).toHaveLength(1);

    // The writer ticks the other option of the detail question.
    const comment = statusComment();
    const at = "2026-12-10T13:00:00Z";
    comment.body = comment.body
      .replace("- [x] **q1 a.**", "- [ ] **q1 a.**")
      .replace("- [ ] **q1 b.**", "- [x] **q1 b.**");
    const answer = answerTrigger("delivery-16", {
      comment: comment.id,
      revision: published.sha,
      ticks: [{ kind: "option", question: "q1", choice: "b" }],
      at,
    });
    const answerRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(answer),
      params: answer,
    });
    const recorded = (await answerRun.step("record-answers")) as string;
    await answerRun.waitForStatus("complete");
    // A patch: the revision is the board, with no re-plan, and nothing plans it again.
    expect(await answerRun.output()).toMatchObject({
      status: "answers-recorded",
      sha: recorded,
      tasks: null,
      patch: true,
    });
    await answerRun.dispose();
    expect(fakeModel().requests).toHaveLength(2);
    expect(fakeSandbox().starts).toHaveLength(1);
    const labels =
      fakeGitHub()
        .issue(ISSUE)
        ?.labels.map((label) => label.name) ?? [];
    expect(labels).not.toContain("plan: planning");
    expect(labels).toContain("plan: ready");

    // The revision keeps the tasks and the answer, and passes the factory's checks, so the
    // board can still be approved.
    const text = fakeGitHub().fileAt(BOARD_FILE, recorded) ?? "";
    const revision = JSON.parse(text) as WrittenBoard;
    expect(revision.phase).toBeUndefined();
    expect(revision.replan).toBe(false);
    expect(revision.tasks.map((task) => task.id)).toEqual(["t01"]);
    expect(revision.answers).toEqual([
      {
        question: "q1",
        asked_at: expect.any(String),
        kind: "option",
        option: "b",
        text: null,
        by: "maintainer",
        at,
        comment: null,
      },
    ]);
    expect(checkBoard(text, { repo: REPO, issue: ISSUE }, NO_POLICY)).toMatchObject({ ok: true });

    // The re-render ticks the answer the writer gave.
    expect(statusComment().body).toContain(
      "- [x] **q1 b.** /team (answered by `maintainer` at 2026-12-10T13:00:00Z)",
    );

    // An Other answer on the same detail question is no patch: its own words may change the
    // design, so the run records it with `replan: true` and plans again.
    const other = fakeGitHub().seedComment(ISSUE, {
      body: "> Question q1: Which name should the page's route use?\nUse /contact instead.",
      user: "maintainer",
      createdAt: "2030-01-01T00:00:00Z",
    });
    const quote: PlanTrigger = {
      issue: ISSUE,
      kind: "answer",
      deliveryId: "delivery-17",
      sender: "maintainer",
      comment: other.id,
    };
    const replanRun = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(quote),
      params: quote,
    });
    const replanSha = (await replanRun.step("record-answers")) as string;
    const replanBoard = JSON.parse(
      fakeGitHub().fileAt(BOARD_FILE, replanSha) ?? "",
    ) as WrittenBoard;
    expect(replanBoard.replan).toBe(true);
    expect(replanBoard.answers).toEqual([
      {
        question: "q1",
        asked_at: expect.any(String),
        kind: "other",
        option: null,
        text: "Use /contact instead.",
        by: "maintainer",
        at: "2030-01-01T00:00:00Z",
        comment: other.id,
      },
    ]);
    // The rest of the re-plan is not what this test is about.
    await replanRun.terminate();
    await replanRun.dispose();
  }, 120_000);
  it("lists a repository's extra skill and answers activate_skill from the run's store", async () => {
    // A commit on top of the head that adds a skill the planner may load.
    const withSkill = await fakeGitHub().seedCommit({
      message: "Add a skill the planner may load",
      parents: [head],
      // The head's own files, and the extra skill beside the core one.
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
        ".agents/skills/plan/lint/SKILL.md":
          "---\nname: lint\ndescription: Run the linter before you plan.\n---\nRun `vp lint` first.\n",
        "apps/website/src/index.ts": "export {};\n",
      },
    });
    fakeGitHub().seedBranch("main", withSkill);
    fakeSandbox().scriptPrepare({ headSha: withSkill });
    // The planner's turn loads the extra twice, then reports its plan.
    const planTurn = "Read the code you need, then return the plan.";
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      {
        when: planTurn,
        times: 1,
        toolCalls: [{ name: "activate_skill", args: { name: "lint" }, id: "load-1" }],
      },
      {
        when: planTurn,
        times: 1,
        toolCalls: [{ name: "activate_skill", args: { name: "lint" }, id: "load-2" }],
      },
      { when: planTurn, times: 1, toolCalls: [{ name: "think_final_answer", args: PLAN }] },
    ]);
    const run = await startPlan(planTrigger("delivery-skills"));
    const read = (await run.step("read-skills")) as { core: string };
    expect(read.core).toContain("Plan it.");
    expect(await run.step("plan:submit")).toEqual({ submissionId: expect.any(String) });
    await run.waitForStatus("complete");
    await run.dispose();

    const requests = fakeModel().requests;
    // The planner's prompt lists the extra below its core skill, and never its path.
    expect(systemText(requests[1])).toContain("- lint: Run the linter before you plan.");
    // The first load answered with the skill's text; the second said it was already loaded.
    const toolResults = (index: number) =>
      JSON.stringify(
        (requests[index]?.body.messages ?? []).filter((message) => message.role === "tool"),
      );
    expect(toolResults(2)).toContain("Run `vp lint` first.");
    expect(toolResults(3)).toContain("already loaded in this turn");
  }, 120_000);

  it("keeps a run's skills across resetConversation, and gives another run none", async () => {
    const agent = planAgent(`${REPO}#${ISSUE}`);
    await runInDurableObject(agent, async (instance: PlanAgent) => {
      const file = (name: string) => ({
        path: `.agents/skills/shared/${name}/SKILL.md`,
        text: `---\nname: ${name}\ndescription: ${name}\n---\nDo ${name}.\n`,
        source: "repo" as const,
      });
      const names = async () => {
        const catalog = await loadSkillCatalog(instance.getSkills());
        return catalog.skills.map(({ skill }) => skill.name);
      };

      await instance.setRunId("plan-7-run-a");
      await instance.storeSkills("plan-7-run-a", "plan", [file("lint")]);
      // A second set of the same run merges into its entry instead of replacing it.
      await instance.storeSkills("plan-7-run-a", "review", [file("docs")]);
      await instance.setTurnSkills("plan-7-run-a", "review", "implement");
      expect(await names()).toEqual(["docs"]);
      // A turn record of another run is ignored, and a reset leaves the skills.
      await instance.setTurnSkills("plan-7-run-c", "review", "implement");
      expect(await names()).toEqual(["lint"]);
      await instance.resetConversation();
      expect(await names()).toEqual(["lint"]);
      // Another run has none until its own store, which replaces the whole entry.
      await instance.setRunId("plan-7-run-b");
      expect(await names()).toEqual([]);
      await instance.storeSkills("plan-7-run-b", "plan", [file("docs")]);
      expect(await names()).toEqual(["docs"]);
    });
  }, 120_000);

  it("gives a guide once while the model has it, and again after a cut or a reset", async () => {
    const agent = planAgent(`${REPO}#${ISSUE}`);
    await runInDurableObject(agent, async (instance: PlanAgent) => {
      const { run_command, write_file } = instance.getTools();
      const options = { toolCallId: "call", messages: [], context: {} };
      const list = async () =>
        (await run_command.execute?.({ command: "ls docs" }, options)) as Record<string, unknown>;
      /** A turn that starts with `value` as the one tool answer the model is given. */
      const turnWith = async (value: unknown) =>
        await instance.beforeTurn({
          messages: [
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "call",
                  toolName: "run_command",
                  output: { type: "json", value },
                },
              ],
            },
          ],
        } as unknown as Parameters<PlanAgent["beforeTurn"]>[0]);

      fakeSandbox().scriptPrepare({ headSha: "a".repeat(40) });
      await instance.prepare(REPO, "plan-7-guides");
      await instance.storeGuides("plan-7-guides", "a".repeat(40), [
        { path: "AGENTS.md", bytes: 5, text: "Root." },
        { path: "docs/AGENTS.md", bytes: 5, text: "Docs." },
      ]);
      const guides = {
        guides: [
          { path: "AGENTS.md", text: "Root." },
          { path: "docs/AGENTS.md", text: "Docs." },
        ],
      };

      // A write names its own path, and its text answer keeps a field of its own.
      const wrote = await write_file.execute?.({ path: "docs/a.md", content: "A." }, options);
      expect(wrote).toEqual({ result: "Wrote /workspace/docs/a.md", repository_guides: guides });
      const again = await list();
      expect(again).not.toHaveProperty("repository_guides");

      // The next turn is given that answer whole, so nothing comes again; then it is given it cut.
      await turnWith(wrote);
      expect(await list()).not.toHaveProperty("repository_guides");
      await turnWith(JSON.stringify(wrote).slice(0, 40));
      expect((await list()).repository_guides).toEqual(guides);

      await instance.resetConversation();
      expect((await list()).repository_guides).toEqual(guides);
      // Another run has none of this run's guides.
      await instance.setRunId("plan-7-other");
      await instance.resetConversation();
      expect(await list()).not.toHaveProperty("repository_guides");
    });
  }, 120_000);

  // ---------------------------------------------------------------------------
  // A captain hand-off: the maintainer's request stands for the label, through the proof the
  // captain's own run records (docs/design/captain-agent.md §4).

  /** The captain run whose proof the implement runs below stand on. */
  const CAPTAIN_RUN = "captain-7-run-1";
  /** The maintainer's request, as the captain's trigger delivered it. */
  const CAPTAIN_REQUEST = "@oxc-captain please fix this";
  /** When the App added `implement: run` on the captain's write, and when the captain replied. */
  const CAPTAIN_LABEL_AT = "2026-12-10T10:00:00Z";
  const CAPTAIN_REPLY_AT = "2026-12-10T10:05:00Z";

  /**
   * Seeds an issue as a captain hand-off leaves it: the maintainer's request, the App's own
   * `implement: run` label event, the captain run's reply after it, and the proof the run recorded
   * in the captain's Durable Object. `options` adds what a later writer, label or edit did, and
   * says what the captain's record holds.
   */
  async function seedCaptainImplement(options: {
    deliveryId: string;
    /** The issue the hand-off is about; one of its own per case, so no case sees another's label. */
    issue?: number;
    /** The label the captain's run added: `implement: run` unless the request asked for a plan. */
    label?: "implement: run" | "plan: run";
    /** The login the request's comment is the author's, and the trigger's labeler. */
    author?: string;
    /** The request's body as GitHub has it now, when it differs from the one delivered. */
    body?: string;
    /** Whether the captain run's own reply follows the label; true by default. */
    reply?: boolean;
    /** What happened after the label: a comment, a label, or a title or body edit. */
    after?: { comment?: { body: string; user: string }; label?: string; editedAt?: string };
    /** The event id the captain's record names, when it is not the label's own. */
    recordEvent?: number;
  }): Promise<PlanTrigger> {
    const issueNumber = options.issue ?? ISSUE;
    const label = options.label ?? "implement: run";
    const author = options.author ?? "maintainer";
    const github = fakeGitHub();
    if (issueNumber !== ISSUE) {
      github.seedIssue({
        number: issueNumber,
        title: "A captain direction",
        body: "Fix this.",
      });
    }
    const request = github.seedComment(issueNumber, {
      body: CAPTAIN_REQUEST,
      user: author,
      createdAt: "2026-12-10T09:00:00Z",
    });
    if (options.body !== undefined) request.body = options.body;
    github.labelIssue(issueNumber, label, {
      actor: "oxc-factory[bot]",
      at: CAPTAIN_LABEL_AT,
    });
    const issue = github.issue(issueNumber);
    if (issue === undefined) throw new Error(`the fake has no issue #${issueNumber}`);
    const eventId = issue.events.at(-1)!.id;
    issue.updatedAt = CAPTAIN_LABEL_AT;
    if (options.reply ?? true) {
      github.seedComment(issueNumber, {
        body: `${replyMarker(CAPTAIN_RUN)}\nAnswering: done.`,
        user: "oxc-factory[bot]",
        createdAt: CAPTAIN_REPLY_AT,
      });
      issue.updatedAt = CAPTAIN_REPLY_AT;
    }
    const after = options.after ?? {};
    if (after.comment !== undefined) {
      github.seedComment(issueNumber, { ...after.comment, createdAt: "2026-12-10T10:06:00Z" });
      issue.updatedAt = "2026-12-10T10:06:00Z";
    }
    if (after.label !== undefined) {
      github.labelIssue(issueNumber, after.label, { actor: "bob", at: "2026-12-10T10:07:00Z" });
    }
    if (after.editedAt !== undefined) {
      issue.lastEditedAt = after.editedAt;
      issue.updatedAt = after.editedAt;
    }
    const namespace = env.CAPTAIN_AGENT as DurableObjectNamespace<CaptainAgent>;
    await runInDurableObject(namespace.getByName(`${REPO}#${issueNumber}`), async (instance) => {
      await instance.recordProof(CAPTAIN_RUN, {
        issue: issueNumber,
        label,
        eventId: options.recordEvent ?? eventId,
      });
    });
    // The trigger the captain's own hand-on builds (`captainProof()`), so what these runs accept
    // is the shape the captain actually hands on, delivery id and labeler included.
    const handOff = captainProof({
      repo: REPO,
      request: {
        issue: issueNumber,
        kind: "issue",
        comment: request.id,
        bodyHash: await sha256Hex(CAPTAIN_REQUEST),
      },
      author,
      run: CAPTAIN_RUN,
      action: 0,
    });
    return {
      issue: issueNumber,
      kind: label === "plan: run" ? "plan" : "implement",
      deliveryId: options.deliveryId,
      labeler: handOff.labeler,
      captain: handOff.captain,
    };
  }

  /** Starts the run `trigger` names, with the build its reconcile would start mocked. */
  function startHandOff(trigger: PlanTrigger): Promise<RunHandle> {
    return startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${trigger.issue}` },
      id: planRunId(trigger),
      params: trigger,
      // The build itself is the build agent's run, which this test does not drive.
      modify: async (m) => {
        await m.mockStepResult({ name: "advance-dispatch" }, "mocked");
      },
    });
  }

  /** The issue's labels, as GitHub has them now. */
  function labelsOf(issue: number): string[] {
    return (
      fakeGitHub()
        .issue(issue)
        ?.labels.map((label) => label.name) ?? []
    );
  }

  /** The issue's comments' text, joined: what the factory posted on it. */
  function commentsOf(issue: number): string {
    return (
      fakeGitHub()
        .issue(issue)
        ?.comments.map((one) => one.body)
        .join("\n") ?? ""
    );
  }

  it("runs an implement trigger a captain proof stands for, naming the maintainer as approver", async () => {
    const trigger = await seedCaptainImplement({ deliveryId: captainDeliveryId(CAPTAIN_RUN, 0) });
    // The delivery id is the captain's own, so a retried captain step starts this run, not a second.
    expect(trigger.deliveryId).toBe(captainDeliveryId(CAPTAIN_RUN, 0));
    const run = await startHandOff(trigger);

    // load-implement reads the proof live: the request, its author's permission, the captain's
    // record and the App's own label event.
    const loaded = (await run.step("load-implement")) as {
      by: string;
      labeled: { actor: string; eventId: number };
    };
    expect(loaded.by).toBe("maintainer");
    expect(loaded.labeled.actor).toBe("oxc-factory[bot]");
    const published = (await run.step("publish-board")) as { ok: boolean; sha: string };
    expect(published.ok).toBe(true);

    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({
      status: "implementing",
      by: "maintainer",
      sha: published.sha,
    });

    // approval.json names the maintainer the request read live, with the App's own label event.
    const approval = JSON.parse(fakeGitHub().fileOn(planBranch(ISSUE), APPROVAL_FILE) ?? "") as {
      approved_sha: string;
      by: string;
      event_id: number;
    };
    expect(approval).toMatchObject({
      approved_sha: published.sha,
      by: "maintainer",
      event_id: loaded.labeled.eventId,
    });

    // The status comment and the implementing comment name the maintainer, and the captain as the
    // one who added the label.
    const bodies = commentsOf(ISSUE);
    expect(bodies).toContain("**Approved** by `maintainer`");
    expect(bodies).toContain("asked the captain for `implement: run`");
    // The build's own run is the reconcile's, which this test mocked.
    expect(await run.step("advance-dispatch")).toBe("mocked");
    expect(fakeSandbox().starts).toHaveLength(0);
    expect(fakeModel().requests).toHaveLength(0);

    await run.dispose();
  }, 90_000);

  it("plans a board a captain proof stands for, which still waits for a writer's approval", async () => {
    // The captain added `plan: run` at the maintainer's request: the run plans as it always does.
    const trigger = await seedCaptainImplement({
      issue: 220,
      deliveryId: "captain-h0",
      label: "plan: run",
    });
    const run = await startHandOff(trigger);
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "published" });

    // The proof approves nothing: the board waits for a writer's own `plan: approved`.
    expect(fakeGitHub().fileOn(planBranch(220), APPROVAL_FILE)).toBeNull();
    expect(labelsOf(220)).toContain("plan: ready");
    expect(labelsOf(220)).not.toContain("plan: approved");
    // The direction is the issue as GitHub has it.
    const board = JSON.parse(fakeGitHub().fileOn(planBranch(220), BOARD_FILE) ?? "") as {
      issue: number;
      source?: string;
    };
    expect(board.issue).toBe(220);
    expect(board.source).toBeUndefined();

    await run.dispose();
  }, 120_000);

  it("refuses an implement trigger whose captain proof is stale, edited or not a maintainer's", async () => {
    // The captain's record names another label event: the proof does not stand for this label.
    const stale = await seedCaptainImplement({
      issue: 201,
      deliveryId: "captain-a0",
      recordEvent: 1,
    });
    const staleRun = await startHandOff(stale);
    await staleRun.waitForStatus("complete");
    expect(await staleRun.output()).toMatchObject({
      status: "label-refused",
      reason: expect.stringContaining("as the last to add it"),
    });
    // The run takes the label back, so a maintainer who sees the refusal asks again.
    expect(labelsOf(201)).not.toContain("implement: run");
    expect(fakeGitHub().branchTip(planBranch(201))).toBeNull();
    await staleRun.dispose();

    // The request's body changed after the captain delivered it: an edit refuses the run.
    const edited = await seedCaptainImplement({
      issue: 202,
      deliveryId: "captain-b0",
      body: `${CAPTAIN_REQUEST} and also #12`,
    });
    const editedRun = await startHandOff(edited);
    await editedRun.waitForStatus("complete");
    expect(await editedRun.output()).toMatchObject({
      status: "label-refused",
      reason: expect.stringContaining("edited after it was delivered"),
    });
    expect(labelsOf(202)).not.toContain("implement: run");
    await editedRun.dispose();

    // The request's author is a writer, not a maintainer: their request approves no build.
    fakeGitHub().seedPermission("writer", "write");
    const writer = await seedCaptainImplement({
      issue: 203,
      deliveryId: "captain-c0",
      author: "writer",
    });
    const writerRun = await startHandOff(writer);
    await writerRun.waitForStatus("complete");
    expect(await writerRun.output()).toMatchObject({
      status: "label-refused",
      reason: expect.stringContaining("no longer stands"),
    });
    expect(labelsOf(203)).not.toContain("implement: run");
    await writerRun.dispose();
  }, 120_000);

  it("allows only the captain run's own reply after the label, under a proof", async () => {
    // A person's comment after the label refuses the run, as it always has.
    const commented = await seedCaptainImplement({
      issue: 211,
      deliveryId: "captain-d0",
      after: { comment: { body: "me too", user: "bob" } },
    });
    const commentedRun = await startHandOff(commented);
    await commentedRun.waitForStatus("complete");
    expect(await commentedRun.output()).toMatchObject({
      status: "label-refused",
      reason: expect.stringContaining("a comment the captain did not post"),
    });
    expect(labelsOf(211)).not.toContain("implement: run");
    await commentedRun.dispose();

    // Another label after the App's event refuses too.
    const relabeled = await seedCaptainImplement({
      issue: 212,
      deliveryId: "captain-e0",
      after: { label: "plan: stop" },
    });
    const relabeledRun = await startHandOff(relabeled);
    await relabeledRun.waitForStatus("complete");
    expect(await relabeledRun.output()).toMatchObject({
      status: "label-refused",
      reason: expect.stringContaining("a label or another event the captain did not make"),
    });
    expect(labelsOf(212)).not.toContain("implement: run");
    await relabeledRun.dispose();

    // A title or body edit after the label still refuses the run.
    const edited = await seedCaptainImplement({
      issue: 213,
      deliveryId: "captain-f0",
      after: { editedAt: "2026-12-10T10:08:00Z" },
    });
    const editedRun = await startHandOff(edited);
    await editedRun.waitForStatus("complete");
    expect(await editedRun.output()).toMatchObject({
      status: "label-refused",
      reason: expect.stringContaining("was edited at or after"),
    });
    expect(labelsOf(213)).not.toContain("implement: run");
    await editedRun.dispose();

    // The captain's own reply is the one change allowed after the label: the run goes on.
    const allowed = await seedCaptainImplement({ issue: 214, deliveryId: "captain-g0" });
    const allowedRun = await startHandOff(allowed);
    await allowedRun.waitForStatus("complete");
    expect(await allowedRun.output()).toMatchObject({ status: "implementing", by: "maintainer" });
    await allowedRun.dispose();
  }, 120_000);
});

/** The repository's config file, turning self filing on: off by default. */
const SELF_FILING = JSON.stringify({ setup: "vp install", agents: { self_filing: true } });
const AT = "2026-01-01T00:00:00Z";
/** A pull request a finished task merged, and its head. */
const MERGED_PR = 4;
const MERGED_HEAD = "2".repeat(40);
/** The failure the task's last build attempt recorded: one of the kinds q2 names. */
const ERROR: FailureWhy = { kind: "error", step: "implement", timeout: false };
/** A gate failure: the factory's own check failed, so the advance reads the base's checks. */
const GATE: FailureWhy = { kind: "gate", exitCode: 1 };

/** The repository's filing records, as a step reaches them. */
function filing(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, REPO);
}

/** The issues the factory created through `POST /issues`. */
function createdIssues(): readonly { method: string; url: string }[] {
  return fakeGitHub().requests.filter(
    (request) => request.method === "POST" && request.url === `${API}/repos/${REPO}/issues`,
  );
}

/** The issues the factory filed itself, as the fake holds them. */
function selfFiled(): number[] {
  const numbers: number[] = [];
  for (let number = 1; number < 100; number++) {
    const issue = fakeGitHub().issue(number);
    if (issue?.labels.some((label) => label.name === SELF_FILED_LABEL)) numbers.push(number);
  }
  return numbers;
}

/** A plan `checkPlan()` accepts with one task, as an approved board holds it. */
function approvedBoardText(): string {
  const checked = validatePlan(PLAN, NO_POLICY);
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

/** `t01`'s `status.json` entry. */
function taskStatus(patch: Partial<TaskStatus>): TaskStatus {
  return {
    id: "t01",
    state: "building",
    attempt: 1,
    failures: 0,
    fix_rounds: 0,
    conflict_rounds: 0,
    fix_rounds_given_back: 0,
    conflict_rounds_given_back: 0,
    fix_cause: null,
    pr: null,
    head: null,
    reason: null,
    ...patch,
  };
}

/**
 * Seeds the issue's approved board on `factory/plan-7`, in the App's own commits as the planner,
 * the approval and the scheduler leave it: `board.json`, `approval.json` on top, then a status
 * with `t01` as `task` says. Returns the approved revision.
 */
async function seedApprovedBoard(task: TaskStatus): Promise<string> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return await runInDurableObject(namespace.getByName(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github, botLogin } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
    const board = approvedBoardText();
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
      files: {
        [BOARD_FILE]: board,
        [APPROVAL_FILE]: JSON.stringify({
          approved_sha: approvedSha,
          by: "maintainer",
          event_id: 1,
          at: AT,
        }),
      },
      message: `Approve #${ISSUE}`,
    });
    const read = await readApprovedBoard(github, ref, ISSUE, [botLogin]);
    if (read.kind !== "approved") throw new Error(`Not an approved board: ${JSON.stringify(read)}`);
    const status: BuildStatus = {
      version: 1,
      board_sha: approvedSha,
      state: "building",
      stopped: null,
      sandbox_ms: 0,
      budget_ms: BOARD_BUDGET_MS,
      handled_resume: 1,
      tasks: [task],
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
    return approvedSha;
  });
}

/**
 * Records in `t01`'s build agent that its run `runId` failed as `why` says, as the build Workflow
 * records it: the result the scheduler reads, and the typed failure in the task's progress record.
 */
async function seedFailedRun(
  runId: string,
  approvedSha: string,
  why: FailureWhy,
  baseSha?: string,
): Promise<void> {
  const namespace = env.BUILD_AGENT as DurableObjectNamespace<BuildAgent>;
  await runInDurableObject(namespace.getByName(`${REPO}#${ISSUE}/t01`), async (_agent, state) => {
    const result: BuildResult = { status: "failed", retry: true, reason: "it threw", ms: 1000 };
    const progress: TaskProgress = {
      approvedSha,
      title: "Add the page",
      commentId: null,
      runs: [
        {
          runId,
          attempt: 2,
          round: null,
          cause: null,
          ...(baseSha === undefined ? {} : { baseSha }),
          startedAt: 1,
          stage: "implementing",
          stageAt: 1,
          updatedAt: 2,
          end: { kind: "failed", retry: true, why },
          endedAt: 2,
        },
      ],
    };
    await state.storage.put(`result:${runId}`, result);
    await state.storage.put("progress", progress);
  });
}

/** The direction issue as a writer's `plan: run` leaves it. */
function seedPlanRun(): void {
  fakeGitHub().seedIssue({
    number: ISSUE,
    title: "A direction",
    body: "Plan this.",
    user: "maintainer",
    labels: ["plan: run"],
    events: [{ event: "labeled", label: "plan: run", actor: "maintainer" }],
  });
}

/** An `advance` trigger, as the plan agent's queue takes one. */
function advanceTrigger(deliveryId: string): PlanTrigger {
  return { issue: ISSUE, kind: "advance", reason: "build", deliveryId, sender: "maintainer" };
}

describe("the plan Workflow's filing", () => {
  /** The runs each test opened, released after it. */
  const opened: RunHandle[] = [];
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
        ".agents/environment.json": SELF_FILING,
        ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
        "apps/website/src/index.ts": "export {};\n",
      },
    });
    github.seedBranch("main", head);
    fakeSandbox().scriptPrepare({ headSha: head });
    github.seedIssue({
      number: ISSUE,
      title: "A direction",
      body: "Plan this.",
      user: "maintainer",
    });
    await runInDurableObject(filing(), async (_agent, state) => {
      await state.storage.deleteAll();
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const run of opened.splice(0)) {
      await run.terminate().catch(() => {
        // A run that never started has no instance to stop.
      });
      await run.dispose();
    }
  });

  /** `startPlan()`, kept for the test's end. */
  async function open(trigger: PlanTrigger): Promise<RunHandle> {
    const run = await startPlan(trigger);
    opened.push(run);
    return run;
  }

  it("files a task the advance gave up on through the helper, and records the issue it is on", async () => {
    const task = taskStatus({ attempt: 2, failures: MAX_RETRIES });
    const approvedSha = await seedApprovedBoard(task);
    const runId = currentRunId(ISSUE, approvedSha, task);
    await seedFailedRun(runId, approvedSha, ERROR);
    // An approved board from before the registry: it has no entry yet.
    expect(await filing().board(ISSUE)).toBeNull();

    const run = await open(advanceTrigger("filing-1"));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", state: "failed" }] },
      filings: [{ kind: "build", task: "t01", rev: approvedSha, run: runId, why: ERROR }],
    });
    const filed = (await run.step("advance-file")) as (number | null)[];
    await run.waitForStatus("complete");

    // One issue, the App's own with the factory's label, and the filing object maps the report's
    // key to it: the step reported the number back.
    expect(createdIssues()).toHaveLength(1);
    expect(selfFiled()).toEqual(filed);
    const report = buildFailureReport({
      repo: REPO,
      issue: ISSUE,
      task: "t01",
      rev: approvedSha,
      run: runId,
      why: ERROR,
      base: null,
    })!;
    expect(await filing().keyed(reportKey(report))).toMatchObject({ repo: REPO, issue: filed[0] });

    // The advance registered the board it advanced: its approved sha, and the revisions on the
    // board branch at the tip it wrote.
    const revisions = await runInDurableObject(
      (env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>).getByName(`${REPO}#seed`),
      async () => {
        const ref = parseRepo(REPO);
        const { github } = await connectApp(appCredentials(env), ref);
        const tip = fakeGitHub().branchTip(planBranch(ISSUE))!;
        return (await readHistory(github, ref, ISSUE, tip)).commits.length;
      },
    );
    expect(await filing().board(ISSUE)).toEqual({
      issue: ISSUE,
      revision: revisions,
      approved: approvedSha,
    });

    // The next advance gives up on nothing new: the task was already failed, so it files nothing.
    const again = await open(advanceTrigger("filing-2"));
    expect(await again.step("advance")).toMatchObject({ kind: "ok", filings: [] });
    await again.waitForStatus("complete");
    expect(createdIssues()).toHaveLength(1);
  }, 120_000);

  it("advances a board a former App wrote, and posts its own status comment beside the former App's", async () => {
    // The board, its status and its status comment are the former App's, `oxc-captain[bot]`,
    // which the deployment names in `FACTORY_FORMER_APP_LOGINS`; then the deployment switches.
    const github = fakeGitHub().seedRepository({ appSlug: "oxc-captain" });
    const task = taskStatus({ attempt: 2, failures: MAX_RETRIES });
    const approvedSha = await seedApprovedBoard(task);
    await seedFailedRun(currentRunId(ISSUE, approvedSha, task), approvedSha, ERROR);
    const former = github.seedComment(ISSUE, {
      body: `${statusMarker(ISSUE)}\nThe former App's status.`,
      user: "oxc-captain[bot]",
    });
    github.seedRepository({ appSlug: "oxc-factory" });

    const run = await open(advanceTrigger("switch-1"));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", state: "failed" }] },
    });
    await run.waitForStatus("complete");
    const statuses = github
      .issue(ISSUE)!
      .comments.filter((comment) => comment.body.includes(statusMarker(ISSUE)));
    expect(statuses.map((comment) => comment.user.login)).toEqual([
      "oxc-captain[bot]",
      "oxc-factory[bot]",
    ]);
    expect(statuses[0]!.body).toBe(former.body);
  }, 120_000);

  it("writes each factory pull request's status comment that the board's status names", async () => {
    // The trigger names no pull request: the advance finds it in the status it just wrote.
    const PR = 9;
    const HEAD = "d".repeat(40);
    const approvedSha = await seedApprovedBoard(
      taskStatus({ state: "in-review", pr: PR, head: HEAD }),
    );
    expect(approvedSha).toHaveLength(40);
    fakeGitHub().seedPullRequest({
      number: PR,
      title: "Build t01",
      head: buildBranch(ISSUE, "t01"),
      headSha: HEAD,
    });
    // The review queue recorded the first review's wait, which no run has started yet.
    await (
      await reviewAgent(env, REPO, PR)
    ).recordStatusEvent({
      runId: `review-${PR}-1`,
      agent: "review",
      kind: "phase",
      phase: REVIEW_QUEUED,
      at: AT,
    });

    const run = await open(advanceTrigger("pr-status-1"));
    expect(await run.step("advance")).toMatchObject({ kind: "ok" });
    await run.waitForStatus("complete");

    const marker = statusCommentMarker({ kind: "pull-request", repo: REPO, number: PR });
    const statuses = (fakeGitHub().issue(PR)?.comments ?? [])
      .map((comment) => comment.body)
      .filter((body) => body.includes(marker));
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toContain("**Now:** Review queued.");
    expect(statuses[0]).toContain(`/agents/review/runs/review-${PR}-1`);
    expect(statuses[0]).not.toContain("### Plan");
  }, 120_000);

  it("leaves a board another App wrote alone, which the deployment does not name", async () => {
    const github = fakeGitHub().seedRepository({ appSlug: "other-app" });
    await seedApprovedBoard(taskStatus({ attempt: 2, failures: MAX_RETRIES }));
    github.seedRepository({ appSlug: "oxc-factory" });

    const run = await open(advanceTrigger("switch-2"));
    expect(await run.step("advance")).toMatchObject({
      kind: "problem",
      details: [expect.stringContaining("is not a commit the factory made")],
    });
    await run.waitForStatus("complete");
  }, 120_000);

  it("files nothing on an attempt it retries", async () => {
    // The first failure is retried: the task goes back to waiting and builds again.
    const task = taskStatus({ attempt: 1, failures: 0 });
    const approvedSha = await seedApprovedBoard(task);
    await seedFailedRun(currentRunId(ISSUE, approvedSha, task), approvedSha, ERROR);
    const retried = await open(advanceTrigger("filing-3"));
    expect(await retried.step("advance")).toMatchObject({ kind: "ok", filings: [] });
    await retried.terminate();
    expect(createdIssues()).toEqual([]);
  }, 120_000);

  it("files a task the advance gave up on with self filing off, in the factory's own repository", async () => {
    // The default branch without the config file: self filing is off by default.
    const github = fakeGitHub();
    const off = await github.seedCommit({
      message: "Drop the config",
      parents: [head],
      files: { "AGENTS.md": "# Agents\n" },
    });
    github.seedBranch("main", off);
    const task = taskStatus({ attempt: 2, failures: MAX_RETRIES });
    const approvedSha = await seedApprovedBoard(task);
    const runId = currentRunId(ISSUE, approvedSha, task);
    await seedFailedRun(runId, approvedSha, ERROR);

    const run = await open(advanceTrigger("filing-9"));
    const filed = (await run.step("advance-file")) as (number | null)[];
    await run.waitForStatus("complete");

    // A build's own failure is the factory's, so it files in the factory's own repository, which
    // is this one, whatever the switch says.
    expect(filed).toHaveLength(1);
    expect(filed[0]).not.toBeNull();
    expect(createdIssues()).toHaveLength(1);
    expect(selfFiled()).toEqual(filed);
    const report = buildFailureReport({
      repo: REPO,
      issue: ISSUE,
      task: "t01",
      rev: approvedSha,
      run: runId,
      why: ERROR,
      base: null,
    })!;
    expect(await filing().keyed(reportKey(report))).toMatchObject({ repo: REPO, issue: filed[0] });
  }, 120_000);

  it("logs a filing error, and the advance goes on", async () => {
    const warnings: unknown[] = [];
    vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
      warnings.push(entry);
    });
    const task = taskStatus({ attempt: 2, failures: MAX_RETRIES });
    const approvedSha = await seedApprovedBoard(task);
    await seedFailedRun(currentRunId(ISSUE, approvedSha, task), approvedSha, ERROR);
    // GitHub refuses the create.
    fakeGitHub().failNext("POST", `/repos/${REPO}/issues`);

    const run = await open(advanceTrigger("filing-4"));
    expect(await run.step("advance-file")).toEqual([null]);
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "advanced" });
    expect(JSON.stringify(warnings)).toContain("filing-failed");
    expect(selfFiled()).toEqual([]);
    // The rest of the advance ran: the status comment shows the failed task.
    const status = JSON.parse(
      fakeGitHub().fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}",
    ) as BuildStatus;
    expect(status.tasks[0]?.state).toBe("failed");
  }, 120_000);

  it("removes a board that is done, and one whose issue a person closed", async () => {
    const approvedSha = await seedApprovedBoard(
      taskStatus({ state: "ready", pr: MERGED_PR, head: MERGED_HEAD }),
    );
    fakeGitHub().seedPullRequest({
      number: MERGED_PR,
      title: "Build t01",
      body: `Builds task \`t01\` of the plan for #${ISSUE}.`,
      head: buildBranch(ISSUE, "t01"),
      headSha: MERGED_HEAD,
      state: "closed",
      merged: true,
      mergedAt: AT,
    });
    await filing().putBoard({ issue: ISSUE, revision: 3, approved: approvedSha });
    const done = await open(advanceTrigger("filing-5"));
    expect(await done.step("advance")).toMatchObject({ kind: "ok", status: { state: "done" } });
    await done.waitForStatus("complete");
    expect(await filing().board(ISSUE)).toBeNull();

    // A person closes the issue: the next advance skips it, and the board leaves the registry.
    await filing().putBoard({ issue: ISSUE, revision: 3, approved: approvedSha });
    fakeGitHub().issue(ISSUE)!.state = "closed";
    const closed = await open(advanceTrigger("filing-6"));
    expect(await closed.step("advance")).toMatchObject({ kind: "skip", closed: true });
    await closed.waitForStatus("complete");
    expect(await filing().board(ISSUE)).toBeNull();
  }, 120_000);

  it("removes a re-planned board whose issue is closed before the new revision is approved", async () => {
    const approvedSha = await seedApprovedBoard(taskStatus({ state: "waiting", attempt: 0 }));
    await filing().putBoard({ issue: ISSUE, revision: 3, approved: approvedSha });
    // A re-plan publishes a revision holding `board.json` alone: the branch is unapproved now.
    const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
    await runInDurableObject(namespace.getByName(`${REPO}#seed`), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
      const tip = fakeGitHub().branchTip(planBranch(ISSUE))!;
      await writeRevision(github, ref, {
        repositoryId,
        issue: ISSUE,
        from: tip,
        parent: tip,
        files: { [BOARD_FILE]: approvedBoardText() },
        message: `Re-plan #${ISSUE}`,
      });
    });
    // A person closes the issue before anyone approves the new revision.
    fakeGitHub().issue(ISSUE)!.state = "closed";

    const run = await open(advanceTrigger("filing-10"));
    expect(await run.step("advance")).toMatchObject({
      kind: "skip",
      reason: "no approved board",
      closed: true,
    });
    await run.waitForStatus("complete");
    expect(await filing().board(ISSUE)).toBeNull();
  }, 120_000);

  it("files a plan run that failed in the planner's own steps once, from mark-failed", async () => {
    seedPlanRun();
    // Workers AI refuses the questions turn, for the primary and the fallback: the planner's step.
    fakeModel().answers([{ errorStatus: 413, errorMessage: "The prompt is too long" }]);
    const trigger = planTrigger("filing-7");
    const run = await open(trigger);
    await run.waitForStatus("errored");

    expect(createdIssues()).toHaveLength(1);
    const report = planFailureReport({
      repo: REPO,
      issue: ISSUE,
      rev: head,
      run: planRunId(trigger),
      cause: { step: "questions", timedOut: false },
    })!;
    expect(await filing().keyed(reportKey(report))).toMatchObject({
      repo: REPO,
      issue: selfFiled()[0],
    });
    // The run's own notice still went up.
    expect(
      fakeGitHub()
        .issue(ISSUE)!
        .comments.map((comment) => comment.body)
        .join("\n"),
    ).toContain("failed at step `questions`");
  }, 120_000);

  it("files a plan run that failed on a new step once, and explains itself", async () => {
    seedPlanRun();
    // The plan's report misses the schema, and the ask's own model call is refused: the run fails
    // on `plan-ask-1`, the name an ask of the plan's turn runs under.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: BAD_PLAN }] },
      { when: ASK_INVALID, errorStatus: 413, errorMessage: "The prompt is too long" },
    ]);
    const trigger = planTrigger("filing-12");
    const run = await open(trigger);
    await run.waitForStatus("errored");

    expect(createdIssues()).toHaveLength(1);
    const report = planFailureReport({
      repo: REPO,
      issue: ISSUE,
      rev: head,
      run: planRunId(trigger),
      cause: { step: "plan-ask-1", timedOut: false },
    });
    expect(report).not.toBeNull();
    expect(await filing().keyed(reportKey(report!))).toMatchObject({
      repo: REPO,
      issue: selfFiled()[0],
    });
    // The run's own notice still says where it failed and why.
    const notice = fakeGitHub()
      .issue(ISSUE)!
      .comments.map((comment) => comment.body)
      .find((body) => body.includes("failed at step `plan-ask-1`"));
    // The notice names why, from the factory's own phrases: the model's 413 is a full conversation.
    expect(notice).toContain("the planner did not finish");
    expect(notice).toContain("the conversation outgrew the model's context window");
    expect(notice).not.toContain("the run stopped unexpectedly");
  }, 120_000);

  it("files a plan run that failed on a later fix turn once", async () => {
    seedPlanRun();
    // The plan and its first fix turn fail the checks, and the second fix turn's model call is
    // refused: the run fails on `fix-plan-2`.
    fakeModel().answers([
      { when: DESIGN_TEST, toolCalls: [{ name: "think_final_answer", args: NO_QUESTIONS }] },
      { when: PLAN_TEST, toolCalls: [{ name: "think_final_answer", args: LONG_DONE_PLAN }] },
      {
        when: PLAN_FIX_TEST,
        toolCalls: [{ name: "think_final_answer", args: LONG_DONE_PLAN }],
        times: 1,
      },
      { when: PLAN_FIX_TEST, errorStatus: 413, errorMessage: "The prompt is too long" },
    ]);
    const trigger = planTrigger("filing-13");
    const run = await open(trigger);
    await run.waitForStatus("errored");

    expect(createdIssues()).toHaveLength(1);
    const report = planFailureReport({
      repo: REPO,
      issue: ISSUE,
      rev: head,
      run: planRunId(trigger),
      cause: { step: "fix-plan-2", timedOut: false },
    });
    expect(report).not.toBeNull();
    expect(await filing().keyed(reportKey(report!))).toMatchObject({
      repo: REPO,
      issue: selfFiled()[0],
    });
    const notice = fakeGitHub()
      .issue(ISSUE)!
      .comments.map((comment) => comment.body)
      .find((body) => body.includes("failed at step `fix-plan-2`"));
    expect(notice).toContain("the planner did not finish");
    expect(notice).toContain("the conversation outgrew the model's context window");
    expect(notice).not.toContain("the run stopped unexpectedly");
  }, 120_000);

  it("files a plan run that failed in the planner's own steps with self filing off", async () => {
    // The default branch without the config file: self filing is off by default.
    const github = fakeGitHub();
    const off = await github.seedCommit({
      message: "Drop the config",
      parents: [head],
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
      },
    });
    github.seedBranch("main", off);
    fakeSandbox().scriptPrepare({ headSha: off });
    seedPlanRun();
    // Workers AI refuses the questions turn, for the primary and the fallback: the planner's step.
    fakeModel().answers([{ errorStatus: 413, errorMessage: "The prompt is too long" }]);
    const trigger = planTrigger("filing-11");
    const run = await open(trigger);
    await run.waitForStatus("errored");

    // A planner's own failure is the factory's, so it files in the factory's own repository.
    expect(createdIssues()).toHaveLength(1);
    const report = planFailureReport({
      repo: REPO,
      issue: ISSUE,
      rev: off,
      run: planRunId(trigger),
      cause: { step: "questions", timedOut: false },
    })!;
    expect(await filing().keyed(reportKey(report))).toMatchObject({
      repo: REPO,
      issue: selfFiled()[0],
    });
  }, 120_000);

  it("files nothing for a plan run that failed outside the planner's steps", async () => {
    // An empty skill on the default branch: read-skill fails, the repository's failure, not the
    // planner's. A missing skill would not do: the factory's bundled default answers for it.
    const github = fakeGitHub();
    const bare = await github.seedCommit({
      message: "Empty the skill",
      parents: [head],
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/environment.json": SELF_FILING,
        ".agents/skills/plan/SKILL.md": "\n",
      },
    });
    github.seedBranch("main", bare);
    fakeSandbox().scriptPrepare({ headSha: bare });
    seedPlanRun();
    const run = await open(planTrigger("filing-8"));
    await run.waitForStatus("errored");
    expect(createdIssues()).toEqual([]);
  }, 120_000);
  it("files main:red, holds the board, and builds again once a sweep released it", async () => {
    const task = taskStatus({ state: "building", attempt: 1 });
    const approvedSha = await seedApprovedBoard(task);
    // The default branch's own checks are red on the head the run was based on.
    const github = fakeGitHub();
    github.seedBranchProtection("main", {
      required_status_checks: { enforcement_level: "everyone", contexts: ["ci"] },
    });
    github.seedCheckRun({ sha: head, name: "ci", conclusion: "failure" });
    await seedFailedRun(currentRunId(ISSUE, approvedSha, task), approvedSha, GATE, head);

    const run = await open(advanceTrigger("hold-1"));
    const held = (await run.step("advance")) as { actions: { kind: string }[] };
    // The failure is the default branch's, not the task's: no retry is spent, and the hold
    // keeps it from starting again.
    expect(held).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", state: "waiting", failures: 0 }] },
      mainRed: true,
    });
    expect(held.actions.map((action) => action.kind)).not.toContain("build");
    const filed = (await run.step("advance-main-red")) as (number | null)[];
    await run.waitForStatus("complete");
    // One `main:red` issue, filed by the advance's own step through the helper, and the hold on.
    expect(createdIssues()).toHaveLength(1);
    expect(selfFiled()).toEqual(filed);
    expect(await filing().keyed(reportKey(mainRedReport(REPO)))).toEqual({
      repo: REPO,
      issue: filed[0],
    });
    expect(await filing().mainHeld()).toBe(true);

    // Main is green again, and a sweep's two green reads release the hold.
    const fixed = await github.seedCommit({
      message: "Fix the default branch",
      parents: [head],
      files: { "README.md": "fixed\n" },
    });
    github.seedBranch("main", fixed);
    github.seedCheckRun({ sha: fixed, name: "ci", conclusion: "success" });
    for (const now of [Date.now(), Date.now() + 60_000]) {
      await filing().recordMain({ head: fixed, sha: fixed, state: "green", reader: "sweep", now });
    }
    expect(await filing().mainHeld()).toBe(false);

    // The next advance builds the task again, with no writer's resume.
    const again = await open(advanceTrigger("hold-2"));
    const built = (await again.step("advance")) as { actions: { kind: string }[] };
    expect(built).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", state: "building", attempt: 2, failures: 0 }] },
      mainRed: false,
    });
    expect(built.actions).toContainEqual({
      kind: "build",
      task: "t01",
      attempt: 2,
      board: approvedSha,
    });
    await again.waitForStatus("complete");
    expect(createdIssues()).toHaveLength(1);
  }, 120_000);
  it("treats a rate-limited checks read as unknown, so the retry is spent", async () => {
    const task = taskStatus({ state: "building", attempt: 1 });
    const approvedSha = await seedApprovedBoard(task);
    const github = fakeGitHub();
    github.seedBranchProtection("main", {
      required_status_checks: { enforcement_level: "everyone", contexts: ["ci"] },
    });
    github.seedCheckRun({ sha: head, name: "ci", conclusion: "failure" });
    await seedFailedRun(currentRunId(ISSUE, approvedSha, task), approvedSha, GATE, head);
    // GitHub's rate limit on the checks read: unknown, never a failed advance (the step would
    // otherwise be retried, and the retry would read the checks again).
    github.failNext("GET", "/check-runs", 403, {
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor((Date.now() - 60_000) / 1000)),
      },
      message: "API rate limit exceeded",
    });

    const run = await open(advanceTrigger("hold-3"));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      // Unknown is not red: the scheduler goes on as it always did, and the retry is spent.
      status: { tasks: [{ id: "t01", state: "building", attempt: 2, failures: 1 }] },
      mainRed: false,
    });
    await run.waitForStatus("complete");
    expect(await filing().mainHeld()).toBe(false);
  }, 120_000);

  it("holds the board on a red default branch with self filing off, and builds once a sweep released it", async () => {
    // The default branch without the config file: self filing is off by default.
    const github = fakeGitHub();
    const off = await github.seedCommit({
      message: "Drop the config",
      parents: [head],
      files: { "AGENTS.md": "# Agents\n" },
    });
    github.seedBranch("main", off);
    github.seedBranchProtection("main", {
      required_status_checks: { enforcement_level: "everyone", contexts: ["ci"] },
    });
    github.seedCheckRun({ sha: off, name: "ci", conclusion: "failure" });
    // The object holds new builds: the record is the factory's own, not a filing, so a repository
    // that files nothing away from itself still keeps it.
    await filing().recordMain({
      head: off,
      sha: off,
      state: "red",
      reader: "sweep",
      now: Date.now(),
    });
    expect(await filing().mainHeld()).toBe(true);

    const task = taskStatus({ state: "building", attempt: 1 });
    const approvedSha = await seedApprovedBoard(task);
    await seedFailedRun(currentRunId(ISSUE, approvedSha, task), approvedSha, GATE, off);
    const run = await open(advanceTrigger("hold-4"));
    const advanced = (await run.step("advance")) as {
      actions: { kind: string }[];
      mainRed: boolean;
    };
    // The red base still spends no retry, and the hold keeps the task waiting: nothing starts.
    expect(advanced).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", state: "waiting", failures: 0 }] },
      mainRed: false,
    });
    expect(advanced.actions.map((action) => action.kind)).not.toContain("build");
    // The advance records its own read of the head, whatever the switch says, and files no
    // `main:red`: that filing keeps the switch.
    expect(await filing().main()).toMatchObject({
      sha: off,
      state: "red",
      reader: "advance",
      held: true,
    });
    await run.waitForStatus("complete");
    expect(createdIssues()).toEqual([]);
    expect(await filing().mainHeld()).toBe(true);

    // Main is green again, and a sweep's two green reads release the hold.
    const fixed = await github.seedCommit({
      message: "Fix the default branch",
      parents: [off],
      files: { "README.md": "fixed\n" },
    });
    github.seedBranch("main", fixed);
    github.seedCheckRun({ sha: fixed, name: "ci", conclusion: "success" });
    for (const now of [Date.now(), Date.now() + 60_000]) {
      await filing().recordMain({ head: fixed, sha: fixed, state: "green", reader: "sweep", now });
    }
    expect(await filing().mainHeld()).toBe(false);

    // The next advance builds the task again, with no writer's resume.
    const again = await open(advanceTrigger("hold-5"));
    const built = (await again.step("advance")) as { actions: { kind: string }[] };
    expect(built).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", state: "building", attempt: 2, failures: 0 }] },
      mainRed: false,
    });
    expect(built.actions).toContainEqual({
      kind: "build",
      task: "t01",
      attempt: 2,
      board: approvedSha,
    });
    await again.waitForStatus("complete");
    expect(createdIssues()).toEqual([]);
  }, 120_000);
});

describe("a writer's hold on an approved board", () => {
  /** The runs each test opened, released after it. */
  const opened: RunHandle[] = [];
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
        ".agents/environment.json": SELF_FILING,
        "apps/website/src/index.ts": "export {};\n",
      },
    });
    github.seedBranch("main", head);
    fakeSandbox().scriptPrepare({ headSha: head });
    github.seedIssue({
      number: ISSUE,
      title: "A direction",
      body: "Plan this.",
      user: "maintainer",
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const run of opened.splice(0)) {
      await run.terminate().catch(() => {
        // A run that never started has no instance to stop.
      });
      await run.dispose();
    }
  });

  /** `startPlan()`, kept for the test's end. */
  async function open(trigger: PlanTrigger): Promise<RunHandle> {
    const run = await startPlan(trigger);
    opened.push(run);
    return run;
  }

  /** A `hold` advance, as `routeAnswer()` starts one for a writer's comment or its deletion. */
  function holdTrigger(deliveryId: string): PlanTrigger {
    return {
      issue: ISSUE,
      kind: "advance",
      reason: "hold",
      deliveryId,
      sender: "maintainer",
    };
  }

  /** `status.json` as the board branch's tip holds it now. */
  async function branchStatus(): Promise<BuildStatus> {
    const read = await readBranchNow();
    if (read.kind !== "approved" || read.status === null) {
      throw new Error(`the board branch is not an approved board with a status: ${read.kind}`);
    }
    return JSON.parse(read.status) as BuildStatus;
  }

  it("records a writer's hold in status.json, and lifts it when the comment is deleted", async () => {
    await seedApprovedBoard(taskStatus({ state: "building", attempt: 1 }));
    // A writer's comment written after the approval holds `t01`.
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "Hold: t01",
      user: "maintainer",
      createdAt: "2026-01-02T00:00:00Z",
    });
    const hold = { comment: comment.id, author: "maintainer", outcome: null };

    const run = await open(holdTrigger("comment-hold-1"));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", state: "building", held: hold }] },
    });
    await run.waitForStatus("complete");
    expect((await branchStatus()).tasks).toMatchObject([{ id: "t01", held: hold }]);

    // The writer deletes the comment: the deletion is a hold advance of its own, which lifts it.
    expect(fakeGitHub().deleteComment(comment.id)).not.toBeNull();
    const again = await open(holdTrigger("comment-hold-2"));
    expect(await again.step("advance")).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", held: { ...hold, outcome: "deleted" } }] },
    });
    await again.waitForStatus("complete");
    expect((await branchStatus()).tasks).toMatchObject([
      { id: "t01", held: { ...hold, outcome: "deleted" } },
    ]);
  }, 120_000);

  it("holds the task a writer's quote-reply names, through the answer run's own advance", async () => {
    await seedApprovedBoard(taskStatus({ state: "building", attempt: 1 }));
    // A quote-reply of a task's line is the answer run's to read, and its advance holds the task.
    const comment = fakeGitHub().seedComment(ISSUE, {
      body: "> Task t01: Add the page\n\nHold this until the design lands.",
      user: "maintainer",
      createdAt: "2026-01-02T00:00:00Z",
    });

    const run = await open({
      issue: ISSUE,
      kind: "answer",
      deliveryId: "comment-hold-4",
      sender: "maintainer",
      comment: comment.id,
    });
    await run.waitForStatus("complete");
    expect((await branchStatus()).tasks).toMatchObject([
      { id: "t01", held: { comment: comment.id, author: "maintainer", outcome: null } },
    ]);
    const held = await planAgent(`${REPO}#${ISSUE}`).statusState();
    expect(held.runs.at(-1)?.result).toContain("the plan is approved");
    expect(
      fakeGitHub()
        .issue(ISSUE)
        ?.comments.some((item) => item.body.includes("were not recorded")),
    ).toBe(false);
  }, 120_000);

  it("holds nothing for a comment written before the approval, or one from someone who cannot push", async () => {
    await seedApprovedBoard(taskStatus({ state: "building", attempt: 1 }));
    fakeGitHub().seedComment(ISSUE, {
      body: "Hold: t01",
      user: "maintainer",
      createdAt: "2025-12-31T00:00:00Z",
    });
    fakeGitHub().seedComment(ISSUE, {
      body: "Hold: t01",
      user: "mallory",
      createdAt: "2026-01-02T00:00:00Z",
    });

    const run = await open(holdTrigger("comment-hold-3"));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { tasks: [{ id: "t01", state: "building" }] },
    });
    await run.waitForStatus("complete");
    expect((await branchStatus()).tasks[0]!.held).toBeUndefined();
  }, 120_000);
});
