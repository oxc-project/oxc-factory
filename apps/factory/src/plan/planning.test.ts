import { describe, expect, it } from "vite-plus/test";
import { committedBefore, inProgressAt, runEnded } from "./planning.ts";

describe("inProgressAt", () => {
  const run = { runId: "plan-1-d", startedAt: "2026-12-04T10:00:00Z" };

  it("finds a run that had started and not ended", () => {
    expect(inProgressAt(run, "2026-12-04T10:00:00Z")).toBe("plan-1-d");
    expect(inProgressAt({ ...run, endedAt: "2026-12-04T10:05:00Z" }, "2026-12-04T10:04:59Z")).toBe(
      "plan-1-d",
    );
    // A run that never recorded its end counts as running.
    expect(inProgressAt(run, "2026-12-05T00:00:00Z")).toBe("plan-1-d");
  });

  it("finds none before a run started, after it ended, or without a run", () => {
    expect(inProgressAt(undefined, "2026-12-04T10:00:00Z")).toBeNull();
    expect(inProgressAt(run, "2026-12-04T09:59:59Z")).toBeNull();
    expect(inProgressAt({ ...run, endedAt: "2026-12-04T10:05:00Z" }, "2026-12-04T10:05:00Z")).toBe(
      null,
    );
    expect(inProgressAt(run, "not a time")).toBeNull();
  });
});

describe("committedBefore", () => {
  it("counts the same second as after", () => {
    expect(committedBefore("2026-12-04T10:00:00Z", "2026-12-04T10:00:01Z")).toBe(true);
    expect(committedBefore("2026-12-04T10:00:00Z", "2026-12-04T10:00:00Z")).toBe(false);
    expect(committedBefore("2026-12-04T10:00:01Z", "2026-12-04T10:00:00Z")).toBe(false);
    expect(committedBefore("2026-12-04T10:00:00Z", "not a time")).toBe(false);
  });
});

describe("runEnded", () => {
  it("ends a terminated run, so it no longer blocks approvals", () => {
    for (const status of ["complete", "errored", "terminated"]) expect(runEnded(status)).toBe(true);
  });

  it("counts every other status, known or not, as running", () => {
    for (const status of ["queued", "running", "paused", "waiting", "waitingForPause", "unknown"]) {
      expect(runEnded(status)).toBe(false);
    }
  });
});
