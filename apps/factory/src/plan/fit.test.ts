import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import type { PlanOutput } from "./board.ts";
import { MAX_COMMENT_CHARS, STATUS_BUDGET, checkPlan, worstStatusChars } from "./fit.ts";

type Task = PlanOutput["tasks"][number];

function task(id: string, brief: string): Task {
  return {
    id,
    title: `Task ${id}`,
    depends_on: [],
    files: [`${id}/`],
    brief,
    done: ["it works"],
    size: "S",
  };
}

function plan(briefs: string[], extra: Partial<PlanOutput> = {}): PlanOutput {
  const tasks = briefs.map((brief, i) => task(`t${String(i + 1).padStart(2, "0")}`, brief));
  return { summary: "A plan.", tasks, questions: [], out_of_scope: [], ...extra };
}

describe("checkPlan", () => {
  it("accepts a brief far over the old 4,000-character cap", () => {
    expect(checkPlan(plan(["x".repeat(20_000)]), NO_POLICY).ok).toBe(true);
  });

  it("refuses a plan whose status comment would not fit, naming the longest briefs", () => {
    const result = checkPlan(
      plan(["a", "x".repeat(25_000), "y".repeat(30_000), "z".repeat(9_000)]),
      NO_POLICY,
    );
    expect(result.ok).toBe(false);
    const [error] = result.ok ? [] : result.errors;
    expect(error).toMatch(
      /^the plan is too long for its status comment, which shows every brief whole: it would be [\d,]+ characters, and GitHub allows 65,536, of which the factory keeps 4,096 for what it adds later\. Cut at least [\d,]+ characters, most of them from the longest briefs: t03's brief is 30,000 characters; t02's brief is 25,000 characters; t04's brief is 9,000 characters$/,
    );
  });

  it("counts what the approved board shows later: state cells and Other answers", () => {
    const questions = Array.from({ length: 5 }, (_, i) => ({
      id: `q${i + 1}`,
      text: "Which?",
      options: ["a", "b"],
      recommended: "a" as const,
    }));
    const tasks = Array.from({ length: 12 }, () => "brief");
    const checked = checkPlan(plan(tasks, { questions }), NO_POLICY);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    // Five 2,000-character answers and twelve 500-character reasons.
    expect(worstStatusChars(checked.plan)).toBeGreaterThan(5 * 2_000 + 12 * 500);
  });

  it("counts the longest task feedback a re-plan can show", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    expect(checked.ok && worstStatusChars(checked.plan)).toBeGreaterThan(20 * 300);
  });

  it("leaves a margin under GitHub's limit", () => {
    expect(STATUS_BUDGET).toBeLessThan(MAX_COMMENT_CHARS);
    const near = checkPlan(plan(["x".repeat(STATUS_BUDGET)]), NO_POLICY);
    expect(near.ok).toBe(false);
  });
});
