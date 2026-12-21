import { describe, expect, test } from "vite-plus/test";
import { skillLines, toLogEntry } from "./run-log.ts";

const T = Date.parse("2026-12-08T10:00:02Z");
const RUN_ID = "build-262-t10";

/** One log event of this run, with the fields the factory logs for `name`. */
function entry(name: string, fields: Record<string, unknown> = {}) {
  return toLogEntry(
    { timestamp: T, source: { event: name, runId: RUN_ID, ...fields }, $metadata: { id: "e1" } },
    RUN_ID,
  );
}

describe("toLogEntry, the skills a run got", () => {
  test("renders the index with each skill's size, source and hash", () => {
    const log = entry("skills-indexed", {
      agent: "build",
      set: "build",
      names: ["lint", "notes"],
      sizes: [1024, 512],
      sources: ["repo", "factory"],
      hashes: ["1a2b3c4d", "5e6f7a8b"],
    });

    expect(log).toMatchObject({ kind: "event", title: "skills-indexed", level: "info" });
    expect(log?.summary).toBe("index: 2 skills in the build set");
    expect(log?.details).toEqual([
      "index: 2 skills in the build set",
      "lint: 1024 characters, source repo, hash 1a2b3c4d",
      "notes: 512 characters, source factory, hash 5e6f7a8b",
    ]);
    expect(log?.fieldsJson).toBeUndefined();
  });

  test("says when the index is empty, and counts one skill in the singular", () => {
    const empty = entry("skills-indexed", {
      agent: "plan",
      set: "plan",
      names: [],
      sizes: [],
      sources: [],
      hashes: [],
    });
    expect(empty?.details).toEqual(["index: no skills in the plan set"]);

    const one = entry("skills-indexed", {
      agent: "plan",
      set: "plan",
      names: ["lint"],
      sizes: [12],
      sources: ["repo"],
      hashes: ["1a2b3c4d"],
    });
    expect(one?.summary).toBe("index: 1 skill in the plan set");
    expect(one?.details?.[1]).toBe("lint: 12 characters, source repo, hash 1a2b3c4d");
  });

  test("keeps the fields of an index whose shape it does not know", () => {
    const log = entry("skills-indexed", { agent: "build", names: "lint" });
    expect(log?.details).toBeUndefined();
    expect(log?.summary).toBe("agent=build  names=lint");
    expect(log?.fieldsJson).toContain('"names": "lint"');
  });
});

describe("toLogEntry, the skills a run loaded", () => {
  test("renders a load with its source, hash, set and step", () => {
    const log = entry("skill-loaded", {
      agent: "build",
      skill: "lint",
      set: "review",
      source: "repo",
      hash: "1a2b3c4d",
      step: "self-review",
    });

    expect(log?.details).toEqual([
      "loaded lint: source repo, hash 1a2b3c4d, set review, step self-review",
    ]);
    expect(log?.summary).toBe(
      "loaded lint: source repo, hash 1a2b3c4d, set review, step self-review",
    );
    expect(log?.fieldsJson).toBeUndefined();
  });

  test("leaves out a step the load has none for", () => {
    const log = entry("skill-loaded", {
      agent: "build",
      skill: "notes",
      set: "build",
      source: "factory",
      hash: "5e6f7a8b",
      step: null,
    });
    expect(log?.details).toEqual(["loaded notes: source factory, hash 5e6f7a8b, set build"]);
  });
});

describe("toLogEntry, the skills left out and the core fallback", () => {
  test("renders a skill left out with its path and reason", () => {
    const log = entry("extra-skill-invalid", {
      agent: "build",
      path: ".agents/skills/build/broken/SKILL.md",
      reason: "bad front matter",
    });

    expect(log?.details).toEqual([
      "left out .agents/skills/build/broken/SKILL.md: bad front matter",
    ]);
    expect(log?.summary).toBe("left out .agents/skills/build/broken/SKILL.md: bad front matter");
    expect(log?.fieldsJson).toBeUndefined();
  });

  test("renders a tree too large to list as the folder it could not read", () => {
    const log = entry("extra-skill-invalid", {
      agent: "build",
      path: ".agents/skills",
      reason: "the tree is too large to list",
    });
    expect(log?.details).toEqual(["left out .agents/skills: the tree is too large to list"]);
  });

  test("renders the factory's default standing in for a missing core skill", () => {
    const log = entry("core-skill-default", {
      agent: "build",
      path: ".agents/skills/build/SKILL.md",
    });
    expect(log?.details).toEqual([
      "core skill: the factory's default stands in for .agents/skills/build/SKILL.md",
    ]);
  });
});

describe("toLogEntry, a turn's end", () => {
  const TURN_END = {
    outcome: "completed",
    durationMs: 1200,
    calls: 2,
    failedCalls: 0,
    callFailures: [],
    inputTokens: 900,
    outputTokens: 30,
    maxInputTokens: 800,
    callsWithoutUsage: 0,
    finishReason: "stop",
    models: ["a-model"],
    toolCalls: 3,
    toolCallsThrown: 0,
    skillsLoaded: ["lint", "notes"],
  };

  test("names the skills its turn loaded, and keeps the turn's numbers", () => {
    const log = entry("turn-end", TURN_END);

    expect(log?.details).toEqual(["skills loaded this turn: lint, notes"]);
    expect(log?.summary).toContain("outcome=completed");
    expect(log?.fieldsJson).toContain('"inputTokens": 900');
  });

  test("has no line for a turn that loaded nothing", () => {
    const log = entry("turn-end", { ...TURN_END, skillsLoaded: [] });
    expect(log?.details).toBeUndefined();
    expect(log?.fieldsJson).toContain('"skillsLoaded": []');
  });
});

test("an event about something else keeps its fields", () => {
  const log = entry("run-start", { issue: 262 });
  expect(log?.summary).toBe("issue=262");
  expect(log?.details).toBeUndefined();
  expect(log?.fieldsJson).toBe('{\n  "issue": 262\n}');
});

test("skillLines answers only for the events it knows the shape of", () => {
  expect(skillLines("run-start", { issue: 262 })).toBeNull();
  expect(skillLines("skills-indexed", {})).toBeNull();
  expect(skillLines("skill-loaded", { agent: "build" })).toBeNull();
  expect(skillLines("extra-skill-invalid", { agent: "build" })).toBeNull();
  expect(skillLines("core-skill-default", { agent: "build" })).toBeNull();
  expect(skillLines("turn-end", { skillsLoaded: [] })).toBeNull();
});
