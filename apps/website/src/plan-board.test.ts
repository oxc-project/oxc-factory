import { describe, expect, test } from "vite-plus/test";
import { PLAN_REPO, boardView, findRef, parseIssue, taskRuns } from "./plan-board.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

function pkt(line: string): string {
  return (line.length + 4).toString(16).padStart(4, "0") + line;
}

function advertisement(refs: [string, string][]): string {
  const lines = refs.map(([sha, ref], i) =>
    pkt(i === 0 ? `${sha} ${ref}\0multi_ack agent=git/test\n` : `${sha} ${ref}\n`),
  );
  return `${pkt("# service=git-upload-pack\n")}0000${lines.join("")}0000`;
}

describe("findRef", () => {
  test("finds the exact ref", () => {
    const text = advertisement([
      [A, "HEAD"],
      [B, "refs/heads/factory/plan-12"],
      [C, "refs/heads/factory/plan-1"],
    ]);
    expect(findRef(text, "refs/heads/factory/plan-1")).toBe(C);
    expect(findRef(text, "refs/heads/factory/plan-12")).toBe(B);
    expect(findRef(text, "HEAD")).toBe(A);
  });

  test("a missing ref is null", () => {
    expect(findRef(advertisement([[A, "HEAD"]]), "refs/heads/factory/plan-3")).toBeNull();
  });

  test("a malformed advertisement throws, never reads as missing", () => {
    expect(() => findRef("<html>rate limited</html>", "HEAD")).toThrow();
    expect(() => findRef(`${pkt("# service=git-upload-pack\n")}0000`, "HEAD")).toThrow();
    expect(() => findRef(advertisement([[A, "HEAD"]]).slice(0, -10), "HEAD")).toThrow();
    expect(() => findRef(`${pkt("# service=git-receive-pack\n")}0000`, "HEAD")).toThrow();
  });

  test("a ref listed twice throws", () => {
    const text = advertisement([
      [A, "HEAD"],
      [B, "refs/heads/x"],
      [C, "refs/heads/x"],
    ]);
    expect(() => findRef(text, "refs/heads/x")).toThrow(/twice/);
  });
});

test("parseIssue takes plain positive numbers only", () => {
  expect(parseIssue("43")).toBe(43);
  expect(parseIssue("0")).toBeNull();
  expect(parseIssue("043")).toBeNull();
  expect(parseIssue("4e1")).toBeNull();
  expect(parseIssue("1234567890")).toBeNull();
});

test("taskRuns names every attempt and the current fix round", () => {
  expect(taskRuns(7, A, { id: "t01", state: "waiting", attempt: 0, fixRounds: 0 })).toEqual([]);
  expect(taskRuns(7, A, { id: "t01", state: "in-review", attempt: 2, fixRounds: 1 })).toEqual([
    `build-7-t01-${A.slice(0, 12)}-a1`,
    `build-7-t01-${A.slice(0, 12)}-a2`,
  ]);
  expect(taskRuns(7, A, { id: "t02", state: "fixing", attempt: 1, fixRounds: 2 })).toEqual([
    `build-7-t02-${A.slice(0, 12)}-a1`,
    `build-7-t02-${A.slice(0, 12)}-a1-f2`,
  ]);
  expect(taskRuns(7, A, { id: "../x", state: "building", attempt: 1, fixRounds: 0 })).toEqual([]);
});

test("taskRuns names a re-plan's runs apart from the replaced board's", () => {
  // The factory's buildRunId() takes the board revision into the run id, so the restart of a
  // reused task id never lands on the old board's runs.
  expect(taskRuns(7, A, { id: "t01", state: "building", attempt: 1, fixRounds: 0 })).toEqual([
    `build-7-t01-${A.slice(0, 12)}-a1`,
  ]);
  expect(taskRuns(7, C, { id: "t01", state: "building", attempt: 1, fixRounds: 0 })).toEqual([
    `build-7-t01-${C.slice(0, 12)}-a1`,
  ]);
  expect(taskRuns(7, A, { id: "t01", state: "building", attempt: 1, fixRounds: 0 })).not.toEqual(
    taskRuns(7, C, { id: "t01", state: "building", attempt: 1, fixRounds: 0 }),
  );
});

function task(id: string, depends_on: string[] = []) {
  return {
    id,
    title: `Task ${id}`,
    depends_on,
    files: ["docs/"],
    brief: "Do it.",
    done: ["It is done."],
    size: "S",
    build: "factory",
    merge: "person",
  };
}

function board(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    repo: PLAN_REPO,
    issue: 43,
    direction: { title: "A direction", sha256: "0".repeat(64), updated_at: "2026-12-01T00:00:00Z" },
    base_sha: A,
    plan_run: "plan-43-run",
    planned_at: "2026-12-01T00:00:00Z",
    summary: "Two tasks.",
    questions: [{ id: "q1", text: "Which?", options: { a: "This", b: "That" }, recommended: "a" }],
    answers: [
      {
        question: "q1",
        asked_at: "2026-12-01T00:00:00Z",
        kind: "option",
        option: "b",
        text: null,
        by: "someone",
        at: "2026-12-02T00:00:00Z",
        comment: null,
      },
    ],
    out_of_scope: ["Nothing else."],
    tasks: [task("t01"), task("t02", ["t01"])],
    replan: false,
    answers_read_through: 0,
    ...overrides,
  };
}

function status(tasks: Record<string, unknown>[]) {
  return {
    version: 1,
    board_sha: B,
    state: "building",
    stopped: null,
    sandbox_ms: 60_000,
    budget_ms: 43_200_000,
    handled_resume: 1,
    tasks,
  };
}

function entry(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    state: "waiting",
    attempt: 0,
    failures: 0,
    fix_rounds: 0,
    fix_cause: null,
    pr: null,
    head: null,
    reason: null,
    ...fields,
  };
}

describe("boardView", () => {
  test("a planned board without status or approval", () => {
    const view = boardView(43, {
      tip: C,
      board: JSON.stringify(board()),
      status: null,
      approval: null,
    });
    expect(view.branch).toBe("factory/plan-43");
    expect(view.tasks.map((t) => [t.id, t.dependsOn, t.status])).toEqual([
      ["t01", [], null],
      ["t02", ["t01"], null],
    ]);
    expect(view.questions[0]?.answer).toMatchObject({ kind: "option", option: "b", by: "someone" });
    expect(view.approval).toBeNull();
    expect(view.build).toBeNull();
    expect(view.warnings).toEqual([]);
  });

  test("an approved, building board", () => {
    const view = boardView(43, {
      tip: C,
      board: JSON.stringify(board()),
      status: JSON.stringify(
        status([entry("t01", { state: "in-review", attempt: 1, pr: 50, head: A }), entry("t02")]),
      ),
      approval: JSON.stringify({ approved_sha: B, by: "maintainer", event_id: 9, at: "x" }),
    });
    expect(view.approval).toEqual({ approvedSha: B, by: "maintainer", at: "x" });
    expect(view.build).toMatchObject({ boardSha: B, state: "building", sandboxMs: 60_000 });
    expect(view.tasks[0]?.status).toMatchObject({
      state: "in-review",
      pr: 50,
      runs: [`build-43-t01-${B.slice(0, 12)}-a1`],
    });
    expect(view.tasks[1]?.status).toMatchObject({ state: "waiting", runs: [] });
  });

  test("a board of another repository or issue is refused", () => {
    const files = { tip: C, status: null, approval: null };
    expect(() =>
      boardView(43, { ...files, board: JSON.stringify(board({ repo: "someone/else" })) }),
    ).toThrow(/someone\/else/);
    expect(() => boardView(44, { ...files, board: JSON.stringify(board()) })).toThrow(/#44/);
  });

  test("a malformed board is refused", () => {
    const files = { tip: C, status: null, approval: null };
    expect(() => boardView(43, { ...files, board: "not json" })).toThrow(/JSON/);
    expect(() =>
      boardView(43, { ...files, board: JSON.stringify(board({ version: 2 })) }),
    ).toThrow();
    expect(() =>
      boardView(43, {
        ...files,
        board: JSON.stringify(board({ tasks: [task("t01"), task("t01")] })),
      }),
    ).toThrow(/t01/);
    expect(() =>
      boardView(43, {
        ...files,
        board: JSON.stringify(board({ tasks: [{ ...task("t01"), files: "docs/" }] })),
      }),
    ).toThrow(/files/);
  });

  test("a malformed status is dropped with a warning, keeping the board", () => {
    const view = boardView(43, {
      tip: C,
      board: JSON.stringify(board()),
      status: JSON.stringify(status([entry("t01", { state: "merged" }), entry("t09")])),
      approval: "{",
    });
    expect(view.build).toBeNull();
    expect(view.tasks.every((t) => t.status === null)).toBe(true);
    expect(view.approval).toBeNull();
    expect(view.warnings).toEqual([
      "approval.json: not JSON",
      "status.json: task t09 is not on the board",
    ]);
  });
});
