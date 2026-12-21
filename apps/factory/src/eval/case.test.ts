import { describe, expect, it } from "vite-plus/test";
import { MAX_LOADS_PER_TURN } from "../skills.ts";
import { knownText, loadCases, parseCase } from "./case.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const BOARD = "fedcba9876543210fedcba9876543210fedcba98";

function planCase(): Record<string, unknown> {
  return {
    id: "plan-43",
    agent: "plan",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 43,
      title: "An eval set for the agents",
      body: "Measure a model, prompt or limit change before it ships.",
    },
    known: { kind: "board", board: BOARD },
    expected: { kind: "plan" },
    caps: { steps: 100, fixRounds: 0 },
  };
}

function buildCase(): Record<string, unknown> {
  return {
    id: "build-43-t01",
    agent: "build",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 43,
      title: "An eval set for the agents",
      body: "Measure a model, prompt or limit change before it ships.",
      board: BOARD,
      task: "t01",
    },
    known: { kind: "merge", pullRequest: 68, mergeCommit: BOARD },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 175, fixRounds: 2 },
  };
}

function triageCase(): Record<string, unknown> {
  return {
    id: "triage-72",
    agent: "triage",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 72,
      title: "The relay drops a comment",
      body: "Two comments posted in the same second.",
    },
    known: { kind: "merge", pullRequest: 74, mergeCommit: BOARD },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 80, fixRounds: 0 },
  };
}

/** The fix round a build case records: one blocking finding, and a suggestion beside it. */
function fixRound(): Record<string, unknown> {
  return {
    pullRequest: 178,
    head: BOARD,
    review: {
      summary: "One rule is stale.",
      findings: [
        { path: "AGENTS.md", line: 237, severity: "blocking", body: "The build rule is stale." },
      ],
      suggestions: [
        { path: "AGENTS.md", line: 139, severity: "suggestion", body: "Name the new test." },
      ],
    },
  };
}

/** A skill a case carries, as `CaseSkill` states it. */
function caseSkill(): Record<string, unknown> {
  return {
    name: "workers-test",
    description: "Write a Workers-runtime test in workerd.",
    body: "# Workers-runtime tests\n\nDrive the real Worker with the fakes.",
  };
}

function errorsOf(value: unknown): string[] {
  const parsed = parseCase(JSON.stringify(value));
  if (parsed.ok) throw new Error("expected errors");
  return parsed.errors;
}

describe("parseCase", () => {
  it("parses a plan, a build and a triage case", () => {
    expect(parseCase(JSON.stringify(planCase()))).toEqual({ ok: true, case: planCase() });
    expect(parseCase(JSON.stringify(buildCase()))).toEqual({ ok: true, case: buildCase() });
    expect(parseCase(JSON.stringify(triageCase()))).toEqual({ ok: true, case: triageCase() });
  });

  it("refuses text that is not JSON", () => {
    const parsed = parseCase("{");
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected errors");
    expect(parsed.errors[0]).toMatch(/^not JSON: /);
  });

  it("refuses an unknown agent, id, commit or field", () => {
    expect(errorsOf({ ...planCase(), agent: "review" })).toEqual([
      expect.stringMatching(/^agent: /),
    ]);
    expect(errorsOf({ ...planCase(), id: "Plan_43" })).toEqual([expect.stringMatching(/^id: /)]);
    expect(errorsOf({ ...planCase(), commit: "abc" })).toEqual([
      expect.stringMatching(/^commit: /),
    ]);
    expect(errorsOf({ ...planCase(), owner: "oxc-project" })).toEqual([
      expect.stringMatching(/owner/),
    ]);
    expect(errorsOf({ ...planCase(), expected: { kind: "change", verdict: "merge" } })).toEqual([
      expect.stringMatching(/^expected\.verdict: /),
    ]);
  });

  it("refuses a build case that does not name its board and task", () => {
    const { board: _board, task: _task, ...input } = buildCase().input as Record<string, unknown>;
    expect(errorsOf({ ...buildCase(), input })).toEqual([
      "input: a build case names its board and task",
    ]);
  });

  it("refuses a plan or triage case that names a board or task", () => {
    const input = { ...(planCase().input as Record<string, unknown>), board: BOARD, task: "t01" };
    expect(errorsOf({ ...planCase(), input })).toEqual(["input: a plan case has no board or task"]);
  });

  it("refuses an expectation that does not fit the agent", () => {
    expect(errorsOf({ ...planCase(), expected: { kind: "change", verdict: "approve" } })).toEqual([
      "expected: a plan case expects a plan",
    ]);
    expect(errorsOf({ ...buildCase(), expected: { kind: "plan" } })).toEqual([
      "expected: a build case expects a change and its verdict",
    ]);
  });

  it("refuses a known outcome that does not fit the agent", () => {
    expect(
      errorsOf({ ...planCase(), known: { kind: "merge", pullRequest: 68, mergeCommit: BOARD } }),
    ).toEqual(["known: a plan case records the board a maintainer approved"]);
    expect(errorsOf({ ...buildCase(), known: { kind: "board", board: BOARD } })).toEqual([
      "known: a build case records the change that merged",
    ]);
    expect(errorsOf({ ...triageCase(), known: { kind: "board", board: BOARD } })).toEqual([
      "known: a triage case records the change that merged",
    ]);
  });

  it("refuses a known outcome that is not a commit or a pull request", () => {
    expect(errorsOf({ ...planCase(), known: { kind: "board", board: "abc" } })).toEqual([
      expect.stringMatching(/^known\.board: /),
    ]);
    expect(
      errorsOf({ ...buildCase(), known: { kind: "merge", pullRequest: 0, mergeCommit: BOARD } }),
    ).toEqual([expect.stringMatching(/^known\.pullRequest: /)]);
    expect(
      errorsOf({
        ...buildCase(),
        known: { kind: "merge", pullRequest: 68, mergeCommit: "abc" },
      }),
    ).toEqual([expect.stringMatching(/^known\.mergeCommit: /)]);
  });

  it("parses a build case that records a fix round, with its findings and suggestions", () => {
    const value = { ...buildCase(), fix: fixRound() };
    expect(parseCase(JSON.stringify(value))).toEqual({ ok: true, case: value });
  });

  it("refuses a fix round on a case that runs none", () => {
    expect(errorsOf({ ...triageCase(), fix: fixRound() })).toEqual([
      "fix: a triage case runs no fix round",
    ]);
    expect(errorsOf({ ...planCase(), fix: fixRound() })).toEqual([
      "fix: a plan case runs no fix round",
    ]);
  });

  it("refuses a fix round with no findings, a bad head, or no fix round in its caps", () => {
    expect(
      errorsOf({ ...buildCase(), fix: { ...fixRound(), review: { summary: "", findings: [] } } }),
    ).toEqual([expect.stringMatching(/^fix\.review\.findings: /)]);
    expect(errorsOf({ ...buildCase(), fix: { ...fixRound(), head: "abc" } })).toEqual([
      expect.stringMatching(/^fix\.head: /),
    ]);
    expect(
      errorsOf({ ...buildCase(), fix: fixRound(), caps: { steps: 175, fixRounds: 0 } }),
    ).toEqual(["caps: a fix-round case has at least one fix round"]);
  });

  it("refuses fix rounds on an agent that has none", () => {
    expect(errorsOf({ ...triageCase(), caps: { steps: 80, fixRounds: 1 } })).toEqual([
      "caps: a triage case has no fix rounds",
    ]);
    expect(errorsOf({ ...planCase(), caps: { steps: 0, fixRounds: 0 } })).toEqual([
      expect.stringMatching(/^caps\.steps: /),
    ]);
  });
});

describe("parseCase on a case's skills", () => {
  it("parses a case that carries a skill and expects the loads it causes", () => {
    const build = {
      ...buildCase(),
      skills: [caseSkill()],
      expected: { kind: "change", verdict: "approve", loads: ["workers-test"] },
    };
    expect(parseCase(JSON.stringify(build))).toEqual({ ok: true, case: build });
    const plan = {
      ...planCase(),
      skills: [caseSkill()],
      expected: { kind: "plan", loads: [] },
    };
    expect(parseCase(JSON.stringify(plan))).toEqual({ ok: true, case: plan });
  });

  it("refuses a skill whose name, description or body is not a skill's", () => {
    expect(
      errorsOf({ ...buildCase(), skills: [{ ...caseSkill(), name: "Workers_Test" }] }),
    ).toEqual([expect.stringMatching(/^skills\.0\.name: /)]);
    expect(errorsOf({ ...buildCase(), skills: [{ ...caseSkill(), description: "" }] })).toEqual([
      expect.stringMatching(/^skills\.0\.description: /),
    ]);
    expect(errorsOf({ ...buildCase(), skills: [{ ...caseSkill(), body: "  " }] })).toEqual([
      expect.stringMatching(/^skills\.0\.body: /),
    ]);
    expect(errorsOf({ ...buildCase(), skills: [{ ...caseSkill(), path: "x" }] })).toEqual([
      expect.stringMatching(/^skills\.0: /),
    ]);
  });

  it("refuses a description over the index's limit, and one skill named twice", () => {
    expect(
      errorsOf({
        ...buildCase(),
        skills: [{ ...caseSkill(), description: "x".repeat(301) }],
      }),
    ).toEqual([expect.stringMatching(/^skills\.0\.description: /)]);
    expect(errorsOf({ ...buildCase(), skills: [caseSkill(), caseSkill()] })).toEqual([
      expect.stringMatching(/^skills: must not name one skill twice$/),
    ]);
  });

  it("refuses a load that is not a skill name, or more loads than a turn allows", () => {
    expect(
      errorsOf({
        ...buildCase(),
        expected: { kind: "change", verdict: "approve", loads: ["Workers_Test"] },
      }),
    ).toEqual([expect.stringMatching(/^expected\.loads\.0: /)]);
    const many = Array.from({ length: MAX_LOADS_PER_TURN + 1 }, (_, index) => `skill-${index}`);
    expect(
      errorsOf({
        ...buildCase(),
        expected: { kind: "change", verdict: "approve", loads: many },
      }),
    ).toEqual([expect.stringMatching(/^expected\.loads: /)]);
  });
});

describe("knownText", () => {
  it("shows the approved board or the merged change, shortened", () => {
    expect(knownText({ kind: "board", board: BOARD })).toBe("board fedcba987654");
    expect(knownText({ kind: "merge", pullRequest: 74, mergeCommit: BOARD })).toBe(
      "#74 fedcba987654",
    );
  });
});

describe("loadCases", () => {
  it("returns the cases sorted by id, whatever order the files came in", () => {
    const loaded = loadCases([
      { name: "triage.json", text: JSON.stringify(triageCase()) },
      { name: "plan.json", text: JSON.stringify(planCase()) },
      { name: "build.json", text: JSON.stringify(buildCase()) },
    ]);
    expect(loaded.errors).toEqual([]);
    expect(loaded.cases.map((entry) => entry.id)).toEqual(["build-43-t01", "plan-43", "triage-72"]);
  });

  it("names the file that is not a case", () => {
    const loaded = loadCases([
      { name: "plan.json", text: JSON.stringify(planCase()) },
      { name: "broken.json", text: "{" },
      { name: "wrong.json", text: JSON.stringify({ ...planCase(), agent: "review" }) },
    ]);
    expect(loaded.cases.map((entry) => entry.id)).toEqual(["plan-43"]);
    expect(loaded.errors).toEqual([
      expect.stringMatching(/^broken\.json: not JSON: /),
      expect.stringMatching(/^wrong\.json: agent: /),
    ]);
  });

  it("refuses two files that hold the same id, keeping the first", () => {
    const loaded = loadCases([
      { name: "a.json", text: JSON.stringify(planCase()) },
      { name: "b.json", text: JSON.stringify(planCase()) },
    ]);
    expect(loaded.cases.map((entry) => entry.id)).toEqual(["plan-43"]);
    expect(loaded.errors).toEqual(['b.json: the id "plan-43" is already in a.json']);
  });
});
