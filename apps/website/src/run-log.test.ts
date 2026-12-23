import { describe, expect, test } from "vite-plus/test";
import { REDACTED } from "./redact.ts";
import { skillLines, sweepLines, toLogEntry, toRunView } from "./run-log.ts";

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

const REPO = "oxc-project/oxc";

describe("toLogEntry, a sweep's run", () => {
  test("renders the main read with the hold it set", () => {
    const log = entry("sweep-main", {
      repo: REPO,
      head: "1a2b3c4d5e",
      sha: "1a2b3c4d5e",
      state: "red",
      current: true,
      filing: true,
      held: true,
      released: false,
    });

    expect(log?.summary).toBe(`${REPO}: main red (at 1a2b3c4, new builds held)`);
    expect(log?.fieldsJson).toBeUndefined();
  });

  test("says when the head moved, and when self filing is off", () => {
    const log = entry("sweep-main", {
      repo: REPO,
      head: "ffffffff",
      sha: "1a2b3c4d5e",
      state: "unknown",
      current: false,
      filing: false,
      held: false,
      released: false,
    });

    expect(log?.summary).toBe(
      `${REPO}: main unknown (at 1a2b3c4, the head moved to fffffff, self filing off)`,
    );
  });

  test("renders what the sweep filed, and the boards a release woke", () => {
    const filed = entry("sweep-filed", { repo: REPO, kind: "main", action: "open", issue: 12 });
    expect(filed?.summary).toBe(`${REPO}: main filed as #12`);

    const commented = entry("sweep-filed", {
      repo: REPO,
      kind: "env",
      action: "comment",
      issue: 9,
    });
    expect(commented?.summary).toBe(`${REPO}: env commented on #9`);

    const recorded = entry("sweep-filed", {
      repo: REPO,
      kind: "idle",
      action: "record",
      issue: null,
    });
    expect(recorded?.summary).toBe(`${REPO}: idle recorded without a new issue`);

    const waited = entry("sweep-filed", {
      repo: REPO,
      kind: "stuck",
      action: "wait",
      issue: null,
    });
    expect(waited?.summary).toBe(`${REPO}: stuck waiting to file`);

    const release = entry("sweep-release", {
      repo: REPO,
      started: [42, 43],
      busy: [44],
      failed: [],
    });
    expect(release?.summary).toBe(`${REPO}: released the hold: started #42, #43, 1 board busy`);

    const none = entry("sweep-release", { repo: REPO, started: [], busy: [], failed: [] });
    expect(none?.summary).toBe(`${REPO}: released the hold, waking no board`);
  });

  test("says when self filing is off, and reads an unknown action as its fields", () => {
    const off = entry("sweep-filed", { repo: REPO, kind: "env", action: null, issue: null });
    expect(off?.summary).toBe(`${REPO}: env filed nothing (self filing off)`);
    expect(off?.fieldsJson).toBeUndefined();

    const unknown = entry("sweep-filed", { repo: REPO, kind: "env", action: "merge" });
    expect(unknown?.details).toBeUndefined();
    expect(unknown?.fieldsJson).toContain('"action": "merge"');
  });

  test("renders the environment's state and the main:red issue it closed", () => {
    expect(entry("sweep-env", { repo: REPO, broken: false })?.summary).toBe(
      `${REPO}: the environment is not broken`,
    );
    expect(entry("sweep-close-main", { repo: REPO, issue: 12 })?.summary).toBe(
      `${REPO}: closed the main:red issue #12`,
    );
    expect(entry("sweep-close-main", { repo: REPO, issue: null })?.summary).toBe(
      `${REPO}: no main:red issue to close`,
    );
  });

  test("reads an older log's kept reports as their fields: the day's cap is gone", () => {
    const log = entry("sweep-kept", {
      repo: REPO,
      reports: [{ kind: "stuck", title: "Factory: issue #42 t03 run is stuck", at: T }],
    });
    expect(log?.details).toBeUndefined();
    expect(log?.fieldsJson).toContain('"kind": "stuck"');
  });
});

test("sweepLines answers only for the events it knows the shape of", () => {
  expect(sweepLines("run-start", { issue: 262 })).toBeNull();
  expect(sweepLines("sweep-main", {})).toBeNull();
  expect(sweepLines("sweep-kept", { repo: "a/b" })).toBeNull();
  expect(sweepLines("sweep-close-main", {})).toBeNull();
  expect(sweepLines("sweep-filing-failed", { repo: "a/b" })).toBeNull();
  expect(sweepLines("sweep-filed", { repo: "a/b", kind: "env" })).toBeNull();
});

test("the private fields of an instance never reach the view", () => {
  // `params` holds the trigger's payload, and a step's `output` is the engine's saved result;
  // `run-view.ts` lists both as what the website never reads.
  const view = toRunView({
    status: "complete",
    params: { token: "ghs_privatePayload" },
    trigger: { source: "api" },
    output: { kind: "pr-opened", pr: 34 },
    steps: [{ name: "prepare", type: "step", output: { token: "ghs_privateStepOutput" } }],
  });
  expect(JSON.stringify(view)).not.toContain("ghs_privatePayload");
  expect(JSON.stringify(view)).not.toContain("ghs_privateStepOutput");
  expect(view.trigger).toBe("api");
});

describe("the text the pages publish is redacted", () => {
  const token = "ghs_0123456789abcdefghij";

  test("a token a command printed leaves its output redacted", () => {
    const log = toLogEntry(
      {
        timestamp: T,
        source: {
          event: "exec",
          runId: RUN_ID,
          argv: ["git", "fetch", `https://x-access-token:${token}@github.com/o/r.git`],
          cwd: "/workspace",
          exitCode: 1,
          durationMs: 12,
          stdout: `fatal: could not read from https://x-access-token:${token}@github.com/o/r.git`,
          stderr: `Authorization: Basic ${token}`,
          stdinChars: 0,
        },
        $metadata: { id: "e1" },
      },
      RUN_ID,
    );
    expect(log?.exec?.command).toBe(
      "git fetch https://x-access-token:[redacted]@github.com/o/r.git",
    );
    expect(log?.exec?.stdout).toBe(
      "fatal: could not read from https://x-access-token:[redacted]@github.com/o/r.git",
    );
    expect(log?.exec?.stderr).toBe(`Authorization: Basic ${REDACTED}`);
  });

  test("a token in an event's fields is redacted in its summary and its JSON", () => {
    const log = entry("run-start", { note: `token ${token}` });
    expect(log?.summary).toBe(`note=token ${REDACTED}`);
    expect(log?.summary).not.toContain(token);
    expect(log?.fieldsJson).not.toContain(token);
    expect(log?.fieldsJson).toContain(REDACTED);
    // `/api?format=text` parses the fields back (`run-text.ts`), so redaction keeps them JSON.
    expect(() => JSON.parse(log?.fieldsJson ?? "")).not.toThrow();
  });

  test("a token in the run's error, its return value or a step's error is redacted", () => {
    const view = toRunView({
      status: "errored",
      error: { name: "Error", message: `bad credentials for ${token}` },
      output: { token },
      steps: [
        {
          name: "prepare",
          type: "step",
          attempts: [
            {
              start: "2026-12-08T10:00:01Z",
              success: false,
              error: { name: "Error", message: token },
            },
          ],
        },
      ],
    });
    expect(view.error).toBe(`bad credentials for ${REDACTED}`);
    expect(view.outputJson).toBe('{"token":"[redacted]"}');
    expect(view.steps[0]?.errors).toEqual([REDACTED]);
  });
});
