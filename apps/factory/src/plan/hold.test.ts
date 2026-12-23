import { describe, expect, it } from "vite-plus/test";
import {
  hasHoldLine,
  heldBy,
  heldTasks,
  holdRecords,
  isCommandComment,
  withHolds,
  type HoldComment,
} from "./hold.ts";
import type { BuildStatus, HoldStatus, TaskStatus } from "./status.ts";

const SHA = "c".repeat(40);

/** A board task, of which only the id and its dependencies decide a hold. */
function boardTask(id: string, dependsOn: string[] = []): { id: string; depends_on: string[] } {
  return { id, depends_on: dependsOn };
}

/** `id`'s `status.json` entry, as a fresh task has it. */
function task(id: string, patch: Partial<TaskStatus> = {}): TaskStatus {
  return {
    id,
    state: "waiting",
    attempt: 0,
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

function status(tasks: TaskStatus[]): BuildStatus {
  return {
    version: 1,
    board_sha: SHA,
    state: "building",
    stopped: null,
    sandbox_ms: 0,
    budget_ms: 1,
    handled_resume: 1,
    tasks,
  };
}

function holdComment(id: number, tasks: string[], author = "alice"): HoldComment {
  return { id, author, tasks };
}

describe("heldBy", () => {
  it("holds the tasks a comment's `Task tNN:` quote-replies name", () => {
    expect(heldBy("> Task t02: Add it\n\nSplit it in two.")).toEqual(["t02"]);
    expect(heldBy("> **Task t03:** Ship it\n\nWait for t02.")).toEqual(["t03"]);
    expect(heldBy("> Task t01: One\n\nA\n> Task t04: Four\n\nB")).toEqual(["t01", "t04"]);
  });

  it("holds the tasks of a line that is exactly `Hold: tNN tNN`", () => {
    expect(heldBy("Hold: t02")).toEqual(["t02"]);
    expect(heldBy("Hold: t02 t03 t01")).toEqual(["t01", "t02", "t03"]);
    expect(heldBy("Hold: t02\nt01 looks done to me")).toEqual(["t02"]);
  });

  it("holds nothing for a `tNN` in prose, a quoted Hold line, or a line with more on it", () => {
    expect(heldBy("t02 looks wrong to me")).toEqual([]);
    expect(heldBy("Please hold t02 until I look")).toEqual([]);
    expect(heldBy("> Hold: t02\n\nIt does.")).toEqual([]);
    expect(heldBy("Hold: t02 please")).toEqual([]);
    expect(heldBy("Hold t02")).toEqual([]);
    expect(heldBy("**Hold: t02**")).toEqual([]);
    expect(heldBy("Holding: t02")).toEqual([]);
    // A `tNN` of another shape: only two digits, as the board names its tasks.
    expect(heldBy("Hold: t2")).toEqual([]);
    expect(heldBy("Hold: t100")).toEqual([]);
  });

  it("holds nothing for a comment that quotes the whole status comment", () => {
    const body = [
      "> | Task | Title | Depends on |",
      "> | --- | --- | --- |",
      "> | t02 | Add it | t01 |",
    ].join("\n");
    expect(heldBy(body)).toEqual([]);
  });

  it("names each task once, sorted", () => {
    expect(heldBy("Hold: t03 t01\n\n> Task t01: One\n\nHold: t03")).toEqual(["t01", "t03"]);
  });

  it("holds nothing for a quote of one done item", () => {
    expect(heldBy("> Task t02 done 1: It parses\n\nThis one looks wrong.")).toEqual([]);
    expect(heldBy("> Task t02 done 1: It parses\n\nWrong.\n\n> Task t03: Three\n\nB")).toEqual([
      "t03",
    ]);
  });

  it("knows the difference between a Hold line and a quote-reply of a task", () => {
    expect(hasHoldLine("Hold: t02")).toBe(true);
    expect(hasHoldLine("> Task t02: Add it\n\nSplit it.")).toBe(false);
  });
});

describe("isCommandComment", () => {
  it("drops every command a person writes to the factory", () => {
    expect(isCommandComment("/plan edit t02 make it smaller")).toBe(true);
    expect(isCommandComment("  /fix rename it")).toBe(true);
    expect(isCommandComment("/merge")).toBe(true);
    expect(isCommandComment("/review")).toBe(true);
    expect(isCommandComment("/triage")).toBe(true);
    expect(isCommandComment("@oxc-captain is #42 done?")).toBe(true);
  });

  it("keeps a comment that only talks about a command, or holds a task", () => {
    expect(isCommandComment("Hold: t02")).toBe(false);
    expect(isCommandComment("Should we /plan this again?")).toBe(false);
    expect(isCommandComment("I asked @oxc-captain about it")).toBe(false);
    expect(isCommandComment("/planning is what I mean")).toBe(false);
  });
});

describe("heldTasks", () => {
  const tasks = [
    boardTask("t01"),
    boardTask("t02", ["t01"]),
    boardTask("t03", ["t02"]),
    boardTask("t04"),
  ];

  it("binds the tasks a hold names, and every task built on them", () => {
    expect(heldTasks(["t01"], tasks)).toEqual(["t01", "t02", "t03"]);
    expect(heldTasks(["t02"], tasks)).toEqual(["t02", "t03"]);
    expect(heldTasks(["t01", "t04"], tasks)).toEqual(["t01", "t02", "t03", "t04"]);
  });

  it("binds a task the board no longer has to nothing", () => {
    expect(heldTasks(["t09"], tasks)).toEqual([]);
    expect(heldTasks([], tasks)).toEqual([]);
  });
});

describe("holdRecords", () => {
  const tasks = [boardTask("t01"), boardTask("t02", ["t01"]), boardTask("t03")];

  it("records the comment that holds each task, and the tasks built on it", () => {
    const records = holdRecords({
      tasks,
      comments: [holdComment(11, ["t01"])],
      previous: [],
      live: new Set([11]),
    });
    expect([...records]).toEqual([
      ["t01", { comment: 11, author: "alice", outcome: null }],
      ["t02", { comment: 11, author: "alice", outcome: null }],
    ]);
  });

  it("holds the tasks that depend on a task that already merged (q4's answer (a))", () => {
    const merged = task("t01", { state: "merged", pr: 7, head: SHA });
    const records = holdRecords({
      tasks,
      comments: [holdComment(11, ["t01"])],
      previous: [merged, task("t02"), task("t03")],
      live: new Set([11]),
    });
    // The merged task is held too, and so is every task built on it.
    expect(records.get("t01")).toEqual({ comment: 11, author: "alice", outcome: null });
    expect(records.get("t02")).toEqual({ comment: 11, author: "alice", outcome: null });
    expect(records.has("t03")).toBe(false);
  });

  it("lets the newest comment naming a task hold it", () => {
    const records = holdRecords({
      tasks,
      comments: [holdComment(11, ["t02"], "alice"), holdComment(12, ["t01"], "bob")],
      previous: [],
      live: new Set([11, 12]),
    });
    expect(records.get("t01")).toEqual({ comment: 12, author: "bob", outcome: null });
    expect(records.get("t02")).toEqual({ comment: 12, author: "bob", outcome: null });
  });

  it("lifts the holds of a comment the issue no longer has, and says so", () => {
    const before = status([
      task("t01", { held: { comment: 11, author: "alice", outcome: null } }),
      task("t02", { held: { comment: 11, author: "alice", outcome: null } }),
      task("t03"),
    ]);
    const records = holdRecords({
      tasks,
      comments: [],
      previous: before.tasks,
      live: new Set<number>(),
    });
    expect(records.get("t01")).toEqual({ comment: 11, author: "alice", outcome: "deleted" });
    expect(records.get("t02")).toEqual({ comment: 11, author: "alice", outcome: "deleted" });
    expect(records.has("t03")).toBe(false);
  });

  it("keeps a hold whose comment is still there, and a lift it already recorded", () => {
    const before = status([
      task("t01", { held: { comment: 11, author: "alice", outcome: null } }),
      task("t02", { held: { comment: 12, author: "bob", outcome: "merge" } }),
    ]);
    const records = holdRecords({
      tasks,
      comments: [],
      previous: before.tasks,
      live: new Set([11, 12]),
    });
    expect(records.get("t01")).toEqual({ comment: 11, author: "alice", outcome: null });
    expect(records.get("t02")).toEqual({ comment: 12, author: "bob", outcome: "merge" });
  });

  it("keeps a recorded lift while the comment that held the task is still there", () => {
    const before = status([
      task("t01", { held: { comment: 11, author: "alice", outcome: "fix" } }),
    ]);
    const records = holdRecords({
      tasks,
      comments: [holdComment(11, ["t01"])],
      previous: before.tasks,
      live: new Set([11]),
    });
    expect(records.get("t01")).toEqual({ comment: 11, author: "alice", outcome: "fix" });
  });

  it("keeps a recorded lift against an older comment that names the task too", () => {
    const before = status([
      task("t02", { held: { comment: 12, author: "bob", outcome: "fix" } }),
      task("t03", { held: { comment: 12, author: "bob", outcome: "fix" } }),
    ]);
    const records = holdRecords({
      tasks: [boardTask("t01"), boardTask("t02"), boardTask("t03", ["t02"])],
      comments: [holdComment(11, ["t02"], "alice"), holdComment(12, ["t02"], "bob")],
      previous: before.tasks,
      live: new Set([11, 12]),
    });
    expect(records.get("t02")).toEqual({ comment: 12, author: "bob", outcome: "fix" });
    expect(records.get("t03")).toEqual({ comment: 12, author: "bob", outcome: "fix" });
  });

  it("lets a newer comment hold a task again after a lift", () => {
    const before = status([
      task("t01", { held: { comment: 11, author: "alice", outcome: "fix" } }),
    ]);
    const records = holdRecords({
      tasks,
      comments: [holdComment(11, ["t01"]), holdComment(12, ["t01"], "bob")],
      previous: before.tasks,
      live: new Set([11, 12]),
    });
    expect(records.get("t01")).toEqual({ comment: 12, author: "bob", outcome: null });
  });
});

describe("withHolds", () => {
  it("adds, keeps and drops the `held` record of each task, and says whether any changed", () => {
    const before = status([
      task("t01"),
      task("t02", { held: { comment: 9, author: "bob", outcome: "merge" } }),
    ]);
    const added = withHolds(
      before,
      new Map<string, HoldStatus>([
        ["t01", { comment: 11, author: "alice", outcome: null }],
        ["t02", { comment: 9, author: "bob", outcome: "merge" }],
      ]),
    );
    expect(added.changed).toBe(true);
    expect(added.status.tasks.map((one) => one.held)).toEqual([
      { comment: 11, author: "alice", outcome: null },
      { comment: 9, author: "bob", outcome: "merge" },
    ]);
    // The status it was given is left as it was.
    expect(before.tasks[0]!.held).toBeUndefined();
  });

  it("changes nothing when the records are the ones the status has", () => {
    const before = status([task("t01", { held: { comment: 11, author: "alice", outcome: null } })]);
    const same = withHolds(
      before,
      new Map<string, HoldStatus>([["t01", { comment: 11, author: "alice", outcome: null }]]),
    );
    expect(same.changed).toBe(false);
    expect(same.status).toBe(before);
  });

  it("drops the record of a task no hold names", () => {
    const before = status([task("t01", { held: { comment: 11, author: "alice", outcome: null } })]);
    const dropped = withHolds(before, new Map());
    expect(dropped.changed).toBe(true);
    expect(dropped.status.tasks[0]).toEqual(task("t01"));
    expect("held" in dropped.status.tasks[0]!).toBe(false);
  });
});
