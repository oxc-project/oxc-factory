import { describe, expect, test } from "vite-plus/test";
import {
  isWorkflowName,
  toInstance,
  toInstanceSummary,
  toTelemetryEvent,
  workflowBinding,
} from "./run-shapes.ts";

const RUN = {
  id: "triage-1",
  created: Date.UTC(2026, 11, 22, 10),
  ended: null,
  trigger: "workflow",
};

describe("workflow names", () => {
  test("knows the factory's Workflows and their bindings", () => {
    expect(isWorkflowName("triage")).toBe(true);
    expect(isWorkflowName("spike")).toBe(false);
    expect(workflowBinding("build")).toBe("WORKFLOW_BUILD");
  });
});

describe("toInstanceSummary", () => {
  test("is a Workflows API summary, with the live status", () => {
    expect(toInstanceSummary(RUN, { status: "running" })).toEqual({
      id: "triage-1",
      status: "running",
      created_on: "2026-12-22T10:00:00.000Z",
      started_on: "2026-12-22T10:00:00.000Z",
      ended_on: null,
      trigger_source: "workflow",
    });
  });

  test("says unknown when the platform reports no status", () => {
    expect(toInstanceSummary(RUN, null).status).toBe("unknown");
  });
});

describe("toInstance", () => {
  test("carries the end, the error and no steps", () => {
    const ended = { ...RUN, ended: RUN.created + 60_000 };
    const error = { name: "Error", message: "boom" };
    expect(toInstance(ended, { status: "errored", error })).toEqual({
      status: "errored",
      trigger: { source: "workflow" },
      queued: "2026-12-22T10:00:00.000Z",
      start: "2026-12-22T10:00:00.000Z",
      end: "2026-12-22T10:01:00.000Z",
      success: false,
      error,
      output: null,
      steps: [],
    });
    expect(toInstance(RUN, { status: "complete" }).success).toBe(true);
    expect(toInstance(RUN, { status: "running" }).success).toBeNull();
  });
});

describe("toTelemetryEvent", () => {
  test("is a Workers Logs event whose source is the logged object", () => {
    const entry = { event: "exec", runId: "triage-1", argv: ["git", "status"] };
    expect(
      toTelemetryEvent("triage-1", {
        seq: 3,
        time: 5,
        level: "warn",
        entry: JSON.stringify(entry),
      }),
    ).toEqual({ timestamp: 5, source: entry, $metadata: { id: "triage-1:3", level: "warn" } });
  });
});
