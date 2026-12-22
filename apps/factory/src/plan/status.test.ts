import { describe, expect, it } from "vite-plus/test";
import type { Board, BoardTask } from "./board.ts";
import { worstTask } from "./fit.ts";
import { BOARD_BUDGET_MS, MAX_CONFLICT_ROUNDS, MAX_FIX_ROUNDS, STATUS_CAPS } from "./schedule.ts";
import {
  HOLD_LIFTS,
  STATUS_FILE,
  amendStatus,
  carryStatus,
  confirmStatus,
  initialStatus,
  measureBoard,
  parseStatus,
  type BuildStatus,
  type CountedReview,
} from "./status.ts";

const SHA = "c".repeat(40);
const SHA2 = "d".repeat(40);
/** The commit an amend writes its status on top of, which keys the runs it restarts. */
const TIP = "e".repeat(40);
/** The tip an earlier amend wrote, which an untouched task keeps naming. */
const TIP0 = "f".repeat(40);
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

describe("a task the default branch already covers", () => {
  it("accepts covered_by on a merged task with no pull request", () => {
    const b = board([task("t01"), task("t02")]);
    const status = statusOf(b, [
      { state: "merged", attempt: 1, pr: null, head: null, covered_by: [HEAD, HEAD2] },
    ]);
    expect(check(b, status)).toMatchObject({ ok: true });
    expect(status.tasks[0]!.covered_by).toEqual([HEAD, HEAD2]);
  });

  it("refuses covered_by on a task that did not merge, and beside a pull request", () => {
    const b = board([task("t01")]);
    const open = statusOf(b, [{ state: "in-review", attempt: 1, pr: 7, head: HEAD }]);
    open.tasks[0]!.covered_by = [HEAD2];
    expect(check(b, open)).toMatchObject({ ok: false });

    const merged = statusOf(b, [
      { state: "merged", attempt: 1, pr: 7, head: HEAD, covered_by: [HEAD2] },
    ]);
    merged.state = "done";
    expect(check(b, merged)).toMatchObject({ ok: false });
  });

  it("accepts an already-done claim only while the task needs a person", () => {
    const b = board([task("t01")]);
    const reason = "its claim that the task is already done failed the factory's check";
    const status = statusOf(b, [
      { state: "needs-person", attempt: 1, reason, already_done_claim: true },
    ]);
    expect(check(b, status)).toMatchObject({ ok: true });
    status.tasks[0]!.already_done_claim = false;
    expect(check(b, status)).toMatchObject({ ok: true });
    status.tasks[0]!.already_done_claim = true;
    status.tasks[0]!.state = "failed";
    expect(check(b, status)).toMatchObject({ ok: false });
  });

  it("parses a status written before the new fields, and keeps a covered task's commits on a carry", () => {
    const b = board([task("t01")]);
    const covered = statusOf(b, [
      { state: "merged", attempt: 1, pr: null, head: null, covered_by: [HEAD] },
    ]);
    covered.state = "done";
    expect(check(b, covered)).toMatchObject({ ok: true });
    // A status an earlier factory wrote names neither field, and still parses.
    const written = JSON.parse(JSON.stringify(covered)) as BuildStatus;
    delete written.tasks[0]!.covered_by;
    expect(check(b, written)).toMatchObject({ ok: true });

    const carried = carryStatus(
      { board: b, status: covered },
      board([task("t01"), task("t02")]),
      SHA2,
      BOARD_BUDGET_MS,
    );
    expect(carried.tasks[0]).toMatchObject({
      state: "merged",
      pr: null,
      head: null,
      covered_by: [HEAD],
    });
    expect(
      parseStatus(JSON.stringify(carried), board([task("t01"), task("t02")]), SHA2, STATUS_CAPS),
    ).toMatchObject({ ok: true });
  });
});

describe("amendStatus", () => {
  it("keeps an untouched entry byte for byte, drops a dropped task and waits a changed one", () => {
    const before = board([task("t01"), task("t02"), task("t03")]);
    const status = statusOf(before, [
      // Started by an earlier amend, and untouched by this one.
      { state: "building", attempt: 2, failures: 1, run_key: TIP0 },
      { state: "failed", attempt: 2, failures: 2, reason: "its build opened no pull request" },
      {
        state: "in-review",
        attempt: 1,
        pr: 7,
        head: HEAD,
        fix_request: { comment: 9, pr: 7, head: HEAD },
      },
    ]);
    const nextBoard = board([task("t01"), task("t02", { brief: "Do it better." }), task("t04")]);
    const next = amendStatus({ board: before, status }, nextBoard, TIP);
    // Still the approved board, which parseStatus() and the runs in flight name.
    expect(next.board_sha).toBe(SHA);
    expect(next.tasks.map((t) => t.id)).toEqual(["t01", "t02", "t04"]);
    // The untouched task's entry is the one it had, byte for byte, its run key and all.
    expect(next.tasks[0]).toBe(status.tasks[0]);
    expect(JSON.stringify(next.tasks[0])).toBe(JSON.stringify(status.tasks[0]));
    // The changed failed task waits for its confirm, at attempt 0 and keyed by the amend's tip.
    expect(next.tasks[1]).toMatchObject({
      id: "t02",
      state: "needs-confirm",
      attempt: 0,
      pr: null,
      head: null,
      run_key: TIP,
    });
    // The added task waits the same way, under the same tip.
    expect(next.tasks[2]).toMatchObject({
      id: "t04",
      state: "needs-confirm",
      attempt: 0,
      run_key: TIP,
    });
    expect(check(nextBoard, next)).toMatchObject({ ok: true });
  });

  it("keeps the time, the budget, the resume and the counted findings", () => {
    const before = board([task("t01"), task("t02")]);
    const status = statusOf(before, [
      { state: "merged", attempt: 1, fix_rounds: 2, pr: 7, head: HEAD },
      { state: "needs-person", attempt: 1, reason: "its pull request was closed without merging" },
    ]);
    Object.assign(status, { sandbox_ms: 1234, budget_ms: 9999, handled_resume: 5 });
    measureBoard(status, review(HEAD, { blocking: 2, suggestion: 1, question: 0 }));
    const nextBoard = board([task("t01"), task("t03")]);
    const next = amendStatus({ board: before, status }, nextBoard, TIP);
    expect(next).toMatchObject({
      board_sha: SHA,
      state: "building",
      sandbox_ms: 1234,
      budget_ms: 9999,
      handled_resume: 5,
    });
    // The counted findings carry over; the rest is counted over the board as it now is.
    expect(next.measures).toEqual({
      merged_fix_rounds: { rounds: 2, tasks: 1 },
      needs_person: { tasks: 0, total: 2 },
      findings: { blocking: 2, suggestion: 1, question: 0, reviews: 1, unknown: 0 },
    });
    expect(next.tasks[0]).toBe(status.tasks[0]);
    expect(check(nextBoard, next)).toMatchObject({ ok: true });
  });

  it("is done exactly when every task has merged", () => {
    const doneBoard = board([task("t01")]);
    const doneStatus = statusOf(doneBoard, [{ state: "merged", attempt: 1, pr: 7, head: HEAD }]);
    doneStatus.state = "done";
    expect(check(doneBoard, doneStatus)).toMatchObject({ ok: true });
    // An add on a done board builds again.
    const addedBoard = board([task("t01"), task("t02")]);
    const added = amendStatus({ board: doneBoard, status: doneStatus }, addedBoard, TIP);
    expect(added).toMatchObject({ state: "building", stopped: null });
    expect(check(addedBoard, added)).toMatchObject({ ok: true });

    // A drop of the last unmerged task makes the board done.
    const openBoard = board([task("t01"), task("t02")]);
    const openStatus = statusOf(openBoard, [
      { state: "merged", attempt: 1, pr: 7, head: HEAD },
      { state: "in-review", attempt: 1, pr: 8, head: HEAD },
    ]);
    const droppedBoard = board([task("t01")]);
    const dropped = amendStatus({ board: openBoard, status: openStatus }, droppedBoard, TIP);
    expect(dropped).toMatchObject({ state: "done", stopped: null });
    expect(dropped.tasks.map((t) => t.id)).toEqual(["t01"]);
    expect(check(droppedBoard, dropped)).toMatchObject({ ok: true });
  });

  it("gives a person's task no run revision, and refuses one", () => {
    const before = board([task("p", { build: "person" })]);
    const status = statusOf(before);
    const nextBoard = board([task("p", { build: "person", brief: "Do it better." })]);
    const next = amendStatus({ board: before, status }, nextBoard, TIP);
    // It waits for its confirm as a factory task does, and names no revision for runs to key.
    expect(next.tasks[0]!.state).toBe("needs-confirm");
    expect(next.tasks[0]!.run_key).toBeUndefined();
    expect(check(nextBoard, next)).toMatchObject({ ok: true });
    next.tasks[0]!.run_key = TIP;
    expect(check(nextBoard, next)).toMatchObject({ ok: false });
  });
});

describe("a task waiting for its brief to be confirmed", () => {
  it("is a state of the board, for the factory's tasks, a person's and a draft's", () => {
    const b = board([task("t01"), task("p", { build: "person" }), task("d", { build: "draft" })]);
    const status = statusOf(b, [
      { state: "needs-confirm" },
      { state: "needs-confirm" },
      { state: "needs-confirm" },
    ]);
    expect(check(b, status)).toMatchObject({ ok: true });
  });

  it("has run nothing: a person's task in it records no attempt, pull request or run revision", () => {
    const b = board([task("p", { build: "person" })]);
    const started = check(b, statusOf(b, [{ state: "needs-confirm", attempt: 1 }]));
    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.errors).toContain(
      `${STATUS_FILE}: p: a person builds it, but it records a factory build`,
    );
    expect(check(b, statusOf(b, [{ state: "needs-confirm", pr: 7, head: HEAD }]))).toMatchObject({
      ok: false,
    });
    expect(check(b, statusOf(b, [{ state: "needs-confirm", run_key: TIP }]))).toMatchObject({
      ok: false,
    });
  });

  it("is a draft task's state too, though a draft task still opens no pull request", () => {
    const b = board([task("d", { build: "draft" })]);
    const status = statusOf(b, [{ state: "needs-confirm" }]);
    expect(check(b, status)).toMatchObject({ ok: true });
    // A draft task's states are the factory's, `drafted` and the confirm-waiting one: in review, it
    // would name a pull request no draft build opens.
    const review = statusOf(b, [{ state: "in-review", attempt: 1, pr: 7, head: HEAD }]);
    expect(check(b, review)).toMatchObject({ ok: false });
  });

  it("moves to the fresh state a confirm gives it, keeping its revision key", () => {
    const b = board([task("t01"), task("t02"), task("p", { build: "person" })]);
    const status = statusOf(b, [
      { state: "needs-confirm", run_key: TIP },
      { state: "needs-confirm", run_key: TIP },
      { state: "needs-confirm" },
    ]);
    expect(check(b, status)).toMatchObject({ ok: true });

    const factory = confirmStatus(status, b.tasks[0]!);
    expect(factory.tasks[0]).toMatchObject({
      id: "t01",
      state: "waiting",
      attempt: 0,
      run_key: TIP,
    });
    // Every other entry is the one it had, and the status it was given is unchanged.
    expect(factory.tasks[1]).toEqual(status.tasks[1]);
    expect(factory.tasks[2]).toEqual(status.tasks[2]);
    expect(status.tasks[0]!.state).toBe("needs-confirm");
    expect(factory.state).toBe(status.state);
    expect(check(b, factory)).toMatchObject({ ok: true });

    const person = confirmStatus(status, b.tasks[2]!);
    expect(person.tasks[2]).toMatchObject({ id: "p", state: "person-builds", attempt: 0 });
    expect(check(b, person)).toMatchObject({ ok: true });
  });
});

describe("a stale mark", () => {
  it("accepts one on a waiting task, with paths or without, and a status without one", () => {
    const b = board([task("t01"), task("t02")]);
    expect(check(b, statusOf(b, [{ stale: { pr: 12, paths: ["docs/t01.md"] } }]))).toMatchObject({
      ok: true,
    });
    // A compare that cannot tell names no path, and a mark made on another advance no pull
    // request; a status an earlier factory wrote has no mark at all.
    expect(check(b, statusOf(b, [{ stale: { pr: null, paths: null } }]))).toMatchObject({
      ok: true,
    });
    expect(check(b, statusOf(b))).toMatchObject({ ok: true });
  });

  it("refuses one on a task that left waiting, and one with no changed path", () => {
    const b = board([task("t01")]);
    const building = statusOf(b, [
      { state: "building", attempt: 1, stale: { pr: 12, paths: ["docs/t01.md"] } },
    ]);
    expect(check(b, building)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([expect.stringContaining("marked stale, but it is building")]),
    });
    const empty = statusOf(b, [{ stale: { pr: 12, paths: [] } }]);
    expect(check(b, empty)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([
        expect.stringContaining("marked stale with no changed path"),
      ]),
    });
  });

  it("starts a re-planned task without one", () => {
    const b = board([task("t01")]);
    const previous = {
      board: b,
      status: statusOf(b, [{ stale: { pr: 12, paths: ["docs/t01.md"] } }]),
    };
    const carried = carryStatus(previous, b, SHA2, BOARD_BUDGET_MS);
    expect(carried.tasks[0]!.stale).toBeUndefined();
    expect(parseStatus(JSON.stringify(carried), b, SHA2, STATUS_CAPS)).toMatchObject({ ok: true });
  });
});

describe("a hold record", () => {
  it("accepts one while it holds, one that has lifted, and a status written without one", () => {
    const b = board([task("t01"), task("t02")]);
    const status = statusOf(b, [
      { held: { comment: 1234, author: "writer", outcome: null } },
      { held: { comment: 1234, author: "writer", outcome: "merge" } },
    ]);
    expect(check(b, status)).toMatchObject({ ok: true });
    // Every lift the factory records parses.
    for (const outcome of HOLD_LIFTS) {
      status.tasks[0]!.held = { comment: 1234, author: "writer", outcome };
      expect(check(b, status)).toMatchObject({ ok: true });
    }
    // A status an earlier factory wrote has no record at all, and still parses.
    const older = structuredClone(status);
    delete older.tasks[0]!.held;
    delete older.tasks[1]!.held;
    expect(check(b, older)).toMatchObject({ ok: true });
  });

  it("refuses a record with no comment, no author, an unknown lift or a field of its own", () => {
    const b = board([task("t01")]);
    const bent = (held: unknown) => {
      const status = statusOf(b);
      status.tasks[0]!.held = held as BuildStatus["tasks"][number]["held"];
      return check(b, status);
    };
    expect(bent({ comment: 1234, author: "writer", outcome: null })).toMatchObject({ ok: true });
    expect(bent({ comment: 0, author: "writer", outcome: null })).toMatchObject({ ok: false });
    expect(bent({ comment: 1234, author: "", outcome: null })).toMatchObject({ ok: false });
    expect(bent({ comment: 1234, author: "writer", outcome: "approved" })).toMatchObject({
      ok: false,
    });
    expect(bent({ comment: 1234, author: "writer", outcome: null, note: "x" })).toMatchObject({
      ok: false,
    });
  });

  it("carries a record across a re-plan, and starts a task the re-plan adds without one", () => {
    const b = board([task("t01"), task("t02")]);
    const previous = {
      board: b,
      status: statusOf(b, [
        {
          state: "merged",
          attempt: 1,
          pr: 7,
          head: HEAD,
          held: { comment: 1234, author: "writer", outcome: "merge" },
        },
        { held: { comment: 5678, author: "writer", outcome: null } },
      ]),
    };
    const carried = carryStatus(previous, b, SHA2, BOARD_BUDGET_MS);
    // The task keeps its record, whether it keeps its merge or starts over.
    expect(carried.tasks[0]!.held).toEqual({ comment: 1234, author: "writer", outcome: "merge" });
    expect(carried.tasks[1]!.held).toEqual({ comment: 5678, author: "writer", outcome: null });
    // The carried record is its own copy, not the previous status's.
    carried.tasks[1]!.held!.author = "someone-else";
    expect(previous.status.tasks[1]!.held).toEqual({
      comment: 5678,
      author: "writer",
      outcome: null,
    });
    // A task the re-plan adds has no record.
    const nextBoard = board([task("t01"), task("t02"), task("t03")]);
    const added = carryStatus(previous, nextBoard, SHA2, BOARD_BUDGET_MS);
    expect(added.tasks[2]!.held).toBeUndefined();
    expect(parseStatus(JSON.stringify(added), nextBoard, SHA2, STATUS_CAPS)).toMatchObject({
      ok: true,
    });
  });
});

describe("the rounds given back", () => {
  it("starts every task with none, and reads a status written before them as none", () => {
    const b = board([task("t01")]);
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    expect(status.tasks[0]).toMatchObject({
      fix_rounds_given_back: 0,
      conflict_rounds_given_back: 0,
    });
    // A status an earlier factory wrote names neither field, and still parses.
    const older = {
      ...status,
      tasks: status.tasks.map(
        ({ fix_rounds_given_back: _fix, conflict_rounds_given_back: _conflict, ...task }) => task,
      ),
    };
    const parsed = parseStatus(JSON.stringify(older), b, SHA, STATUS_CAPS);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.status.tasks[0]).toMatchObject({
      fix_rounds_given_back: 0,
      conflict_rounds_given_back: 0,
    });
  });

  it("accepts a status past the cap when the give-back covers it, and refuses one it does not", () => {
    const b = board([task("t01")]);
    // One round given back: the cap counts two spent, so the status is one the checks accept.
    const covered = statusOf(b, [{ fix_rounds: MAX_FIX_ROUNDS + 1, fix_rounds_given_back: 1 }]);
    expect(check(b, covered)).toMatchObject({ ok: true });
    const over = statusOf(b, [{ fix_rounds: MAX_FIX_ROUNDS + 1 }]);
    expect(check(b, over)).toMatchObject({ ok: false });
    // A conflict round refunds the conflict cap, never the fix rounds'.
    const conflict = statusOf(b, [
      { conflict_rounds: MAX_CONFLICT_ROUNDS + 1, conflict_rounds_given_back: 1 },
    ]);
    expect(check(b, conflict)).toMatchObject({ ok: true });
    // More rounds given back than spent cannot be right.
    const tooMany = statusOf(b, [{ fix_rounds: 1, fix_rounds_given_back: 2 }]);
    expect(check(b, tooMany)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([expect.stringContaining("2 fix rounds given back, of 1")]),
    });
  });

  it("starts a re-planned and an amended task with none, and keeps an untouched entry", () => {
    const b = board([task("t01"), task("t02")]);
    const previous = {
      board: b,
      status: statusOf(b, [
        { state: "merged", attempt: 1, fix_rounds: 2, fix_rounds_given_back: 1, pr: 7, head: HEAD },
        { state: "building", attempt: 2, fix_rounds: 1, fix_rounds_given_back: 1, run_key: TIP0 },
      ]),
    };
    const carried = carryStatus(previous, b, SHA2, BOARD_BUDGET_MS);
    // A carried merge keeps the rounds it spent, and the ones it gave back with them.
    expect(carried.tasks[0]).toMatchObject({ fix_rounds: 0, fix_rounds_given_back: 0 });
    expect(carried.tasks[1]).toMatchObject({ fix_rounds: 0, fix_rounds_given_back: 0 });
    const nextBoard = board([task("t01"), task("t02", { brief: "Do it better." })]);
    const amended = amendStatus(previous, nextBoard, TIP);
    expect(amended.tasks[0]).toBe(previous.status.tasks[0]);
    expect(amended.tasks[1]).toMatchObject({ fix_rounds: 0, fix_rounds_given_back: 0 });
    expect(check(nextBoard, amended)).toMatchObject({ ok: true });
  });
});

describe("the status a plan's worst case builds", () => {
  it("sets the rounds given back, as every status the factory builds does", () => {
    // `plan/fit.ts`'s worst-case entry: the longest the status comment can render, built by the
    // same rules as any status, so an older status's fields are never left out of it.
    expect(worstTask("t01")).toMatchObject({
      id: "t01",
      state: "needs-person",
      fix_rounds_given_back: 0,
      conflict_rounds_given_back: 0,
    });
    expect(worstTask("t01").free_retry).toBeUndefined();
  });
});
