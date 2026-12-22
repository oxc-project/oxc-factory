import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import {
  FACTORY_REPO,
  boardState,
  boardView,
  defaultPlanRepo,
  findRef,
  measureFacts,
  parseIssue,
  planRepo,
  taskRuns,
} from "./plan-board.ts";
import { Measures, SettledQuestions, TaskDetails } from "./routes/plans/$owner/$name/$issue.tsx";

/** The first repository the factory plans: the one every fixture board below belongs to. */
const REPO = FACTORY_REPO;
/** Another repository, like the second one the factory plans would be. */
const OTHER = "oxc-project/oxc";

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

test("taskRuns names an amended task's runs by its own revision key", () => {
  // An amend restarts the tasks it changed under the tip it writes on top of (TaskStatus.run_key),
  // so the page names those runs as the factory does, not under the approved board's revision.
  expect(
    taskRuns(7, A, { id: "t01", state: "building", attempt: 1, fixRounds: 0, runKey: C }),
  ).toEqual([`build-7-t01-${C.slice(0, 12)}-a1`]);
  expect(
    taskRuns(7, A, { id: "t01", state: "fixing", attempt: 2, fixRounds: 1, runKey: C }),
  ).toEqual([
    `build-7-t01-${C.slice(0, 12)}-a1`,
    `build-7-t01-${C.slice(0, 12)}-a2`,
    `build-7-t01-${C.slice(0, 12)}-a2-f1`,
  ]);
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
    repo: REPO,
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

function status(tasks: Record<string, unknown>[], fields: Record<string, unknown> = {}) {
  return {
    version: 1,
    board_sha: B,
    state: "building",
    stopped: null,
    sandbox_ms: 60_000,
    budget_ms: 43_200_000,
    handled_resume: 1,
    tasks,
    ...fields,
  };
}

/** The board's measures as the factory writes them (`BoardMeasures` in its `plan/status.ts`). */
function measures(overrides: Record<string, unknown> = {}) {
  return {
    merged_fix_rounds: { rounds: 3, tasks: 2 },
    needs_person: { tasks: 1, total: 4 },
    findings: { blocking: 2, suggestion: 5, question: 2, reviews: 6, unknown: 0 },
    ...overrides,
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

describe("planRepo", () => {
  test("the factory's own repository resolves in its own spelling, whatever the case", () => {
    expect(planRepo("oxc-project", "oxc-factory")).toBe(REPO);
    expect(planRepo("Oxc-Project", "OXC-Factory")).toBe(REPO);
    expect(defaultPlanRepo()).toEqual({ owner: "oxc-project", name: "oxc-factory" });
  });

  test("any repository of the factory's owner has a page, in the owner's spelling", () => {
    expect(planRepo("oxc-project", "oxc")).toBe("oxc-project/oxc");
    expect(planRepo("OXC-PROJECT", "oxc")).toBe("oxc-project/oxc");
    expect(planRepo("oxc-project", "oxc.github.io")).toBe("oxc-project/oxc.github.io");
  });

  test("another owner's repository, or a name GitHub would not give, names no page", () => {
    expect(planRepo("someone", "else")).toBeNull();
    expect(planRepo("someone", "oxc-factory")).toBeNull();
    expect(planRepo("", "")).toBeNull();
    expect(planRepo("oxc-project", "")).toBeNull();
    expect(planRepo("oxc-project", "..")).toBeNull();
    expect(planRepo("oxc-project", "a b")).toBeNull();
    // A name that carries a second slash names no repository either.
    expect(planRepo("oxc-project", "oxc-factory/extra")).toBeNull();
    expect(planRepo("oxc-project", "oxc/../../x")).toBeNull();
  });
});

describe("boardView", () => {
  test("a planned board without status or approval", () => {
    const view = boardView(REPO, 43, {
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
    const view = boardView(REPO, 43, {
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

  test("an amended task's runs are named by its own revision", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(board()),
      status: JSON.stringify(
        status([entry("t01", { state: "building", attempt: 1, run_key: C }), entry("t02")]),
      ),
      approval: null,
    });
    expect(view.tasks[0]?.status).toMatchObject({
      state: "building",
      runs: [`build-43-t01-${C.slice(0, 12)}-a1`],
    });
  });

  test("a second repository's board reads as that repository's", () => {
    // The page serves each repository the factory plans, and a view is no repository's: the
    // route's repository is the board's, and its links and facts follow it.
    const view = boardView(OTHER, 43, {
      tip: C,
      board: JSON.stringify(board({ repo: OTHER })),
      status: JSON.stringify(status([entry("t01", { state: "merged" })])),
      approval: null,
    });
    expect(view.repo).toBe(OTHER);
    expect(view.issue).toBe(43);
    expect(view.branch).toBe("factory/plan-43");
    expect(view.tasks[0]?.status).toMatchObject({ state: "merged" });
  });

  test("a board of another repository or issue is refused", () => {
    const files = { tip: C, status: null, approval: null };
    // The route's repository is the page's: a board of another one is never shown under it.
    expect(() =>
      boardView(REPO, 43, { ...files, board: JSON.stringify(board({ repo: OTHER })) }),
    ).toThrow(/oxc-project\/oxc, not oxc-project\/oxc-factory/);
    expect(() => boardView(OTHER, 43, { ...files, board: JSON.stringify(board()) })).toThrow(
      /oxc-project\/oxc-factory, not oxc-project\/oxc/,
    );
    expect(() =>
      boardView(REPO, 43, { ...files, board: JSON.stringify(board({ repo: "someone/else" })) }),
    ).toThrow(/someone\/else/);
    expect(() => boardView(REPO, 44, { ...files, board: JSON.stringify(board()) })).toThrow(/#44/);
  });

  test("a malformed board is refused", () => {
    const files = { tip: C, status: null, approval: null };
    expect(() => boardView(REPO, 43, { ...files, board: "not json" })).toThrow(/JSON/);
    expect(() =>
      boardView(REPO, 43, { ...files, board: JSON.stringify(board({ version: 2 })) }),
    ).toThrow();
    expect(() =>
      boardView(REPO, 43, {
        ...files,
        board: JSON.stringify(board({ tasks: [task("t01"), task("t01")] })),
      }),
    ).toThrow(/t01/);
    expect(() =>
      boardView(REPO, 43, {
        ...files,
        board: JSON.stringify(board({ tasks: [{ ...task("t01"), files: "docs/" }] })),
      }),
    ).toThrow(/files/);
    expect(() =>
      boardView(REPO, 43, {
        ...files,
        board: JSON.stringify(board({ tasks: [{ ...task("t01"), changes: "docs/" }] })),
      }),
    ).toThrow(/changes/);
  });

  test("a malformed status is dropped with a warning, keeping the board", () => {
    const view = boardView(REPO, 43, {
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

  test("a status with measures reads them into the build", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(board()),
      status: JSON.stringify(
        status(
          [
            entry("t01", { state: "merged", attempt: 1, pr: 50, head: A }),
            entry("t02", {
              state: "needs-person",
              attempt: 1,
              reason: "the review still blocks it",
            }),
          ],
          { measures: measures() },
        ),
      ),
      approval: null,
    });
    expect(view.build?.measures).toEqual({
      mergedFixRounds: { rounds: 3, tasks: 2 },
      needsPerson: { tasks: 1, total: 4 },
      findings: { blocking: 2, suggestion: 5, question: 2, reviews: 6, unknown: 0 },
    });
    expect(view.warnings).toEqual([]);
  });

  test("a status written before the board kept measures reads with none, and no warning", () => {
    // Every status committed before the measures existed: not malformed, so the page keeps the
    // build and shows no numbers.
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(board()),
      status: JSON.stringify(
        status([entry("t01", { state: "merged", pr: 50, head: A }), entry("t02")]),
      ),
      approval: null,
    });
    expect(view.build?.measures).toBeNull();
    expect(view.build?.sandboxMs).toBe(60_000);
    expect(view.warnings).toEqual([]);
  });

  test("measures of the wrong shape drop the status with a warning", () => {
    const files = { tip: C, board: JSON.stringify(board()), approval: null };
    const drop = (bad: Record<string, unknown>) => {
      const view = boardView(REPO, 43, {
        ...files,
        status: JSON.stringify(status([entry("t01")], bad)),
      });
      expect(view.build).toBeNull();
      expect(view.tasks.every((task) => task.status === null)).toBe(true);
      return view.warnings;
    };
    expect(drop({ measures: measures({ needs_person: { tasks: 0 } }) })).toEqual([
      "status.json: measures.needs_person.total is not a non-negative integer",
    ]);
    expect(drop({ measures: measures({ findings: null }) })).toEqual([
      "status.json: measures.findings is not an object",
    ]);
    expect(drop({ measures: measures({ merged_fix_rounds: { rounds: -1, tasks: 1 } }) })).toEqual([
      "status.json: measures.merged_fix_rounds.rounds is not a non-negative integer",
    ]);
  });
});

function answer(question: string, kind: string, fields: Record<string, unknown> = {}) {
  return {
    question,
    asked_at: "2026-12-01T00:00:00Z",
    kind,
    option: null,
    text: null,
    by: null,
    at: null,
    comment: null,
    ...fields,
  };
}

/**
 * A settled entry as the factory writes one (`SettledEntry` in its `plan/board.ts`): a writer's
 * quote-reply is an `other` answer, the only kind that carries a comment, and a reopen writes one
 * too; a box tick carries none.
 */
function settledEntry(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    text: `Settled ${id}?`,
    options: { a: "This", b: "That" },
    recommended: "a",
    kind: "design",
    answer: answer(id, "other", {
      text: "Neither, do this instead.",
      by: "writer",
      at: "2026-12-02T00:00:00Z",
      comment: 77,
      ...fields,
    }),
  };
}

function questionsBoard(overrides: Record<string, unknown> = {}) {
  return {
    ...board(),
    phase: "questions",
    questions_round: 1,
    summary: "Two design questions before any tasks.",
    outline: ["Split the page's view from its route.", "Keep the board read credential-free."],
    questions: [
      {
        id: "q1",
        text: "Where does the view live?",
        options: { a: "plan-board.ts", b: "the route" },
        recommended: "a",
        kind: "design",
      },
      {
        id: "q2",
        text: "Who answers the questions?",
        options: { a: "Writers", b: "Anyone" },
        recommended: "a",
        kind: "design",
      },
    ],
    answers: [
      answer("q1", "option", { option: "b", by: "writer", at: "2026-12-02T00:00:00Z" }),
      answer("q2", "accepted", { option: "a", by: "maintainer", at: "2026-12-02T00:00:00Z" }),
    ],
    tasks: [],
    ...overrides,
  };
}

describe("boardView with the questions-first fields", () => {
  test("a questions revision shows its outline, round, question kinds and the accepted answer", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(questionsBoard()),
      status: null,
      approval: null,
    });
    expect(view.phase).toBe("questions");
    expect(view.questionsRound).toBe(1);
    expect(view.outline).toEqual([
      "Split the page's view from its route.",
      "Keep the board read credential-free.",
    ]);
    // A questions revision plans no tasks, so it has nothing to approve or build.
    expect(view.tasks).toEqual([]);
    expect(view.approval).toBeNull();
    expect(view.build).toBeNull();
    expect(view.questions.map((question) => [question.id, question.kind, question.tasks])).toEqual([
      ["q1", "design", []],
      ["q2", "design", []],
    ]);
    expect(view.questions[0]?.answer).toMatchObject({ kind: "option", option: "b", by: "writer" });
    expect(view.questions[1]?.answer).toMatchObject({
      kind: "accepted",
      option: "a",
      by: "maintainer",
      at: "2026-12-02T00:00:00Z",
    });
    expect(boardState(view)).toBe("questions");
  });

  test("a tasks revision shows detail questions with their tasks and an accepted answer", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(
        questionsBoard({
          phase: undefined,
          questions_round: undefined,
          outline: undefined,
          questions: [
            {
              id: "q1",
              text: "Which?",
              options: { a: "This", b: "That" },
              recommended: "a",
              kind: "detail",
              tasks: ["t01", "t02"],
            },
          ],
          answers: [
            answer("q1", "accepted", {
              option: "a",
              by: "maintainer",
              at: "2026-12-02T00:00:00Z",
            }),
          ],
          tasks: [task("t01"), task("t02", ["t01"])],
        }),
      ),
      status: null,
      approval: null,
    });
    expect(view.phase).toBeNull();
    expect(view.questionsRound).toBeNull();
    expect(view.outline).toEqual([]);
    expect(view.questions[0]).toMatchObject({ kind: "detail", tasks: ["t01", "t02"] });
    expect(view.questions[0]?.answer).toMatchObject({ kind: "accepted", by: "maintainer" });
    expect(view.tasks.map((viewed) => viewed.id)).toEqual(["t01", "t02"]);
    expect(boardState(view)).toBe("planned");
  });

  test("a board without the new fields reads as it did before they existed", () => {
    // The page renders such a board as today: no outline, no round, no question kind, no
    // accepted answer. The view is the whole page input, so this pins every field of it.
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(board()),
      status: null,
      approval: null,
    });
    expect(view).toEqual({
      repo: REPO,
      issue: 43,
      branch: "factory/plan-43",
      tip: C,
      title: "A direction",
      summary: "Two tasks.",
      baseSha: A,
      planRun: "plan-43-run",
      plannedAt: "2026-12-01T00:00:00Z",
      replan: false,
      phase: null,
      questionsRound: null,
      outline: [],
      outOfScope: ["Nothing else."],
      questions: [
        {
          id: "q1",
          text: "Which?",
          options: [
            { letter: "a", text: "This" },
            { letter: "b", text: "That" },
          ],
          recommended: "a",
          kind: null,
          tasks: [],
          answer: {
            kind: "option",
            option: "b",
            text: null,
            by: "someone",
            at: "2026-12-02T00:00:00Z",
          },
        },
      ],
      settled: [],
      tasks: [
        {
          id: "t01",
          title: "Task t01",
          dependsOn: [],
          files: ["docs/"],
          changes: [],
          brief: "Do it.",
          done: ["It is done."],
          size: "S",
          build: "factory",
          merge: "person",
          status: null,
        },
        {
          id: "t02",
          title: "Task t02",
          dependsOn: ["t01"],
          files: ["docs/"],
          changes: [],
          brief: "Do it.",
          done: ["It is done."],
          size: "S",
          build: "factory",
          merge: "person",
          status: null,
        },
      ],
      approval: null,
      build: null,
      warnings: [],
    });
    expect(boardState(view)).toBe("planned");
  });

  test("new fields of the wrong shape are refused, never guessed", () => {
    const files = { tip: C, status: null, approval: null };
    const refuse = (overrides: Record<string, unknown>) =>
      expect(() =>
        boardView(REPO, 43, { ...files, board: JSON.stringify(questionsBoard(overrides)) }),
      ).toThrow(/board\.json/);
    refuse({ phase: "tasks" });
    refuse({ phase: 1 });
    refuse({ questions_round: "1" });
    refuse({ outline: "one line" });
    refuse({ outline: [1] });
    refuse({ questions: [{ ...questionsBoard().questions[0], kind: "maybe" }] });
    refuse({ questions: [{ ...questionsBoard().questions[0], tasks: "t01" }] });
  });

  test("the badge state names what a board waits for", () => {
    const planned = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(board()),
      status: null,
      approval: null,
    });
    expect(boardState({ ...planned, replan: true })).toBe("re-plan");
    expect(
      boardState({ ...planned, approval: { approvedSha: B, by: "maintainer", at: "x" } }),
    ).toBe("approved");
    expect(
      boardState({
        ...planned,
        approval: { approvedSha: B, by: "maintainer", at: "x" },
        build: {
          boardSha: B,
          state: "building",
          stopped: null,
          sandboxMs: 0,
          budgetMs: 1,
          measures: null,
        },
      }),
    ).toBe("building");
    // A questions revision is never approved, so it never shows an approval's state.
    expect(
      boardState({
        ...planned,
        phase: "questions",
        approval: { approvedSha: B, by: "maintainer", at: "x" },
      }),
    ).toBe("questions");
  });
});

describe("boardView with settled answers", () => {
  test("a settled list reads each entry with its answer and the comment that gave it", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(
        board({
          settled: [
            settledEntry("q2"),
            settledEntry("q3", {
              kind: "accepted",
              option: "a",
              text: null,
              by: "maintainer",
              at: "2026-12-03T00:00:00Z",
              comment: null,
            }),
          ],
        }),
      ),
      status: null,
      approval: null,
    });
    expect(view.settled.map((entry) => [entry.question.id, entry.comment])).toEqual([
      ["q2", 77],
      ["q3", null],
    ]);
    expect(view.settled[0]?.question).toEqual({
      id: "q2",
      text: "Settled q2?",
      options: [
        { letter: "a", text: "This" },
        { letter: "b", text: "That" },
      ],
      recommended: "a",
      kind: "design",
      tasks: [],
      answer: {
        kind: "other",
        option: null,
        text: "Neither, do this instead.",
        by: "writer",
        at: "2026-12-02T00:00:00Z",
      },
    });
    // A box tick answered q3, so its answer names who and when, and no comment to link.
    expect(view.settled[1]?.question.answer).toEqual({
      kind: "accepted",
      option: "a",
      text: null,
      by: "maintainer",
      at: "2026-12-03T00:00:00Z",
    });
    // A settled question is not asked again: the open questions read as they did.
    expect(view.questions.map((question) => question.id)).toEqual(["q1"]);
  });

  test("a board without a settled list reads as before, with none shown", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(board()),
      status: null,
      approval: null,
    });
    expect(view.settled).toEqual([]);
    expect(view.questions.map((question) => question.id)).toEqual(["q1"]);
  });

  test("a settled list of the wrong shape is refused, never guessed", () => {
    const refuse = (settled: unknown) =>
      expect(() =>
        boardView(REPO, 43, {
          tip: C,
          board: JSON.stringify(board({ settled })),
          status: null,
          approval: null,
        }),
      ).toThrow(/board\.json/);
    refuse("q2");
    refuse([{ ...settledEntry("q2"), answer: null }]);
    refuse([{ ...settledEntry("q2"), answer: undefined }]);
    refuse([{ ...settledEntry("q2"), options: "a" }]);
    refuse([{ ...settledEntry("q2"), kind: "maybe" }]);
    refuse([settledEntry("q2", { comment: "77" })]);
  });
});

describe("SettledQuestions", () => {
  test("the page shows a settled question with its answer and the comment that gave it", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(
        board({
          settled: [
            settledEntry("q2"),
            settledEntry("q3", { kind: "option", option: "b", text: null, comment: null }),
          ],
        }),
      ),
      status: null,
      approval: null,
    });
    const html = renderToStaticMarkup(createElement(SettledQuestions, { view }));
    expect(html).toContain("<h2>Settled</h2>");
    expect(html).toContain("Settled q2?");
    // An Other answer, or a reopen, carries the writer's words and a link to the comment.
    expect(html).toContain("<strong>Answer:</strong> Neither, do this instead.");
    expect(html).toContain(
      'Answered by writer, 2026-12-02 00:00 UTC in <a href="https://github.com/oxc-project/oxc-factory/issues/43#issuecomment-77">this comment</a>',
    );
    // The chosen option is marked, as on an open question.
    expect(html).toContain('<span class="mono">b</span> That<strong> ← answer</strong>');
  });

  test("a box tick gave its answer with no comment to link", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(
        board({
          settled: [
            settledEntry("q2", { kind: "accepted", option: "a", text: null, comment: null }),
          ],
        }),
      ),
      status: null,
      approval: null,
    });
    const html = renderToStaticMarkup(createElement(SettledQuestions, { view }));
    expect(html).toContain("Accepted by writer, 2026-12-02 00:00 UTC, who ticked the plan box");
    expect(html).not.toContain("issuecomment");
  });
});

describe("measureFacts", () => {
  test("the page's numbers come from the measures", () => {
    expect(
      measureFacts({
        mergedFixRounds: { rounds: 3, tasks: 2 },
        needsPerson: { tasks: 1, total: 4 },
        findings: { blocking: 2, suggestion: 5, question: 2, reviews: 6, unknown: 0 },
      }),
    ).toEqual([
      { label: "Fix rounds per merged task", value: "1.5 (3 rounds in 2 merged tasks)" },
      { label: "Tasks a person must act on", value: "1 of 4 (25%)" },
      {
        label: "Findings per review",
        value: "1.5 (9 findings in 6 reviews: 2 blocking, 5 suggestion, 2 question)",
      },
    ]);
  });

  test("a single round and a single task read in the singular", () => {
    const [rounds, , findings] = measureFacts({
      mergedFixRounds: { rounds: 1, tasks: 1 },
      needsPerson: { tasks: 0, total: 2 },
      findings: { blocking: 1, suggestion: 0, question: 0, reviews: 1, unknown: 0 },
    });
    expect(rounds).toEqual({
      label: "Fix rounds per merged task",
      value: "1.0 (1 round in 1 merged task)",
    });
    expect(findings).toEqual({
      label: "Findings per review",
      value: "1.0 (1 finding in 1 review: 1 blocking, 0 suggestion, 0 question)",
    });
  });

  test("a board with nothing to divide says so, instead of dividing by zero", () => {
    expect(
      measureFacts({
        mergedFixRounds: { rounds: 0, tasks: 0 },
        needsPerson: { tasks: 0, total: 0 },
        findings: { blocking: 0, suggestion: 0, question: 0, reviews: 0, unknown: 0 },
      }),
    ).toEqual([
      { label: "Fix rounds per merged task", value: "no merged task yet" },
      { label: "Tasks a person must act on", value: "no task yet" },
      { label: "Findings per review", value: "no review counted yet" },
    ]);
  });

  test("a review recorded before the factory kept counts is unknown, never zero findings", () => {
    const facts = measureFacts({
      mergedFixRounds: { rounds: 2, tasks: 1 },
      needsPerson: { tasks: 2, total: 2 },
      findings: { blocking: 0, suggestion: 0, question: 0, reviews: 0, unknown: 1 },
    });
    expect(facts[1]).toEqual({ label: "Tasks a person must act on", value: "2 of 2 (100%)" });
    expect(facts[2]).toEqual({
      label: "Findings per review",
      value: "no review counted yet; 1 review without counts",
    });
  });
});

describe("Measures", () => {
  test("the page shows the board's numbers in the facts panel", () => {
    const html = renderToStaticMarkup(
      createElement(Measures, {
        measures: {
          mergedFixRounds: { rounds: 3, tasks: 2 },
          needsPerson: { tasks: 1, total: 4 },
          findings: { blocking: 2, suggestion: 5, question: 2, reviews: 6, unknown: 1 },
        },
      }),
    );
    expect(html).toContain(
      "<dt>Fix rounds per merged task</dt><dd>1.5 (3 rounds in 2 merged tasks)</dd>",
    );
    expect(html).toContain("<dt>Tasks a person must act on</dt><dd>1 of 4 (25%)</dd>");
    expect(html).toContain(
      "<dt>Findings per review</dt><dd>1.5 (9 findings in 6 reviews: 2 blocking, 5 suggestion, 2 question); 1 review without counts</dd>",
    );
  });
});

describe("TaskDetails", () => {
  test("a task that names its changes renders them beside its files", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(
        board({
          tasks: [{ ...task("t01"), changes: ["apps/factory/src/plan/board.ts"] }],
        }),
      ),
      status: null,
      approval: null,
    });
    const shown = view.tasks.find((viewed) => viewed.id === "t01");
    if (!shown) throw new Error("t01 is not on the board");
    expect(shown.changes).toEqual(["apps/factory/src/plan/board.ts"]);
    const html = renderToStaticMarkup(createElement(TaskDetails, { task: shown }));
    // The changes come after the files they sit beside, and before the done conditions.
    const files = html.indexOf("<h4>Files</h4>");
    const change = html.indexOf("apps/factory/src/plan/board.ts");
    const done = html.indexOf("<h4>Done when</h4>");
    expect(files).toBeGreaterThanOrEqual(0);
    expect(change).toBeGreaterThan(files);
    expect(done).toBeGreaterThan(change);
    expect(html).toContain(
      '<h4>Changes</h4><ul><li class="mono">apps/factory/src/plan/board.ts</li>',
    );
  });

  test("a board whose tasks name no changes still renders, files and all", () => {
    // Every board planned before the planner named changes: the view reads them as empty and the
    // page shows no changes list, as it did before.
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(board()),
      status: null,
      approval: null,
    });
    expect(view.tasks.map((viewed) => viewed.changes)).toEqual([[], []]);
    for (const viewed of view.tasks) {
      const html = renderToStaticMarkup(createElement(TaskDetails, { task: viewed }));
      expect(html).toContain('<h4>Files</h4><ul><li class="mono">docs/</li></ul>');
      expect(html).not.toContain("Changes");
    }
  });
});

describe("a bump board", () => {
  /**
   * The week's board as the plan agent writes it (`bumpBoard()` in the factory's
   * `plan/implement.ts`): one task, the whole repository as its area, and the factory's own
   * hand-off as the approver. Its `source` says `bump`, which the page does not read: it shows
   * every board the same way.
   */
  function bumpBoard(overrides: Record<string, unknown> = {}) {
    return board({
      summary:
        "The factory's weekly dependency upgrade, filed as issue #43: one task, built without a planner run and approved as the hand-off's own.",
      questions: [],
      answers: [],
      out_of_scope: [],
      tasks: [
        {
          ...task("t01"),
          title: "Upgrade dependencies: week of 2026-12-07",
          files: ["**"],
          brief:
            "The factory's weekly dependency upgrade, filed as issue #43: follow `.agents/skills/bump-deps/SKILL.md`.",
          done: [
            "Every version `.agents/skills/bump-deps/SKILL.md` lists is at its newest allowed version, or the pull request says why it is left alone.",
            "Each re-pinned action is the commit its `# vX.Y.Z` comment names, and no other file under `.github/` changed.",
            "`vp run ready` passes on the final state.",
          ],
        },
      ],
      source: "bump",
      ...overrides,
    });
  }

  const HAND_OFF = "the factory's weekly upgrade hand-off";

  test("the board page renders the week's task and the hand-off's approval", () => {
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(bumpBoard()),
      status: JSON.stringify(status([entry("t01", { state: "building", attempt: 1 })])),
      approval: JSON.stringify({
        approved_sha: C,
        by: HAND_OFF,
        event_id: 9,
        at: "2026-12-07T02:00:00Z",
      }),
    });
    expect(view.warnings).toEqual([]);
    expect(view.tasks.map((shown) => [shown.id, shown.title, shown.files])).toEqual([
      ["t01", "Upgrade dependencies: week of 2026-12-07", ["**"]],
    ]);
    expect(view.tasks[0]?.done).toHaveLength(3);
    expect(view.tasks[0]?.status).toMatchObject({ state: "building", attempt: 1 });
    expect(view.approval).toEqual({
      approvedSha: C,
      by: HAND_OFF,
      at: "2026-12-07T02:00:00Z",
    });
    expect(boardState(view)).toBe("building");
    const shown = view.tasks[0];
    if (!shown) throw new Error("t01 is not on the board");
    const html = renderToStaticMarkup(createElement(TaskDetails, { task: shown }));
    expect(html).toContain("Upgrade dependencies: week of 2026-12-07");
    expect(html).toContain("<h4>Done when</h4>");
  });

  test("the week's board before the build starts reads as approved, not planned", () => {
    // A re-delivered cron joins the board; the approval is what starts its one task.
    const view = boardView(REPO, 43, {
      tip: C,
      board: JSON.stringify(bumpBoard()),
      status: null,
      approval: JSON.stringify({ approved_sha: C, by: HAND_OFF, event_id: 9, at: "x" }),
    });
    expect(boardState(view)).toBe("approved");
  });
});
