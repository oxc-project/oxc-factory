/**
 * The implementer's tool-step budget per turn. Think caps a turn at `maxSteps` model calls and, on
 * the last one, offers only the structured-output tool, so a turn that spends its steps ends with
 * whatever report the model gives then. Pure, so it is unit-tested.
 */
import type { BoardTask } from "../plan/board.ts";
import { BUILD_STEP_MS, FIX_STEP_MS, type FixCause } from "../plan/schedule.ts";

/** Steps for a build or fix round's `implement` turn, by the task's size on the board. */
export const STEP_BUDGETS: Readonly<Record<BoardTask["size"], number>> = { S: 100, M: 175, L: 250 };

/**
 * Steps for a bump task's `implement` turn: the weekly dependency upgrade moves many versions and
 * the lockfile with them, and reads release notes for each major one, so it gets the largest
 * budget whatever the task's size on the board (a bump board's task is `M`). The old bump-deps run
 * allowed its upgrade turn three hours, which `BUMP_STEP_MS` keeps.
 */
export const BUMP_STEP_BUDGET = 250;

/** The bump task's `implement` phase, in all: the three hours the old bump-deps upgrade turn had. */
export const BUMP_STEP_MS = 3 * 60 * 60 * 1000;

/** Steps for the `fix-gate` turn, which fixes one failed `vp run ready` on a change already made. */
export const GATE_STEP_BUDGET = 80;

/**
 * Steps for the `self-review` turn: after the factory's own checks passed, a fresh conversation
 * reads the change as the repository's review agent would and fixes what a reviewer would block
 * on. Fewer than a build's, since it changes what is already there.
 */
export const SELF_REVIEW_STEP_BUDGET = 60;

/** The `self-review` turn's own time limit, as the `fix-gate` turn's (`GATE_TURN_MS`). */
export const SELF_REVIEW_TURN_MS = 45 * 60 * 1000;

/**
 * Time the `self-review` turn and the `vp run ready` after it need, out of what the phase's limit
 * leaves: a turn started with less is not worth it, since its fix could not be verified.
 */
export const MIN_SELF_REVIEW_MS = 30 * 60 * 1000;

/**
 * Steps for a review's or a writer's fix round's `implement` turn: it changes what the findings or
 * the request name on a change already built, so it needs a fraction of the build's steps. A turn
 * that runs out continues (`MAX_CONTINUATIONS`), so a round that needs more still gets it.
 */
export const FIX_STEP_BUDGETS: Readonly<Record<BoardTask["size"], number>> = {
  S: 50,
  M: 80,
  L: 120,
};

/**
 * The `implement` turn's budget. An `implement: run` board's or a bug hand-off's one task is the
 * issue or the bug as written, which no planner sized (its board says `M`), and its area is the
 * whole repository, so it gets the largest. A bump task gets `BUMP_STEP_BUDGET`, the largest too,
 * since a weekly upgrade is never small. A review's or a writer's fix round gets
 * `FIX_STEP_BUDGETS`; a conflict's round rebuilds the task on the new default head, so it gets
 * the build's.
 */
export function implementStepBudget(
  task: Pick<BoardTask, "size">,
  wide: boolean,
  fix: FixCause | null = null,
  /** The board is a bump board's (`source: "bump"`), whose task is the weekly upgrade. */
  bump = false,
): number {
  if (bumpPhase(fix, bump)) return BUMP_STEP_BUDGET;
  const budgets = fix === "review" || fix === "writer" ? FIX_STEP_BUDGETS : STEP_BUDGETS;
  return budgets[wide ? "L" : task.size];
}

/**
 * Whether the implement phase is a bump task's own: its first turn, or the rebuild a conflict
 * needs. A review's or a writer's round changes what is already there, and keeps a fix's budget.
 */
function bumpPhase(fix: FixCause | null, bump: boolean): boolean {
  return bump && fix !== "review" && fix !== "writer";
}

/**
 * The implement phase's time limit, matching `implementStepBudget()`: a bump task's first turn and
 * its conflict rebuild get `BUMP_STEP_MS`, a review's or a writer's round `FIX_STEP_MS`, and any
 * other build `BUILD_STEP_MS`.
 */
export function implementStepMs(fix: FixCause | null = null, bump = false): number {
  if (bumpPhase(fix, bump)) return BUMP_STEP_MS;
  return fix ? FIX_STEP_MS : BUILD_STEP_MS;
}

/**
 * The model calls a turn started, as the build agent records them (`BuildAgent.turnSteps()`):
 * Think's step number, never the model's own account.
 */
export interface TurnSteps {
  steps: number;
  budget: number;
  /** The turn runs on the fallback model first (`fallbackFirst()` in `model.ts`). */
  fallbackFirst?: true;
}

/**
 * Whether a continuation, and the turn that fixes the gate after it, run on the fallback model
 * first: once a turn of the phase ended without the report tool (`no-output`) or with a report
 * that missed its schema (`invalid`). A model that
 * answers with text alone has not failed the call, so no fallback answers it, and asking it again
 * in the same conversation tends to end the same way. The turn's answer is almost always the
 * primary's: the fallback answers only a call the primary failed before any output.
 */
export function continueOnFallback(shortfalls: readonly TurnShortfall[]): boolean {
  return shortfalls.includes("no-output") || shortfalls.includes("invalid");
}

/**
 * Whether the turn ran out of steps: it started its budget's last step, the one Think restricts to
 * the report. A report that says the task was not built then says nothing about the task.
 */
export function ranOutOfSteps(turn: TurnSteps | null): boolean {
  return turn !== null && turn.budget > 0 && turn.steps >= turn.budget;
}

/**
 * Model calls the implementer must have made before its reports, summed over the phase's turns,
 * for a refusal to count (`workSteps()`), so it read something before saying the task cannot be
 * built. Each turn's own last call, its report or text answer, is not work.
 */
export const MIN_REFUSAL_WORK = 2;

/** Characters, whitespace collapsed, a refusal's reason must have, so it says something. */
export const MIN_REASON_CHARS = 20;

/** The model calls a turn made before its last one, by the agent's count; none when unknown. */
export function workSteps(turn: TurnSteps | null): number {
  return Math.max(0, (turn?.steps ?? 0) - 1);
}

/**
 * Whether a report that says the task was not built, given in a turn that did not run out of
 * steps, is a refusal the factory honors: by the agent's own count, this turn (`turn`) and the
 * earlier turns of its phase (`earlierWork`, their `workSteps()` summed) made `MIN_REFUSAL_WORK`
 * model calls before their reports, and the reason is at least `MIN_REASON_CHARS` long. A model
 * that answers with no work, or fills the report with an empty or placeholder reason, has refused
 * nothing, so the factory treats the turn as one that ended without a report. Only the reason's
 * length is read, never its meaning. An unknown count (`null`) is no evidence of work. The
 * implement phase passes its earlier turns' work; the fix-gate turn is counted on its own.
 */
export function credibleRefusal(reason: string, turn: TurnSteps | null, earlierWork = 0): boolean {
  if (earlierWork + workSteps(turn) < MIN_REFUSAL_WORK) return false;
  return Array.from(reason.replaceAll(/\s+/g, " ").trim()).length >= MIN_REASON_CHARS;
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
  | "no-output"
  /**
   * The model called the report tool with arguments that do not match the report's schema
   * (`ThinkPromptValidationError`), within its budget.
   */
  | "invalid"
  /**
   * It reported the task not built within its budget, but not credibly (`credibleRefusal()`):
   * after almost no steps, or with an empty or placeholder reason.
   */
  | "refused";

/** How an implement turn ended, as the factory read it. */
export type TurnEnd =
  | {
      kind: "report";
      implemented: boolean;
      reason: string;
      /**
       * The report claims the task's done conditions already hold on the default branch
       * (`already_done`). It goes straight to the factory's own check, whatever work the turn did
       * (`afterImplementTurn()`).
       */
      alreadyDone?: boolean;
    }
  | { kind: "no-output" }
  /** The report did not match its schema. */
  | { kind: "invalid" };

/** What follows an implement turn (`afterImplementTurn()`). */
export type TurnDecision =
  /**
   * Verify what the turn left: it claims the task built, or refused it credibly within its budget.
   */
  | { kind: "done" }
  /** Continue in the same conversation and sandbox, within what the phase's limit leaves. */
  | {
      kind: "continue";
      timeoutMs: number;
      why: TurnShortfall;
      /**
       * The `workSteps()` of the phase's turns so far, this one's included, for the next turn's
       * `earlierWork`. Absent from decisions recorded before it was kept.
       */
      work?: number;
    }
  /**
   * Every turn fell short, or no time is left for another (`outOfTime`). `why` is `steps` only
   * when every turn ran out of steps: then the task is too big for one build. Otherwise the model
   * failed it, `outOfSteps` of the `turns` having run out of steps and `refused` of them having
   * refused it without credibility.
   */
  | {
      kind: "stopped";
      turns: number;
      why: Extract<TurnShortfall, "steps" | "no-output">;
      outOfSteps: number;
      refused: number;
      outOfTime: boolean;
    };

/**
 * What follows the implement phase's `turns`-th turn. A turn that reports the task not built
 * after running out of steps or without credibility (`credibleRefusal()`), or that ended without
 * a report or with one that does not match its schema (out of steps, that counts as running out),
 * gets a continuation, up to
 * `MAX_CONTINUATIONS`, while the phase, started at `startedAt` with `limitMs` in all, has
 * `MIN_CONTINUATION_MS` left. A retry would start over, so continuing keeps what the turn did.
 * A report that claims the task is already done on the default branch is the exception: it ends
 * the phase at once, since the factory checks the claim rather than the work behind it.
 */
export function afterImplementTurn(input: {
  end: TurnEnd;
  /** How each earlier turn of the phase fell short, oldest first. */
  earlier: readonly TurnShortfall[];
  /** The `workSteps()` of the phase's earlier turns, the last `continue` decision's `work`. */
  earlierWork?: number;
  steps: TurnSteps | null;
  turns: number;
  startedAt: number;
  limitMs: number;
  now: number;
}): TurnDecision {
  const { end } = input;
  let why: TurnShortfall;
  if (end.kind === "no-output") why = "no-output";
  else if (end.kind === "invalid") why = ranOutOfSteps(input.steps) ? "steps" : "invalid";
  else if (end.implemented) return { kind: "done" };
  // A claim that the default branch already holds the task goes straight to the factory's check,
  // whatever work the turn did, and even out of steps: the check is the gate, and a claim it cannot
  // verify fails the run (one attempt, not a continuation).
  else if (end.alreadyDone) return { kind: "done" };
  else if (ranOutOfSteps(input.steps)) why = "steps";
  else if (!credibleRefusal(end.reason, input.steps, input.earlierWork)) why = "refused";
  else return { kind: "done" };
  const stopped = (outOfTime: boolean): TurnDecision => {
    const all = [...input.earlier, why];
    const outOfSteps = all.filter((each) => each === "steps").length;
    const refused = all.filter((each) => each === "refused").length;
    const kind = outOfSteps === all.length ? "steps" : "no-output";
    return { kind: "stopped", turns: all.length, why: kind, outOfSteps, refused, outOfTime };
  };
  if (input.turns > MAX_CONTINUATIONS) return stopped(false);
  const remaining = input.startedAt + input.limitMs - input.now;
  if (remaining < MIN_CONTINUATION_MS) return stopped(true);
  const work = (input.earlierWork ?? 0) + workSteps(input.steps);
  return { kind: "continue", timeoutMs: remaining, why, work };
}

/**
 * The `self-review` turn's plan, or null when the phase's time limit leaves no room for the turn
 * and the `vp run ready` after it (`MIN_SELF_REVIEW_MS`): the turn runs within
 * `SELF_REVIEW_TURN_MS` and within what the phase, started at `startedAt` with `limitMs` in all,
 * leaves (the check `resumePlan()` makes). A phase start the run cannot read (`null`) plans
 * nothing.
 */
export function selfReviewPlan(input: {
  /** The phase's start, as its `step-budget` step recorded it. */
  startedAt: number | null;
  limitMs: number;
  now: number;
}): { timeoutMs: number } | null {
  const { startedAt, limitMs, now } = input;
  if (startedAt === null) return null;
  const left = startedAt + limitMs - now;
  if (left < MIN_SELF_REVIEW_MS) return null;
  const timeoutMs = Math.min(SELF_REVIEW_TURN_MS, left);
  return { timeoutMs };
}

/**
 * How a turn that failed on a transient model error is resumed (`isTransient()`), or null when it
 * is not worth it: within its phase's `deadline` (null when the run cannot tell it, which resumes
 * nothing), after `backoffMs`, with at least `MIN_CONTINUATION_MS` left; and with the steps its
 * budget has left (`turn`), at least one, so a turn cut off at its forced report gets to return
 * it. The resume's count starts over on that budget, so its own steps decide whether it ran out.
 */
export function resumePlan(input: {
  turn: TurnSteps | null;
  deadline: number | null;
  backoffMs: number;
  now: number;
}): { steps: number; timeoutMs: number } | null {
  const { turn, deadline, backoffMs, now } = input;
  if (turn === null || deadline === null) return null;
  const timeoutMs = deadline - now - backoffMs;
  if (timeoutMs < MIN_CONTINUATION_MS) return null;
  return { steps: Math.max(1, turn.budget - turn.steps), timeoutMs };
}
