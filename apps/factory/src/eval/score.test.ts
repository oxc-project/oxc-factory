import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import type { ChangeCase, PlanCase } from "./case.ts";
import { CASE_CRITERIA, CRITERIA, scoreCase, type ChangeRun, type EvalOutcome } from "./score.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const BOARD = "fedcba9876543210fedcba9876543210fedcba98";
const MODEL = "@cf/zai-org/glm-5.3";

const input = {
  repo: "oxc-project/oxc-factory",
  issue: 43,
  title: "An eval set for the agents",
  body: "Measure a model, prompt or limit change before it ships.",
};

const planCase: PlanCase = {
  id: "plan-43",
  agent: "plan",
  commit: COMMIT,
  input,
  known: { kind: "board", board: BOARD },
  expected: { kind: "plan" },
  caps: { steps: 100, fixRounds: 0 },
};

const buildCase: ChangeCase = {
  id: "build-43-t01",
  agent: "build",
  commit: COMMIT,
  input: { ...input, board: BOARD, task: "t01" },
  known: { kind: "merge", pullRequest: 68, mergeCommit: BOARD },
  expected: { kind: "change", verdict: "approve" },
  caps: { steps: 175, fixRounds: 2 },
};

const triageCase: ChangeCase = {
  id: "triage-72",
  agent: "triage",
  commit: COMMIT,
  input: { ...input, issue: 72 },
  known: { kind: "merge", pullRequest: 74, mergeCommit: BOARD },
  expected: { kind: "change", verdict: "approve" },
  caps: { steps: 80, fixRounds: 0 },
};

const validPlan = {
  summary: "One task: the eval's pure core.",
  questions: [],
  out_of_scope: [],
  tasks: [
    {
      id: "t01",
      title: "The eval's pure core",
      depends_on: [],
      files: ["apps/factory/src/eval/"],
      brief: "Add the case format, the scorers and the report.",
      done: ["The core is unit-tested."],
      size: "S",
    },
  ],
};

const overlappingPlan = {
  ...validPlan,
  tasks: [
    ...validPlan.tasks,
    {
      id: "t02",
      title: "The runner",
      depends_on: [],
      files: ["apps/factory/src/eval/score.ts"],
      brief: "Add the runner.",
      done: ["The runner runs."],
      size: "S",
    },
  ],
};

function planOutcome(plan: unknown, finished = true): EvalOutcome {
  return {
    case: "plan-43",
    agent: "plan",
    model: MODEL,
    finished,
    reason: finished ? "" : "the model failed the call",
    plan: { plan, policy: NO_POLICY },
  };
}

function changeOutcome(
  id: string,
  change: ChangeRun | null,
  finished = true,
  agent: "build" | "triage" = "build",
): EvalOutcome {
  return {
    case: id,
    agent,
    model: MODEL,
    finished,
    reason: finished ? "" : "the model failed the call",
    change,
  };
}

const goodChange: ChangeRun = {
  built: true,
  steps: { steps: 40, budget: 175 },
  verdict: "approve",
  ready: true,
};

describe("scoreCase on a plan case", () => {
  it("passes a board that passes validatePlan()", () => {
    expect(scoreCase(planCase, planOutcome(validPlan))).toEqual({
      id: "plan-43",
      agent: "plan",
      model: MODEL,
      known: `board ${BOARD.slice(0, 12)}`,
      criteria: [
        { criterion: "finished", passed: true, reason: "" },
        { criterion: "plan-valid", passed: true, reason: "" },
      ],
      passed: true,
    });
  });

  it("fails plan-valid on the first board that does not pass validatePlan()", () => {
    const score = scoreCase(planCase, planOutcome(overlappingPlan));
    expect(score.passed).toBe(false);
    expect(score.criteria).toEqual([
      { criterion: "finished", passed: true, reason: "" },
      { criterion: "plan-valid", passed: false, reason: expect.stringMatching(/overlap/) },
    ]);
    expect(score.criteria[1]?.reason).toMatch(/^validatePlan\(\) failed: /);
  });

  it("fails every criterion when the run did not finish", () => {
    const score = scoreCase(planCase, planOutcome(validPlan, false));
    expect(score.passed).toBe(false);
    expect(score.criteria).toEqual([
      { criterion: "finished", passed: false, reason: "the model failed the call" },
      { criterion: "plan-valid", passed: false, reason: "the run did not finish" },
    ]);
  });

  it("fails plan-valid when the run recorded no plan", () => {
    const score = scoreCase(planCase, {
      case: "plan-43",
      agent: "plan",
      model: MODEL,
      finished: true,
      reason: "",
      plan: null,
    });
    expect(score.criteria[1]).toEqual({
      criterion: "plan-valid",
      passed: false,
      reason: "the run recorded nothing to score",
    });
  });
});

describe("scoreCase on a build case", () => {
  it("passes a change that was built, approved and ready within its budget", () => {
    expect(scoreCase(buildCase, changeOutcome("build-43-t01", goodChange))).toEqual({
      id: "build-43-t01",
      agent: "build",
      model: MODEL,
      known: `#68 ${BOARD.slice(0, 12)}`,
      criteria: [
        { criterion: "finished", passed: true, reason: "" },
        { criterion: "built-in-budget", passed: true, reason: "" },
        { criterion: "review-verdict", passed: true, reason: "" },
        { criterion: "ready", passed: true, reason: "" },
      ],
      passed: true,
    });
  });

  it("fails built-in-budget when the turn used its whole step budget", () => {
    const score = scoreCase(
      buildCase,
      changeOutcome("build-43-t01", { ...goodChange, steps: { steps: 175, budget: 175 } }),
    );
    expect(score.criteria[1]).toEqual({
      criterion: "built-in-budget",
      passed: false,
      reason: "the turn used its whole 175-step budget",
    });
    expect(score.passed).toBe(false);
  });

  it("fails built-in-budget when the run did not build the change", () => {
    const score = scoreCase(
      buildCase,
      changeOutcome("build-43-t01", { ...goodChange, built: false }),
    );
    expect(score.criteria[1]).toEqual({
      criterion: "built-in-budget",
      passed: false,
      reason: "the run did not build the change",
    });
  });

  it("fails built-in-budget when the run recorded no step count", () => {
    const score = scoreCase(
      buildCase,
      changeOutcome("build-43-t01", { ...goodChange, steps: null }),
    );
    expect(score.criteria[1]).toEqual({
      criterion: "built-in-budget",
      passed: false,
      reason: "the run recorded no step count",
    });
    expect(score.passed).toBe(false);
  });

  it("fails review-verdict when the verdict is not the one a good run ends with", () => {
    const score = scoreCase(
      buildCase,
      changeOutcome("build-43-t01", { ...goodChange, verdict: "request-changes" }),
    );
    expect(score.criteria[2]).toEqual({
      criterion: "review-verdict",
      passed: false,
      reason: "the review's verdict was request-changes, not approve",
    });
  });

  it("fails review-verdict when no review recorded a verdict", () => {
    const score = scoreCase(
      buildCase,
      changeOutcome("build-43-t01", { ...goodChange, verdict: null }),
    );
    expect(score.criteria[2]).toEqual({
      criterion: "review-verdict",
      passed: false,
      reason: "no review recorded a verdict",
    });
  });

  it("fails ready when vp run ready failed on the change", () => {
    const score = scoreCase(
      buildCase,
      changeOutcome("build-43-t01", { ...goodChange, ready: false }),
    );
    expect(score.criteria[3]).toEqual({
      criterion: "ready",
      passed: false,
      reason: "vp run ready failed on the change",
    });
  });

  it("fails every criterion when the run did not finish", () => {
    const score = scoreCase(buildCase, changeOutcome("build-43-t01", null, false));
    expect(score.criteria.map((criterion) => criterion.passed)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(score.criteria[0]?.reason).toBe("the model failed the call");
    expect(score.criteria.slice(1).map((criterion) => criterion.reason)).toEqual([
      "the run did not finish",
      "the run did not finish",
      "the run did not finish",
    ]);
  });
});

describe("scoreCase on a triage case", () => {
  it("scores a fix on the criteria a build's change is scored on", () => {
    expect(CASE_CRITERIA.triage).toEqual(CASE_CRITERIA.build);
    const score = scoreCase(triageCase, changeOutcome("triage-72", goodChange, true, "triage"));
    expect(score.criteria.map((criterion) => criterion.criterion)).toEqual([
      "finished",
      "built-in-budget",
      "review-verdict",
      "ready",
    ]);
    expect(score.passed).toBe(true);
  });
});

describe("scoreCase's pairing", () => {
  it("throws when the outcome is of another case", () => {
    expect(() => scoreCase(planCase, changeOutcome("build-43-t01", goodChange))).toThrow(
      /the outcome is of case build-43-t01, not plan-43/,
    );
  });

  it("throws when the outcome is of another agent", () => {
    const outcome: EvalOutcome = {
      case: "plan-43",
      agent: "build",
      model: MODEL,
      finished: true,
      reason: "",
      change: goodChange,
    };
    expect(() => scoreCase(planCase, outcome)).toThrow(/not a plan run/);
  });

  it("scores every criterion the direction names, once per case", () => {
    expect(CRITERIA).toEqual([
      "finished",
      "plan-valid",
      "built-in-budget",
      "review-verdict",
      "ready",
    ]);
  });
});
