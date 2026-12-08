import { describe, expect, it } from "vite-plus/test";
import {
  MAX_CONTINUATIONS,
  MIN_CONTINUATION_MS,
  STEP_BUDGETS,
  afterImplementTurn,
  implementStepBudget,
  ranOutOfSteps,
} from "./budget.ts";

describe("implementStepBudget", () => {
  it("grows with the task's size, and gives an implement board the largest", () => {
    expect(STEP_BUDGETS.S).toBeLessThan(STEP_BUDGETS.M);
    expect(STEP_BUDGETS.M).toBeLessThan(STEP_BUDGETS.L);
    expect(implementStepBudget({ size: "S" }, false)).toBe(STEP_BUDGETS.S);
    expect(implementStepBudget({ size: "M" }, true)).toBe(STEP_BUDGETS.L);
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

describe("afterImplementTurn", () => {
  const HOUR = 60 * 60 * 1000;
  const ranOut = { steps: 250, budget: 250 };
  const base = { implemented: false, steps: ranOut, turns: 1, startedAt: 0, limitMs: 2 * HOUR };

  it("verifies a turn that reported within its budget, or claims the task built", () => {
    expect(afterImplementTurn({ ...base, steps: { steps: 40, budget: 250 }, now: HOUR })).toEqual({
      kind: "done",
    });
    expect(afterImplementTurn({ ...base, implemented: true, now: HOUR })).toEqual({ kind: "done" });
    expect(afterImplementTurn({ ...base, steps: null, now: HOUR })).toEqual({ kind: "done" });
  });

  it("continues a turn that ran out, with what the phase's limit leaves", () => {
    expect(afterImplementTurn({ ...base, now: HOUR })).toEqual({
      kind: "continue",
      timeoutMs: HOUR,
    });
    expect(afterImplementTurn({ ...base, turns: MAX_CONTINUATIONS, now: HOUR })).toEqual({
      kind: "continue",
      timeoutMs: HOUR,
    });
  });

  it("calls the task too big after the last continuation, or with too little time left", () => {
    expect(afterImplementTurn({ ...base, turns: MAX_CONTINUATIONS + 1, now: HOUR })).toEqual({
      kind: "too-big",
      turns: MAX_CONTINUATIONS + 1,
      outOfTime: false,
    });
    expect(afterImplementTurn({ ...base, now: 2 * HOUR - MIN_CONTINUATION_MS + 1 })).toEqual({
      kind: "too-big",
      turns: 1,
      outOfTime: true,
    });
  });
});
