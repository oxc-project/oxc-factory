import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import type { Board, BoardFeedback, BoardTask } from "./board.ts";
import {
  MAX_CARRY_REASON_CHARS,
  carryOutputSchema,
  carryRecord,
  checkCarry,
  followOnReach,
  mergeCarry,
  type CarryOutput,
  type CarryPlan,
} from "./carry.ts";

const SHA = "a".repeat(40);
const NEXT = "b".repeat(40);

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
    expect(carryRecord(checked.carry, [FEEDBACK, { ...FEEDBACK, task: "t04" }])).toEqual({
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
});
