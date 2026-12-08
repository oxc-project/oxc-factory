import { describe, expect, it } from "vite-plus/test";
import { UNKNOWN_RUN_MS, retryAfterError, runOutcome, sandboxMs } from "./outcome.ts";

const missing = { status: "missing" } as const;

describe("runOutcome", () => {
  it("takes a recorded result over the live status", () => {
    expect(
      runOutcome(
        { status: "pr-opened", pr: 3, url: "u", ms: 5 },
        { status: "running", elapsedMs: null },
      ),
    ).toEqual({ kind: "succeeded", ms: 5 });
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
