/**
 * The eval's scoring: what a recorded run of a case is worth, criterion by criterion, as pure
 * functions over the run's record. The runner records what a run did; the scorers read it with the
 * factory's own checks (`validatePlan()`, `ranOutOfSteps()`), so the eval and the factory cannot
 * drift apart. No model, no network, no filesystem.
 */
import { ranOutOfSteps, type TurnSteps } from "../build/budget.ts";
import { validatePlan } from "../plan/board.ts";
import type { RepoPolicy } from "../policy.ts";
import type { Verdict } from "../review/report.ts";
import { type ChangeCase, type EvalAgent, type EvalCase, knownText } from "./case.ts";

/** What a plan case's run returned, and what `validatePlan()` needs to check it. */
export interface PlanRun {
  /** The plan output the planner returned the first time, before any fix it was asked for. */
  plan: unknown;
  /** The repository's policy at the case's commit, which `validatePlan()` reads. */
  policy: RepoPolicy;
  /** The names at the repository's root at the case's commit (`validatePlan()`'s `root`). */
  root?: string[];
}

/** What a build or triage case's run left, as its steps read it. */
export interface ChangeRun {
  /** Whether the run built the change, by the build agent's report. */
  built: boolean;
  /** The model calls of the turn that did the work, as the agent counted them (`TurnSteps`). */
  steps: TurnSteps | null;
  /** The verdict a review recorded on the change's head, or null when none did. */
  verdict: Verdict | null;
  /** Whether `vp run ready` passed on the change. */
  ready: boolean;
}

interface OutcomeBase {
  /** The id of the case the run was of. */
  case: string;
  /** The Workers AI model the run asked for, e.g. `@cf/zai-org/glm-5.3`. */
  model: string;
  /** Whether the run finished: the agent's report, or a refusal the factory honors. */
  finished: boolean;
  /** Why it did not finish, for the report; empty when it did. */
  reason: string;
}

/** What one run of a case recorded, which the scorers read. */
export type EvalOutcome =
  | (OutcomeBase & { agent: "plan"; plan: PlanRun | null })
  | (OutcomeBase & { agent: "build" | "triage"; change: ChangeRun | null });

type PlanOutcome = Extract<EvalOutcome, { agent: "plan" }>;
type ChangeOutcome = Extract<EvalOutcome, { agent: "build" | "triage" }>;

/** The criteria a case is scored on, in the order the report lists them. */
export const CRITERIA = [
  /** The run reached an end the factory accepts: a report, or a credible refusal. */
  "finished",
  /** A plan case: the board passed `validatePlan()` the first time it was checked. */
  "plan-valid",
  /** A build or triage case: the change was built without using up its step budget. */
  "built-in-budget",
  /** A build or triage case: the review's verdict was the one a good run ends with. */
  "review-verdict",
  /** A build or triage case: `vp run ready` passed on the change. */
  "ready",
] as const;

export type Criterion = (typeof CRITERIA)[number];

/** The criteria each agent's cases are scored on: a plan's board, or a change and its review. */
export const CASE_CRITERIA: Readonly<Record<EvalAgent, readonly Criterion[]>> = {
  plan: ["finished", "plan-valid"],
  build: ["finished", "built-in-budget", "review-verdict", "ready"],
  triage: ["finished", "built-in-budget", "review-verdict", "ready"],
};

/** One criterion's result on one case. */
export interface CriterionResult {
  criterion: Criterion;
  passed: boolean;
  /** Why it failed, for the report; empty when it passed. */
  reason: string;
}

/** One case's score on one model. */
export interface CaseScore {
  /** The case's id. */
  id: string;
  agent: EvalAgent;
  /** The model the run asked for. */
  model: string;
  /** The case's known good outcome, as the report shows it beside the score. */
  known: string;
  /** The criteria the case is scored on, in `CRITERIA` order. */
  criteria: CriterionResult[];
  /** Whether every criterion passed. */
  passed: boolean;
}

/**
 * Scores one case's recorded run: every criterion the case's agent is scored on, in `CRITERIA`
 * order, and whether all of them passed. A criterion other than `finished` is only meaningful
 * once the run finished, so it fails with that reason when the run did not. Throws when the
 * outcome is not of this case: a runner that pairs them wrongly should not produce a score.
 */
export function scoreCase(entry: EvalCase, outcome: EvalOutcome): CaseScore {
  if (outcome.case !== entry.id) {
    throw new Error(`the outcome is of case ${outcome.case}, not ${entry.id}`);
  }
  const criteria =
    entry.agent === "plan"
      ? planCriteria(planOutcome(outcome))
      : changeCriteria(entry, changeOutcome(outcome));
  return {
    id: entry.id,
    agent: entry.agent,
    model: outcome.model,
    known: knownText(entry.known),
    criteria,
    passed: criteria.every((result) => result.passed),
  };
}

function planOutcome(outcome: EvalOutcome): PlanOutcome {
  if (outcome.agent !== "plan") throw new Error("the outcome is not a plan run");
  return outcome;
}

function changeOutcome(outcome: EvalOutcome): ChangeOutcome {
  if (outcome.agent === "plan") throw new Error("the outcome is not a build or triage run");
  return outcome;
}

function planCriteria(outcome: PlanOutcome): CriterionResult[] {
  return [finishedResult(outcome), planResult(outcome)];
}

function changeCriteria(entry: ChangeCase, outcome: ChangeOutcome): CriterionResult[] {
  return [
    finishedResult(outcome),
    builtResult(outcome),
    verdictResult(entry, outcome),
    readyResult(outcome),
  ];
}

function passed(criterion: Criterion): CriterionResult {
  return { criterion, passed: true, reason: "" };
}

function failed(criterion: Criterion, reason: string): CriterionResult {
  return { criterion, passed: false, reason };
}

function finishedResult(outcome: EvalOutcome): CriterionResult {
  if (outcome.finished) return passed("finished");
  return failed("finished", outcome.reason || "the run did not finish");
}

/** Why a criterion that reads the run's output fails when the run recorded none. */
function missing(outcome: EvalOutcome, criterion: Criterion): CriterionResult {
  return failed(
    criterion,
    outcome.finished ? "the run recorded nothing to score" : "the run did not finish",
  );
}

function planResult(outcome: PlanOutcome): CriterionResult {
  if (!outcome.finished || outcome.plan === null) return missing(outcome, "plan-valid");
  const checked = validatePlan(outcome.plan.plan, outcome.plan.policy, outcome.plan.root);
  if (checked.ok) return passed("plan-valid");
  return failed(
    "plan-valid",
    `validatePlan() failed: ${checked.errors[0] ?? "the plan is invalid"}`,
  );
}

function builtResult(outcome: ChangeOutcome): CriterionResult {
  if (!outcome.finished || outcome.change === null) return missing(outcome, "built-in-budget");
  const change = outcome.change;
  if (!change.built) return failed("built-in-budget", "the run did not build the change");
  if (change.steps === null) return failed("built-in-budget", "the run recorded no step count");
  if (ranOutOfSteps(change.steps)) {
    return failed("built-in-budget", `the turn used its whole ${change.steps.budget}-step budget`);
  }
  return passed("built-in-budget");
}

function verdictResult(entry: ChangeCase, outcome: ChangeOutcome): CriterionResult {
  if (!outcome.finished || outcome.change === null) return missing(outcome, "review-verdict");
  const { verdict } = outcome.change;
  if (verdict === null) return failed("review-verdict", "no review recorded a verdict");
  if (verdict !== entry.expected.verdict) {
    return failed(
      "review-verdict",
      `the review's verdict was ${verdict}, not ${entry.expected.verdict}`,
    );
  }
  return passed("review-verdict");
}

function readyResult(outcome: ChangeOutcome): CriterionResult {
  if (!outcome.finished || outcome.change === null) return missing(outcome, "ready");
  if (!outcome.change.ready) return failed("ready", "vp run ready failed on the change");
  return passed("ready");
}
