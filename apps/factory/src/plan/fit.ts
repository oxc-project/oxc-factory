/**
 * Whether a plan's board fits the status comment. The comment does not show the briefs, which
 * the board page and `board.json` hold (a status comment of about 33 KB, most of it briefs, took
 * no ticks in GitHub's UI, #89), so what it shows is bounded by the plan's own caps: the summary,
 * the task titles, the questions and the out-of-scope list. Its longest render must stay within
 * `STATUS_BUDGET`, well under both GitHub's comment limit and that size, so a person can always
 * tick its boxes. Pure, so it is unit-tested.
 */
import {
  MAX_ANSWER_CHARS,
  MAX_FEEDBACK,
  thousands,
  validatePlan,
  type Board,
  type BoardAnswer,
  type BoardFeedback,
  type PlanCheck,
  type ValidPlan,
} from "./board.ts";
import type { RepoPolicy } from "../policy.ts";
import { MAX_WEBSITE_URL_CHARS } from "../build/progress.ts";
import { renderStatus, type StatusLinks } from "./report.ts";
import type { BuildStatus } from "./status.ts";

/** GitHub's cap on a comment's body, in characters. Counted here in UTF-16 code units, which is never fewer. */
export const MAX_COMMENT_CHARS = 65_536;

/**
 * The status comment's longest render in UTF-8 bytes, with `COMMENT_MARGIN`: half of GitHub's
 * limit, under the 33 KB comment whose ticks GitHub's UI did not save (#89; the size at which it
 * stops is not known). Counted in bytes, so text in a script of several bytes a character stays
 * under it too; a comment's bytes are never fewer than its UTF-16 code units.
 */
export const MAX_STATUS_BYTES = 32_768;

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * What the worst-case renders leave out: the close-out section, the stopped board's text, the
 * markers and notes the scheduler adds, and the escapes `neutralize()` puts into agent text.
 */
export const COMMENT_MARGIN = 4_096;

/** The longest names GitHub allows: a 39-character owner and a 100-character repository. */
const REPO = `${"o".repeat(39)}/${"r".repeat(100)}`;
const LOGIN = "u".repeat(39);
const SHA = "f".repeat(40);
const TIME = "2026-12-31T23:59:59.999Z";
const BIG = 999_999_999;
/**
 * A writer's longest text. The comment shows at most `SHOWN_TEXT_CHARS` of it as escaped, so text
 * that escapes to itself shows the most.
 */
const WORST_TEXT = "x".repeat(MAX_ANSWER_CHARS);
/** A comment id longer than GitHub's, which are 10 digits now. */
const COMMENT_ID = 999_999_999_999;
/** The longest reason `status.json` holds (`parseStatus()`). */
const MAX_REASON_CHARS = 500;

/**
 * A board around `plan`'s summary, tasks, questions and out-of-scope list, with the longest
 * metadata the factory writes in place of its own (a `Board` passed in keeps only its `source`).
 */
function worstBoard(plan: ValidPlan & { source?: "implement" }, answers: BoardAnswer[]): Board {
  return {
    version: 1,
    repo: REPO,
    issue: BIG,
    direction: { title: "", sha256: "0".repeat(64), updated_at: TIME },
    base_sha: SHA,
    plan_run: "",
    planned_at: TIME,
    summary: plan.summary,
    tasks: plan.tasks,
    questions: plan.questions,
    out_of_scope: plan.out_of_scope,
    answers,
    replan: false,
    answers_read_through: 0,
    ...(plan.source === undefined ? {} : { source: plan.source }),
  };
}

/**
 * The longest links the status comment can show: a website URL at `MAX_WEBSITE_URL_CHARS`, and a
 * progress comment and a draft comment for every task, with the largest comment id JavaScript
 * holds exactly. A drafted task's cell, its diff link and its close-out box are shorter than the
 * needs-person cell the worst case renders (`fit.test.ts` checks it).
 */
export function worstLinks(plan: ValidPlan): StatusLinks {
  const ids = (): Map<string, number> =>
    new Map(plan.tasks.map((task) => [task.id, Number.MAX_SAFE_INTEGER]));
  return {
    website: `https://${"w".repeat(MAX_WEBSITE_URL_CHARS - "https://".length)}`,
    progress: ids(),
    drafts: ids(),
  };
}

/**
 * The longest status comment the factory shows for `plan`, in UTF-8 bytes, but for
 * `COMMENT_MARGIN`: the largest of the board as published (waiting for approval, each question on
 * its recommendation),
 * the board waiting for a re-plan with `MAX_FEEDBACK` pieces of task feedback (each shown up to
 * `SHOWN_TEXT_CHARS`) and the longest Other answers, and the approved board while it builds,
 * with those answers and each task's state cell at its longest (a needs-person reason, attempt,
 * pull request and progress link), each with the longest links (`worstLinks()`).
 */
export function worstStatusBytes(plan: ValidPlan & { source?: "implement" }): number {
  const recommended = plan.questions.map((question): BoardAnswer => ({
    question: question.id,
    asked_at: TIME,
    kind: "recommended",
    option: question.recommended,
    text: null,
    by: null,
    at: null,
    comment: null,
  }));
  const published = renderStatus({
    repo: REPO,
    board: worstBoard(plan, recommended),
    sha: SHA,
    branch: `factory/plan-${BIG}`,
    approval: null,
    links: worstLinks(plan),
  });
  const other = plan.questions.map((question): BoardAnswer => ({
    question: question.id,
    asked_at: TIME,
    kind: "other",
    option: null,
    text: WORST_TEXT,
    by: LOGIN,
    at: TIME,
    comment: COMMENT_ID,
  }));
  const status: BuildStatus = {
    version: 1,
    board_sha: SHA,
    state: "building",
    stopped: null,
    sandbox_ms: BIG * 1000,
    budget_ms: BIG * 1000,
    handled_resume: BIG,
    tasks: plan.tasks.map((task) => ({
      id: task.id,
      state: "needs-person",
      attempt: BIG,
      failures: BIG,
      fix_rounds: BIG,
      fix_cause: null,
      pr: BIG,
      head: SHA,
      reason: "x".repeat(MAX_REASON_CHARS),
    })),
  };
  const building = renderStatus({
    repo: REPO,
    board: worstBoard(plan, other),
    sha: SHA,
    branch: `factory/plan-${BIG}`,
    approval: { by: LOGIN, at: TIME, sha: SHA, commit: SHA },
    build: { status, tip: SHA },
    links: worstLinks(plan),
  });
  // An implement board is approved as it is written, so it never takes feedback.
  if (plan.source === "implement") return Math.max(...[published, building].map(utf8Bytes));
  // Waiting for the re-plan that task feedback starts: every piece at its longest.
  const feedback: BoardFeedback[] = Array.from({ length: MAX_FEEDBACK }, () => ({
    task: plan.tasks[0]?.id ?? "t01",
    text: WORST_TEXT,
    by: LOGIN,
    at: TIME,
    comment: COMMENT_ID,
    revision: SHA,
  }));
  const replanning = renderStatus({
    repo: REPO,
    board: { ...worstBoard(plan, other), replan: true, feedback },
    sha: SHA,
    branch: `factory/plan-${BIG}`,
    approval: null,
    links: worstLinks(plan),
  });
  return Math.max(...[published, building, replanning].map(utf8Bytes));
}

/** The status comment's budget for `worstStatusBytes()`. */
export const STATUS_BUDGET = MAX_STATUS_BYTES - COMMENT_MARGIN;

/**
 * "q2 and its options are 2,104 bytes", for the three longest parts of `plan` the status comment
 * shows, in UTF-8 bytes, longest first.
 */
function longestParts(plan: ValidPlan): string[] {
  const parts = [
    { name: "the summary is", bytes: utf8Bytes(plan.summary) },
    // Shown twice before approval: in the table and on the task's quotable line.
    {
      name: "the task titles, shown twice, are",
      bytes: 2 * utf8Bytes(plan.tasks.map((task) => task.title).join("")),
    },
    { name: "the out-of-scope list is", bytes: utf8Bytes(plan.out_of_scope.join("")) },
    ...plan.questions.map((question) => ({
      name: `${question.id} and its options are`,
      bytes: utf8Bytes(question.text + Object.values(question.options).join("")),
    })),
  ];
  return parts
    .filter((part) => part.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map((part) => `${part.name} ${thousands(part.bytes)} bytes`);
}

/**
 * Why `plan`'s status comment would not fit (`worstStatusBytes()` over `STATUS_BUDGET`), naming
 * the longest parts it shows and how much to cut, for the fix-plan round; empty when it fits.
 */
export function statusSizeErrors(plan: ValidPlan): string[] {
  const bytes = worstStatusBytes(plan);
  if (bytes <= STATUS_BUDGET) return [];
  const over = bytes - STATUS_BUDGET;
  return [
    `the plan is too long for its status comment, which shows the summary, the task titles, the questions and the out-of-scope list (not the briefs): it could reach ${thousands(bytes)} bytes of UTF-8, and the factory allows ${thousands(STATUS_BUDGET)}, so people can still tick its boxes. Cut at least ${thousands(over)} bytes, most of them from the longest parts: ${longestParts(plan).join("; ")}`,
  ];
}

/**
 * `validatePlan()`, then `statusSizeErrors()`: every check a planner's plan must pass before the
 * factory publishes it.
 */
export function checkPlan(input: unknown, policy: RepoPolicy, root?: readonly string[]): PlanCheck {
  const checked = validatePlan(input, policy, root);
  if (!checked.ok) return checked;
  const errors = statusSizeErrors(checked.plan);
  return errors.length > 0 ? { ok: false, errors } : checked;
}
