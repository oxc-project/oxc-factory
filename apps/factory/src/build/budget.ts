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

/** Why an implement turn ended without a report the factory can use. */
export type TurnShortfall =
  /** It used its whole step budget, so its report was forced (`ranOutOfSteps()`). */
  | "steps"
  /**
   * The model ended it without calling the report tool, as the agent recorded it (`TurnFailure`
   * `no-output`): the model answered with text alone, which ends a turn whatever `toolChoice`
   * asked for.
   */
  | "no-output";

/** How an implement turn ended, as the factory read it. */
export type TurnEnd = { kind: "report"; implemented: boolean } | { kind: "no-output" };

/** What follows an implement turn (`afterImplementTurn()`). */
export type TurnDecision =
  /** Verify what the turn left: it reported, within its budget or claiming the task built. */
  | { kind: "done" }
  /** Continue in the same conversation and sandbox, within what the phase's limit leaves. */
  | { kind: "continue"; timeoutMs: number; why: TurnShortfall }
  /**
   * Every turn fell short, or no time is left for another (`outOfTime`). `why` is `steps` only
   * when every turn ran out of steps: then the task is too big for one build. Otherwise the model
   * failed it, `outOfSteps` of the `turns` having run out of steps.
   */
  | {
      kind: "stopped";
      turns: number;
      why: TurnShortfall;
      outOfSteps: number;
      outOfTime: boolean;
    };

/**
 * What follows the implement phase's `turns`-th turn. A turn that ran out of steps and reports
 * the task not built, or that ended without a report, gets a continuation, up to
 * `MAX_CONTINUATIONS`, while the phase, started at `startedAt` with `limitMs` in all, has
 * `MIN_CONTINUATION_MS` left. A retry would start over, so continuing keeps what the turn did.
 */
export function afterImplementTurn(input: {
  end: TurnEnd;
  /** How each earlier turn of the phase fell short, oldest first. */
  earlier: readonly TurnShortfall[];
  steps: TurnSteps | null;
  turns: number;
  startedAt: number;
  limitMs: number;
  now: number;
}): TurnDecision {
  const { end } = input;
  let why: TurnShortfall;
  if (end.kind === "no-output") why = "no-output";
  else if (!end.implemented && ranOutOfSteps(input.steps)) why = "steps";
  else return { kind: "done" };
  const stopped = (outOfTime: boolean): TurnDecision => {
    const all = [...input.earlier, why];
    const outOfSteps = all.filter((each) => each === "steps").length;
    const kind = outOfSteps === all.length ? "steps" : "no-output";
    return { kind: "stopped", turns: all.length, why: kind, outOfSteps, outOfTime };
  };
  if (input.turns > MAX_CONTINUATIONS) return stopped(false);
  const remaining = input.startedAt + input.limitMs - input.now;
  if (remaining < MIN_CONTINUATION_MS) return stopped(true);
  return { kind: "continue", timeoutMs: remaining, why };
}
