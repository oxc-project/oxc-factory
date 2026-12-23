import { describe, expect, it } from "vite-plus/test";
import { askKind, commentIdOf, MAX_MINIMIZED, openAsks, supersededAsks } from "./asks.ts";
import { renderBugReady, renderNotices, renderPlanReady, runMarker } from "./report.ts";
import type { BuildStatus, TaskStatus } from "./status.ts";

const BOT = "oxc-captain[bot]";
const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("askKind", () => {
  it("knows the factory's asks by their run marker and first words, old and new", () => {
    expect(askKind(renderPlanReady("plan-1", "o/r", SHA, "https://s"))).toBe("plan-ready");
    expect(askKind(renderBugReady("bug-1", "o/r", SHA, "https://s"))).toBe("plan-ready");
    expect(
      askKind(renderNotices(runMarker("a-advance"), "o/r", [{ kind: "done" }], "https://s")),
    ).toBe("notices");
    expect(
      askKind(`${runMarker("a-advance")}\nThe plan's build needs attention (see the plan):`),
    ).toBe("notices");
  });

  it("is none for other comments, a person's quote included", () => {
    expect(askKind(`${runMarker("a")}\nThe planner's plan failed the factory's checks`)).toBeNull();
    expect(askKind("> Plan ready: abc")).toBeNull();
    expect(askKind("Plan ready: abc")).toBeNull();
  });
});

describe("supersededAsks", () => {
  const comment = (id: number, body: string, login = BOT) => ({
    id,
    node_id: `n${id}`,
    body,
    user: { login } as never,
  });
  const ready = (run: string) => `${runMarker(run)}\nPlan ready: x`;
  const notices = (run: string) => `${runMarker(run)}\nNeeds a writer (x):`;

  it("takes the App's asks of the kinds asked for, but the one to keep", () => {
    const comments = [
      comment(1, ready("a")),
      comment(2, notices("b")),
      comment(3, ready("c"), "someone"),
      comment(4, "hello"),
      comment(5, ready("d")),
    ];
    expect(supersededAsks(comments, BOT, ["plan-ready"], 5)).toEqual(["n1"]);
    expect(supersededAsks(comments, BOT, ["plan-ready"], null)).toEqual(["n1", "n5"]);
    expect(supersededAsks(comments, BOT, ["notices"], null)).toEqual(["n2"]);
  });

  it("takes at most the newest MAX_MINIMIZED", () => {
    const many = Array.from({ length: MAX_MINIMIZED + 5 }, (_, i) => comment(i, ready(`r${i}`)));
    const ids = supersededAsks(many, BOT, ["plan-ready"], null);
    expect(ids).toHaveLength(MAX_MINIMIZED);
    expect(ids.at(-1)).toBe(`n${MAX_MINIMIZED + 4}`);
  });
});

describe("commentIdOf", () => {
  it("reads the id an issue comment's URL ends with", () => {
    expect(commentIdOf("https://github.com/o/r/issues/1#issuecomment-42")).toBe(42);
    expect(commentIdOf("https://github.com/o/r/issues/1")).toBeNull();
  });
});

describe("openAsks", () => {
  const task = (id: string, overrides: Partial<TaskStatus>): TaskStatus =>
    ({ id, state: "waiting", pr: null, reason: null, ...overrides }) as TaskStatus;
  const status = (tasks: TaskStatus[], overrides: Partial<BuildStatus> = {}): BuildStatus =>
    ({ state: "building", stopped: null, tasks, ...overrides }) as BuildStatus;

  it("lists every ask still open, not only the new ones", () => {
    expect(
      openAsks(
        status([
          task("t01", { state: "merged", pr: 1 }),
          task("t02", { state: "ready", pr: 7 }),
          task("t03", { state: "needs-person", reason: "two fix rounds" }),
          task("t04", { state: "person-builds" }),
          task("t05", { state: "drafted" }),
          task("t06", { state: "failed", reason: "no retries" }),
          task("t07", { state: "in-review", pr: 8 }),
        ]),
      ),
    ).toEqual([
      { kind: "person-builds", tasks: ["t04"] },
      { kind: "ready", task: "t02", pr: 7 },
      { kind: "needs-person", task: "t03", reason: "two fix rounds" },
      { kind: "drafted", task: "t05" },
      { kind: "failed", task: "t06", reason: "no retries" },
    ]);
  });

  it("lists the waiting tasks a merge marked stale, once for each pull request", () => {
    expect(
      openAsks(
        status([
          task("t01", { stale: { pr: 12, paths: ["docs/t01.md"] } }),
          task("t02", { stale: { pr: 12, paths: null } }),
          task("t03", { stale: { pr: null, paths: ["docs/t03.md"] } }),
          // Only a waiting task carries a mark: one that left waiting asks nothing.
          task("t04", { state: "building", attempt: 1, stale: { pr: 12, paths: ["docs/t04.md"] } }),
        ]),
      ),
    ).toEqual([
      { kind: "stale", tasks: ["t01", "t02"], pr: 12 },
      { kind: "stale", tasks: ["t03"], pr: null },
    ]);
  });

  it("asks once for the tasks a writer's comment holds, and stops once the hold lifts", () => {
    expect(
      openAsks(
        status([
          task("t01", { held: { comment: 900, author: "bob", outcome: null } }),
          task("t02", {
            state: "in-review",
            pr: 7,
            held: { comment: 900, author: "bob", outcome: null },
          }),
          // A lift a writer's `/fix` or the comment's deletion recorded asks nothing.
          task("t03", { held: { comment: 901, author: "bob", outcome: "deleted" } }),
          task("t04", { state: "ready", pr: 8 }),
        ]),
      ),
    ).toEqual([
      { kind: "held", tasks: ["t01", "t02"] },
      { kind: "ready", task: "t04", pr: 8 },
    ]);
    // A board with no hold asks nothing about one.
    expect(openAsks(status([task("t01", { state: "merged" })]))).toEqual([]);
  });

  it("says when the board stopped, and asks nothing of a done one", () => {
    expect(openAsks(status([], { state: "stopped", stopped: "budget" }))).toEqual([
      { kind: "stopped", reason: "budget" },
    ]);
    expect(openAsks(status([task("t01", { state: "merged" })], { state: "done" }))).toEqual([]);
  });
});
