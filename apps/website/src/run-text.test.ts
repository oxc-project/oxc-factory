import { describe, expect, test } from "vite-plus/test";
import { toLogEntry } from "./run-log.ts";
import { FIELD_CHARS, OUTPUT_TAIL_CHARS, runText, runsText } from "./run-text.ts";
import type { RunView } from "./run-view.ts";

const RUN: RunView = {
  status: "errored",
  queued: "2026-12-08T10:00:00Z",
  start: "2026-12-08T10:00:01Z",
  end: "2026-12-08T10:05:00Z",
  trigger: "api",
  error: "plan failed",
  outputJson: null,
  steps: [
    { name: "prepare", start: null, end: null, success: true, attemptCount: 1, errors: [] },
    {
      name: "plan",
      start: null,
      end: null,
      success: false,
      attemptCount: 2,
      errors: ["no-output", "HTTP 429"],
    },
  ],
};

const T = Date.parse("2026-12-08T10:00:02Z");

function event(source: unknown, metadata: Record<string, string> = {}) {
  return { timestamp: T, source, $metadata: { id: "e1", ...metadata } };
}

describe("toLogEntry", () => {
  test("keeps this run's structured events and drops other runs'", () => {
    const entry = toLogEntry(event({ event: "run-start", runId: "plan-1", issue: 43 }), "plan-1");
    expect(entry).toMatchObject({ kind: "event", title: "run-start", summary: "issue=43" });
    expect(toLogEntry(event({ event: "run-start", runId: "plan-2" }), "plan-1")).toBeNull();
  });

  test("keeps container events and this run's warnings, drops its info", () => {
    const container = event("x", { type: "cf-container", message: "exited" });
    expect(toLogEntry(container, "plan-1")).toMatchObject({ kind: "platform" });
    const info = { ...event("x", { message: "ok" }), $workers: { instanceId: "plan-1" } };
    expect(toLogEntry(info, "plan-1")).toBeNull();
    const warn = {
      ...event("x", { message: "slow", level: "warn" }),
      $workers: { instanceId: "plan-1" },
    };
    expect(toLogEntry(warn, "plan-1")).toMatchObject({ kind: "platform", level: "warn" });
  });
});

describe("runText", () => {
  test("shows steps, failed attempts, the error and each entry", () => {
    const logs = [
      toLogEntry(event({ event: "turn-end", runId: "plan-1", steps: 12 }), "plan-1")!,
      toLogEntry(
        event({
          event: "exec",
          runId: "plan-1",
          source: "run_command",
          argv: ["vp", "run", "ready"],
          exitCode: 1,
          durationMs: 900,
          stdout: "",
          stderr: "lint failed\nsrc/a.ts",
        }),
        "plan-1",
      )!,
    ];
    expect(runText("plan-1", { run: RUN, logs, truncated: true })).toBe(
      [
        "Run plan-1: errored",
        "  trigger: api",
        "  prepare              ok",
        "  plan                 FAILED (2 attempts)",
        "    attempt error: no-output",
        "    attempt error: HTTP 429",
        "  error: plan failed",
        "",
        '10:00:02 INFO  turn-end  {"steps":12}',
        "10:00:02 INFO  [run_command] vp run ready → exit 1 (900ms)",
        "    stderr: lint failed",
        "            src/a.ts",
        "",
        "(Hit the log query's page limit; later entries may be missing.)",
        "",
      ].join("\n"),
    );
  });

  test("prints the skills a run got, loaded, left out and fell back to as lines", () => {
    const logs = [
      toLogEntry(
        event({
          event: "skills-indexed",
          runId: "plan-1",
          agent: "build",
          set: "build",
          names: ["lint"],
          sizes: [1024],
          sources: ["repo"],
          hashes: ["1a2b3c4d"],
        }),
        "plan-1",
      )!,
      toLogEntry(
        event({
          event: "skill-loaded",
          runId: "plan-1",
          agent: "build",
          skill: "lint",
          set: "build",
          source: "repo",
          hash: "1a2b3c4d",
          step: "implement",
        }),
        "plan-1",
      )!,
      toLogEntry(
        event({
          event: "extra-skill-invalid",
          runId: "plan-1",
          agent: "build",
          path: ".agents/skills/build/broken/SKILL.md",
          reason: "bad front matter",
        }),
        "plan-1",
      )!,
      toLogEntry(
        event({
          event: "core-skill-default",
          runId: "plan-1",
          agent: "build",
          path: ".agents/skills/build/SKILL.md",
        }),
        "plan-1",
      )!,
      toLogEntry(
        event({
          event: "turn-end",
          runId: "plan-1",
          outcome: "completed",
          durationMs: 5,
          skillsLoaded: ["lint"],
        }),
        "plan-1",
      )!,
    ];
    const text = runText("plan-1", { run: RUN, logs, truncated: false });
    expect(text).toContain(
      [
        "10:00:02 INFO  skills-indexed  index: 1 skill in the build set",
        "    lint: 1024 characters, source repo, hash 1a2b3c4d",
      ].join("\n"),
    );
    expect(text).toContain(
      "10:00:02 INFO  skill-loaded  loaded lint: source repo, hash 1a2b3c4d, set build, step implement",
    );
    expect(text).toContain(
      "10:00:02 INFO  extra-skill-invalid  left out .agents/skills/build/broken/SKILL.md: bad front matter",
    );
    expect(text).toContain(
      "10:00:02 INFO  core-skill-default  core skill: the factory's default stands in for .agents/skills/build/SKILL.md",
    );
    expect(text).toContain(
      [
        "10:00:02 INFO  turn-end  skills loaded this turn: lint",
        '    {"outcome":"completed","durationMs":5,"skillsLoaded":["lint"]}',
      ].join("\n"),
    );
    expect(text).not.toContain('"hashes"');
  });

  test("keeps the tail of long output unless verbose", () => {
    const stdout = `${"a".repeat(OUTPUT_TAIL_CHARS)}END`;
    const logs = [
      toLogEntry(
        event({ event: "exec", runId: "r", argv: ["x"], exitCode: 0, durationMs: 1, stdout }),
        "r",
      )!,
    ];
    const short = runText("r", { run: RUN, logs, truncated: false });
    expect(short).toContain(`stdout: …${"a".repeat(OUTPUT_TAIL_CHARS - 3)}END`);
    expect(short).not.toContain(stdout);
    expect(runText("r", { run: RUN, logs, truncated: false }, true)).toContain(stdout);
  });

  test("cuts long fields and errors unless verbose, and aligns error lines", () => {
    const long = "x".repeat(FIELD_CHARS + 10);
    const run = { ...RUN, error: `first\nsecond`, outputJson: JSON.stringify(long) };
    const logs = [toLogEntry(event({ event: "report", runId: "r", body: long }), "r")!];
    const short = runText("r", { run, logs, truncated: false });
    expect(short).not.toContain(long);
    expect(short).toContain("  error: first\n         second");
    expect(runText("r", { run, logs, truncated: false }, true)).toContain(long);
  });

  test("prints an event whose field holds a quoted secret, redacted", () => {
    const note = 'curl -H "Authorization: Bearer abc" x\nghs_0123456789abcdefghij';
    const logs = [toLogEntry(event({ event: "report", runId: "r", note }), "r")!];
    const text = runText("r", { run: RUN, logs, truncated: false }, true);
    expect(text).toContain("Bearer [redacted]");
    expect(text).not.toContain("ghs_");
  });

  test("marks a step that never finished in an ended run, and a missing exit code", () => {
    const steps = [{ ...RUN.steps[0]!, success: null }];
    const logs = [toLogEntry(event({ event: "exec", runId: "r", argv: ["x"] }), "r")!];
    const text = runText("r", {
      run: { ...RUN, status: "terminated", steps },
      logs,
      truncated: false,
    });
    expect(text).toContain("prepare              not finished");
    expect(text).toContain("x → exit ? (?ms)");
    expect(
      runText("r", { run: { ...RUN, status: "running", steps }, logs: [], truncated: false }),
    ).toContain("prepare              running");
  });

  test("says when there is no log yet", () => {
    expect(runText("r", { run: RUN, logs: [], truncated: false })).toContain("No log entries yet.");
  });
});

test("runsText lists one run per line", () => {
  expect(
    runsText([
      {
        id: "build-1",
        status: "complete",
        createdOn: "2026-12-08T10:00:00Z",
        startedOn: null,
        endedOn: null,
        trigger: null,
      },
    ]),
  ).toBe("2026-12-08T10:00:00Z  complete    build-1\n");
  expect(runsText([])).toBe("No runs.\n");
});
