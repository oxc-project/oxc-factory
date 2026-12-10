import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import type { EvalCase, PlanCase } from "./case.ts";
import type { EvalModel, EvalModelStep, EvalTools } from "./harness.ts";
import {
  DEFAULT_OUT,
  USAGE,
  buildRunReport,
  invalidPolicyScore,
  parseArgs,
  renderRun,
  renderRunJson,
  runPlanCase,
  selectCases,
} from "./run.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const FACTORY = "fedcba9876543210fedcba9876543210fedcba98";

/** A plan the plan step's schema and `validatePlan()` both take. */
const PLAN = {
  summary: "Add the eval's runner.",
  tasks: [
    {
      id: "t01",
      title: "The runner",
      depends_on: [],
      files: ["src/eval/"],
      brief: "Add the runner.",
      done: ["`vp run ready` passes."],
      size: "S",
    },
  ],
  questions: [],
  out_of_scope: [],
};

function planCase(id = "plan-121"): PlanCase {
  return {
    id,
    agent: "plan",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 121,
      title: "The eval runner",
      body: "Measure a model, prompt or limit change before it ships.",
    },
    expected: { kind: "plan" },
    caps: { steps: 40, fixRounds: 0 },
  };
}

function buildCase(): EvalCase {
  return {
    id: "build-121-t05",
    agent: "build",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 121,
      title: "The eval runner",
      body: "Measure a model, prompt or limit change before it ships.",
      board: FACTORY,
      task: "t05",
    },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 175, fixRounds: 2 },
  };
}

/** Tools a scripted model never calls: the plan cases here report without reading. */
const UNUSED_TOOLS: EvalTools = {
  async runCommand() {
    throw new Error("the scripted model ran no command");
  },
  async writeFile() {
    throw new Error("the scripted model wrote no file");
  },
  async fetchUrl() {
    throw new Error("the scripted model fetched nothing");
  },
};

function scripted(steps: readonly EvalModelStep[]): EvalModel {
  let next = 0;
  return {
    async call() {
      const step = steps[next];
      next += 1;
      if (step === undefined) throw new Error("the scripted model ran out of steps");
      return step;
    },
  };
}

function report(plan: unknown): EvalModelStep {
  return { text: "", toolCalls: [{ id: "c1", name: "report_plan", input: plan }] };
}

const RUN = {
  model: "@cf/zai-org/glm-5.3",
  client: scripted([report(PLAN)]),
  tools: UNUSED_TOOLS,
  policy: NO_POLICY,
  root: ["src/", "package.json"],
  skill: "# Plan",
};

describe("parseArgs", () => {
  it("reads the model, and defaults the rest", () => {
    expect(parseArgs(["--model", "@cf/zai-org/glm-5.3"])).toEqual({
      ok: true,
      args: { model: "@cf/zai-org/glm-5.3", case: null, limit: null, out: DEFAULT_OUT },
    });
  });

  it("reads a case, a step limit and an output directory", () => {
    expect(
      parseArgs(["--model", "m", "--case", "plan-121", "--limit", "60", "--out", "out"]),
    ).toEqual({ ok: true, args: { model: "m", case: "plan-121", limit: 60, out: "out" } });
  });

  it("needs a model", () => {
    const parsed = parseArgs([]);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(USAGE);
  });

  it("refuses an unknown flag, a missing value and a limit that is not a whole number of steps", () => {
    expect(parseArgs(["--model", "m", "--verbose"]).ok).toBe(false);
    expect(parseArgs(["--model"]).ok).toBe(false);
    expect(parseArgs(["--model", "m", "--limit", "0"]).ok).toBe(false);
    expect(parseArgs(["--model", "m", "--limit", "2.5"]).ok).toBe(false);
    expect(parseArgs(["--model", "m", "--case"]).ok).toBe(false);
  });
});

describe("selectCases", () => {
  it("runs every plan case when no case is named, and skips the others", () => {
    const cases = [planCase("plan-a"), buildCase(), planCase("plan-b")];
    expect(selectCases(cases, null)).toEqual({
      ok: true,
      run: [planCase("plan-a"), planCase("plan-b")],
      skipped: [
        { case: "build-121-t05", reason: "the harness runs plan cases only: this is a build case" },
      ],
    });
  });

  it("runs the one case it names", () => {
    const selected = selectCases([planCase("plan-a"), planCase("plan-b")], "plan-b");
    expect(selected.ok).toBe(true);
    if (selected.ok) expect(selected.run.map((entry) => entry.id)).toEqual(["plan-b"]);
  });

  it("refuses a case that is not loaded, and one the harness does not run", () => {
    const missing = selectCases([planCase()], "plan-nope");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("there is no case");

    const build = selectCases([buildCase()], "build-121-t05");
    expect(build.ok).toBe(false);
    if (!build.ok) expect(build.error).toContain("runs plan cases only");
  });
});

describe("runPlanCase", () => {
  it("scores a plan the planner reported first time as finished and plan-valid", async () => {
    const score = await runPlanCase(planCase(), RUN);
    expect(score.id).toBe("plan-121");
    expect(score.model).toBe(RUN.model);
    expect(score.criteria).toEqual([
      { criterion: "finished", passed: true, reason: "" },
      { criterion: "plan-valid", passed: true, reason: "" },
    ]);
    expect(score.passed).toBe(true);
  });

  it("scores a plan the factory would refuse as unfinished", async () => {
    const score = await runPlanCase(planCase(), {
      ...RUN,
      client: scripted([{ text: "I could not read the code.", toolCalls: [] }]),
      limit: 1,
    });
    expect(score.passed).toBe(false);
    expect(score.criteria[0]).toEqual({
      criterion: "finished",
      passed: false,
      reason: "the turn used its whole 1-step budget without returning the plan",
    });
    expect(score.criteria[1]?.passed).toBe(false);
  });

  it("checks a task's files against a root whose directories keep their trailing /", async () => {
    const score = await runPlanCase(planCase(), {
      ...RUN,
      root: ["apps/", "src/", "package.json"],
      client: scripted([report({ ...PLAN, tasks: [{ ...PLAN.tasks[0], files: ["appps/src/"] }] })]),
    });
    expect(score.criteria[0]?.passed).toBe(true);
    expect(score.criteria[1]).toEqual({
      criterion: "plan-valid",
      passed: false,
      reason: expect.stringContaining("did you mean apps/?"),
    });
  });

  it("scores a plan that breaks validatePlan() as finished but not plan-valid", async () => {
    const score = await runPlanCase(planCase(), {
      ...RUN,
      client: scripted([report({ ...PLAN, tasks: [{ ...PLAN.tasks[0], files: ["/absolute/"] }] })]),
    });
    expect(score.criteria[0]?.passed).toBe(true);
    expect(score.criteria[1]?.passed).toBe(false);
    expect(score.criteria[1]?.reason).toContain("validatePlan() failed");
  });
});

describe("invalidPolicyScore", () => {
  it("scores a run that could not start, with the policy's error", () => {
    const score = invalidPolicyScore(planCase(), RUN.model, "not JSON");
    expect(score.passed).toBe(false);
    expect(score.criteria[0]).toEqual({
      criterion: "finished",
      passed: false,
      reason: "the policy at the case's commit is invalid: not JSON",
    });
  });
});

describe("the run's report", () => {
  it("names the model, the case and the factory's commit", async () => {
    const score = await runPlanCase(planCase(), { ...RUN, client: scripted([report(PLAN)]) });
    const runReport = buildRunReport({
      factory: FACTORY,
      scores: [score],
      skipped: [{ case: "build-121-t05", reason: "the harness runs plan cases only" }],
      name: "the run",
    });
    const markdown = renderRun(runReport);
    expect(markdown).toContain("# Eval report: the run");
    expect(markdown).toContain(`Factory commit: \`${FACTORY}\``);
    expect(markdown).toContain(`## ${RUN.model}`);
    expect(markdown).toContain("| plan-121 | plan |");
    expect(markdown).toContain("- build-121-t05: the harness runs plan cases only");

    const json: unknown = JSON.parse(renderRunJson(runReport));
    expect(json).toMatchObject({
      factory: FACTORY,
      run: "the run",
      models: [{ model: RUN.model, cases: [{ id: "plan-121", passed: true }] }],
      skipped: [{ case: "build-121-t05" }],
    });
  });
});
