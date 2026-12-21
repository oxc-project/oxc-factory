/**
 * The shortcuts that write a one-task board without a planner run: `implement: run`, a label a
 * writer adds to a scoped issue (`implementBoard()`), a bug hand-off, which the triage agent
 * enqueues once it confirmed and reproduced a bug (`bugBoard()`), and the weekly dependency
 * upgrade, which the factory files and approves itself (`bumpBoard()`). M2's scheduler and builder
 * then build the board like any planned task. Pure, so it is unit-tested; `PlanWorkflow` runs it.
 */
import { fence, inlineCode, neutralize } from "../markdown.ts";
import { IMPLEMENT_AREA, MAX_PLAN_BYTES, clip, type Board, type DirectionPin } from "./board.ts";
import { STATUS_BUDGET, worstStatusBytes } from "./fit.ts";
import type { BugHandOff } from "./webhook.ts";

/** The task title's cap. */
const MAX_TITLE = 100;

export interface ImplementInput {
  repo: string;
  issue: number;
  /** The issue's URL, for the builder to read a body the brief cut. */
  url: string;
  title: string;
  /** The issue's body as GitHub has it now, which `direction` pins. */
  body: string;
  direction: DirectionPin;
  /** The default branch's head when the board was written. */
  baseSha: string;
  runId: string;
  plannedAt: string;
}

/** Whether `board` fits where it is kept and shown: `MAX_PLAN_BYTES` and the status comment. */
function fits(board: Board): boolean {
  const plan = {
    summary: board.summary,
    tasks: board.tasks,
    questions: board.questions,
    out_of_scope: board.out_of_scope,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(plan)).length;
  return bytes <= MAX_PLAN_BYTES && worstStatusBytes(board) <= STATUS_BUDGET;
}

/**
 * The board an `implement: run` writes: one task, `t01`, whose title is the issue's title and
 * whose brief is its body, with `IMPLEMENT_AREA` as its area. A body too long for the board to
 * fit its status comment or `MAX_PLAN_BYTES` (`checkPlan()`'s bounds) is cut to the longest
 * prefix that fits, with a pointer to the issue. The factory builds it (`build: "factory"`), and
 * a person merges it unless the policy's `auto_merge["planned-task"]` lists every path it
 * changes, as for any planned task. It passes `checkBoard()` by construction; the workflow checks
 * it there all the same.
 */
export function implementBoard(input: ImplementInput): Board {
  const { issue } = input;
  const body = input.body.trim();
  const board = (brief: string): Board => ({
    version: 1,
    repo: input.repo,
    issue,
    direction: input.direction,
    base_sha: input.baseSha,
    plan_run: input.runId,
    planned_at: input.plannedAt,
    summary: `Issue #${issue}, built as one task without a plan: a writer added \`implement: run\`, which approves this board.`,
    questions: [],
    out_of_scope: [],
    tasks: [
      {
        id: "t01",
        title: clip(input.title, MAX_TITLE) || `Issue #${issue}`,
        depends_on: [],
        files: [IMPLEMENT_AREA],
        brief,
        done: [`What issue #${issue} asks for works, with tests that show it.`],
        size: "M",
        build: "factory",
        merge: "person",
      },
    ],
    answers: [],
    replan: false,
    answers_read_through: 0,
    source: "implement",
  });
  if (body === "") return board(`Issue #${issue} has no body: its title is the whole task.`);
  const whole = board(body);
  if (fits(whole)) return whole;
  // The longest cut that fits, by bisection on its length: a longer prefix never renders shorter.
  const note = `\n\n(The issue's body is longer than the brief: read all of it at ${input.url}.)`;
  const cut = (max: number) => board(`${clip(body, max)}${note}`);
  let low = 0;
  let high = body.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cut(mid))) low = mid;
    else high = mid - 1;
  }
  return cut(low);
}

/**
 * Who a bug hand-off's approval names, in `approval.json` and in the status comment: the factory's
 * own hand-over, never a person, since no person approved the board.
 */
export const BUG_HAND_OFF = "the factory's bug hand-off";

/**
 * Who a bump board's approval names, in `approval.json` and in the status comment: the factory's
 * own weekly hand-over, never a person, since no person approved the board.
 */
export const BUMP_HAND_OFF = "the factory's weekly upgrade hand-off";

export interface BugBoardInput {
  repo: string;
  issue: number;
  /** The issue's URL, for the builder to read a brief the caps cut. */
  url: string;
  /** The issue's title, as GitHub has it now: the task's title. */
  title: string;
  /** The issue's body as GitHub has it now, which `direction` pins. */
  body: string;
  direction: DirectionPin;
  /** The default branch's head when the board was written. */
  baseSha: string;
  runId: string;
  plannedAt: string;
  /** The hand-off's investigation, as the trigger carries it. */
  bug: BugHandOff;
}

/**
 * The brief of a bug board: what the investigation found, what it ran and what it saw, the cause
 * in the code, and the files it names. The agent wrote all of it, so it reaches GitHub through
 * `src/markdown.ts`: prose through `neutralize()`, the reproduction in a `fence()` of its own, and
 * each path through `inlineCode()`.
 */
function bugBrief(bug: BugHandOff): string {
  const parts: string[] = [];
  const summary = bug.summary.trim();
  if (summary !== "") parts.push(`**What the triage agent found.** ${neutralize(summary)}`);
  const steps = bug.steps.trim();
  const evidence = bug.evidence.trim();
  if (steps !== "" || evidence !== "") {
    parts.push("**Reproduction.**");
    if (steps !== "") parts.push(fence(steps));
    if (evidence !== "") parts.push(fence(evidence));
  }
  const rootCause = bug.rootCause.trim();
  if (rootCause !== "") parts.push(`**Root cause.** ${neutralize(rootCause)}`);
  const files = [...new Set(bug.files.map((file) => file.trim()).filter((file) => file !== ""))];
  if (files.length > 0) {
    parts.push(`**Files it names.** ${files.map((file) => inlineCode(file)).join(", ")}`);
  }
  return parts.join("\n\n");
}

/**
 * The board a bug hand-off writes (`BugTrigger`): the triage agent confirmed and reproduced a bug,
 * and the plan agent writes it as one task without a planner run (#78). Task `t01` is the bug's
 * title, its brief the investigation (`bugBrief()`), and its area `IMPLEMENT_AREA`: no planner
 * narrowed it, so the build refuses the floor, the policy's `triage_forbidden` and the files an
 * `implement: run` build refuses (`implementForbidden()`). A brief too long for the board to fit
 * `MAX_PLAN_BYTES` or its status comment (`checkPlan()`'s bounds) is cut to the longest prefix
 * that fits, with a pointer to the issue. Whether the hand-off approves the board is not part of
 * it: the run records the approval as `approval.json`, or waits for a writer's `plan: approved`.
 * It passes `checkBoard()` by construction; the workflow checks it there all the same.
 */
export function bugBoard(input: BugBoardInput): Board {
  const { issue } = input;
  const board = (brief: string): Board => ({
    version: 1,
    repo: input.repo,
    issue,
    direction: input.direction,
    base_sha: input.baseSha,
    plan_run: input.runId,
    planned_at: input.plannedAt,
    summary: `Issue #${issue} reports a bug the triage agent confirmed and reproduced, built as one task without a plan.`,
    questions: [],
    out_of_scope: [],
    tasks: [
      {
        id: "t01",
        title: clip(input.title, MAX_TITLE) || `Issue #${issue}`,
        depends_on: [],
        files: [IMPLEMENT_AREA],
        brief,
        done: [`The bug in issue #${issue} no longer reproduces, with a test that shows it.`],
        size: "M",
        build: "factory",
        merge: "person",
      },
    ],
    answers: [],
    replan: false,
    answers_read_through: 0,
    source: "bug",
  });
  const brief =
    bugBrief(input.bug) ||
    `The triage agent confirmed and reproduced this bug; its investigation is on issue #${issue}.`;
  const whole = board(brief);
  if (fits(whole)) return whole;
  // The longest cut that fits, by bisection on its length: a longer prefix never renders shorter.
  const note = `\n\n(The investigation is longer than the brief: read all of it at ${input.url}.)`;
  const cut = (max: number) => board(`${clip(brief, max)}${note}`);
  let low = 0;
  let high = brief.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cut(mid))) low = mid;
    else high = mid - 1;
  }
  return cut(low);
}

/** The bump board's task title: the week it upgrades, which the week's issue names too. */
function bumpTitle(week: string): string {
  return clip(`Upgrade dependencies: week of ${week}`, MAX_TITLE);
}

/**
 * The brief of a bump board: the week's issue and the skill that says what to upgrade. The skill
 * is the task's whole method, so the brief sends the builder to it rather than repeating it.
 */
function bumpBrief(issue: number): string {
  return [
    `The factory's weekly dependency upgrade, filed as issue #${issue}: follow \`.agents/skills/bump-deps/SKILL.md\`, which says where this repository holds a version and how to move it.`,
    "Move every version the skill lists to its newest allowed version: the npm packages (prerelease tracks included), pnpm, the minimum Node.js version, and the SHA-pinned GitHub Actions. Keep the skill's rules: its release-age floor, its manifest rules and its action re-pins, and `vp run ready` passes on the final state.",
  ].join("\n\n");
}

/**
 * The bump board's done items: what a reviewer of its pull request can check, without the skill in
 * hand. The last one is the factory's own gate, which the run checks before it opens the pull
 * request.
 */
const BUMP_DONE = [
  "Every version `.agents/skills/bump-deps/SKILL.md` lists is at its newest allowed version, or the pull request says why it is left alone.",
  "Each re-pinned action is the commit its `# vX.Y.Z` comment names, and no other file under `.github/` changed.",
  "`vp run ready` passes on the final state.",
];

export interface BumpBoardInput {
  repo: string;
  issue: number;
  /** The week's date, `YYYY-MM-DD`, which the task's title shows and the week's issue names. */
  week: string;
  /** The week's issue's title and body, pinned as GitHub has them now. */
  direction: DirectionPin;
  /** The default branch's head when the board was written. */
  baseSha: string;
  runId: string;
  plannedAt: string;
}

/**
 * The board the weekly dependency upgrade writes: the cron and `POST /run` file the week's issue,
 * and the plan run writes it as one task without a planner run, which it approves itself as the
 * factory's own hand-off (`BUMP_HAND_OFF`). Task `t01` is the week's upgrade, its brief points at
 * the bump-deps skill and the issue, and its area is `IMPLEMENT_AREA`: no planner narrowed it, so
 * the build refuses the floor, the policy's `triage_forbidden` and the files an `implement: run`
 * build refuses (`implementForbidden()`), and the merge keeps the policy's
 * `auto_merge["bump-deps"]` list, as for any bump-deps pull request. A person merges it unless
 * that list holds every path it changes. It passes `checkBoard()` by construction; the workflow
 * checks it there all the same.
 */
export function bumpBoard(input: BumpBoardInput): Board {
  const { issue } = input;
  return {
    version: 1,
    repo: input.repo,
    issue,
    direction: input.direction,
    base_sha: input.baseSha,
    plan_run: input.runId,
    planned_at: input.plannedAt,
    summary: `The factory's weekly dependency upgrade, filed as issue #${issue}: one task, built without a planner run and approved as the hand-off's own.`,
    questions: [],
    out_of_scope: [],
    tasks: [
      {
        id: "t01",
        title: bumpTitle(input.week),
        depends_on: [],
        files: [IMPLEMENT_AREA],
        brief: bumpBrief(issue),
        done: [...BUMP_DONE],
        size: "M",
        build: "factory",
        merge: "person",
      },
    ],
    answers: [],
    replan: false,
    answers_read_through: 0,
    source: "bump",
  };
}

/**
 * Whether the issue may have changed after `implement: run` was added at `labeledAt`, so the
 * board would not be what the writer approved: GitHub moved its `updated_at` past the label's
 * time. Any later change counts, a comment or another label too, which only makes the writer add
 * the label again; the same second counts as unchanged, since adding the label sets `updated_at`
 * to its own time. A time that does not parse counts as changed.
 */
export function changedAfterLabel(updatedAt: string, labeledAt: string): boolean {
  const updated = Date.parse(updatedAt);
  const labeled = Date.parse(labeledAt);
  if (Number.isNaN(updated) || Number.isNaN(labeled)) return true;
  return Math.floor(updated / 1000) > Math.floor(labeled / 1000);
}

/**
 * Whether the issue's title or body may have been edited at or after the second `implement: run`
 * was added at `labeledAt`: `edits` are the times GitHub records for them (the body's
 * `lastEditedAt` and the newest title rename, `null` for none). `updated_at` cannot tell an edit
 * in the label's own second from the label itself (`changedAfterLabel()`), so an edit in that
 * second counts as after it (fail closed, as `committedBefore()` does); a writer who edits and
 * labels in one second adds the label again. A time that does not parse counts as an edit.
 */
export function editedSinceLabel(edits: readonly (string | null)[], labeledAt: string): boolean {
  const labeled = Date.parse(labeledAt);
  if (Number.isNaN(labeled)) return true;
  return edits.some((edit) => {
    if (edit === null) return false;
    const edited = Date.parse(edit);
    return Number.isNaN(edited) || Math.floor(edited / 1000) >= Math.floor(labeled / 1000);
  });
}
