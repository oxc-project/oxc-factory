import { describe, expect, it } from "vite-plus/test";
import type { TaskStatus } from "../plan/status.ts";
import { buildRunId, buildTrigger, currentRunId, namesRun, type BuildTrigger } from "./trigger.ts";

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

describe("namesRun", () => {
  const HEAD = "a".repeat(40);
  const fixing: TaskStatus = {
    ...task("fixing"),
    fix_cause: "review",
    pr: 7,
    head: HEAD,
  };
  const fix: BuildTrigger = {
    issue: 42,
    task: "t02",
    kind: "fix",
    attempt: 2,
    round: 1,
    cause: "review",
    pr: 7,
    head: HEAD,
  };

  it("names a build only while the attempt is building", () => {
    const build: BuildTrigger = { issue: 42, task: "t02", kind: "build", attempt: 2 };
    expect(namesRun(task("building"), build)).toBe(true);
    expect(namesRun(task("building"), { ...build, attempt: 1 })).toBe(false);
    expect(namesRun(fixing, build)).toBe(false);
  });

  it("names a fix round only for the same round, cause, pull request and head", () => {
    expect(namesRun(fixing, fix)).toBe(true);
    expect(namesRun(task("in-review"), fix)).toBe(false);
    expect(namesRun(fixing, { ...fix, round: 2 })).toBe(false);
    expect(namesRun(fixing, { ...fix, cause: "conflict" })).toBe(false);
    expect(namesRun(fixing, { ...fix, pr: 8 })).toBe(false);
    expect(namesRun(fixing, { ...fix, head: "b".repeat(40) })).toBe(false);
    expect(namesRun(fixing, { ...fix, attempt: 1 })).toBe(false);
  });
});
