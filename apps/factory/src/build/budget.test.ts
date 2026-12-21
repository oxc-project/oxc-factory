import { describe, expect, it } from "vite-plus/test";
import { BUILD_STEP_MS, FIX_STEP_MS } from "../plan/schedule.ts";
import {
  BUMP_STEP_BUDGET,
  BUMP_STEP_MS,
  MAX_CONTINUATIONS,
  MIN_CONTINUATION_MS,
  MIN_REASON_CHARS,
  MIN_REFUSAL_WORK,
  MIN_SELF_REVIEW_MS,
  SELF_REVIEW_STEP_BUDGET,
  SELF_REVIEW_TURN_MS,
  STEP_BUDGETS,
  afterImplementTurn,
  continueOnFallback,
  credibleRefusal,
  workSteps,
  FIX_STEP_BUDGETS,
  implementStepBudget,
  implementStepMs,
  ranOutOfSteps,
  resumePlan,
  selfReviewPlan,
} from "./budget.ts";

describe("implementStepBudget", () => {
  it("grows with the task's size, and gives an implement board the largest", () => {
    expect(STEP_BUDGETS.S).toBeLessThan(STEP_BUDGETS.M);
    expect(STEP_BUDGETS.M).toBeLessThan(STEP_BUDGETS.L);
    expect(implementStepBudget({ size: "S" }, false)).toBe(STEP_BUDGETS.S);
    expect(implementStepBudget({ size: "M" }, true)).toBe(STEP_BUDGETS.L);
  });

  it("gives a review's or a writer's fix round less, and a conflict's round the build's", () => {
    for (const size of ["S", "M", "L"] as const) {
      expect(FIX_STEP_BUDGETS[size]).toBeLessThan(STEP_BUDGETS[size]);
    }
    expect(implementStepBudget({ size: "M" }, false, "review")).toBe(FIX_STEP_BUDGETS.M);
    expect(implementStepBudget({ size: "S" }, true, "writer")).toBe(FIX_STEP_BUDGETS.L);
    expect(implementStepBudget({ size: "M" }, false, "conflict")).toBe(STEP_BUDGETS.M);
  });

  it("gives a bump task the largest, whatever its size, and its fix rounds the fix budgets", () => {
    // A weekly upgrade is never small, and the old bump-deps run allowed it three hours.
    expect(BUMP_STEP_BUDGET).toBe(STEP_BUDGETS.L);
    expect(BUMP_STEP_MS).toBe(3 * 60 * 60 * 1000);
    expect(implementStepBudget({ size: "M" }, false, null, true)).toBe(BUMP_STEP_BUDGET);
    expect(implementStepBudget({ size: "S" }, false, "conflict", true)).toBe(BUMP_STEP_BUDGET);
    expect(implementStepBudget({ size: "M" }, false, "review", true)).toBe(FIX_STEP_BUDGETS.M);
    expect(implementStepBudget({ size: "M" }, false, "writer", true)).toBe(FIX_STEP_BUDGETS.M);
    expect(implementStepBudget({ size: "M" }, false, null, false)).toBe(STEP_BUDGETS.M);
  });

  it("gives the bump phase's time limit the same turns as its step budget", () => {
    expect(implementStepMs(null, true)).toBe(BUMP_STEP_MS);
    expect(implementStepMs("conflict", true)).toBe(BUMP_STEP_MS);
    expect(implementStepMs("review", true)).toBe(FIX_STEP_MS);
    expect(implementStepMs("writer", true)).toBe(FIX_STEP_MS);
    expect(implementStepMs(null)).toBe(BUILD_STEP_MS);
    expect(implementStepMs("conflict")).toBe(FIX_STEP_MS);
    expect(implementStepMs("review")).toBe(FIX_STEP_MS);
  });
});

describe("ranOutOfSteps", () => {
  it("is true only when the turn used its whole budget", () => {
    expect(ranOutOfSteps({ steps: 250, budget: 250 })).toBe(true);
    // A turn Think ran again after a restart can count past its budget.
    expect(ranOutOfSteps({ steps: 260, budget: 250 })).toBe(true);
    expect(ranOutOfSteps({ steps: 249, budget: 250 })).toBe(false);
    expect(ranOutOfSteps({ steps: 0, budget: 0 })).toBe(false);
    expect(ranOutOfSteps(null)).toBe(false);
  });
});

describe("credibleRefusal", () => {
  const reason = "The task needs the board to name the API first; which one?";
  const worked = { steps: 40, budget: 250 };

  it("honors a refusal with a reason after some work", () => {
    expect(credibleRefusal(reason, worked)).toBe(true);
    expect(credibleRefusal(reason, { steps: MIN_REFUSAL_WORK + 1, budget: 250 })).toBe(true);
    expect(credibleRefusal("x".repeat(MIN_REASON_CHARS), worked)).toBe(true);
  });

  it("refuses one made after almost no steps, by the agent's count, or of an unknown count", () => {
    expect(credibleRefusal(reason, { steps: MIN_REFUSAL_WORK, budget: 250 })).toBe(false);
    expect(credibleRefusal(reason, { steps: 1, budget: 250 })).toBe(false);
    expect(credibleRefusal(reason, null)).toBe(false);
  });

  it("counts the work of the phase's earlier turns, but no turn's own report", () => {
    // A continuation restarts the count: a refusal right after earlier turns' work counts.
    expect(credibleRefusal(reason, { steps: 1, budget: 250 }, 249)).toBe(true);
    expect(credibleRefusal(reason, { steps: 1, budget: 250 }, MIN_REFUSAL_WORK - 1)).toBe(false);
    expect(credibleRefusal("Placeholder", { steps: 1, budget: 250 }, 249)).toBe(false);
    expect(workSteps({ steps: 1, budget: 250 })).toBe(0);
    expect(workSteps({ steps: 0, budget: 250 })).toBe(0);
    expect(workSteps(null)).toBe(0);
  });

  it("refuses an empty or placeholder reason", () => {
    expect(credibleRefusal("", worked)).toBe(false);
    expect(credibleRefusal(" \n\t ", worked)).toBe(false);
    // t06 of #43: the fallback model reported "Placeholder" 20 seconds into the turn.
    expect(credibleRefusal("Placeholder", worked)).toBe(false);
    expect(credibleRefusal(`  ${"a  ".repeat(9)}`, worked)).toBe(false);
  });
});

describe("afterImplementTurn", () => {
  const HOUR = 60 * 60 * 1000;
  const ranOut = { steps: 250, budget: 250 };
  const notBuilt = {
    kind: "report",
    implemented: false,
    reason: "The task needs the board to name the API first; which one?",
  } as const;
  const noOutput = { kind: "no-output" } as const;
  const base = {
    end: notBuilt,
    earlier: [],
    steps: ranOut,
    turns: 1,
    startedAt: 0,
    limitMs: 2 * HOUR,
  };

  it("verifies a turn that reported within its budget, or claims the task built", () => {
    const done = { kind: "done" };
    expect(afterImplementTurn({ ...base, steps: { steps: 40, budget: 250 }, now: HOUR })).toEqual(
      done,
    );
    expect(
      afterImplementTurn({
        ...base,
        end: { kind: "report", implemented: true, reason: "" },
        steps: { steps: 1, budget: 250 },
        now: HOUR,
      }),
    ).toEqual(done);
  });

  it("sends a claim that the task is already done straight to the check, whatever work the turn did", () => {
    const claim = {
      kind: "report",
      implemented: false,
      reason: "It is on main.",
      alreadyDone: true,
    } as const;
    const done = { kind: "done" };
    // q4: the claim needs none of the work a refusal needs, and the check, not the work, decides.
    expect(
      afterImplementTurn({ ...base, end: claim, steps: { steps: 1, budget: 250 }, now: HOUR }),
    ).toEqual(done);
    // Even a turn that ran out of steps: its forced report claims nothing else, and the check reads
    // the claim.
    expect(afterImplementTurn({ ...base, end: claim, steps: ranOut, now: HOUR })).toEqual(done);
    // The same report without the claim is a refusal that gets a continuation.
    expect(
      afterImplementTurn({ ...base, end: notBuilt, steps: { steps: 1, budget: 250 }, now: HOUR }),
    ).toMatchObject({ kind: "continue", why: "refused" });
  });

  it("continues a refusal that is not credible, as a turn without a report", () => {
    const next = { kind: "continue", timeoutMs: HOUR, why: "refused" };
    // t06 of #43: a placeholder reason, almost no steps.
    const placeholder = { kind: "report", implemented: false, reason: "Placeholder" } as const;
    expect(
      afterImplementTurn({
        ...base,
        end: placeholder,
        steps: { steps: 1, budget: 250 },
        now: HOUR,
      }),
    ).toMatchObject(next);
    expect(
      afterImplementTurn({
        ...base,
        end: placeholder,
        steps: { steps: 40, budget: 250 },
        now: HOUR,
      }),
    ).toMatchObject(next);
    expect(
      afterImplementTurn({ ...base, steps: { steps: 2, budget: 250 }, now: HOUR }),
    ).toMatchObject(next);
    expect(afterImplementTurn({ ...base, steps: null, now: HOUR })).toMatchObject(next);
    // And never as too big: the last one stops as `no-output`, which retries.
    const turns = MAX_CONTINUATIONS + 1;
    expect(
      afterImplementTurn({
        ...base,
        end: placeholder,
        earlier: ["steps", "refused"],
        steps: { steps: 1, budget: 250 },
        turns,
        now: HOUR,
      }),
    ).toEqual({
      kind: "stopped",
      turns,
      why: "no-output",
      outOfSteps: 1,
      refused: 2,
      outOfTime: false,
    });
  });

  it("honors a refusal in a continuation after the phase's earlier work, and sums the steps", () => {
    // The first turn ran out of steps after 250; the continuation refuses at once.
    const first = afterImplementTurn({ ...base, now: HOUR });
    expect(first).toEqual({ kind: "continue", timeoutMs: HOUR, why: "steps", work: 249 });
    const work = first.kind === "continue" ? first.work : undefined;
    expect(
      afterImplementTurn({
        ...base,
        earlier: ["steps"],
        earlierWork: work,
        steps: { steps: 1, budget: 250 },
        turns: 2,
        now: HOUR,
      }),
    ).toEqual({ kind: "done" });
    expect(
      afterImplementTurn({
        ...base,
        end: noOutput,
        earlierWork: 3,
        steps: { steps: 4, budget: 250 },
        now: HOUR,
      }),
    ).toMatchObject({ work: 6 });
    // Bare reports in three turns are no work: the last still continues, or stops as no report.
    const bare = { steps: 1, budget: 250 };
    expect(
      afterImplementTurn({
        ...base,
        earlier: ["refused", "refused"],
        earlierWork: 0,
        steps: bare,
        turns: 3,
        now: HOUR,
      }),
    ).toMatchObject({ kind: "stopped", why: "no-output", refused: 3 });
  });

  it("continues a turn that ran out, with what the phase's limit leaves", () => {
    const next = { kind: "continue", timeoutMs: HOUR, why: "steps" };
    expect(afterImplementTurn({ ...base, now: HOUR })).toMatchObject(next);
    expect(afterImplementTurn({ ...base, turns: MAX_CONTINUATIONS, now: HOUR })).toMatchObject(
      next,
    );
  });

  it("continues a turn whose report missed its schema, as out of steps when it ran out", () => {
    const invalid = { kind: "invalid" } as const;
    expect(
      afterImplementTurn({ ...base, end: invalid, steps: { steps: 40, budget: 250 }, now: HOUR }),
    ).toMatchObject({ kind: "continue", timeoutMs: HOUR, why: "invalid" });
    // A forced report that also missed its schema still counts as running out of steps.
    expect(afterImplementTurn({ ...base, end: invalid, now: HOUR })).toMatchObject({
      kind: "continue",
      why: "steps",
    });
    // The last one stops as `no-output`, which retries.
    expect(
      afterImplementTurn({
        ...base,
        end: invalid,
        earlier: ["invalid", "invalid"],
        steps: { steps: 40, budget: 250 },
        turns: MAX_CONTINUATIONS + 1,
        now: HOUR,
      }),
    ).toMatchObject({ kind: "stopped", why: "no-output", outOfSteps: 0 });
  });

  it("continues a turn that ended without its report, whatever its step count", () => {
    expect(
      afterImplementTurn({ ...base, end: noOutput, steps: { steps: 1, budget: 250 }, now: HOUR }),
    ).toMatchObject({ kind: "continue", timeoutMs: HOUR, why: "no-output" });
    expect(afterImplementTurn({ ...base, end: noOutput, steps: null, now: HOUR })).toMatchObject({
      kind: "continue",
      timeoutMs: HOUR,
      why: "no-output",
    });
  });

  it("stops after the last continuation, or with too little time left, saying why", () => {
    const turns = MAX_CONTINUATIONS + 1;
    const earlierSteps = Array.from({ length: turns - 1 }, () => "steps" as const);
    expect(afterImplementTurn({ ...base, earlier: earlierSteps, turns, now: HOUR })).toEqual({
      kind: "stopped",
      turns,
      why: "steps",
      outOfSteps: turns,
      refused: 0,
      outOfTime: false,
    });
    expect(afterImplementTurn({ ...base, now: 2 * HOUR - MIN_CONTINUATION_MS + 1 })).toEqual({
      kind: "stopped",
      turns: 1,
      why: "steps",
      outOfSteps: 1,
      refused: 0,
      outOfTime: true,
    });
  });

  it("calls the task too big only when every turn ran out of steps", () => {
    const turns = 3;
    // Two turns ran out, then the last gave no report: the model failed it, not the task's size.
    expect(
      afterImplementTurn({ ...base, end: noOutput, earlier: ["steps", "steps"], turns, now: HOUR }),
    ).toEqual({
      kind: "stopped",
      turns,
      why: "no-output",
      outOfSteps: 2,
      refused: 0,
      outOfTime: false,
    });
    // Two gave no report, then the last ran out: still not every turn.
    expect(
      afterImplementTurn({ ...base, earlier: ["no-output", "no-output"], turns, now: HOUR }),
    ).toEqual({
      kind: "stopped",
      turns,
      why: "no-output",
      outOfSteps: 1,
      refused: 0,
      outOfTime: false,
    });
  });
});

describe("resumePlan", () => {
  const MIN = 60_000;
  const base = { backoffMs: MIN, now: 0 };

  it("resumes with the steps left and the time left after the wait", () => {
    expect(resumePlan({ ...base, turn: { budget: 100, steps: 40 }, deadline: 60 * MIN })).toEqual({
      steps: 60,
      timeoutMs: 59 * MIN,
    });
  });

  it("gives a turn cut off at its forced report one step to return it", () => {
    expect(
      resumePlan({ ...base, turn: { budget: 100, steps: 100 }, deadline: 60 * MIN }),
    ).toMatchObject({ steps: 1 });
  });

  it("resumes nothing too close to the deadline, or without a deadline or count", () => {
    const turn = { budget: 100, steps: 1 };
    expect(resumePlan({ ...base, turn, deadline: MIN + MIN_CONTINUATION_MS - 1 })).toBeNull();
    expect(resumePlan({ ...base, turn, deadline: MIN + MIN_CONTINUATION_MS })).not.toBeNull();
    expect(resumePlan({ ...base, turn, deadline: null })).toBeNull();
    expect(resumePlan({ ...base, turn: null, deadline: 60 * MIN })).toBeNull();
  });
});

describe("selfReviewPlan", () => {
  const start = 1_000_000;
  const hour = 60 * 60 * 1000;
  const now = start + 30 * 60 * 1000;

  it("gives the turn its own limit while the phase's leaves room for it and the verify after it", () => {
    expect(selfReviewPlan({ startedAt: start, limitMs: 2 * hour, now })).toEqual({
      timeoutMs: SELF_REVIEW_TURN_MS,
    });
  });

  it("gives the turn only what the phase's limit has left", () => {
    const left = MIN_SELF_REVIEW_MS + 5 * 60 * 1000;
    expect(selfReviewPlan({ startedAt: start, limitMs: now - start + left, now })).toEqual({
      timeoutMs: left,
    });
  });

  it("plans nothing when the phase's limit leaves less than the turn and its verify need", () => {
    const left = MIN_SELF_REVIEW_MS - 1;
    expect(selfReviewPlan({ startedAt: start, limitMs: now - start + left, now })).toBeNull();
    // A phase already past its limit.
    expect(selfReviewPlan({ startedAt: start, limitMs: hour, now: start + 2 * hour })).toBeNull();
  });

  it("plans nothing without the phase's start, as it resumes nothing", () => {
    expect(selfReviewPlan({ startedAt: null, limitMs: 2 * hour, now })).toBeNull();
  });

  it("keeps a step budget of its own, smaller than the smallest build's", () => {
    expect(SELF_REVIEW_STEP_BUDGET).toBeGreaterThan(0);
    expect(SELF_REVIEW_STEP_BUDGET).toBeLessThan(STEP_BUDGETS.S);
  });
});

describe("continueOnFallback", () => {
  it("switches models once a turn of the phase ended without a report, and only then", () => {
    expect(continueOnFallback([])).toBe(false);
    expect(continueOnFallback(["steps", "refused"])).toBe(false);
    expect(continueOnFallback(["no-output"])).toBe(true);
    expect(continueOnFallback(["invalid"])).toBe(true);
    expect(continueOnFallback(["no-output", "steps"])).toBe(true);
  });
});
