import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { log, setLogSink } from "./log.ts";

describe("log", () => {
  afterEach(() => {
    setLogSink(undefined);
    vi.restoreAllMocks();
  });

  test("hands each entry to the sink with its level and time, as well as the console", () => {
    const console_ = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen: unknown[] = [];
    setLogSink((entry, level, time) => seen.push({ entry, level, time: typeof time }));
    log("sandbox-exit", { runId: "r1" }, "warn");
    expect(console_).toHaveBeenCalledWith({ event: "sandbox-exit", runId: "r1" });
    expect(seen).toEqual([
      { entry: { event: "sandbox-exit", runId: "r1" }, level: "warn", time: "number" },
    ]);
  });

  test("a sink that throws loses its entry, not the caller's work", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setLogSink(() => {
      throw new Error("down");
    });
    expect(() => log("x")).not.toThrow();
    expect(warn).toHaveBeenCalledWith({ event: "log-sink-failed", message: "Error: down" });
  });
});
