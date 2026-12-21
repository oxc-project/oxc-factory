import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import type { Review } from "../review/report.ts";
import type { ChangeCase, FixCase, PlanCase } from "./case.ts";
import {
  CASE_CRITERIA,
  CRITERIA,
  FIX_CRITERIA,
  scoreCase,
  type ChangeRun,
  type EvalOutcome,
} from "./score.ts";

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

/** A build case whose change took a fix round: one blocking finding, and a suggestion beside it. */
const fixCase: FixCase = {
  ...buildCase,
  id: "build-43-t01-f1",
  fix: {
    pullRequest: 68,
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
  },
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

function planOutcome(plan: unknown, finished = true, loads: readonly string[] = []): EvalOutcome {
  return {
    case: "plan-43",
    agent: "plan",
    model: MODEL,
    finished,
    reason: finished ? "" : "the model failed the call",
    plan: { plan, policy: NO_POLICY, loads },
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
  loads: [],
  steps: { steps: 40, budget: 175 },
  verdict: "approve",
  fix: null,
  ready: true,
};

/** A re-review of the fix-round case: the review the model returned, with its judgements. */
function reReview(
  previous: NonNullable<Review["previous"]>,
  findings: Review["findings"] = [],
): Review {
  return { verdict: "approve", summary: "The round resolved it.", findings, checks: [], previous };
}

const RESOLVED = [{ finding: 1, state: "resolved" as const, reason: "The rule now says it." }];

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
        { criterion: "skills-loaded", passed: true, reason: "" },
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
      { criterion: "skills-loaded", passed: true, reason: "" },
    ]);
    expect(score.criteria[1]?.reason).toMatch(/^validatePlan\(\) failed: /);
  });

  it("fails every criterion when the run did not finish", () => {
    const score = scoreCase(planCase, planOutcome(validPlan, false));
    expect(score.passed).toBe(false);
    expect(score.criteria).toEqual([
      { criterion: "finished", passed: false, reason: "the model failed the call" },
      { criterion: "plan-valid", passed: false, reason: "the run did not finish" },
      { criterion: "skills-loaded", passed: false, reason: "the run did not finish" },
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
        { criterion: "skills-loaded", passed: true, reason: "" },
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
    expect(score.criteria[4]).toEqual({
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
      false,
    ]);
    expect(score.criteria[0]?.reason).toBe("the model failed the call");
    expect(score.criteria.slice(1).map((criterion) => criterion.reason)).toEqual([
      "the run did not finish",
      "the run did not finish",
      "the run did not finish",
      "the run did not finish",
    ]);
  });
});

describe("scoreCase on a fix-round case", () => {
  it("passes a re-review that resolves every finding and raises no blocking finding", () => {
    const score = scoreCase(
      fixCase,
      changeOutcome("build-43-t01-f1", {
        ...goodChange,
        fix: reReview(RESOLVED),
      }),
    );
    expect(score.criteria.map((criterion) => criterion.criterion)).toEqual(FIX_CRITERIA);
    expect(score.criteria.map((criterion) => criterion.passed)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(score.passed).toBe(true);
  });

  it("fails findings-resolved when the re-review leaves a finding open", () => {
    const score = scoreCase(
      fixCase,
      changeOutcome("build-43-t01-f1", {
        ...goodChange,
        fix: reReview([
          { finding: 1, state: "still-open", reason: "The rule still says the old thing." },
        ]),
      }),
    );
    expect(score.criteria[3]).toEqual({
      criterion: "findings-resolved",
      passed: false,
      reason:
        "the re-review left finding 1 (AGENTS.md:237) open: The rule still says the old thing.",
    });
    expect(score.passed).toBe(false);
  });

  it("fails findings-resolved when the re-review leaves a blocking finding unjudged", () => {
    const score = scoreCase(
      fixCase,
      changeOutcome("build-43-t01-f1", {
        ...goodChange,
        fix: reReview([]),
      }),
    );
    expect(score.criteria[3]).toEqual({
      criterion: "findings-resolved",
      passed: false,
      reason: "the re-review left finding 1 (AGENTS.md:237) open: not judged by the re-review",
    });
  });

  it("counts a recorded suggestion the re-review did not judge as unresolved", () => {
    // A review with nothing blocking records its suggestions as the findings to fix.
    const suggestionOnly: FixCase = {
      ...fixCase,
      fix: {
        ...fixCase.fix,
        review: {
          summary: "One suggestion.",
          findings: [
            { path: "AGENTS.md", line: 139, severity: "suggestion", body: "Name the new test." },
          ],
        },
      },
    };
    const score = scoreCase(
      suggestionOnly,
      changeOutcome("build-43-t01-f1", {
        ...goodChange,
        fix: reReview([]),
      }),
    );
    expect(score.criteria[3]).toEqual({
      criterion: "findings-resolved",
      passed: false,
      reason: "the re-review judged 0 of the 1 findings",
    });
  });

  it("fails findings-resolved when no re-review recorded a review", () => {
    const score = scoreCase(fixCase, changeOutcome("build-43-t01-f1", goodChange));
    expect(score.criteria[3]).toEqual({
      criterion: "findings-resolved",
      passed: false,
      reason: "no re-review recorded a review",
    });
    expect(score.criteria[4]).toEqual({
      criterion: "no-new-blocking",
      passed: false,
      reason: "no re-review recorded a review",
    });
  });

  it("fails no-new-blocking for a blocking finding the round's review did not record", () => {
    const score = scoreCase(
      fixCase,
      changeOutcome("build-43-t01-f1", {
        ...goodChange,
        verdict: "request-changes",
        fix: reReview(RESOLVED, [
          { path: "src/eval/score.ts", line: 12, severity: "blocking", body: "This loses a case." },
        ]),
      }),
    );
    expect(score.criteria[4]).toEqual({
      criterion: "no-new-blocking",
      passed: false,
      reason: "the re-review raised a new blocking finding at src/eval/score.ts:12",
    });
  });

  it("counts a recorded finding reported again as open as judged, not as a new blocking one", () => {
    const score = scoreCase(
      fixCase,
      changeOutcome("build-43-t01-f1", {
        ...goodChange,
        verdict: "request-changes",
        fix: reReview(RESOLVED, [
          { path: "AGENTS.md", line: 237, severity: "blocking", body: "The build rule is stale." },
        ]),
      }),
    );
    expect(score.criteria[4]).toEqual({ criterion: "no-new-blocking", passed: true, reason: "" });
  });

  it("fails the fix criteria, not the verdict, when the run did not finish", () => {
    const score = scoreCase(fixCase, changeOutcome("build-43-t01-f1", null, false));
    expect(score.criteria.map((criterion) => criterion.passed)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(score.criteria[3]?.reason).toBe("the run did not finish");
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
      "skills-loaded",
      "ready",
    ]);
    expect(score.passed).toBe(true);
  });
});

describe("scoreCase on skills-loaded", () => {
  /** The build case, expecting exactly the skills `loads` names. */
  function expecting(loads: readonly string[]): ChangeCase {
    return { ...buildCase, expected: { kind: "change", verdict: "approve", loads } };
  }

  it("passes when the turn loaded exactly the skills the case expects", () => {
    const score = scoreCase(
      expecting(["workers-test"]),
      changeOutcome("build-43-t01", { ...goodChange, loads: ["workers-test"] }),
    );
    expect(score.criteria.find((one) => one.criterion === "skills-loaded")).toEqual({
      criterion: "skills-loaded",
      passed: true,
      reason: "",
    });
    expect(score.passed).toBe(true);
  });

  it("fails a run that loads everything the case does not expect", () => {
    const score = scoreCase(
      expecting([]),
      changeOutcome("build-43-t01", { ...goodChange, loads: ["workers-test", "lint"] }),
    );
    expect(score.criteria.find((one) => one.criterion === "skills-loaded")).toEqual({
      criterion: "skills-loaded",
      passed: false,
      reason: "the turn loaded lint, workers-test; the case expects (none)",
    });
    expect(score.passed).toBe(false);
  });

  it("fails a superset and a missing load, since the set must be equal", () => {
    const extra = scoreCase(
      expecting(["workers-test"]),
      changeOutcome("build-43-t01", { ...goodChange, loads: ["lint", "workers-test"] }),
    );
    expect(extra.criteria.find((one) => one.criterion === "skills-loaded")?.reason).toBe(
      "the turn loaded lint, workers-test; the case expects workers-test",
    );
    const missing = scoreCase(
      expecting(["workers-test"]),
      changeOutcome("build-43-t01", { ...goodChange, loads: [] }),
    );
    expect(missing.criteria.find((one) => one.criterion === "skills-loaded")?.reason).toBe(
      "the turn loaded (none); the case expects workers-test",
    );
  });

  it("counts a skill loaded twice in a turn once", () => {
    const score = scoreCase(
      expecting(["workers-test"]),
      changeOutcome("build-43-t01", { ...goodChange, loads: ["workers-test", "workers-test"] }),
    );
    expect(score.criteria.find((one) => one.criterion === "skills-loaded")?.passed).toBe(true);
  });

  it("scores a plan case on the loads before its report", () => {
    const entry: PlanCase = { ...planCase, expected: { kind: "plan", loads: ["workers-test"] } };
    const loaded = scoreCase(entry, planOutcome(validPlan, true, ["workers-test"]));
    expect(loaded.criteria[2]).toEqual({ criterion: "skills-loaded", passed: true, reason: "" });
    const none = scoreCase(entry, planOutcome(validPlan));
    expect(none.criteria[2]).toEqual({
      criterion: "skills-loaded",
      passed: false,
      reason: "the turn loaded (none); the case expects workers-test",
    });
  });

  it("scores a fix-round case on its own fix turn's loads", () => {
    const entry: FixCase = {
      ...fixCase,
      expected: { kind: "change", verdict: "approve", loads: [] },
    };
    const score = scoreCase(
      entry,
      changeOutcome("build-43-t01-f1", {
        ...goodChange,
        loads: ["workers-test"],
        fix: reReview(RESOLVED),
      }),
    );
    expect(score.criteria.find((one) => one.criterion === "skills-loaded")).toEqual({
      criterion: "skills-loaded",
      passed: false,
      reason: "the turn loaded workers-test; the case expects (none)",
    });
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
      "findings-resolved",
      "no-new-blocking",
      "skills-loaded",
      "ready",
    ]);
  });

  it("scores a fix-round case on its findings, and every other change case without them", () => {
    expect(CASE_CRITERIA.build).not.toContain("findings-resolved");
    expect(CASE_CRITERIA.triage).not.toContain("no-new-blocking");
    expect(FIX_CRITERIA).toEqual([
      "finished",
      "built-in-budget",
      "review-verdict",
      "findings-resolved",
      "no-new-blocking",
      "skills-loaded",
      "ready",
    ]);
  });
});
