/**
 * The `implement: run` shortcut: a writer adds the label to a scoped issue, and the factory writes
 * a one-task board straight from the issue (`implementBoard()`), without a planner run, and records
 * the label as its approval. M2's scheduler and builder then build it like any planned task. Pure,
 * so it is unit-tested; `PlanWorkflow` runs it.
 */
import { IMPLEMENT_AREA, MAX_PLAN_BYTES, type Board, type DirectionPin } from "./board.ts";
import { STATUS_BUDGET, worstStatusChars } from "./fit.ts";

/** The task title's cap. */
const MAX_TITLE = 100;

/**
 * `text` cut to at most `max` UTF-16 code units, at a code point boundary, with `…` when it was
 * cut. Trimmed, as `validatePlan()` reads it.
 */
export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  let out = "";
  for (const char of trimmed) {
    if (out.length + char.length > max - 1) break;
    out += char;
  }
  return `${out.trimEnd()}…`;
}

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
  return bytes <= MAX_PLAN_BYTES && worstStatusChars(board) <= STATUS_BUDGET;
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
