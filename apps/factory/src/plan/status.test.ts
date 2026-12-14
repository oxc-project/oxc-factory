import { describe, expect, it } from "vite-plus/test";
import type { Board, BoardTask } from "./board.ts";
import { BOARD_BUDGET_MS, STATUS_CAPS } from "./schedule.ts";
import {
  carryStatus,
  initialStatus,
  measureBoard,
  parseStatus,
  type BuildStatus,
  type CountedReview,
} from "./status.ts";

const SHA = "c".repeat(40);
const SHA2 = "d".repeat(40);
const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);

function task(id: string, extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id,
    title: `Task ${id}`,
    depends_on: [],
    files: [`docs/${id}.md`],
    brief: "Do it.",
    done: ["it works"],
    size: "S",
    build: "factory",
    merge: "person",
    ...extra,
  };
}

function board(tasks: BoardTask[]): Board {
  return {
    version: 1,
    repo: "oxc-project/oxc-factory",
    issue: 42,
    direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
    base_sha: "b".repeat(40),
    plan_run: "plan-42-x",
    planned_at: "2026-12-04T00:00:00Z",
    summary: "A plan.",
    questions: [],
    out_of_scope: [],
    answers: [],
    replan: false,
    answers_read_through: 0,
    tasks,
  };
}

function check(b: Board, status: BuildStatus) {
  return parseStatus(JSON.stringify(status), b, SHA, STATUS_CAPS);
}

/** A fresh status of `b`, with each of the tasks' patches applied to its own task. */
function statusOf(b: Board, patches: Partial<BuildStatus["tasks"][number]>[] = []): BuildStatus {
  const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
  for (const [index, patch] of patches.entries()) Object.assign(status.tasks[index]!, patch);
  return status;
}

/** The reviews one task's pull request has had, as an advance reads them (`CountedReview`). */
function review(head: string, counts: CountedReview["counts"]): Record<string, CountedReview> {
  return { t01: { head, counts } };
}

const NO_FINDINGS = { blocking: 0, suggestion: 0, question: 0, reviews: 0, unknown: 0 };

describe("the board's measures", () => {
  it("starts a newly approved board's measures empty, over all of its tasks", () => {
    const b = board([task("t01"), task("t02")]);
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    expect(status.measures).toEqual({
      merged_fix_rounds: { rounds: 0, tasks: 0 },
      needs_person: { tasks: 0, total: 2 },
      findings: NO_FINDINGS,
    });
    expect(check(b, status)).toMatchObject({ ok: true });
  });

  it("counts the fix rounds the merged tasks spent, never a conflict's", () => {
    const b = board([task("t01"), task("t02"), task("t03"), task("t04")]);
    const status = statusOf(b, [
      { state: "merged", attempt: 1, fix_rounds: 2, conflict_rounds: 3, pr: 7, head: HEAD },
      { state: "merged", attempt: 1, fix_rounds: 1, pr: 8, head: HEAD },
      { state: "needs-person", attempt: 1, reason: "its build opened no pull request" },
      { state: "in-review", attempt: 1, pr: 9, head: HEAD },
    ]);
    expect(measureBoard(status, {})).toEqual({
      merged_fix_rounds: { rounds: 3, tasks: 2 },
      needs_person: { tasks: 1, total: 4 },
      findings: NO_FINDINGS,
    });
    expect(check(b, status)).toMatchObject({ ok: true });
  });

  it("counts a review once, by its head, and a new head as a new review", () => {
    const b = board([task("t01")]);
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    const first = { blocking: 1, suggestion: 0, question: 2 };
    measureBoard(status, review(HEAD, first));
    expect(status.measures!.findings).toEqual({ ...first, reviews: 1, unknown: 0 });
    expect(status.tasks[0]!.review_counted).toBe(HEAD);
    // The same head read again by a later advance adds nothing.
    measureBoard(status, review(HEAD, first));
    expect(status.measures!.findings).toEqual({ ...first, reviews: 1, unknown: 0 });
    // A new head is a new review.
    measureBoard(status, review(HEAD2, { blocking: 0, suggestion: 3, question: 0 }));
    expect(status.measures!.findings).toEqual({
      blocking: 1,
      suggestion: 3,
      question: 2,
      reviews: 2,
      unknown: 0,
    });
    expect(status.tasks[0]!.review_counted).toBe(HEAD2);
  });

  it("counts a review recorded before the factory kept counts as unknown, never as zero", () => {
    const b = board([task("t01")]);
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    measureBoard(status, review(HEAD, null));
    expect(status.measures!.findings).toEqual({ ...NO_FINDINGS, unknown: 1 });
    // Counted once, like a review with counts: reading the same head again adds nothing.
    measureBoard(status, review(HEAD, null));
    expect(status.measures!.findings).toEqual({ ...NO_FINDINGS, unknown: 1 });
  });

  it("keeps the measures a status written before the board kept them has none of", () => {
    const b = board([task("t01")]);
    const status = statusOf(b, [{ state: "merged", attempt: 1, fix_rounds: 1, pr: 7, head: HEAD }]);
    status.state = "done";
    delete status.measures;
    expect(check(b, status)).toMatchObject({ ok: true });
    expect(measureBoard(status, {}).merged_fix_rounds).toEqual({ rounds: 1, tasks: 1 });
  });

  it("refuses a measures object that does not fit its shape", () => {
    const b = board([task("t01")]);
    const status = statusOf(b, [{ state: "merged", attempt: 1, fix_rounds: 1, pr: 7, head: HEAD }]);
    status.state = "done";
    expect(check(b, status)).toMatchObject({ ok: true });
    const measures = status.measures!;
    const bent = (patch: object) => {
      status.measures = { ...measures, ...patch } as unknown as BuildStatus["measures"];
      return check(b, status);
    };
    expect(bent({ extra: 1 })).toMatchObject({ ok: false });
    expect(bent({ findings: { ...measures.findings, blocking: -1 } })).toMatchObject({ ok: false });
    expect(bent({ needs_person: { tasks: 0 } })).toMatchObject({ ok: false });
    const { merged_fix_rounds: _gone, ...missing } = measures;
    status.measures = missing as unknown as BuildStatus["measures"];
    expect(check(b, status)).toMatchObject({ ok: false });
  });

  it("starts the measures over with a re-planned board's tasks", () => {
    const before = board([task("t01")]);
    const status = statusOf(before, [
      { state: "merged", attempt: 1, fix_rounds: 2, pr: 7, head: HEAD },
    ]);
    measureBoard(status, review(HEAD, { blocking: 2, suggestion: 0, question: 0 }));
    const after = carryStatus(
      { board: before, status },
      board([task("t01")]),
      SHA2,
      BOARD_BUDGET_MS,
    );
    expect(after.tasks[0]).toMatchObject({ state: "merged", fix_rounds: 0 });
    expect(after.tasks[0]!.review_counted).toBeUndefined();
    expect(after.measures).toEqual({
      merged_fix_rounds: { rounds: 0, tasks: 1 },
      needs_person: { tasks: 0, total: 1 },
      findings: NO_FINDINGS,
    });
  });
});
