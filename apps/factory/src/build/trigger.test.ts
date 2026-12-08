import { describe, expect, it } from "vite-plus/test";
import type { TaskStatus } from "../plan/status.ts";
import { buildRunId, buildTrigger, currentRunId } from "./trigger.ts";

const task = (state: TaskStatus["state"]): TaskStatus => ({
  id: "t02",
  state,
  attempt: 2,
  failures: 0,
  fix_rounds: 1,
  fix_cause: state === "fixing" ? "review" : null,
  pr: 9,
  head: "a".repeat(40),
  reason: null,
});

describe("build triggers", () => {
  it("names a run by issue, task, attempt and fix round", () => {
    const build = buildTrigger(42, { kind: "build", task: "t02", attempt: 2 });
    expect(build).toEqual({ issue: 42, task: "t02", kind: "build", attempt: 2 });
    expect(buildRunId(build)).toBe("build-42-t02-a2");
    const fix = buildTrigger(42, {
      kind: "fix",
      task: "t02",
      attempt: 2,
      round: 1,
      cause: "conflict",
      pr: 9,
      head: "a".repeat(40),
    });
    expect(buildRunId(fix)).toBe("build-42-t02-a2-f1");
  });

  it("finds the current run's id from the status", () => {
    expect(currentRunId(42, task("building"))).toBe("build-42-t02-a2");
    expect(currentRunId(42, task("fixing"))).toBe("build-42-t02-a2-f1");
  });

  it("keeps run ids within the Workflows limit", () => {
    const id = buildRunId({
      issue: 9_999_999_999,
      task: "t12",
      kind: "fix",
      attempt: 99,
      round: 9,
    });
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
  });
});
