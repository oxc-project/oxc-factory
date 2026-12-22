import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { log, logRefusal, REFUSAL_EVENTS } from "./log.ts";

/** The log entries each level got, oldest first. */
let info: Record<string, unknown>[];
let warn: Record<string, unknown>[];
let error: Record<string, unknown>[];

beforeEach(() => {
  info = [];
  warn = [];
  error = [];
  vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
    info.push(entry as Record<string, unknown>);
  });
  vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
    warn.push(entry as Record<string, unknown>);
  });
  vi.spyOn(console, "error").mockImplementation((entry?: unknown) => {
    error.push(entry as Record<string, unknown>);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logRefusal", () => {
  it("logs each of a guard's refusals as a warning, never an error", () => {
    for (const event of REFUSAL_EVENTS) logRefusal(event, { runId: "run-1" });

    expect(warn.map((entry) => entry.event)).toEqual([...REFUSAL_EVENTS]);
    expect(warn.every((entry) => entry.runId === "run-1")).toBe(true);
    expect(error).toEqual([]);
    expect(info).toEqual([]);
  });

  it("knows the eight refusals the guards log", () => {
    expect([...REFUSAL_EVENTS]).toEqual([
      "area-violation",
      "protected-change-rejected",
      "sensitive-change-rejected",
      "unsupported-change-rejected",
      "package-manager-change-rejected",
      "bump-change-rejected",
      "draft-binary-rejected",
      "draft-marker-rejected",
    ]);
  });

  it("keeps the call's fields as they are", () => {
    logRefusal("area-violation", { runId: "run-1", task: "t03", outside: ["a.ts"] });

    expect(warn).toEqual([
      { event: "area-violation", runId: "run-1", task: "t03", outside: ["a.ts"] },
    ]);
  });
});

describe("log", () => {
  it("keeps its own event name whatever a field is called", () => {
    log("webhook-routed", { event: "issues", githubEvent: "issues", deliveryId: "d-1" });

    expect(info).toEqual([{ event: "webhook-routed", githubEvent: "issues", deliveryId: "d-1" }]);
  });

  it("keeps its own event name at every level", () => {
    log("sweep-main", { event: "schedule" }, "warn");
    log("run-end", { event: "schedule" }, "error");

    expect(warn).toEqual([{ event: "sweep-main" }]);
    expect(error).toEqual([{ event: "run-end" }]);
  });
});
