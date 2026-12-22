import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import { recommendedAnswers } from "./answers.ts";
import {
  checkBoard,
  planFields,
  type AmendEntry,
  type ApprovalRecord,
  type Board,
  type BoardAnswer,
  type BoardComment,
  type BoardFeedback,
  type BoardQuestion,
  type BoardTask,
  type CarryRecord,
  type PlanPick,
  type ReadComment,
  type SettledEntry,
} from "./board.ts";
import {
  MAX_CARRY_REASON_CHARS,
  amendBoardErrors,
  amendCarry,
  appliedCommentRecords,
  carryBoardErrors,
  carryOutputSchema,
  carryRecord,
  carrySettled,
  checkCarry,
  droppedAnswerErrors,
  followOnReach,
  mergeAmend,
  mergeCarry,
  type CarryOutput,
  type CarryPlan,
  type CommentRead,
} from "./carry.ts";
import { checkPlan } from "./fit.ts";

const SHA = "a".repeat(40);
const NEXT = "b".repeat(40);
const ASKED = "2026-12-04T00:00:00Z";
const LATER = "2026-12-05T00:00:00Z";
const APPROVAL: ApprovalRecord = {
  approved_sha: SHA,
  by: "maintainer",
  event_id: 3,
  at: "2026-12-04T03:00:00Z",
};

function task(id: string, files: string[], extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id,
    title: `Task ${id}`,
    depends_on: [],
    files,
    brief: `Do ${id}.`,
    done: ["it works"],
    size: "S",
    build: "factory",
    merge: "person",
    ...extra,
  };
}

function board(tasks: BoardTask[], extra: Partial<Board> = {}): Board {
  return {
    version: 1,
    repo: "o/r",
    issue: 243,
    direction: {
      title: "Carry the feedback",
      sha256: "c".repeat(64),
      updated_at: "2026-12-04T00:00:00Z",
    },
    base_sha: SHA,
    plan_run: "plan-1-old",
    planned_at: "2026-12-04T00:00:00Z",
    summary: "The old summary.",
    questions: [],
    out_of_scope: ["Not this"],
    tasks,
    answers: [],
    replan: true,
    answers_read_through: 7,
    ...extra,
  };
}

const FEEDBACK: BoardFeedback = {
  task: "t01",
  text: "Its brief is wrong.",
  by: "writer",
  at: "2026-12-05T00:00:00Z",
  comment: 12,
  revision: SHA,
};

/**
 * The previous board: the feedback names t01, t02 and t04 are one hop from it, and t03 is two hops
 * away, behind t02.
 */
const TASKS = [
  task("t01", ["apps/factory/src/plan/board.ts"]),
  task("t02", ["apps/website/"], { depends_on: ["t01"] }),
  task("t03", ["docs/agents/"], { depends_on: ["t02"] }),
  task("t04", ["apps/factory/src/build/"], { depends_on: ["t01"] }),
];
const PREVIOUS = board(TASKS);

type Change = CarryOutput["tasks"][number];

/** A changed task as the output returns it: the previous task's fields, and how it may change. */
function change(id: string, by: "feedback" | "follow-on", extra: Partial<Change> = {}): Change {
  const before = TASKS.find((item) => item.id === id) ?? task(id, [`${id}/`]);
  const { build: _build, merge: _merge, ...fields } = before;
  return { ...fields, by, ...extra };
}

/** A new task as the output returns it, with its reason. */
function added(id: string, reason: string): CarryOutput["adds"][number] {
  const { build: _build, merge: _merge, ...fields } = task(id, [`${id}/`]);
  return { ...fields, reason };
}

function output(extra: Partial<CarryOutput>): CarryOutput {
  return { tasks: [], adds: [], drops: [], ...extra };
}

/** The errors `checkCarry()` gives for `input`, or an empty list. */
function errors(
  input: unknown,
  previous: Board = PREVIOUS,
  feedback: BoardFeedback[] = [FEEDBACK],
): string[] {
  const checked = checkCarry(input, previous, feedback);
  return checked.ok ? [] : checked.errors;
}

describe("carryOutputSchema", () => {
  it("caps every reason at 200 characters in its description", () => {
    const described = (description: string | undefined) =>
      description?.includes(`${MAX_CARRY_REASON_CHARS} characters`) ?? false;
    expect(MAX_CARRY_REASON_CHARS).toBe(200);
    expect(described(carryOutputSchema.shape.tasks.element.shape.reason.description)).toBe(true);
    expect(described(carryOutputSchema.shape.adds.element.shape.reason.description)).toBe(true);
    expect(described(carryOutputSchema.shape.drops.element.shape.reason.description)).toBe(true);
    expect(described(carryOutputSchema.shape.broader.unwrap().shape.reason.description)).toBe(true);
  });

  it("parses a reason longer than the cap, which the check refuses instead", () => {
    const long = "x".repeat(MAX_CARRY_REASON_CHARS + 1);
    const parsed = carryOutputSchema.safeParse(
      output({ tasks: [change("t01", "feedback", { reason: long })] }),
    );
    expect(parsed.success).toBe(true);
  });

  it("parses an output that declares a broader change alone", () => {
    const parsed = carryOutputSchema.safeParse(
      output({ broader: { reason: "It needs a new task" } }),
    );
    expect(parsed.success).toBe(true);
  });
});

describe("followOnReach", () => {
  it("reaches the tasks one hop from a named one, by dependency either way", () => {
    expect([...followOnReach(PREVIOUS, ["t01"])].sort()).toEqual(["t02", "t04"]);
    // A named task that another depends on is in reach too.
    expect([...followOnReach(PREVIOUS, ["t04"])].sort()).toEqual(["t01"]);
  });

  it("never reaches two hops: t03 depends on t02, not on the named t01", () => {
    expect(followOnReach(PREVIOUS, ["t01"]).has("t03")).toBe(false);
  });

  it("reaches a task whose area may overlap a named task's area", () => {
    const shared = board([
      task("t01", ["apps/factory/src/plan/board.ts"]),
      task("t02", ["apps/factory/src/plan/"]),
      task("t03", ["apps/factory/src/plan2/"]),
    ]);
    expect([...followOnReach(shared, ["t01"])]).toEqual(["t02"]);
  });

  it("reaches a task whose changes may overlap a named task's area", () => {
    const shared = board([
      task("t01", ["apps/factory/src/plan/"]),
      task("t02", ["apps/website/"], { changes: ["apps/factory/src/plan/carry.ts"] }),
    ]);
    expect([...followOnReach(shared, ["t01"])]).toEqual(["t02"]);
  });

  it("leaves the named tasks themselves out, and names it does not know", () => {
    expect(followOnReach(PREVIOUS, ["t01"]).has("t01")).toBe(false);
    expect(followOnReach(PREVIOUS, ["t99"]).size).toBe(0);
  });
});

describe("checkCarry", () => {
  it("accepts a named task changed, and a follow-on with its reason", () => {
    const checked = checkCarry(
      output({
        summary: "A new summary.",
        tasks: [
          change("t01", "feedback", { title: "Task t01, fixed" }),
          change("t02", "follow-on", { reason: "It depends on t01's brief" }),
        ],
      }),
      PREVIOUS,
      [FEEDBACK],
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.carry.summary).toBe("A new summary.");
    expect(checked.carry.changes.map((item) => [item.task.id, item.by, item.reason])).toEqual([
      ["t01", "feedback", null],
      ["t02", "follow-on", "It depends on t01's brief"],
    ]);
    // The output's own fields stay out of the task the board holds.
    expect(checked.carry.changes[0]!.task).not.toHaveProperty("by");
    expect(checked.carry.changes[0]!.task).not.toHaveProperty("reason");
    expect(checked.carry.changes[0]!.task.title).toBe("Task t01, fixed");
  });

  it("accepts a task the feedback names being dropped, and a new task with its reason", () => {
    const checked = checkCarry(
      output({
        drops: [{ id: "t01", reason: "The feedback says it is done elsewhere" }],
        adds: [added("t05", "The feedback asks for it")],
      }),
      PREVIOUS,
      [FEEDBACK],
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.carry.drops).toEqual([
      { id: "t01", reason: "The feedback says it is done elsewhere" },
    ]);
    expect(checked.carry.adds).toEqual([
      { task: expect.objectContaining({ id: "t05" }), reason: "The feedback asks for it" },
    ]);
  });

  it("lets a quoted done item change, and nothing else in its task", () => {
    const done = ["it works", "it is tested"];
    const previous = board([
      task("t01", ["apps/factory/src/plan/board.ts"], { done }),
      ...TASKS.slice(1),
    ]);
    const item: BoardFeedback = { ...FEEDBACK, item: 2 };
    const changed = change("t01", "feedback", { done: ["it works", "it is tested twice"] });
    expect(checkCarry(output({ tasks: [changed] }), previous, [item]).ok).toBe(true);
    // Another item, a title or any other field is beyond what the quote asked for.
    for (const beyond of [
      change("t01", "feedback", { done: ["it works twice", "it is tested"] }),
      change("t01", "feedback", { title: "Task t01, fixed" }),
      change("t01", "feedback", { brief: "Do t01 differently." }),
    ]) {
      expect(errors(output({ tasks: [beyond] }), previous, [item])).toEqual([
        expect.stringContaining(
          "t01: the feedback on it names only done item 2, so this re-plan may change only that item",
        ),
      ]);
    }
    // A quote of the task's own line, beside the item's, still lets the whole task change.
    expect(
      errors(
        output({ tasks: [change("t01", "feedback", { title: "Task t01, fixed" })] }),
        previous,
        [FEEDBACK, item],
      ),
    ).toEqual([]);
    // A done item is changed in its task, never dropped.
    expect(
      errors(output({ drops: [{ id: "t01", reason: "The feedback says it goes" }] }), previous, [
        item,
      ]),
    ).toEqual([
      expect.stringContaining("t01: is dropped, but the feedback on it names only a done item"),
    ]);
  });

  it("refuses a task no feedback names and no one-hop follow-on reaches, whatever reason it gives", () => {
    const refused = errors(
      output({ tasks: [change("t03", "follow-on", { reason: "The areas touch, I think" })] }),
    );
    expect(refused).toEqual([
      expect.stringContaining(
        "t03: is not named by any task feedback on the previous board and is not one hop from a task the feedback names as a whole, so a re-plan driven by feedback cannot change it; that is a broader change, which needs plan: run on the issue, whatever reason the output gives",
      ),
    ]);
  });

  it("does not reach a done-item quote's neighbours as follow-ons", () => {
    // A quote of one done item asks for that item alone. It names no task as a whole, so the tasks
    // one hop from its task are not in reach.
    const previous = board([
      task("t01", ["apps/factory/src/plan/board.ts"], { done: ["it works", "it is tested"] }),
      ...TASKS.slice(1),
    ]);
    const item: BoardFeedback = { ...FEEDBACK, item: 2 };
    const followOn = output({
      tasks: [change("t02", "follow-on", { reason: "It depends on t01's brief" })],
    });
    expect(errors(followOn, previous, [item])).toEqual([
      expect.stringContaining(
        "t02: is not named by any task feedback on the previous board and is not one hop from a task the feedback names as a whole",
      ),
    ]);
    // The task the item belongs to still changes, as its own quote asks.
    const changed = change("t01", "feedback", { done: ["it works", "it is tested twice"] });
    expect(checkCarry(output({ tasks: [changed] }), previous, [item]).ok).toBe(true);
  });

  it("refuses a widened area as the way to reach a task further away", () => {
    // t02 is in reach; widening its area to t03's does not bring t03 into reach, which is worked
    // out from the previous board alone.
    const refused = errors(
      output({
        tasks: [
          change("t02", "follow-on", { files: ["docs/"], reason: "It now owns the docs" }),
          change("t03", "follow-on", { reason: "t02's new area touches it" }),
        ],
      }),
    );
    expect(refused).toEqual([expect.stringContaining("t03: is not named by any task feedback")]);
  });

  it("refuses a follow-on marked as feedback, and a follow-on without its reason", () => {
    expect(errors(output({ tasks: [change("t02", "feedback")] }))).toEqual([
      expect.stringContaining("t02: is one hop from a task the feedback names, but is not marked"),
    ]);
    expect(errors(output({ tasks: [change("t02", "follow-on")] }))).toEqual([
      expect.stringContaining("t02: is a follow-on without its reason"),
    ]);
  });

  it("refuses dropping a task no feedback names, even one in reach", () => {
    expect(
      errors(
        output({ drops: [{ id: "t02", reason: "It follows from t01's change, so it goes" }] }),
      ),
    ).toEqual([
      expect.stringContaining(
        "t02: is dropped, but no task feedback on the previous board names it; only a task the feedback names may be dropped, so this is a broader change, which needs plan: run on the issue",
      ),
    ]);
  });

  it("refuses a reason over the cap as an error the fix round can fix, not a parse failure", () => {
    const long = "x".repeat(MAX_CARRY_REASON_CHARS + 1);
    expect(errors(output({ tasks: [change("t02", "follow-on", { reason: long })] }))).toEqual([
      expect.stringContaining(
        "t02's reason is 201 characters, over the 200-character cap; say it in one sentence",
      ),
    ]);
    expect(
      errors(
        output({
          tasks: [change("t02", "follow-on", { reason: "x".repeat(MAX_CARRY_REASON_CHARS) })],
        }),
      ),
    ).toEqual([]);
    // The same cap on an add's reason, a drop's, and the broader change's.
    expect(errors(output({ adds: [added("t05", long)] }))).toEqual([
      expect.stringContaining("t05's add reason is 201 characters"),
    ]);
    expect(errors(output({ drops: [{ id: "t01", reason: long }] }))).toEqual([
      expect.stringContaining("t01's drop reason is 201 characters"),
    ]);
    expect(errors(output({ broader: { reason: long } }))).toEqual([
      expect.stringContaining("the broader change's reason is 201 characters"),
    ]);
  });

  it("refuses an add without its reason, or with an id a task already has", () => {
    expect(errors(output({ adds: [added("t05", "")] }))).toEqual([
      expect.stringContaining("t05's reason is empty"),
    ]);
    expect(errors(output({ adds: [added("t02", "It is needed again")] }))).toEqual([
      expect.stringContaining(
        "t02: is already a task on the previous board; an added task needs an id no task has",
      ),
    ]);
  });

  it("refuses changing a task that is not on the previous board, or changing and dropping one", () => {
    expect(errors(output({ tasks: [change("t09", "feedback")] }))).toEqual([
      expect.stringContaining(
        "t09: is not a task on the previous board, so this re-plan cannot change it; a new task goes in adds",
      ),
    ]);
    expect(
      errors(
        output({
          tasks: [change("t01", "feedback")],
          drops: [{ id: "t01", reason: "It goes" }],
        }),
      ),
    ).toEqual([
      expect.stringContaining("t01: is both changed and dropped; keep it changed, or drop it"),
    ]);
  });

  it("accepts a broader change declared alone, and refuses one beside changes", () => {
    const alone = checkCarry(
      output({ broader: { reason: "The feedback needs a task no feedback names changed" } }),
      PREVIOUS,
      [FEEDBACK],
    );
    expect(alone).toEqual({
      ok: true,
      carry: {
        summary: null,
        changes: [],
        adds: [],
        drops: [],
        broader: { reason: "The feedback needs a task no feedback names changed" },
      },
    });
    expect(
      errors(output({ broader: { reason: "It needs more" }, tasks: [change("t01", "feedback")] })),
    ).toEqual([
      expect.stringContaining(
        "the output declares a broader change and also changes tasks; return the broader change alone",
      ),
    ]);
  });

  it("refuses an output that changes nothing at all", () => {
    expect(errors(output({}))).toEqual([
      expect.stringContaining("the output changes nothing: change the tasks the feedback names"),
    ]);
  });

  it("keeps the previous summary when the output leaves it out or empty", () => {
    for (const summary of [undefined, ""]) {
      const checked = checkCarry(
        output({ summary, tasks: [change("t01", "feedback")] }),
        PREVIOUS,
        [FEEDBACK],
      );
      expect(checked.ok && checked.carry.summary).toBe(null);
    }
  });
});

describe("carryRecord", () => {
  it("lists the named tasks it touched, the follow-ons with their reasons, the adds and drops", () => {
    const checked = checkCarry(
      output({
        tasks: [
          change("t01", "feedback"),
          change("t02", "follow-on", { reason: "It depends on t01" }),
        ],
        adds: [added("t05", "The feedback asks for it")],
        drops: [{ id: "t04", reason: "The feedback says it is gone" }],
      }),
      PREVIOUS,
      [FEEDBACK, { ...FEEDBACK, task: "t04", comment: 13 }],
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    expect(carryRecord(checked.carry, ["t01", "t04"])).toEqual({
      named: ["t01", "t04"],
      follow_ons: [{ id: "t02", reason: "It depends on t01" }],
      adds: [{ id: "t05", reason: "The feedback asks for it" }],
      drops: [{ id: "t04", reason: "The feedback says it is gone" }],
    });
  });

  it("is empty but for its lists when nothing changed", () => {
    const plan: CarryPlan = {
      summary: null,
      changes: [],
      adds: [],
      drops: [],
      broader: null,
    };
    expect(carryRecord(plan, [])).toEqual({ named: [], follow_ons: [], adds: [], drops: [] });
  });
});

describe("mergeCarry", () => {
  it("keeps the tasks the feedback does not touch, and applies the changes and adds", () => {
    const checked = checkCarry(
      output({
        tasks: [change("t01", "feedback", { title: "Task t01, fixed" })],
        adds: [added("t05", "The feedback asks for it")],
      }),
      PREVIOUS,
      [FEEDBACK],
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const merged = mergeCarry({
      previous: PREVIOUS,
      feedback: [FEEDBACK],
      carry: checked.carry,
      policy: NO_POLICY,
      run: {
        plan_run: "plan-2-new",
        planned_at: "2026-12-06T00:00:00Z",
        base_sha: NEXT,
        direction: PREVIOUS.direction,
      },
    });
    expect(merged.tasks.map((item) => item.id)).toEqual(["t01", "t02", "t03", "t04", "t05"]);
    expect(merged.tasks[0]!.title).toBe("Task t01, fixed");
    // The untouched tasks are the previous board's, byte for byte.
    expect(JSON.stringify(merged.tasks.slice(1, 4))).toBe(JSON.stringify(TASKS.slice(1, 4)));
    expect(merged.tasks[4]).toMatchObject({ id: "t05", build: "factory", merge: "person" });
    expect(merged.carry).toEqual({
      named: ["t01"],
      follow_ons: [],
      adds: [{ id: "t05", reason: "The feedback asks for it" }],
      drops: [],
    });
  });

  it("keeps the previous board's settled questions", () => {
    const settled: SettledEntry[] = [
      {
        id: "q1",
        text: "Which pages?",
        options: { a: "All of them" },
        recommended: "a",
        answer: {
          question: "q1",
          asked_at: "2026-12-04T00:00:00Z",
          kind: "option",
          option: "a",
          text: null,
          by: "writer",
          at: "2026-12-05T00:00:00Z",
          comment: 11,
        },
      },
    ];
    const previous = board(TASKS, { settled });
    const checked = checkCarry(
      output({ tasks: [change("t01", "feedback", { title: "Task t01, fixed" })] }),
      previous,
      [FEEDBACK],
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const merged = mergeCarry({
      previous,
      feedback: [FEEDBACK],
      carry: checked.carry,
      policy: NO_POLICY,
      run: {
        plan_run: "plan-2-new",
        planned_at: "2026-12-06T00:00:00Z",
        base_sha: NEXT,
        direction: previous.direction,
      },
    });
    expect(merged.settled).toEqual(settled);
  });
});

describe("mergeCarry and the picks", () => {
  /** A pick as the previous board holds it: the plan run stamped its `asked_at`. */
  function pick(id: string, task: string, extra: Partial<PlanPick> = {}): PlanPick {
    return {
      id,
      task,
      value: `The value ${id}`,
      follows: `The ask ${id}`,
      reason: `The reason ${id}`,
      asked_at: ASKED,
      ...extra,
    };
  }

  /** `previous` with `carried` checked against it and merged as its feedback's carry. */
  function merged(
    previous: Board,
    carried: CarryOutput,
    feedback: BoardFeedback[] = [FEEDBACK],
  ): Board {
    const checked = checkCarry(carried, previous, feedback);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    return mergeCarry({
      previous,
      feedback,
      carry: checked.carry,
      policy: NO_POLICY,
      run: {
        plan_run: "plan-2-new",
        planned_at: LATER,
        base_sha: NEXT,
        direction: previous.direction,
      },
    });
  }

  it("keeps the previous board's picks as they were, asked_at and answers included", () => {
    const answered = pick("p2", "t03", {
      answer: { text: "Yes, all of them", by: "writer", at: LATER, comment: 12 },
    });
    const previous = board(TASKS, { picks: [pick("p1", "t02"), answered] });
    const after = merged(
      previous,
      output({ tasks: [change("t01", "feedback", { title: "Task t01, fixed" })] }),
    );
    expect(after.picks).toEqual([pick("p1", "t02"), answered]);
    // The asked time and the answer are the previous board's, not a re-decision.
    expect(after.picks?.[0]?.asked_at).toBe(ASKED);
    expect(after.picks?.[1]?.answer).toEqual(answered.answer);
    expect(after.picks?.[1]?.asked_at).toBe(ASKED);
    expect(
      checkBoard(JSON.stringify(after), { repo: after.repo, issue: after.issue }, NO_POLICY),
    ).toMatchObject({ ok: true });
  });

  it("keeps no picks on a board that had none", () => {
    const after = merged(PREVIOUS, output({ tasks: [change("t01", "feedback")] }));
    expect(after.picks).toBeUndefined();
  });

  it("drops the picks of a dropped task, answered or not", () => {
    const gone = pick("p1", "t04", {
      answer: { text: "Skip it", by: "writer", at: LATER, comment: 13 },
    });
    const previous = board(TASKS, { picks: [gone, pick("p2", "t02")] });
    const after = merged(
      previous,
      output({ drops: [{ id: "t04", reason: "The feedback says it is gone" }] }),
      [FEEDBACK, { ...FEEDBACK, task: "t04", comment: 13 }],
    );
    expect(after.tasks.map((item) => item.id)).not.toContain("t04");
    expect(after.picks).toEqual([pick("p2", "t02")]);
    expect(
      checkBoard(JSON.stringify(after), { repo: after.repo, issue: after.issue }, NO_POLICY),
    ).toMatchObject({ ok: true });
  });

  it("drops them the same way when an amend drops the task", () => {
    const previous = board(TASKS, { picks: [pick("p1", "t03"), pick("p2", "t01")] });
    const after = mergeAmend({
      previous,
      policy: NO_POLICY,
      amend: {
        comment: 21,
        by: "alice",
        run: "amend-42-21",
        task: "t03",
        carry: {
          summary: null,
          changes: [],
          adds: [],
          drops: [{ id: "t03", reason: "It goes" }],
          broader: null,
        },
        readThrough: 21,
      },
    });
    expect(after.tasks.map((item) => item.id)).not.toContain("t03");
    expect(after.picks).toEqual([pick("p2", "t01")]);
    expect(
      checkBoard(JSON.stringify(after), { repo: after.repo, issue: after.issue }, NO_POLICY),
    ).toMatchObject({ ok: true });
  });
});

describe("amendCarry", () => {
  function entry(comment: number, record: CarryRecord): AmendEntry {
    return { comment, by: "alice", run: `amend-${comment}`, record };
  }

  it("lists every id the amends since the approval named, with the first reason given", () => {
    expect(
      amendCarry([
        entry(10, {
          named: ["t01"],
          follow_ons: [{ id: "t02", reason: "It follows t01" }],
          adds: [],
          drops: [],
        }),
        entry(11, {
          named: ["t03"],
          follow_ons: [{ id: "t02", reason: "A later reason" }],
          adds: [{ id: "t05", reason: "It is new" }],
          drops: [{ id: "t04", reason: "It goes" }],
        }),
      ]),
    ).toEqual({
      named: ["t01", "t03"],
      follow_ons: [{ id: "t02", reason: "It follows t01" }],
      adds: [{ id: "t05", reason: "It is new" }],
      drops: [{ id: "t04", reason: "It goes" }],
    });
  });

  it("lists a task an amend both changed and dropped once, in named and in drops", () => {
    const record: CarryRecord = {
      named: ["t01"],
      follow_ons: [],
      adds: [],
      drops: [{ id: "t01", reason: "It goes after all" }],
    };
    expect(amendCarry([entry(10, record), entry(11, record)])).toEqual(record);
  });

  it("is empty for a board no amend has touched", () => {
    expect(amendCarry([])).toEqual({ named: [], follow_ons: [], adds: [], drops: [] });
  });
});

describe("amendBoardErrors", () => {
  const text = (value: Board) => JSON.stringify(value, null, 2);

  /** The approved board: the feedback names t01, and t03 is two hops from it. */
  const approved = board(TASKS);
  const approvedText = text(approved);

  function record(named: string[], extra: Partial<CarryRecord> = {}): CarryRecord {
    return { named, follow_ons: [], adds: [], drops: [], ...extra };
  }

  function amend(comment: number, named: string[], extra: Partial<CarryRecord> = {}): AmendEntry {
    return { comment, by: "alice", run: `amend-${comment}`, record: record(named, extra) };
  }

  /** The approved board with `tasks`, `amend` and `plans_read_through` on top. */
  function tip(tasks: BoardTask[], amend: AmendEntry[] = [], extra: Partial<Board> = {}): string {
    return text(board(tasks, { amend, plans_read_through: amend.at(-1)?.comment, ...extra }));
  }

  it("accepts the approved board itself, and the board with its summary changed", () => {
    expect(amendBoardErrors(approvedText, approvedText)).toEqual([]);
    expect(amendBoardErrors(approvedText, tip(TASKS, [], { summary: "A newer summary." }))).toEqual(
      [],
    );
  });

  it("accepts a task the amend record names, and refuses one it does not", () => {
    const changed = [{ ...TASKS[0]!, title: "Task t01, fixed" }, ...TASKS.slice(1)];
    expect(amendBoardErrors(approvedText, tip(changed, [amend(10, ["t01"])]))).toEqual([]);
    expect(amendBoardErrors(approvedText, tip(changed))).toEqual([
      expect.stringContaining("t01: changes, but no task feedback"),
    ]);
  });

  it("accepts a follow-on the record lists, and refuses a change two hops out", () => {
    const followOn = [TASKS[0]!, { ...TASKS[1]!, title: "Task t02, fixed" }, ...TASKS.slice(2)];
    const listed = [
      amend(10, ["t01"], { follow_ons: [{ id: "t02", reason: "It depends on t01" }] }),
    ];
    expect(amendBoardErrors(approvedText, tip(followOn, listed))).toEqual([]);
    expect(amendBoardErrors(approvedText, tip(followOn, [amend(10, ["t01"])]))).toEqual([
      expect.stringContaining("t02: changes"),
    ]);
    const twoHops = [TASKS[0]!, TASKS[1]!, { ...TASKS[2]!, title: "Task t03, fixed" }, TASKS[3]!];
    expect(amendBoardErrors(approvedText, tip(twoHops, listed))).toEqual([
      expect.stringContaining("t03: changes"),
    ]);
  });

  it("accepts a second amend on top of a first, keeping both amends' tasks", () => {
    const twice = [
      { ...TASKS[0]!, title: "Task t01, fixed" },
      { ...TASKS[1]!, title: "Task t02, fixed" },
      ...TASKS.slice(2),
    ];
    expect(amendBoardErrors(approvedText, tip(twice, [amend(10, ["t01"]), amend(11, ["t02"])]))) //
      .toEqual([]);
    // The first amend alone does not cover t02: the record is what allows a task to differ.
    expect(amendBoardErrors(approvedText, tip(twice, [amend(11, ["t02"])]))).toEqual([
      expect.stringContaining("t01: changes"),
    ]);
  });

  it("accepts an added task the record lists, and refuses one it does not", () => {
    const addedTask = [...TASKS, task("t05", ["apps/website/src/plan/"])];
    expect(
      amendBoardErrors(
        approvedText,
        tip(addedTask, [amend(10, [], { adds: [{ id: "t05", reason: "It is new" }] })]),
      ),
    ).toEqual([]);
    expect(amendBoardErrors(approvedText, tip(addedTask))).toEqual([
      expect.stringContaining("t05: is added, but the carry record lists no add for it"),
    ]);
  });

  it("accepts a dropped task the record lists, and refuses one it does not", () => {
    const dropped = TASKS.slice(1);
    expect(
      amendBoardErrors(
        approvedText,
        tip(dropped, [amend(10, [], { drops: [{ id: "t01", reason: "It goes" }] })]),
      ),
    ).toEqual([]);
    expect(amendBoardErrors(approvedText, tip(dropped))).toEqual([
      expect.stringContaining("t01: is dropped, but no task feedback"),
    ]);
  });

  it("refuses a changed question, a changed answer and a changed direction pin", () => {
    const question = {
      id: "q1",
      text: "Which pages?",
      options: { a: "All of them" },
      recommended: "a" as const,
      kind: "detail" as const,
    };
    const answered = board(TASKS, {
      questions: [question],
      answers: [
        {
          question: "q1",
          asked_at: "2026-12-04T00:00:00Z",
          kind: "recommended",
          option: "a",
          text: null,
          by: null,
          at: null,
          comment: null,
        },
      ],
    });
    const reworded = board(TASKS, {
      questions: [{ ...question, text: "Which pages, exactly?" }],
      answers: answered.answers,
    });
    expect(amendBoardErrors(text(answered), text(reworded))).toEqual([
      expect.stringContaining("q1: is reworded"),
    ]);
    const unanswered = board(TASKS, { questions: [question], answers: [] });
    expect(amendBoardErrors(text(answered), text(unanswered))).toEqual([
      expect.stringContaining("the answers changed"),
    ]);
    const repinned = board(TASKS, {
      direction: { ...approved.direction, sha256: "d".repeat(64) },
    });
    expect(amendBoardErrors(approvedText, text(repinned))).toEqual([
      expect.stringContaining("the direction pin changed"),
    ]);
  });

  it("refuses a text that is not a board", () => {
    expect(amendBoardErrors(approvedText, "not json")).toEqual([
      expect.stringContaining("board.json is not a board"),
    ]);
  });
});

describe("mergeAmend", () => {
  /** `PREVIOUS` with `output` checked against it and merged as an amend by `comment`. */
  function amend(output: CarryOutput, task: string | null, comment = 21): Board {
    const checked = checkCarry(output, PREVIOUS, task === null ? [] : [FEEDBACK]);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    return mergeAmend({
      previous: PREVIOUS,
      policy: NO_POLICY,
      amend: {
        comment,
        by: "alice",
        run: `amend-42-${comment}`,
        task,
        carry: checked.carry,
        readThrough: comment,
      },
    });
  }

  it("keeps the previous board's pin, mark and answers, and appends its own entry", () => {
    const after = amend(
      output({ tasks: [change("t01", "feedback", { title: "Task t01, fixed" })] }),
      "t01",
    );
    expect(after).toMatchObject({
      direction: PREVIOUS.direction,
      base_sha: PREVIOUS.base_sha,
      plan_run: PREVIOUS.plan_run,
      planned_at: PREVIOUS.planned_at,
      answers_read_through: PREVIOUS.answers_read_through,
      plans_read_through: 21,
      replan: false,
    });
    expect(after.amend).toEqual([
      {
        comment: 21,
        by: "alice",
        run: "amend-42-21",
        record: { named: ["t01"], follow_ons: [], adds: [], drops: [] },
      },
    ]);
    expect(after.tasks[0]!.title).toBe("Task t01, fixed");
    // The untouched tasks are the previous board's, byte for byte.
    expect(JSON.stringify(after.tasks.slice(1))).toBe(JSON.stringify(TASKS.slice(1)));
  });

  it("keeps the board's source and the last re-plan's what-changed list", () => {
    const changes = {
      previous_sha: "d".repeat(40),
      summary: false,
      tasks: [],
      added: [],
      dropped: [],
      questions: [],
      follow_ons: [],
    };
    const previous: Board = { ...PREVIOUS, source: "bug", what_changed: changes };
    const after = mergeAmend({
      previous,
      policy: NO_POLICY,
      amend: {
        comment: 21,
        by: "alice",
        run: "amend-42-21",
        task: "t03",
        carry: {
          summary: null,
          changes: [],
          adds: [],
          drops: [{ id: "t03", reason: "dropped" }],
          broader: null,
        },
        readThrough: 21,
      },
    });
    expect(after.source).toBe("bug");
    expect(after.what_changed).toEqual(changes);
    expect(after.tasks.map((task) => task.id)).not.toContain("t03");
  });

  it("appends to the amends the board already lists", () => {
    const first = amend(output({ tasks: [change("t01", "feedback")] }), "t01", 21);
    const checked = checkCarry(output({ tasks: [change("t02", "feedback")] }), first, [
      { ...FEEDBACK, task: "t02", comment: 22 },
    ]);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const second = mergeAmend({
      previous: first,
      policy: NO_POLICY,
      amend: {
        comment: 22,
        by: "bob",
        run: "amend-42-22",
        task: "t02",
        carry: checked.carry,
        readThrough: 22,
      },
    });
    expect(second.amend?.map((entry) => [entry.comment, entry.by])).toEqual([
      [21, "alice"],
      [22, "bob"],
    ]);
    expect(second.plans_read_through).toBe(22);
  });

  it("keeps the previous board's carry record, which is the last re-plan's", () => {
    const carry: CarryRecord = { named: ["t02"], follow_ons: [], adds: [], drops: [] };
    const previous = board(TASKS, { carry });
    const checked = checkCarry(output({ tasks: [change("t01", "feedback")] }), previous, [
      FEEDBACK,
    ]);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const after = mergeAmend({
      previous,
      policy: NO_POLICY,
      amend: {
        comment: 21,
        by: "alice",
        run: "amend-42-21",
        task: "t01",
        carry: checked.carry,
        readThrough: 21,
      },
    });
    expect(after.carry).toEqual(carry);
  });

  it("changes no other task for an add, which names none", () => {
    const after = amend(output({ adds: [added("t05", "It is new")] }), null, 30);
    expect(after.tasks.map((item) => item.id)).toEqual(["t01", "t02", "t03", "t04", "t05"]);
    expect(JSON.stringify(after.tasks.slice(0, 4))).toBe(JSON.stringify(TASKS));
    expect(after.amend?.[0]?.record).toEqual({
      named: [],
      follow_ons: [],
      adds: [{ id: "t05", reason: "It is new" }],
      drops: [],
    });
    // An add reaches no other task: its area comes from the planner, so no task is one hop away.
    expect(
      errors(
        output({ tasks: [change("t01", "feedback")], adds: [added("t05", "It is new")] }),
        PREVIOUS,
        [],
      ),
    ).toEqual([expect.stringContaining("t01: is not named by any task feedback")]);
  });

  it("publishes a board the approval accepts as an amend of the approved one", () => {
    const approved = JSON.stringify(PREVIOUS, null, 2);
    const first = amend(
      output({ tasks: [change("t01", "feedback", { title: "Task t01, fixed" })] }),
      "t01",
      21,
    );
    expect(amendBoardErrors(approved, JSON.stringify(first, null, 2))).toEqual([]);
    const checked = checkCarry(output({ adds: [added("t05", "It is new")] }), first, []);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const second = mergeAmend({
      previous: first,
      policy: NO_POLICY,
      amend: {
        comment: 22,
        by: "alice",
        run: "amend-42-22",
        task: null,
        carry: checked.carry,
        readThrough: 22,
      },
    });
    // The second amend does not make the first amend's task look changed.
    expect(amendBoardErrors(approved, JSON.stringify(second, null, 2))).toEqual([]);
  });
});

/** A question as a plan asks it. */
function question(id: string, extra: Partial<BoardQuestion> = {}): BoardQuestion {
  return {
    id,
    text: `Which way for ${id}?`,
    options: { a: "this", b: "that" },
    recommended: "a",
    ...extra,
  };
}

/** A writer's answer to `question`, as an answer run records it. */
function answered(asked: BoardQuestion, extra: Partial<BoardAnswer> = {}): BoardAnswer {
  return {
    question: asked.id,
    asked_at: ASKED,
    kind: "option",
    option: asked.recommended,
    text: null,
    by: "writer",
    at: "2026-12-04T01:00:00Z",
    comment: null,
    ...extra,
  };
}

/** The settled entry `asked` becomes, with `answer`: a question whole, naming no tasks. */
function entry(asked: BoardQuestion, answer: BoardAnswer): SettledEntry {
  return {
    id: asked.id,
    text: asked.text,
    options: asked.options,
    recommended: asked.recommended,
    ...(asked.kind === undefined ? {} : { kind: asked.kind }),
    answer,
  };
}

/** A comment by someone who can push, as the reword gate reads it. */
function said(body: string, createdAt = LATER) {
  return { body, createdAt };
}

describe("carrySettled", () => {
  it("moves an answered open question onto the settled list, naming no tasks", () => {
    const Q1 = question("q1", { kind: "detail", tasks: ["t01"] });
    const Q2 = question("q2");
    const previous = {
      questions: [Q1, Q2],
      answers: [answered(Q1), ...recommendedAnswers([Q2], ASKED)],
    };
    const carried = carrySettled({ previous, questions: [], comments: [] });
    // A settled question names no tasks: task ids do not survive a re-plan's renumbering, so its
    // answer is every task's (`answersForTask()`).
    expect(carried.settled).toEqual([entry(Q1, answered(Q1))]);
    expect(carried.settled[0]).not.toHaveProperty("tasks");
    expect(carried.questions).toEqual([]);
    // One carried from before is written the same way, with no tasks either.
    const raw = { ...entry(question("q3"), answered(question("q3"))), tasks: ["t02"] };
    const before = carrySettled({
      previous: { questions: [], answers: [], settled: [raw] },
      questions: [],
      comments: [],
    });
    expect(before.settled[0]).not.toHaveProperty("tasks");
    // The recommendation nobody chose has no answer to carry, so it goes with its plan.
    expect(carried.settled.map((settled) => settled.id)).toEqual(["q1"]);
  });

  it("keeps a question asked again in the same words settled, out of the questions", () => {
    const Q1 = question("q1");
    const settled = [entry(Q1, answered(Q1))];
    const carried = carrySettled({
      previous: { questions: [], answers: [], settled },
      questions: [question("q1")],
      comments: [],
    });
    expect(carried).toEqual({ questions: [], settled });
    // An answered question still open, re-asked in the same words, moves onto the settled list too:
    // `questions` holds only the questions still open, so the cap counts none of the answered ones.
    const open = { questions: [Q1], answers: [answered(Q1)] };
    expect(carrySettled({ previous: open, questions: [question("q1")], comments: [] })).toEqual({
      questions: [],
      settled: [entry(Q1, answered(Q1))],
    });
    // A comment that names it without a reword asks for no reopen: the answer stays with it.
    expect(
      carrySettled({
        previous: open,
        questions: [question("q1")],
        comments: [said("q1 is the one that matters here")],
      }),
    ).toEqual({ questions: [], settled: [entry(Q1, answered(Q1))] });
  });

  it("turns approved recommendations into accepted answers when given the approval record", () => {
    const Q1 = question("q1");
    const previous = { questions: [Q1], answers: recommendedAnswers([Q1], ASKED) };
    expect(carrySettled({ previous, questions: [], comments: [] }).settled).toEqual([]);
    const carried = carrySettled({ previous, questions: [], comments: [], approval: APPROVAL });
    expect(carried.settled).toEqual([
      entry(Q1, {
        question: "q1",
        asked_at: ASKED,
        kind: "accepted",
        option: "a",
        text: null,
        by: "maintainer",
        at: APPROVAL.at,
        comment: null,
      }),
    ]);
  });

  it("carries a settled entry from before as it is, and drops one a writer reopened", () => {
    const Q1 = question("q1");
    const settled = [entry(Q1, answered(Q1))];
    const reworded = [question("q1", { text: "Which way, now?" })];
    const previous = { questions: [], answers: [], settled };
    // Without a comment naming it, the answer stands: the reword is refused
    // (`droppedAnswerErrors()`), and the question is not asked again.
    expect(carrySettled({ previous, questions: reworded, comments: [] })).toEqual({
      questions: [],
      settled,
    });
    // A writer's comment after the answer reopens it: the entry goes and the question is asked.
    expect(
      carrySettled({ previous, questions: reworded, comments: [said("About q1: ask again.")] }),
    ).toEqual({ questions: reworded, settled: [] });
  });
});

describe("droppedAnswerErrors", () => {
  const Q1 = question("q1");
  const previous = { questions: [Q1], answers: [answered(Q1)] };
  const reworded = [{ ...Q1, text: "Which way, now?" }];

  it("refuses an answer the re-plan drops by asking its question in other words", () => {
    expect(droppedAnswerErrors({ previous, questions: reworded, comments: [] })).toEqual([
      "q1: is answered, but the re-plan asks it in other words, so its answer would go; keep the question as it was, or ask the new question as q2 — unless a comment by someone who can push, after the answer, names q1",
    ]);
  });

  it("keeps an answer whose words are the same, and lets a recommendation go", () => {
    expect(droppedAnswerErrors({ previous, questions: [question("q1")], comments: [] })).toEqual(
      [],
    );
    expect(droppedAnswerErrors({ previous, questions: [], comments: [] })).toEqual([]);
    const unanswered = { questions: [Q1], answers: recommendedAnswers([Q1], ASKED) };
    expect(
      droppedAnswerErrors({ previous: unanswered, questions: reworded, comments: [] }),
    ).toEqual([]);
    // The approval made the recommendation the approver's answer, so it may not go either.
    expect(
      droppedAnswerErrors({
        previous: unanswered,
        questions: reworded,
        comments: [],
        approval: APPROVAL,
      }),
    ).toHaveLength(1);
  });

  it("refuses a settled question's reword without a writer's comment after its answer", () => {
    const settled = [entry(Q1, answered(Q1))];
    const before = { questions: [], answers: [], settled };
    expect(
      droppedAnswerErrors({ previous: before, questions: reworded, comments: [] }),
    ).toHaveLength(1);
    expect(
      droppedAnswerErrors({ previous: before, questions: reworded, comments: [said("q1 again")] }),
    ).toEqual([]);
  });

  it("matches qN as a whole word, and only a comment written strictly after the answer", () => {
    const names = (body: string, createdAt = LATER) =>
      droppedAnswerErrors({ previous, questions: reworded, comments: [said(body, createdAt)] });
    expect(names("About q1: ask again.")).toEqual([]);
    expect(names("> Question q1: Which way for q1?\n\nthis")).toEqual([]);
    // q10 is another question: `q1` is no whole word in it.
    expect(names("q10 is another question")).toHaveLength(1);
    expect(names("the q1x box")).toHaveLength(1);
    // The answer's own comment lands at the answer's time, so it does not count for itself.
    expect(names("> Question q1: Which way for q1?\n\nthis", "2026-12-04T01:00:00Z")).toHaveLength(
      1,
    );
    expect(names("About q1: ask again.", "2026-12-04T00:59:59Z")).toHaveLength(1);
  });

  it("does not reopen an answer for a comment that quotes the whole status comment", () => {
    // A writer's quote reply of the whole status comment quotes every `Question qN:` line too, so
    // counting it would reopen every answer at once: the loss #261 exists to stop.
    const whole = said(
      "> Board: [`board.json`](https://example.test/board.json)\n> Question q1: Which way for q1?\n> Question q2: Which way for q2?\n\nplease look at this again",
    );
    expect(droppedAnswerErrors({ previous, questions: reworded, comments: [whole] })).toHaveLength(
      1,
    );
    // A settled entry is kept the same way, so `carrySettled()` does not reopen it either.
    const settled = [entry(Q1, answered(Q1))];
    const before = { questions: [], answers: [], settled };
    expect(carrySettled({ previous: before, questions: reworded, comments: [whole] })).toEqual({
      questions: [],
      settled,
    });
    expect(
      droppedAnswerErrors({ previous: before, questions: reworded, comments: [whole] }),
    ).toHaveLength(1);
    // A plain comment after the answer still reopens it.
    expect(
      droppedAnswerErrors({ previous, questions: reworded, comments: [said("ask q1 again")] }),
    ).toEqual([]);
  });

  it("names the smallest id the previous board and the plan leave free", () => {
    const Q3 = question("q3");
    const before = {
      questions: [Q1, question("q2")],
      answers: [answered(Q1), ...recommendedAnswers([question("q2")], ASKED)],
      settled: [entry(Q3, answered(Q3))],
    };
    const plan = [{ ...Q1, text: "Which way, now?" }, question("q4")];
    expect(droppedAnswerErrors({ previous: before, questions: plan, comments: [] })[0]).toContain(
      "ask the new question as q5",
    );
  });

  it("refuses a settled list the carry would grow past the cap, never cutting it", () => {
    const many = Array.from({ length: 17 }, (_, index) => question(`q${index + 1}`));
    const before = { questions: many, answers: many.map((asked) => answered(asked)) };
    expect(droppedAnswerErrors({ previous: before, questions: [], comments: [] })).toEqual([
      "17 questions would be settled, and a board holds 16 at most; this direction has settled as many as it may, so a person must plan it again",
    ]);
  });
});

describe("#237: the answers a tasks board must not lose", () => {
  it("holds five answered questions in settled while the plan asks a sixth", () => {
    const five = ["q1", "q2", "q3", "q4", "q5"].map((id) => question(id));
    const previous = { questions: five, answers: five.map((asked) => answered(asked)) };
    const sixth = question("q6");
    const carried = carrySettled({ previous, questions: [sixth], comments: [] });
    // The five open questions' cap counts only the one still open.
    expect(carried.questions).toEqual([sixth]);
    expect(carried.settled.map((settled) => settled.id)).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    expect(droppedAnswerErrors({ previous, questions: [sixth], comments: [] })).toEqual([]);
  });
});

describe("carryBoardErrors and the questions", () => {
  const questions = [question("q1", { kind: "design" })];
  const previous = board(TASKS, { questions, answers: recommendedAnswers(questions, ASKED) });
  const record: CarryRecord = { named: ["t01"], follow_ons: [], adds: [], drops: [] };
  const plan = (asked: BoardQuestion[]) => ({
    summary: previous.summary,
    questions: asked,
    out_of_scope: previous.out_of_scope,
    tasks: TASKS,
  });

  it("refuses a dropped question and a reworded one, with the messages it always had", () => {
    expect(carryBoardErrors({ previous, feedback: [FEEDBACK], record, plan: plan([]) })).toEqual([
      "q1: is a question on the previous board, but the re-plan drops it; a re-plan driven by feedback keeps the questions and answers it had, so an answered question is never lost",
    ]);
    expect(
      carryBoardErrors({
        previous,
        feedback: [FEEDBACK],
        record,
        plan: plan([question("q1", { kind: "design", text: "Which way, now?" })]),
      }),
    ).toEqual([
      "q1: is reworded, but a re-plan driven by feedback keeps the previous board's questions and answers as they are",
    ]);
    expect(
      carryBoardErrors({ previous, feedback: [FEEDBACK], record, plan: plan(questions) }),
    ).toEqual([]);
  });
});

describe("mergeCarry and the settled list", () => {
  it("carries the previous board's settled list unchanged", () => {
    const settled = [entry(question("q2"), answered(question("q2")))];
    const previous = board(TASKS, { settled });
    const checked = checkCarry(
      output({ tasks: [change("t01", "feedback", { title: "Task t01, fixed" })] }),
      previous,
      [FEEDBACK],
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const merged = mergeCarry({
      previous,
      feedback: [FEEDBACK],
      carry: checked.carry,
      policy: NO_POLICY,
      run: {
        plan_run: "plan-2-new",
        planned_at: LATER,
        base_sha: NEXT,
        direction: previous.direction,
      },
    });
    expect(merged.settled).toEqual(settled);
    expect(merged.settled).toBe(previous.settled);
  });
});

describe("appliedCommentRecords", () => {
  const read: ReadComment = { id: 12, by: "writer", sha256: "e".repeat(64) };
  const record: CarryRecord = { named: ["t01", "t02"], follow_ons: [], adds: [], drops: [] };

  it("records applied for each feedback comment, with the tasks the carry record names", () => {
    expect(appliedCommentRecords([FEEDBACK], [read], record)).toEqual([
      {
        id: 12,
        by: "writer",
        sha256: "e".repeat(64),
        outcome: { kind: "applied", tasks: ["t01", "t02"], direction: false },
      },
    ]);
  });

  it("records a comment once, and nothing for one whose body hash it does not hold", () => {
    const twice = [FEEDBACK, { ...FEEDBACK, task: "t02" }];
    expect(appliedCommentRecords(twice, [read], record)).toHaveLength(1);
    // A board from before the list existed holds no hash for the comment: it records none.
    expect(appliedCommentRecords([FEEDBACK], [], record)).toEqual([]);
  });
});

describe("the comment record a carry publishes", () => {
  const READ: ReadComment = { id: FEEDBACK.comment, by: FEEDBACK.by, sha256: "e".repeat(64) };
  const KEPT: BoardComment = {
    id: 9,
    by: "alice",
    sha256: "f".repeat(64),
    outcome: { kind: "declined", reason: "The plan keeps it" },
  };

  /** The previous board, its comment record holding comment 9 and the feedback's own comment. */
  function previous(extra: Partial<Board> = {}): Board {
    return board(TASKS, {
      comments: [KEPT, { ...READ, outcome: { kind: "not read", reason: "No time" } }],
      comments_read_through: FEEDBACK.comment,
      ...extra,
    });
  }

  /** The board the feedback's re-plan merges into `before`, with what the run read of the comments. */
  function merged(before: Board, comments?: CommentRead): Board {
    const checked = checkCarry(
      output({ tasks: [change("t01", "feedback", { title: "Task t01, fixed" })] }),
      before,
      [FEEDBACK],
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    return mergeCarry({
      previous: before,
      feedback: [FEEDBACK],
      carry: checked.carry,
      policy: NO_POLICY,
      run: {
        plan_run: "plan-2-new",
        planned_at: LATER,
        base_sha: NEXT,
        direction: before.direction,
      },
      ...(comments === undefined ? {} : { comments }),
    });
  }

  it("records applied for the feedback comment, with the tasks the carry record names", () => {
    const after = merged(previous(), { read_through: 20, comments: [READ] });
    expect(after.carry).toEqual({ named: ["t01"], follow_ons: [], adds: [], drops: [] });
    expect(after.comments).toEqual([
      KEPT,
      {
        id: FEEDBACK.comment,
        by: FEEDBACK.by,
        sha256: "e".repeat(64),
        outcome: { kind: "applied", tasks: ["t01"], direction: false },
      },
    ]);
    expect(after.comments_read_through).toBe(20);
  });

  it("moves the mark past the feedback's own comment, which sits above the old one", () => {
    // No read point: the run read the feedback's comment, so the mark moves to it.
    const older = board(TASKS, {
      comments: [{ ...KEPT, id: 3 }],
      comments_read_through: 3,
    });
    const after = merged(older);
    expect(after.comments_read_through).toBe(FEEDBACK.comment);
    // The board holds no hash for the feedback's comment, so it records none of it; the mark
    // still moves past it.
    expect(after.comments?.map((entry) => entry.id)).toEqual([3]);
    // The board is one checkBoard() keeps: no record sits above the mark.
    expect(
      checkBoard(JSON.stringify(after), { repo: after.repo, issue: after.issue }, NO_POLICY),
    ).toMatchObject({ ok: true });
  });

  it("keeps the mark below a plain comment the carry read and gave no outcome", () => {
    // A plain comment (13) the run read above the old mark, before nothing else: the carry gives
    // the feedback's comment its outcome, and the mark stops just below the plain comment.
    const before = board(TASKS, { comments_read_through: 10 });
    const plain: ReadComment = { id: 13, by: "alice", sha256: "a".repeat(64) };
    const after = merged(before, { read_through: 20, comments: [READ, plain] });
    expect(after.comments?.map((entry) => entry.id)).toEqual([FEEDBACK.comment]);
    expect(after.comments_read_through).toBe(12);
    expect(
      checkBoard(JSON.stringify(after), { repo: after.repo, issue: after.issue }, NO_POLICY),
    ).toMatchObject({ ok: true });
  });

  it("keeps the previous board's records, and its settled list", () => {
    const settled = [entry(question("q2"), answered(question("q2")))];
    const before = previous({ settled });
    const after = merged(before, { read_through: 20, comments: [READ] });
    expect(after.comments?.[0]).toEqual(KEPT);
    expect(after.settled).toEqual(settled);
  });

  it("gives the next run the outcome its check wants for the feedback comment", () => {
    const before = board(TASKS);
    const after = merged(before, { read_through: 20, comments: [READ] });
    // The next run reads comment 12 again: the board the carry published says what it did with it.
    expect(
      checkPlan(
        planFields(after),
        NO_POLICY,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          previous: after,
          comments: [READ],
        },
      ),
    ).toMatchObject({ ok: true });
    // Without the record the carry published, the same run is refused.
    expect(
      checkPlan(
        planFields(after),
        NO_POLICY,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          previous: before,
          comments: [READ],
        },
      ).ok,
    ).toBe(false);
  });
});

describe("mergeAmend and the comment record", () => {
  it("keeps the previous board's comments and mark: an amend moves neither", () => {
    const comments: BoardComment[] = [1, 2, 3].map((id) => ({
      id: 10 + id,
      by: "alice",
      sha256: "d".repeat(64),
      outcome: { kind: "declined", reason: "The plan keeps it" },
    }));
    const previous = board(TASKS, { comments, comments_read_through: 13 });
    const checked = checkCarry(
      output({ tasks: [change("t01", "feedback", { title: "Task t01, fixed" })] }),
      previous,
      [FEEDBACK],
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const after = mergeAmend({
      previous,
      policy: NO_POLICY,
      amend: {
        comment: 21,
        by: "alice",
        run: "amend-42-21",
        task: "t01",
        carry: checked.carry,
        readThrough: 21,
      },
    });
    expect(after.comments).toEqual(comments);
    expect(after.comments_read_through).toBe(13);
    expect(after.plans_read_through).toBe(21);
  });
});
