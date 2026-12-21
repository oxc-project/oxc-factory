import { describe, expect, it } from "vite-plus/test";
import { FIX_COMMAND } from "../fix-command.ts";
import {
  CONFIRM_STATES,
  DROP_STATES,
  EDIT_STATES,
  PLAN_COMMAND,
  PLAN_SUBCOMMANDS,
  amendCommentProblem,
  amendRefusalBody,
  amendRefusalReason,
  commandRefusal,
  dependentsOf,
  isPlanCommand,
  parsePlanCommand,
  planCommandSha256,
  planCommandText,
  stateRefusal,
  type AmendRefusal,
  type AmendRefusalKind,
  type AmendTask,
} from "./amend-command.ts";
import { MAX_TASKS } from "./board.ts";
import { TASK_STATES, type TaskState } from "./status.ts";

describe("parsePlanCommand", () => {
  it("reads each of the four commands", () => {
    expect(parsePlanCommand("/plan add Split the parser out")).toEqual({
      command: "add",
      text: "Split the parser out",
    });
    expect(parsePlanCommand("/plan edit t03 Keep the old flag")).toEqual({
      command: "edit",
      task: "t03",
      text: "Keep the old flag",
    });
    expect(parsePlanCommand("/plan drop t04")).toEqual({ command: "drop", task: "t04" });
    expect(parsePlanCommand("/plan confirm t05")).toEqual({ command: "confirm", task: "t05" });
  });

  it("trims leading whitespace, blank lines included, as the relay's match allows", () => {
    expect(parsePlanCommand("   /plan drop t04")).toEqual({ command: "drop", task: "t04" });
    expect(parsePlanCommand("\t/plan confirm t05")).toEqual({ command: "confirm", task: "t05" });
    expect(parsePlanCommand("\n\n  /plan add Split it")).toEqual({
      command: "add",
      text: "Split it",
    });
    expect(parsePlanCommand("\r\n/plan drop t04 \r\n")).toEqual({ command: "drop", task: "t04" });
  });

  it("reads the command's words case-insensitively, and lower-cases the task id", () => {
    expect(parsePlanCommand("/PLAN ADD Split it")).toEqual({ command: "add", text: "Split it" });
    expect(parsePlanCommand("/Plan Edit T03 Keep it")).toEqual({
      command: "edit",
      task: "t03",
      text: "Keep it",
    });
    expect(parsePlanCommand("/plan DROP T04")).toEqual({ command: "drop", task: "t04" });
  });

  it("carries an add's or edit's instruction on to the lines after the first", () => {
    expect(parsePlanCommand("/plan add Split the parser\nInto two modules.\n\n")).toEqual({
      command: "add",
      text: "Split the parser\nInto two modules.",
    });
    expect(parsePlanCommand("/plan edit t03  Keep it \r\nand test it")).toEqual({
      command: "edit",
      task: "t03",
      text: "Keep it\nand test it",
    });
  });

  it("lets a drop or confirm explain itself on the lines after the first", () => {
    expect(parsePlanCommand("/plan drop t04\nIt is done already.")).toEqual({
      command: "drop",
      task: "t04",
    });
  });

  it("needs text on the first line after add and edit", () => {
    expect(parsePlanCommand("/plan add")).toBeNull();
    expect(parsePlanCommand("/plan add   ")).toBeNull();
    expect(parsePlanCommand("/plan add\nSplit the parser out")).toBeNull();
    expect(parsePlanCommand("/plan edit t03")).toBeNull();
    expect(parsePlanCommand("/plan edit t03\nKeep it")).toBeNull();
  });

  it("needs exactly one task id after edit, drop and confirm, and none after add", () => {
    expect(parsePlanCommand("/plan edit Keep it")).toBeNull();
    expect(parsePlanCommand("/plan drop")).toBeNull();
    expect(parsePlanCommand("/plan confirm")).toBeNull();
    expect(parsePlanCommand("/plan drop t04 t05")).toBeNull();
    expect(parsePlanCommand("/plan drop t04 please")).toBeNull();
    expect(parsePlanCommand("/plan confirm t05.")).toBeNull();
    expect(parsePlanCommand("/plan drop t4")).toBeNull();
    expect(parsePlanCommand("/plan drop t004")).toBeNull();
    expect(parsePlanCommand("/plan drop q1")).toBeNull();
    expect(parsePlanCommand("/plan add t13 Split it")).toBeNull();
  });

  it("is null for anything that is not one of the four shapes on the first line", () => {
    expect(parsePlanCommand("")).toBeNull();
    expect(parsePlanCommand(undefined)).toBeNull();
    expect(parsePlanCommand(null)).toBeNull();
    expect(parsePlanCommand("/plan")).toBeNull();
    expect(parsePlanCommand("/plan run")).toBeNull();
    expect(parsePlanCommand("/plan remove t04")).toBeNull();
    expect(parsePlanCommand("/planadd Split it")).toBeNull();
    expect(parsePlanCommand("/plans add Split it")).toBeNull();
    expect(parsePlanCommand("/plan adds Split it")).toBeNull();
    expect(parsePlanCommand("/plan dropt04")).toBeNull();
    expect(parsePlanCommand("please /plan drop t04")).toBeNull();
    expect(parsePlanCommand("> /plan drop t04")).toBeNull();
    expect(parsePlanCommand("Done.\n/plan drop t04")).toBeNull();
    expect(parsePlanCommand("`/plan drop t04`")).toBeNull();
  });

  it("agrees with isPlanCommand()", () => {
    expect(isPlanCommand(" /plan drop t04")).toBe(true);
    expect(isPlanCommand("/plan add")).toBe(false);
    expect(isPlanCommand(undefined)).toBe(false);
  });
});

describe("planCommandText", () => {
  it("shows each command's shape, from PLAN_COMMAND", () => {
    expect(PLAN_SUBCOMMANDS.map(planCommandText)).toEqual([
      `${PLAN_COMMAND} add <text>`,
      `${PLAN_COMMAND} edit tNN <text>`,
      `${PLAN_COMMAND} drop tNN`,
      `${PLAN_COMMAND} confirm tNN`,
    ]);
    expect(PLAN_COMMAND).toBe("/plan");
  });

  it("is a shape the parser reads once its placeholders are filled", () => {
    for (const command of PLAN_SUBCOMMANDS) {
      const filled = planCommandText(command).replace("tNN", "t01").replace("<text>", "Do it");
      expect(parsePlanCommand(filled)?.command).toBe(command);
    }
  });
});

describe("planCommandSha256", () => {
  it("is SHA-256 as lowercase hex, on the standard test vectors", () => {
    expect(planCommandSha256("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(planCommandSha256("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    // Two blocks: the padding does not fit after 56 bytes.
    expect(planCommandSha256("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    expect(planCommandSha256("/plan drop t04")).not.toBe(planCommandSha256("/plan drop t05"));
  });

  it("is the digest Web Crypto gives over the body's UTF-8 bytes, at every length", async () => {
    const bodies = ["/plan add Ünïcode — text 🚀", "\r\n/plan drop t04\r\n"];
    for (let length = 50; length <= 130; length++) bodies.push("x".repeat(length));
    for (const body of bodies) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
      const hex = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      expect(planCommandSha256(body)).toBe(hex);
    }
  });
});

/** Every refusal, one of each kind, for the tests that read all the phrases. */
const REFUSALS: readonly AmendRefusal[] = [
  { kind: "no-board" },
  { kind: "stopped" },
  { kind: "on-hold" },
  { kind: "direction-moved" },
  { kind: "deleted" },
  { kind: "edited" },
  { kind: "not-on-board" },
  { kind: "running" },
  { kind: "in-review" },
  { kind: "merged" },
  { kind: "not-editable" },
  { kind: "not-confirmable" },
  { kind: "depended-on", tasks: ["t03", "t04"] },
  { kind: "last-task" },
  { kind: "full" },
  { kind: "id-taken" },
];

describe("amendRefusalBody", () => {
  it("covers every refusal kind with its own phrase", () => {
    const kinds = new Set<AmendRefusalKind>(REFUSALS.map((refusal) => refusal.kind));
    expect(kinds.size).toBe(REFUSALS.length);
    const bodies = REFUSALS.map(amendRefusalBody);
    expect(new Set(bodies).size).toBe(bodies.length);
    const reasons = REFUSALS.map(amendRefusalReason);
    expect(new Set(reasons).size).toBe(reasons.length);
    for (const body of bodies) {
      expect(body).toMatch(
        /^The factory did not change the board for this \/plan command: [^\n]+\.$/,
      );
      // No login, so no one is pinged.
      expect(body).not.toContain("@");
    }
  });

  it("says each case in fixed words", () => {
    const body = (refusal: AmendRefusal) => amendRefusalBody(refusal);
    expect(body({ kind: "no-board" })).toContain("no approved board");
    expect(body({ kind: "stopped" })).toContain("stopped");
    expect(body({ kind: "stopped" })).toContain("budget");
    expect(body({ kind: "on-hold" })).toContain("on hold");
    expect(body({ kind: "direction-moved" })).toContain("title or body changed");
    expect(body({ kind: "deleted" })).toContain("gone");
    expect(body({ kind: "edited" })).toContain("edited after the factory received it");
    expect(body({ kind: "not-on-board" })).toContain("no task with that id");
    expect(body({ kind: "running" })).toContain("comment again once its run ends");
    expect(body({ kind: "in-review" })).toContain(`use ${FIX_COMMAND} on its pull request`);
    expect(body({ kind: "merged" })).toContain("open a new issue");
    expect(body({ kind: "not-editable" })).toContain("drop it and add a new one");
    expect(body({ kind: "not-confirmable" })).toContain("does not wait for a confirm");
    expect(body({ kind: "full" })).toContain(`${MAX_TASKS} tasks`);
    expect(body({ kind: "id-taken" })).toContain("existing build branch or pull request");
  });

  it("names the tasks a drop is refused for, and only task ids", () => {
    expect(amendRefusalBody({ kind: "depended-on", tasks: ["t03", "t04"] })).toBe(
      "The factory did not change the board for this /plan command: `t03`, `t04` depend on the task; drop or edit them first.",
    );
    expect(amendRefusalBody({ kind: "depended-on", tasks: ["t03"] })).toContain(
      "`t03` depends on the task; drop or edit it first",
    );
    expect(amendRefusalReason({ kind: "depended-on", tasks: ["t03"] })).toBe(
      "other tasks depend on the task: `t03`",
    );
    // A text that is no task id never reaches the note.
    const odd = amendRefusalBody({ kind: "depended-on", tasks: ["@alice", "t05", "`x`"] });
    expect(odd).toContain("`t05`");
    expect(odd).not.toContain("alice");
    expect(odd).not.toContain("`x`");
  });

  it("never echoes the comment's words", () => {
    // A refusal takes no text from the comment, so nothing the writer wrote can reach the note.
    const words = "/plan add Ping @alice and close #1";
    for (const refusal of REFUSALS) {
      expect(amendRefusalBody(refusal)).not.toContain("alice");
      expect(amendRefusalBody(refusal)).not.toContain(words);
    }
  });
});

describe("amendCommentProblem", () => {
  const body = "/plan drop t04";
  const delivered = planCommandSha256(body);
  const person = { login: "alice", type: "User" };

  it("accepts the delivered comment, unchanged, by a person", () => {
    expect(amendCommentProblem({ body, user: person }, delivered)).toBeNull();
    // A comment whose delivery the queue dropped has no hash; it is read live.
    expect(amendCommentProblem({ body, user: person }, undefined)).toBeNull();
  });

  it("refuses a comment deleted, or edited after the delivery", () => {
    expect(amendCommentProblem(null, delivered)).toEqual({ kind: "deleted" });
    expect(amendCommentProblem({ body: "/plan drop t05", user: person }, delivered)).toEqual({
      kind: "edited",
    });
    expect(amendCommentProblem({ body: "never mind", user: person }, undefined)).toEqual({
      kind: "edited",
    });
    expect(amendCommentProblem({ body: null, user: person }, delivered)).toEqual({
      kind: "edited",
    });
  });

  it("has no phrase for a bot or a comment with no author: they get no reply", () => {
    expect(amendCommentProblem({ body, user: { login: "x[bot]", type: "Bot" } }, delivered)).toBe(
      "silent",
    );
    expect(amendCommentProblem({ body, user: { login: "x[bot]" } }, delivered)).toBe("silent");
    expect(amendCommentProblem({ body, user: null }, delivered)).toBe("silent");
    expect(amendCommentProblem({ body }, delivered)).toBe("silent");
  });
});

describe("stateRefusal", () => {
  it("lets edit act on a task not started or failed, and drop on a person's or draft task too", () => {
    expect(EDIT_STATES).toEqual(["waiting", "failed", "needs-confirm"]);
    expect(DROP_STATES).toEqual(["waiting", "failed", "needs-confirm", "person-builds", "drafted"]);
    for (const state of EDIT_STATES) expect(stateRefusal("edit", state)).toBeNull();
    for (const state of DROP_STATES) expect(stateRefusal("drop", state)).toBeNull();
  });

  it("says to wait for a run, use /fix on a pull request, or open a new issue", () => {
    for (const command of ["edit", "drop"] as const) {
      expect(stateRefusal(command, "building")).toEqual({ kind: "running" });
      expect(stateRefusal(command, "fixing")).toEqual({ kind: "running" });
      expect(stateRefusal(command, "in-review")).toEqual({ kind: "in-review" });
      expect(stateRefusal(command, "ready")).toEqual({ kind: "in-review" });
      expect(stateRefusal(command, "needs-person")).toEqual({ kind: "in-review" });
      expect(stateRefusal(command, "merged")).toEqual({ kind: "merged" });
    }
  });

  it("refuses an edit of a person's or a draft task: drop it and add a new one", () => {
    expect(stateRefusal("edit", "person-builds")).toEqual({ kind: "not-editable" });
    expect(stateRefusal("edit", "drafted")).toEqual({ kind: "not-editable" });
  });

  it("edits and drops a task waiting for its confirm, which has started nothing", () => {
    expect(stateRefusal("edit", "needs-confirm")).toBeNull();
    expect(stateRefusal("drop", "needs-confirm")).toBeNull();
  });

  it("confirms only the state an amend leaves a changed or added task in", () => {
    expect(CONFIRM_STATES).toEqual(["needs-confirm"]);
    expect(stateRefusal("confirm", "needs-confirm")).toBeNull();
    for (const state of TASK_STATES) {
      if (state === "needs-confirm") continue;
      expect(stateRefusal("confirm", state)).toEqual({ kind: "not-confirmable" });
    }
  });

  it("answers every state for every command", () => {
    for (const command of ["edit", "drop", "confirm"] as const) {
      for (const state of TASK_STATES) {
        const refused = stateRefusal(command, state);
        if (refused) expect(amendRefusalBody(refused)).not.toBe("");
      }
    }
  });
});

describe("commandRefusal", () => {
  const tasks: AmendTask[] = [
    { id: "t01", depends_on: [] },
    { id: "t02", depends_on: ["t01"] },
    { id: "t03", depends_on: ["t01", "t02"] },
    { id: "t04", depends_on: [] },
  ];
  const states = new Map<string, TaskState>([
    ["t01", "waiting"],
    ["t02", "waiting"],
    ["t03", "failed"],
    ["t04", "building"],
  ]);

  it("accepts a command that fits the board", () => {
    expect(commandRefusal({ command: "add", text: "x" }, tasks, states)).toBeNull();
    expect(commandRefusal({ command: "edit", task: "t01", text: "x" }, tasks, states)).toBeNull();
    expect(commandRefusal({ command: "drop", task: "t03" }, tasks, states)).toBeNull();
  });

  it("refuses an add on a board that holds MAX_TASKS tasks", () => {
    const full = Array.from({ length: MAX_TASKS }, (_, index) => ({
      id: `t${String(index + 1).padStart(2, "0")}`,
      depends_on: [],
    }));
    expect(commandRefusal({ command: "add", text: "x" }, full, new Map())).toEqual({
      kind: "full",
    });
    expect(commandRefusal({ command: "add", text: "x" }, full.slice(1), new Map())).toBeNull();
  });

  it("refuses a task the board or its status does not hold", () => {
    expect(commandRefusal({ command: "drop", task: "t09" }, tasks, states)).toEqual({
      kind: "not-on-board",
    });
    expect(commandRefusal({ command: "confirm", task: "t09" }, tasks, states)).toEqual({
      kind: "not-on-board",
    });
    const unknown = new Map(states);
    unknown.delete("t01");
    expect(commandRefusal({ command: "edit", task: "t01", text: "x" }, tasks, unknown)).toEqual({
      kind: "not-on-board",
    });
  });

  it("refuses by the task's state before its dependents", () => {
    expect(commandRefusal({ command: "edit", task: "t04", text: "x" }, tasks, states)).toEqual({
      kind: "running",
    });
    expect(commandRefusal({ command: "drop", task: "t04" }, tasks, states)).toEqual({
      kind: "running",
    });
    expect(commandRefusal({ command: "confirm", task: "t01" }, tasks, states)).toEqual({
      kind: "not-confirmable",
    });
  });

  it("refuses a drop other tasks depend on, naming them", () => {
    expect(commandRefusal({ command: "drop", task: "t01" }, tasks, states)).toEqual({
      kind: "depended-on",
      tasks: ["t02", "t03"],
    });
    expect(commandRefusal({ command: "drop", task: "t02" }, tasks, states)).toEqual({
      kind: "depended-on",
      tasks: ["t03"],
    });
    // An edit keeps the task, so its dependents do not refuse it.
    expect(commandRefusal({ command: "edit", task: "t02", text: "x" }, tasks, states)).toBeNull();
  });

  it("refuses a drop of the board's only task, since a board keeps one", () => {
    const only = [{ id: "t01", depends_on: [] }];
    const waiting = new Map([["t01", "waiting" as const]]);
    expect(commandRefusal({ command: "drop", task: "t01" }, only, waiting)).toEqual({
      kind: "last-task",
    });
  });
});

describe("dependentsOf", () => {
  it("lists the tasks that depend on one, in the board's order", () => {
    const tasks = [
      { id: "t01", depends_on: [] },
      { id: "t03", depends_on: ["t01"] },
      { id: "t02", depends_on: ["t01"] },
    ];
    expect(dependentsOf(tasks, "t01")).toEqual(["t03", "t02"]);
    expect(dependentsOf(tasks, "t02")).toEqual([]);
  });
});
