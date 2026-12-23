import { describe, expect, it } from "vite-plus/test";
import {
  UNKNOWN_RUN_MS,
  handoverOf,
  legacyOutcome,
  retryAfterError,
  runOutcome,
  sandboxMs,
  type RunRecord,
} from "./outcome.ts";

const missing = { status: "missing" } as const;

describe("the review hand-over", () => {
  it("records what the request-review step did with the run's outcome", () => {
    const result = { status: "pr-opened" as const, pr: 7, url: "u", ms: 5 };
    expect(runOutcome({ ...result, reviewRequest: "started" }, missing)).toEqual({
      kind: "succeeded",
      ms: 5,
      reviewRequest: "started",
    });
    // A run that recorded none keeps none: a result from before it was kept.
    expect(runOutcome(result, missing)).toEqual({ kind: "succeeded", ms: 5 });
  });

  it("counts an answer it cannot read as handed over, never as a failure", () => {
    // `weekly-loop.test.ts` mocks the step as `"mocked"`.
    expect(handoverOf("mocked")).toBe("handed");
    expect(handoverOf(undefined)).toBe("handed");
    expect(handoverOf({ disposition: "queued" })).toBe("queued");
    expect(handoverOf({ disposition: "dropped" })).toBe("dropped");
    expect(handoverOf({ disposition: "something-new" })).toBe("handed");
  });
});
describe("runOutcome", () => {
  it("takes a recorded result over the live status", () => {
    expect(
      runOutcome(
        { status: "pr-opened", pr: 3, url: "u", ms: 5 },
        { status: "running", elapsedMs: null },
      ),
    ).toEqual({ kind: "succeeded", ms: 5 });
    expect(runOutcome({ status: "drafted", comment: 4, url: "u", ms: 6 }, missing)).toEqual({
      kind: "succeeded",
      ms: 6,
      drafted: true,
    });
    expect(runOutcome({ status: "failed", retry: false, reason: "r", ms: 7 }, missing)).toEqual({
      kind: "failed",
      ms: 7,
      retry: false,
    });
  });

  it("closes a task the default branch already covers as done, with its covering commits", () => {
    const commits = ["a".repeat(40), "b".repeat(40)];
    for (const by of ["exact", "reported"] as const) {
      expect(
        runOutcome(
          { status: "already-on-main", by, paths: ["docs/a.md"], commits, ms: 8 },
          missing,
        ),
      ).toEqual({ kind: "succeeded", ms: 8, alreadyOnMain: { commits } });
    }
  });

  it("fails an already_done claim the factory could not check, with no retry", () => {
    expect(
      runOutcome(
        { status: "failed", retry: false, reason: "r", ms: 9, unchecked_done: true },
        missing,
      ),
    ).toEqual({ kind: "failed", ms: 9, retry: false, uncheckedDone: true });
    // Every other failure carries no `uncheckedDone`.
    expect(runOutcome({ status: "failed", retry: false, reason: "r", ms: 7 }, missing)).toEqual({
      kind: "failed",
      ms: 7,
      retry: false,
    });
  });

  it("reads a superseded run as a failure a retry may change", () => {
    expect(runOutcome({ status: "superseded", reason: "r", ms: 0 }, missing)).toEqual({
      kind: "failed",
      ms: 0,
      retry: true,
    });
  });

  it("is none without a record or an instance", () => {
    expect(runOutcome(null, missing)).toEqual({ kind: "none" });
  });

  it("is running while the run is active or its state unknown", () => {
    for (const status of ["queued", "running", "waiting", "paused", "unknown"]) {
      expect(runOutcome(null, { status, elapsedMs: null })).toEqual({ kind: "running" });
    }
  });

  it("fails, with a retry, a run that ended without a record", () => {
    expect(runOutcome(null, { status: "errored", elapsedMs: 1000 })).toEqual({
      kind: "failed",
      ms: 1000,
      retry: true,
    });
    expect(runOutcome(null, { status: "complete", elapsedMs: null })).toEqual({
      kind: "failed",
      ms: UNKNOWN_RUN_MS,
      retry: true,
    });
  });
});

describe("sandboxMs", () => {
  it("counts from the prepare-start step, so a failed prepare uses up budget", () => {
    expect(sandboxMs(1_000, 61_000)).toBe(60_000);
  });

  it("counts nothing for a run that never reached prepare, and never less than nothing", () => {
    expect(sandboxMs(null, 61_000)).toBe(0);
    expect(sandboxMs(61_000, 1_000)).toBe(0);
  });
});

describe("retryAfterError", () => {
  it("spends no retry on a NonRetryableError, as the Workflows runtime names it", () => {
    const error = new Error(".agents/skills/build/SKILL.md not found in the repository.");
    error.name = "NonRetryableError";
    expect(retryAfterError(error)).toBe(false);
  });

  it("lets a retry change any other error", () => {
    expect(retryAfterError(new Error("socket hang up"))).toBe(true);
    expect(retryAfterError(new TypeError("x"))).toBe(true);
    expect(retryAfterError("a string")).toBe(true);
  });
});

describe("legacyOutcome", () => {
  const missing: RunRecord = { recorded: null, live: { status: "missing" } };
  const running: RunRecord = { recorded: null, live: { status: "running", elapsedMs: null } };
  const opened: RunRecord = {
    recorded: { status: "pr-opened", pr: 7, url: "https://example.test/7", ms: 1000 },
    live: { status: "missing" },
  };

  it("reads the run under its new id whenever it has a record or an instance", () => {
    expect(legacyOutcome(opened, running, false)).toEqual({ kind: "succeeded", ms: 1000 });
    expect(legacyOutcome(running, opened, true)).toEqual({ kind: "running" });
  });

  it("waits on an active legacy run, whichever board it builds", () => {
    expect(legacyOutcome(missing, running, false)).toEqual({ kind: "running" });
    expect(legacyOutcome(missing, running, true)).toEqual({ kind: "running" });
  });

  it("adopts an ended legacy run only when it ran on this revision", () => {
    expect(legacyOutcome(missing, opened, true)).toEqual({ kind: "succeeded", ms: 1000 });
    // A replaced board's run of the same attempt number: the attempt is sent again.
    expect(legacyOutcome(missing, opened, false)).toEqual({ kind: "none" });
    expect(legacyOutcome(missing, missing, true)).toEqual({ kind: "none" });
  });

  it("sends a superseded legacy run's attempt again rather than count a failure", () => {
    // A legacy trigger that starts after the deploy is superseded at load-task.
    const superseded: RunRecord = {
      recorded: { status: "superseded", reason: "legacy", ms: 0 },
      live: { status: "missing" },
    };
    expect(legacyOutcome(missing, superseded, true)).toEqual({ kind: "none" });
  });
});
