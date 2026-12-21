import { Bash } from "just-bash";
import { describe, expect, it } from "vite-plus/test";
import { STEP_BUDGETS } from "../build/budget.ts";
import type { Board } from "../plan/board.ts";
import { NO_POLICY } from "../policy.ts";
import type { BuildCase, EvalCase, FixCase, PlanCase, TriageCase } from "./case.ts";
import { CHANGE_BASE_REF, type ChangeDiff, caseBugBoard } from "./change.ts";
import { clonePath, commandResult } from "./workspace.ts";
import type { EvalModel, EvalModelRequest, EvalModelStep, EvalTools } from "./harness.ts";
import { FIX_CRITERIA } from "./score.ts";
import {
  DEFAULT_OUT,
  USAGE,
  buildRunReport,
  invalidPolicyScore,
  parseArgs,
  renderRun,
  renderRunJson,
  runChangeCase,
  runPlanCase,
  selectCases,
  unrunnableScore,
} from "./run.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const FACTORY = "fedcba9876543210fedcba9876543210fedcba98";
const HEAD = "89abcdef0123456789abcdef0123456789abcdef";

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

/** A board a build case builds: one task, of a size the implement budget reads. */
const BOARD: Board = {
  version: 1,
  repo: "oxc-project/oxc-factory",
  issue: 121,
  direction: { title: "The eval runner", sha256: "", updated_at: "" },
  base_sha: COMMIT,
  plan_run: "run-1",
  planned_at: "2026-01-01T00:00:00Z",
  summary: "Measure a model, prompt or limit change before it ships.",
  questions: [],
  out_of_scope: [],
  answers: [],
  replan: false,
  answers_read_through: 0,
  tasks: [
    {
      id: "t06",
      title: "Build and triage cases in the eval runner",
      depends_on: [],
      files: ["apps/factory/src/eval/"],
      brief: "Add the implement and fix turns to the eval.",
      done: ["`vp run ready` passes."],
      size: "M",
      build: "factory",
      merge: "person",
    },
  ],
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
    known: { kind: "board", board: HEAD },
    expected: { kind: "plan" },
    caps: { steps: 40, fixRounds: 0 },
  };
}

function buildCase(id = "build-121-t06"): BuildCase {
  return {
    id,
    agent: "build",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 121,
      title: "The eval runner",
      body: "Measure a model, prompt or limit change before it ships.",
      board: HEAD,
      task: "t06",
    },
    known: { kind: "merge", pullRequest: 112, mergeCommit: HEAD },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 60, fixRounds: 2 },
  };
}

/** A build case whose change took a fix round: one blocking finding on the head it starts from. */
function fixCase(id = "build-121-t06-f1"): FixCase {
  return {
    ...buildCase(),
    id,
    fix: {
      pullRequest: 112,
      head: HEAD,
      review: {
        summary: "One rule is stale.",
        findings: [
          { path: "AGENTS.md", line: 237, severity: "blocking", body: "The build rule is stale." },
        ],
      },
    },
  };
}

function triageCase(id = "triage-107"): TriageCase {
  return {
    id,
    agent: "triage",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 107,
      title: "The gate fails on a missing lockfile entry",
      body: "`vp run ready` fails on a fresh clone since #101.",
    },
    known: { kind: "merge", pullRequest: 74, mergeCommit: HEAD },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 80, fixRounds: 0 },
  };
}

/** A skill a case carries, as `CaseSkill` states it. */
const CASE_SKILL = {
  name: "workers-test",
  description: "Write a Workers-runtime test in workerd.",
  body: "# Workers-runtime tests\n\nDrive the real Worker with the fakes.",
};

/** Tools a scripted model never calls: the cases here report without reading. */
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

/** A scripted model that keeps what it was asked, for the prompt a turn was given. */
function recording(steps: readonly EvalModelStep[]): {
  model: EvalModel;
  requests: EvalModelRequest[];
} {
  const requests: EvalModelRequest[] = [];
  let next = 0;
  return {
    requests,
    model: {
      async call(request) {
        requests.push({ ...request, messages: [...request.messages] });
        const step = steps[next];
        next += 1;
        if (step === undefined) throw new Error("the scripted model ran out of steps");
        return step;
      },
    },
  };
}

/**
 * A temporary clone: an in-memory workspace with a real bash (`just-bash`), so a change turn's
 * tools run commands and write files as they do in a clone, without a disk and without the
 * network. It reuses the clone's path rule and the command result's shape (`workspace.ts`), as
 * `harness.test.ts` does.
 */
function temporaryClone(files: Record<string, string> = {}) {
  const bash = new Bash({ files, cwd: "/workspace" });
  const tools: EvalTools = {
    async runCommand(command) {
      const result = await bash.exec(command);
      return commandResult(result.exitCode, result.stdout, result.stderr);
    },
    async writeFile(path, content) {
      const target = clonePath("/workspace", path);
      await bash.writeFile(target, content);
      return `Wrote ${target}`;
    },
    async fetchUrl() {
      throw new Error("the test must not reach the network");
    },
  };
  return { bash, tools };
}

function callStep(name: string, input: unknown): EvalModelStep {
  return { text: "", toolCalls: [{ id: "c1", name, input }] };
}

function report(plan: unknown): EvalModelStep {
  return { text: "", toolCalls: [{ id: "c1", name: "report_plan", input: plan }] };
}

function buildReportStep(input: unknown): EvalModelStep {
  return { text: "", toolCalls: [{ id: "c1", name: "think_final_answer", input }] };
}

function reviewStep(input: unknown): EvalModelStep {
  return { text: "", toolCalls: [{ id: "c1", name: "think_final_answer", input }] };
}

const BUILD_REPORT = {
  implemented: true,
  reason: "",
  summary: "Adds the implement turn to the eval.",
  tests: ["src/eval/change.test.ts"],
};

const REVIEW = {
  verdict: "approve",
  summary: "The change does what the task asks.",
  findings: [],
  checks: ["vp run ready"],
};

const DIFF: ChangeDiff = {
  files: [{ path: "src/eval/change.ts", status: "added", additions: 40, deletions: 0 }],
  baseSha: COMMIT,
  headSha: HEAD,
  baseRef: CHANGE_BASE_REF,
};

const READY = { passed: true, log: "Exit code: 0" };

const RUN = {
  model: "@cf/zai-org/glm-5.3",
  client: scripted([report(PLAN)]),
  tools: UNUSED_TOOLS,
  policy: NO_POLICY,
  root: ["src/", "package.json"],
  skill: "# Plan",
};

const CHANGE_RUN = {
  model: RUN.model,
  tools: UNUSED_TOOLS,
  skill: "# Build",
  reviewSkill: "# Review",
  board: BOARD,
  diff: async () => DIFF,
  ready: async () => READY,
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
  it("runs every loaded case when no case is named, whichever agent's it is", () => {
    const cases: EvalCase[] = [planCase("plan-a"), buildCase(), triageCase(), planCase("plan-b")];
    expect(selectCases(cases, null)).toEqual({
      ok: true,
      run: [planCase("plan-a"), buildCase(), triageCase(), planCase("plan-b")],
    });
  });

  it("runs the one case it names", () => {
    const selected = selectCases([planCase("plan-a"), buildCase("build-a")], "build-a");
    expect(selected.ok).toBe(true);
    if (selected.ok) expect(selected.run.map((entry) => entry.id)).toEqual(["build-a"]);
  });

  it("refuses a case that is not loaded", () => {
    const missing = selectCases([planCase()], "plan-nope");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("there is no case");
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
      { criterion: "skills-loaded", passed: true, reason: "" },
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

describe("runChangeCase", () => {
  it("scores a build turn that built within its steps, passed ready and was approved", async () => {
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([buildReportStep(BUILD_REPORT), reviewStep(REVIEW)]),
    });
    expect(score.id).toBe("build-121-t06");
    expect(score.agent).toBe("build");
    expect(score.criteria).toEqual([
      { criterion: "finished", passed: true, reason: "" },
      { criterion: "built-in-budget", passed: true, reason: "" },
      { criterion: "review-verdict", passed: true, reason: "" },
      { criterion: "skills-loaded", passed: true, reason: "" },
      { criterion: "ready", passed: true, reason: "" },
    ]);
    expect(score.passed).toBe(true);
  });

  it("runs a triage case's implement turn on its bug board", async () => {
    const score = await runChangeCase(triageCase(), {
      ...CHANGE_RUN,
      board: caseBugBoard(triageCase()),
      client: scripted([buildReportStep(BUILD_REPORT), reviewStep(REVIEW)]),
    });
    expect(score.agent).toBe("triage");
    expect(score.passed).toBe(true);
  });

  it("fails built-in-budget for a report returned on the budget's last step", async () => {
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([buildReportStep(BUILD_REPORT), reviewStep(REVIEW)]),
      limit: 1,
    });
    expect(score.criteria[1]).toEqual({
      criterion: "built-in-budget",
      passed: false,
      reason: "the turn used its whole 1-step budget",
    });
    expect(score.passed).toBe(false);
  });

  it("fails ready when vp run ready fails in the clone", async () => {
    let ran = 0;
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([buildReportStep(BUILD_REPORT), reviewStep(REVIEW)]),
      ready: async () => {
        ran += 1;
        return { passed: false, log: "Exit code: 1\nstdout:\nvp check failed" };
      },
    });
    expect(ran).toBe(1);
    expect(score.criteria[4]).toEqual({
      criterion: "ready",
      passed: false,
      reason: "vp run ready failed on the change",
    });
    expect(score.passed).toBe(false);
  });

  it("fails review-verdict when the review's verdict is not the case's", async () => {
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([
        buildReportStep(BUILD_REPORT),
        reviewStep({ ...REVIEW, verdict: "request-changes" }),
      ]),
    });
    expect(score.criteria[2]).toEqual({
      criterion: "review-verdict",
      passed: false,
      reason: "the review's verdict was request-changes, not approve",
    });
  });

  it("records no verdict when the review's report does not match its schema", async () => {
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([buildReportStep(BUILD_REPORT), reviewStep({ verdict: "ship it" })]),
    });
    expect(score.criteria[2]).toEqual({
      criterion: "review-verdict",
      passed: false,
      reason: "no review recorded a verdict",
    });
  });

  it("verifies and reviews nothing when the turn reported the task not built", async () => {
    let called = 0;
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([
        buildReportStep({ ...BUILD_REPORT, implemented: false, reason: "the task is too big" }),
      ]),
      diff: async () => {
        called += 1;
        return DIFF;
      },
      ready: async () => {
        called += 1;
        return READY;
      },
    });
    expect(called).toBe(0);
    expect(score.criteria).toEqual([
      { criterion: "finished", passed: true, reason: "" },
      { criterion: "built-in-budget", passed: false, reason: "the run did not build the change" },
      { criterion: "review-verdict", passed: false, reason: "no review recorded a verdict" },
      { criterion: "skills-loaded", passed: true, reason: "" },
      { criterion: "ready", passed: false, reason: "vp run ready failed on the change" },
    ]);
  });

  it("scores a turn that ended without a report as unfinished, with why", async () => {
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([{ text: "I will start reading.", toolCalls: [] }]),
    });
    expect(score.criteria[0]).toEqual({
      criterion: "finished",
      passed: false,
      reason: "the turn answered with text alone, without calling think_final_answer",
    });
    expect(score.passed).toBe(false);
  });

  it("scores a report the agent's schema refuses as unfinished", async () => {
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([buildReportStep({ implemented: "yes" })]),
    });
    expect(score.criteria[0]?.passed).toBe(false);
    expect(score.criteria[0]?.reason).toContain("does not match its schema");
  });

  it("scores a case whose board has no task as one that could not run", async () => {
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      board: { ...BOARD, tasks: [] },
      client: scripted([]),
    });
    expect(score.criteria[0]).toEqual({
      criterion: "finished",
      passed: false,
      reason: "the case's board has no task t06",
    });
  });

  it("runs a build turn under the implement budget of the task's size, not the case's cap", async () => {
    // The case caps the turn at 60 steps; the board's task is M, so the turn has STEP_BUDGETS.M.
    const { model, requests } = recording([buildReportStep(BUILD_REPORT), reviewStep(REVIEW)]);
    const score = await runChangeCase(buildCase(), { ...CHANGE_RUN, client: model });
    expect(score.criteria[1]?.passed).toBe(true);
    const prompt = requests[0]?.messages[0];
    expect(prompt?.role === "user" ? prompt.text : "").toContain(
      `You have ${STEP_BUDGETS.M} tool steps for this turn`,
    );
  });

  it("lets --limit override the budget the turn would run under", async () => {
    const { model, requests } = recording([buildReportStep(BUILD_REPORT), reviewStep(REVIEW)]);
    await runChangeCase(buildCase(), { ...CHANGE_RUN, client: model, limit: 20 });
    const prompt = requests[0]?.messages[0];
    expect(prompt?.role === "user" ? prompt.text : "").toContain(
      "You have 20 tool steps for this turn",
    );
  });
});

describe("runChangeCase on a case's skills", () => {
  it("scores the turn's loads against the case's expected loads", async () => {
    const entry: BuildCase = {
      ...buildCase(),
      skills: [CASE_SKILL],
      expected: { kind: "change", verdict: "approve", loads: ["workers-test"] },
    };
    const { model, requests } = recording([
      callStep("load_skill", { name: "workers-test" }),
      buildReportStep(BUILD_REPORT),
      reviewStep(REVIEW),
    ]);
    const score = await runChangeCase(entry, { ...CHANGE_RUN, client: model });
    expect(score.criteria.find((one) => one.criterion === "skills-loaded")).toEqual({
      criterion: "skills-loaded",
      passed: true,
      reason: "",
    });
    expect(score.passed).toBe(true);
    const prompt = requests[0]?.messages[0];
    const text = prompt?.role === "user" ? prompt.text : "";
    expect(text).toContain("<skills>");
    expect(text).toContain(`- workers-test: ${CASE_SKILL.description}`);
    const loaded = requests[1]?.messages.at(-1);
    expect(loaded?.role === "tool" ? loaded.result : "").toContain(CASE_SKILL.body);
  });

  it("fails a run that loads a skill the case does not expect", async () => {
    const entry: BuildCase = {
      ...buildCase(),
      skills: [CASE_SKILL],
      expected: { kind: "change", verdict: "approve", loads: [] },
    };
    const score = await runChangeCase(entry, {
      ...CHANGE_RUN,
      client: scripted([
        callStep("load_skill", { name: "workers-test" }),
        buildReportStep(BUILD_REPORT),
        reviewStep(REVIEW),
      ]),
    });
    expect(score.criteria.find((one) => one.criterion === "skills-loaded")).toEqual({
      criterion: "skills-loaded",
      passed: false,
      reason: "the turn loaded workers-test; the case expects (none)",
    });
    expect(score.passed).toBe(false);
  });
});

describe("runChangeCase on a fix-round case", () => {
  it("runs the recorded round's fix turn, then scores the re-review's findings", async () => {
    const { model, requests } = recording([
      buildReportStep(BUILD_REPORT),
      reviewStep({
        ...REVIEW,
        previous: [{ finding: 1, state: "resolved", reason: "The rule now says it." }],
      }),
    ]);
    const score = await runChangeCase(fixCase(), { ...CHANGE_RUN, client: model });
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
    const turn = requests[0]?.messages[0];
    expect(turn?.role === "user" ? turn.text : "").toContain("This is a fix round.");
    expect(turn?.role === "user" ? turn.text : "").toContain("The build rule is stale.");
    // The re-review is asked to judge the finding, as a round's re-review is.
    const review = requests[1]?.messages[0];
    expect(review?.role === "user" ? review.text : "").toContain("1. blocking AGENTS.md:237");
  });

  it("scores a re-review that leaves the finding open as not resolving it", async () => {
    const score = await runChangeCase(fixCase(), {
      ...CHANGE_RUN,
      client: scripted([
        buildReportStep(BUILD_REPORT),
        reviewStep({
          ...REVIEW,
          verdict: "request-changes",
          findings: [
            {
              path: "AGENTS.md",
              line: 237,
              severity: "blocking",
              body: "The build rule is stale.",
            },
          ],
          previous: [{ finding: 1, state: "still-open", reason: "It still says the old thing." }],
        }),
      ]),
    });
    expect(score.criteria[2]).toEqual({
      criterion: "review-verdict",
      passed: false,
      reason: "the review's verdict was request-changes, not approve",
    });
    expect(score.criteria[3]?.criterion).toBe("findings-resolved");
    expect(score.criteria[3]?.passed).toBe(false);
    expect(score.criteria[4]).toEqual({
      criterion: "no-new-blocking",
      passed: true,
      reason: "",
    });
    expect(score.passed).toBe(false);
  });

  it("runs the review's calls through the tools it is given for them", async () => {
    let commands = 0;
    const reviewTools: EvalTools = {
      ...UNUSED_TOOLS,
      async runCommand() {
        commands += 1;
        return "Exit code: 0";
      },
    };
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([
        buildReportStep(BUILD_REPORT),
        callStep("run_command", { command: "git diff origin/main...HEAD" }),
        reviewStep(REVIEW),
      ]),
      reviewTools,
    });
    expect(commands).toBe(1);
    expect(score.passed).toBe(true);
  });
});

describe("invalidPolicyScore and unrunnableScore", () => {
  it("scores a plan case that could not start, with the policy's error", () => {
    const score = invalidPolicyScore(planCase(), RUN.model, "not JSON");
    expect(score.passed).toBe(false);
    expect(score.criteria[0]).toEqual({
      criterion: "finished",
      passed: false,
      reason: "the policy at the case's commit is invalid: not JSON",
    });
  });

  it("scores a change case that could not start, with its reason", () => {
    const score = unrunnableScore(buildCase(), RUN.model, "the board fails its checks");
    expect(score.agent).toBe("build");
    expect(score.criteria[0]).toEqual({
      criterion: "finished",
      passed: false,
      reason: "the board fails its checks",
    });
  });
});

describe("the run's report", () => {
  it("names the model, the case and the factory's commit, and serves every agent's case", async () => {
    const plan = await runPlanCase(planCase(), { ...RUN, client: scripted([report(PLAN)]) });
    const build = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: scripted([buildReportStep(BUILD_REPORT), reviewStep(REVIEW)]),
    });
    const triage = await runChangeCase(triageCase(), {
      ...CHANGE_RUN,
      board: caseBugBoard(triageCase()),
      client: scripted([buildReportStep(BUILD_REPORT), reviewStep(REVIEW)]),
    });
    const runReport = buildRunReport({
      factory: FACTORY,
      scores: [plan, build, triage],
      name: "the run",
    });
    const markdown = renderRun(runReport);
    expect(markdown).toContain("# Eval report: the run");
    expect(markdown).toContain(`Factory commit: \`${FACTORY}\``);
    expect(markdown).toContain(`## ${RUN.model}`);
    expect(markdown).toContain("| plan-121 | plan |");
    expect(markdown).toContain("| build-121-t06 | build |");
    expect(markdown).toContain("| triage-107 | triage |");

    const json: unknown = JSON.parse(renderRunJson(runReport));
    expect(json).toMatchObject({
      factory: FACTORY,
      run: "the run",
      models: [
        {
          model: RUN.model,
          cases: [
            { id: "build-121-t06", passed: true },
            { id: "plan-121", passed: true },
            { id: "triage-107", passed: true },
          ],
        },
      ],
    });
  });
});

describe("runChangeCase in a temporary clone", () => {
  it("runs the turn's tools there, then vp run ready on what it left, and scores both", async () => {
    const clone = temporaryClone({ "/workspace/src/flag.ts": "export const flag = true;\n" });
    const { model, requests } = recording([
      callStep("run_command", { command: "cat src/flag.ts" }),
      callStep("write_file", { path: "src/eval/case.ts", content: "export const ran = true;\n" }),
      buildReportStep(BUILD_REPORT),
      reviewStep(REVIEW),
    ]);
    let readyRuns = 0;
    const score = await runChangeCase(buildCase(), {
      ...CHANGE_RUN,
      client: model,
      tools: clone.tools,
      diff: async () => ({
        files: [{ path: "src/eval/case.ts", status: "added", additions: 1, deletions: 0 }],
        baseSha: COMMIT,
        headSha: HEAD,
        baseRef: CHANGE_BASE_REF,
      }),
      ready: async () => {
        readyRuns += 1;
        const result = await clone.bash.exec("test -f src/eval/case.ts");
        return { passed: result.exitCode === 0, log: commandResult(result.exitCode, "", "") };
      },
    });

    // The model's commands ran in the clone, and so did the ready run, on what they left.
    expect(requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      result: "Exit code: 0\nstdout:\nexport const flag = true;\n",
    });
    expect(await clone.bash.readFile("/workspace/src/eval/case.ts")).toBe(
      "export const ran = true;\n",
    );
    expect(readyRuns).toBe(1);
    expect(score.criteria[4]).toEqual({ criterion: "ready", passed: true, reason: "" });
    expect(score.passed).toBe(true);
  });
});
