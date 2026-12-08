import { describe, expect, it } from "vite-plus/test";
import { plannedTaskOf, scheduleVerdict } from "./planned.ts";

type Checked = Parameters<typeof plannedTaskOf>[0];

function board(tasks: { id: string; files: string[]; build: "factory" | "person" }[]): Checked {
  return { ok: true, board: { tasks } } as unknown as Checked;
}

describe("plannedTaskOf", () => {
  const planned = { issue: 43, task: "t01" };

  it("gives the task's files from the approved board", () => {
    const checked = board([{ id: "t01", files: ["docs/"], build: "factory" }]);
    expect(plannedTaskOf(checked, planned)).toEqual({ ok: true, files: ["docs/"] });
  });

  it("refuses a board that fails the checks, a missing task and a person's task", () => {
    expect(plannedTaskOf({ ok: false, errors: ["x"] }, planned)).toEqual({
      ok: false,
      reason: "the approved plan board of issue #43 fails the factory's checks now",
    });
    expect(
      plannedTaskOf(board([{ id: "t02", files: ["docs/"], build: "factory" }]), planned),
    ).toEqual({ ok: false, reason: "the approved plan board of issue #43 has no task t01" });
    expect(
      plannedTaskOf(board([{ id: "t01", files: ["docs/"], build: "person" }]), planned),
    ).toEqual({ ok: false, reason: "t01 is a person's to build, not the factory's" });
  });
});

describe("scheduleVerdict", () => {
  it("is pending until a review of the head records a verdict", () => {
    expect(scheduleVerdict(null)).toBe("pending");
  });

  it("maps the verdict the factory acted on", () => {
    const runId = "review-1-build-abc";
    expect(scheduleVerdict({ verdict: "approve", runId })).toBe("approve");
    expect(scheduleVerdict({ verdict: "request-changes", runId })).toBe("blocking");
    expect(scheduleVerdict({ verdict: "comment", runId })).toBe("none");
  });
});
