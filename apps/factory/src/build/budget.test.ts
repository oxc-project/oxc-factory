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
  const notBuilt = { kind: "report", implemented: false } as const;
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
      afterImplementTurn({ ...base, end: { kind: "report", implemented: true }, now: HOUR }),
    ).toEqual(done);
    expect(afterImplementTurn({ ...base, steps: null, now: HOUR })).toEqual(done);
  });

  it("continues a turn that ran out, with what the phase's limit leaves", () => {
    const next = { kind: "continue", timeoutMs: HOUR, why: "steps" };
    expect(afterImplementTurn({ ...base, now: HOUR })).toEqual(next);
    expect(afterImplementTurn({ ...base, turns: MAX_CONTINUATIONS, now: HOUR })).toEqual(next);
  });

  it("continues a turn that ended without its report, whatever its step count", () => {
    expect(
      afterImplementTurn({ ...base, end: noOutput, steps: { steps: 1, budget: 250 }, now: HOUR }),
    ).toEqual({ kind: "continue", timeoutMs: HOUR, why: "no-output" });
    expect(afterImplementTurn({ ...base, end: noOutput, steps: null, now: HOUR })).toEqual({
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
      outOfTime: false,
    });
    expect(afterImplementTurn({ ...base, now: 2 * HOUR - MIN_CONTINUATION_MS + 1 })).toEqual({
      kind: "stopped",
      turns: 1,
      why: "steps",
      outOfSteps: 1,
      outOfTime: true,
    });
  });

  it("calls the task too big only when every turn ran out of steps", () => {
    const turns = 3;
    // Two turns ran out, then the last gave no report: the model failed it, not the task's size.
    expect(
      afterImplementTurn({ ...base, end: noOutput, earlier: ["steps", "steps"], turns, now: HOUR }),
    ).toEqual({ kind: "stopped", turns, why: "no-output", outOfSteps: 2, outOfTime: false });
    // Two gave no report, then the last ran out: still not every turn.
    expect(
      afterImplementTurn({ ...base, earlier: ["no-output", "no-output"], turns, now: HOUR }),
    ).toEqual({ kind: "stopped", turns, why: "no-output", outOfSteps: 1, outOfTime: false });
  });
});
