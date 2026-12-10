import { describe, expect, it } from "vite-plus/test";
import type { EvalAgent } from "./case.ts";
import { buildReport, compareReports, renderDiff, renderReport } from "./report.ts";
import { CASE_CRITERIA, type CaseScore, type Criterion } from "./score.ts";

const BOARD = "fedcba9876543210fedcba9876543210";
const GLM = "@cf/zai-org/glm-5.3";
const DEEPSEEK = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

/** A case's score with the criteria its agent is scored on, `failures` of them failed. */
function scored(
  id: string,
  model: string,
  agent: EvalAgent,
  failures: readonly Criterion[] = [],
): CaseScore {
  const criteria = CASE_CRITERIA[agent].map((criterion) => ({
    criterion,
    passed: !failures.includes(criterion),
    reason: failures.includes(criterion) ? `${criterion} failed` : "",
  }));
  return {
    id,
    agent,
    model,
    known: agent === "plan" ? `board ${BOARD}` : `#74 ${BOARD}`,
    criteria,
    passed: failures.length === 0,
  };
}

describe("buildReport", () => {
  it("groups a run's scores by model, sorted by model and case, with per-criterion totals", () => {
    const report = buildReport(
      [
        scored("plan-2", GLM, "plan", ["plan-valid"]),
        scored("build-1", DEEPSEEK, "build"),
        scored("plan-3", GLM, "plan"),
        scored("plan-1", GLM, "plan"),
      ],
      "baseline",
    );
    expect(report.run).toBe("baseline");
    expect(report.models.map((model) => model.model)).toEqual([DEEPSEEK, GLM]);
    const glm = report.models[1]!;
    expect(glm.cases.map((score) => score.id)).toEqual(["plan-1", "plan-2", "plan-3"]);
    expect(glm.passed).toBe(2);
    expect(glm.totals).toEqual([
      { criterion: "finished", scored: 3, passed: 3 },
      { criterion: "plan-valid", scored: 3, passed: 2 },
      { criterion: "built-in-budget", scored: 0, passed: 0 },
      { criterion: "review-verdict", scored: 0, passed: 0 },
      { criterion: "ready", scored: 0, passed: 0 },
    ]);
    const deepseek = report.models[0]!;
    expect(deepseek.passed).toBe(1);
    expect(deepseek.totals).toEqual([
      { criterion: "finished", scored: 1, passed: 1 },
      { criterion: "plan-valid", scored: 0, passed: 0 },
      { criterion: "built-in-budget", scored: 1, passed: 1 },
      { criterion: "review-verdict", scored: 1, passed: 1 },
      { criterion: "ready", scored: 1, passed: 1 },
    ]);
  });

  it("orders each case's criteria as the report lists them, whatever order it got them in", () => {
    const reversed = { ...scored("plan-1", GLM, "plan"), criteria: [] as CaseScore["criteria"] };
    reversed.criteria = [...CASE_CRITERIA.plan].reverse().map((criterion) => ({
      criterion,
      passed: true,
      reason: "",
    }));
    const [model] = buildReport([reversed]).models;
    expect(model?.cases[0]?.criteria.map((criterion) => criterion.criterion)).toEqual([
      "finished",
      "plan-valid",
    ]);
  });

  it("renders the same report whatever order the scores come in", () => {
    const scores = [
      scored("plan-2", GLM, "plan", ["plan-valid"]),
      scored("build-1", DEEPSEEK, "build"),
      scored("plan-1", GLM, "plan"),
    ];
    const report = renderReport(buildReport(scores, "baseline"));
    expect(renderReport(buildReport([...scores].reverse(), "baseline"))).toBe(report);
    expect(report).toContain("# Eval report: baseline");
    expect(report).toContain(`## ${DEEPSEEK}`);
    expect(report).toContain("| case | agent | known | finished | plan-valid | built-in-budget |");
    expect(report).toContain(`| plan-2 | plan | board ${BOARD} | pass | fail | — | — | — | fail |`);
    expect(report).toContain("1 of 2 cases passed.");
    expect(report).toContain("Totals: finished 2/2, plan-valid 1/2");
    expect(report).toContain("- plan-2: plan-valid — plan-valid failed");
  });

  it("renders a run with no scores", () => {
    expect(renderReport(buildReport([]))).toContain("No scores.");
  });
});

describe("compareReports", () => {
  const before = buildReport(
    [scored("plan-1", GLM, "plan"), scored("plan-2", GLM, "plan", ["plan-valid"])],
    "baseline",
  );
  const after = buildReport(
    [scored("plan-1", GLM, "plan"), scored("plan-2", GLM, "plan")],
    "compaction",
  );

  it("lines two runs up by model and case, and says what moved", () => {
    const diff = compareReports(before, after);
    expect(diff.models.map((model) => model.model)).toEqual([GLM]);
    const [glm] = diff.models;
    expect(glm?.criteria.find((criterion) => criterion.criterion === "plan-valid")).toEqual({
      criterion: "plan-valid",
      before: 1,
      after: 2,
      delta: 1,
    });
    expect(glm?.criteria.find((criterion) => criterion.criterion === "finished")).toEqual({
      criterion: "finished",
      before: 2,
      after: 2,
      delta: 0,
    });
    expect(glm?.changed).toEqual([{ case: "plan-2", before: false, after: true }]);
  });

  it("renders the comparison: the criteria that moved and the cases that changed", () => {
    const text = renderDiff(compareReports(before, after));
    expect(text).toContain(`## ${GLM}`);
    expect(text).toContain("Moved: plan-valid 1 → 2 (+1)");
    expect(text).toContain("- plan-2: fail → pass");
    expect(text).not.toContain("finished 2 → 2");
  });

  it("keeps a model only one run has, with nothing to compare against", () => {
    const diff = compareReports(before, buildReport([scored("build-1", DEEPSEEK, "build")]));
    const deepseek = diff.models.find((model) => model.model === DEEPSEEK);
    expect(deepseek?.before).toBeNull();
    expect(deepseek?.criteria.find((criterion) => criterion.criterion === "finished")).toEqual({
      criterion: "finished",
      before: 0,
      after: 1,
      delta: 1,
    });
    expect(deepseek?.changed).toEqual([]);
  });

  it("says so when nothing moved", () => {
    expect(renderDiff(compareReports(before, before))).toContain("No criterion moved.");
    expect(renderDiff(compareReports(before, before))).toContain("No case changed.");
    expect(renderDiff(compareReports(buildReport([]), buildReport([])))).toContain(
      "Nothing to compare.",
    );
  });
});
