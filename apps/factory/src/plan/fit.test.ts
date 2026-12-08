import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import type { Board, PlanOutput } from "./board.ts";
import {
  MAX_COMMENT_CHARS,
  MAX_STATUS_BYTES,
  STATUS_BUDGET,
  checkPlan,
  worstLinks,
  worstStatusBytes,
} from "./fit.ts";
import { renderStatus } from "./report.ts";
import { BOARD_BUDGET_MS } from "./schedule.ts";
import { initialStatus } from "./status.ts";

const SHA = "f".repeat(40);

/** A board for `valid`, as the status comment reads it. */
function boardOf(valid: Extract<ReturnType<typeof checkPlan>, { ok: true }>["plan"]): Board {
  return {
    version: 1,
    repo: "o/r",
    issue: 999_999_999,
    direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
    base_sha: SHA,
    plan_run: "plan-1-x",
    planned_at: "2026-12-04T00:00:00Z",
    summary: valid.summary,
    questions: [],
    out_of_scope: valid.out_of_scope,
    answers: [],
    replan: false,
    answers_read_through: 0,
    tasks: valid.tasks,
  };
}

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
  it("accepts a brief far over the old 4,000-character cap, which the status comment does not show", () => {
    const long = checkPlan(plan(["x".repeat(60_000)]), NO_POLICY);
    const short = checkPlan(plan(["x"]), NO_POLICY);
    expect(long.ok && short.ok).toBe(true);
    if (!long.ok || !short.ok) return;
    expect(worstStatusBytes(long.plan)).toBe(worstStatusBytes(short.plan));
  });

  it("refuses a plan whose status comment would not fit, naming its longest parts", () => {
    const questions = Array.from({ length: 5 }, (_, i) => ({
      id: `q${i + 1}`,
      text: "q".repeat(1_000),
      options: ["o".repeat(300), "p".repeat(300), "r".repeat(300), "s".repeat(300)],
      recommended: "a" as const,
    }));
    const result = checkPlan(
      plan(["a", "b"], {
        summary: "s".repeat(2_000),
        questions,
        out_of_scope: Array.from({ length: 10 }, () => "x".repeat(300)),
      }),
      NO_POLICY,
    );
    expect(result.ok).toBe(false);
    const [error] = result.ok ? [] : result.errors;
    expect(error).toMatch(
      /^the plan is too long for its status comment, which shows the summary, the task titles, the questions and the out-of-scope list \(not the briefs\): it could reach [\d,]+ bytes of UTF-8, and the factory allows 28,672, so people can still tick its boxes\. Cut at least [\d,]+ bytes, most of them from the longest parts: the out-of-scope list is 3,000 bytes; q1 and its options are 2,200 bytes; q2 and its options are 2,200 bytes$/,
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
    expect(worstStatusBytes(checked.plan)).toBeGreaterThan(5 * 2_000 + 12 * 500);
  });

  it("counts the longest task feedback a re-plan can show", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    expect(checked.ok && worstStatusBytes(checked.plan)).toBeGreaterThan(20 * 300);
  });

  it("counts bytes, so a plan in a script of several bytes a character is bounded too", () => {
    const questions = (char: string) =>
      Array.from({ length: 5 }, (_, i) => ({
        id: `q${i + 1}`,
        text: char.repeat(1_000),
        options: [char.repeat(300), char.repeat(300)],
        recommended: "a" as const,
      }));
    const wide = plan(["a"], { summary: "漢".repeat(2_000), questions: questions("字") });
    const narrow = plan(["a"], { summary: "x".repeat(2_000), questions: questions("y") });
    // The same number of characters: within the budget in ASCII, over it in UTF-8 bytes.
    expect(checkPlan(narrow, NO_POLICY).ok).toBe(true);
    expect(checkPlan(wide, NO_POLICY).ok).toBe(false);
  });

  it("counts a drafted task as no longer than the worst state cell it renders", () => {
    const checked = checkPlan(plan(Array.from({ length: 12 }, () => "b".repeat(100))), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const valid = checked.plan;
    const status = initialStatus(boardOf(valid), SHA, BOARD_BUDGET_MS);
    for (const t of status.tasks) Object.assign(t, { state: "drafted", attempt: 999_999_999 });
    const drafted = renderStatus({
      repo: "o".repeat(39) + "/" + "r".repeat(100),
      board: boardOf(valid),
      sha: SHA,
      branch: "factory/plan-999999999",
      approval: { by: "l".repeat(39), at: "2026-12-04T00:00:00Z", sha: SHA, commit: SHA },
      build: { status, tip: SHA },
      links: worstLinks(valid),
    });
    expect(new TextEncoder().encode(drafted).length).toBeLessThan(worstStatusBytes(valid));
  });

  it("stays well under GitHub's limit and the size whose ticks GitHub did not save", () => {
    expect(MAX_STATUS_BYTES).toBeLessThan(MAX_COMMENT_CHARS);
    expect(MAX_STATUS_BYTES).toBeLessThan(33_000);
    expect(STATUS_BUDGET).toBeLessThan(MAX_STATUS_BYTES);
  });
});
