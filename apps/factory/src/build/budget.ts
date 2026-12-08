/**
 * The implementer's tool-step budget per turn. Think caps a turn at `maxSteps` model calls and, on
 * the last one, offers only the structured-output tool, so a turn that spends its steps ends with
 * whatever report the model gives then. Pure, so it is unit-tested.
 */
import type { BoardTask } from "../plan/board.ts";

/** Steps for a build or fix round's `implement` turn, by the task's size on the board. */
export const STEP_BUDGETS: Readonly<Record<BoardTask["size"], number>> = { S: 100, M: 175, L: 250 };

/** Steps for the `fix-gate` turn, which fixes one failed `vp run ready` on a change already made. */
export const GATE_STEP_BUDGET = 80;

/**
 * The `implement` turn's budget. An `implement: run` board's one task is the issue as written,
 * which no planner sized (its board says `M`), so it gets the largest.
 */
export function implementStepBudget(task: Pick<BoardTask, "size">, implement: boolean): number {
  return STEP_BUDGETS[implement ? "L" : task.size];
}

/**
 * The model calls a turn started, as the build agent records them (`BuildAgent.turnSteps()`):
 * Think's step number, never the model's own account.
 */
export interface TurnSteps {
  steps: number;
  budget: number;
}

/**
 * Whether the turn ran out of steps: it started its budget's last step, the one Think restricts to
 * the report. A report that says the task was not built then says nothing about the task.
 */
export function ranOutOfSteps(turn: TurnSteps | null): boolean {
  return turn !== null && turn.budget > 0 && turn.steps >= turn.budget;
}

/** Continuation turns an implement phase may start after its first turn runs out of steps. */
export const MAX_CONTINUATIONS = 2;

/** Time a continuation needs to be worth starting, out of what the phase's limit leaves. */
export const MIN_CONTINUATION_MS = 10 * 60 * 1000;

/** What follows an implement turn (`afterImplementTurn()`). */
export type TurnDecision =
  /** Verify what the turn left: it reported, within its budget or claiming the task built. */
  | { kind: "done" }
  /** Continue in the same conversation and sandbox, within what the phase's limit leaves. */
  | { kind: "continue"; timeoutMs: number }
  /** Every turn ran out of steps, or no time is left for another (`outOfTime`): too big. */
  | { kind: "too-big"; turns: number; outOfTime: boolean };

/**
 * What follows the implement phase's `turns`-th turn. A turn that ran out of steps and reports
 * the task not built gets a continuation, up to `MAX_CONTINUATIONS`, while the phase, started at
 * `startedAt` with `limitMs` in all, has `MIN_CONTINUATION_MS` left. A retry would start over and
 * run out again, so a phase that still runs out is too big for one build.
 */
export function afterImplementTurn(input: {
  implemented: boolean;
  steps: TurnSteps | null;
  turns: number;
  startedAt: number;
  limitMs: number;
  now: number;
}): TurnDecision {
  if (input.implemented || !ranOutOfSteps(input.steps)) return { kind: "done" };
  if (input.turns > MAX_CONTINUATIONS) {
    return { kind: "too-big", turns: input.turns, outOfTime: false };
  }
  const remaining = input.startedAt + input.limitMs - input.now;
  if (remaining < MIN_CONTINUATION_MS) {
    return { kind: "too-big", turns: input.turns, outOfTime: true };
  }
  return { kind: "continue", timeoutMs: remaining };
}
