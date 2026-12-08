import { describe, expect, it } from "vite-plus/test";
import { UNKNOWN_RUN_MS, runOutcome } from "./outcome.ts";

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
