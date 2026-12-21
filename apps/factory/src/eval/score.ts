/**
 * The eval's scoring: what a recorded run of a case is worth, criterion by criterion, as pure
 * functions over the run's record. The runner records what a run did; the scorers read it with the
 * factory's own checks (`validatePlan()`, `ranOutOfSteps()`), so the eval and the factory cannot
 * drift apart. No model, no network, no filesystem.
 */
import { ranOutOfSteps, type TurnSteps } from "../build/budget.ts";
import { validatePlan } from "../plan/board.ts";
import type { RepoPolicy } from "../policy.ts";
import { judgedFindings } from "../review/planned.ts";
import type { Review, Verdict } from "../review/report.ts";
import {
  type ChangeCase,
  type EvalAgent,
  type EvalCase,
  type FixCase,
  isFixCase,
  knownText,
  type PlanCase,
} from "./case.ts";
import { caseReReview } from "./change.ts";

/** What a plan case's run returned, and what `validatePlan()` needs to check it. */
export interface PlanRun {
  /** The plan output the planner returned the first time, before any fix it was asked for. */
  plan: unknown;
  /** The skills the turn loaded before its report, oldest first (`skills-loaded` reads them). */
  loads: readonly string[];
  /** The repository's policy at the case's commit, which `validatePlan()` reads. */
  policy: RepoPolicy;
  /** The names at the repository's root at the case's commit (`validatePlan()`'s `root`). */
  root?: string[];
}

/** What a build or triage case's run left, as its steps read it. */
export interface ChangeRun {
  /** Whether the run built the change, by the build agent's report. */
  built: boolean;
  /**
   * The skills the turn loaded before its first `write_file`, oldest first: the fix round's
   * loads, for a fix-round case, so `skills-loaded` reads the round's own turn.
   */
  loads: readonly string[];
  /** The model calls of the turn that did the work, as the agent counted them (`TurnSteps`). */
  steps: TurnSteps | null;
  /** The verdict a review recorded on the change's head, or null when none did. */
  verdict: Verdict | null;
  /**
   * A fix-round case's re-review: the review the review agent returned, after `reReviewed()`
   * re-reported each finding it left open. Null for a case that runs no fix round, and for a
   * re-review the review's schema refused.
   */
  fix: Review | null;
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
  /** A fix-round case: the re-review judged every finding the case records resolved. */
  "findings-resolved",
  /** A fix-round case: the re-review raised no blocking finding of its own. */
  "no-new-blocking",
  /**
   * Every case: the skills the turn loaded before its first `write_file` (a plan case: before
   * its report) are exactly the case's `expected.loads`. It measures a run: no factory check
   * reads it.
   */
  "skills-loaded",
  /** A build or triage case: `vp run ready` passed on the change. */
  "ready",
] as const;

export type Criterion = (typeof CRITERIA)[number];

/** The criteria each agent's cases are scored on: a plan's board, or a change and its review. */
export const CASE_CRITERIA: Readonly<Record<EvalAgent, readonly Criterion[]>> = {
  plan: ["finished", "plan-valid", "skills-loaded"],
  build: ["finished", "built-in-budget", "review-verdict", "skills-loaded", "ready"],
  triage: ["finished", "built-in-budget", "review-verdict", "skills-loaded", "ready"],
};

/**
 * The criteria a fix-round case is scored on: the change's, and the re-review's judgement of each
 * recorded finding — every one resolved, and no blocking finding of its own.
 */
export const FIX_CRITERIA: readonly Criterion[] = [
  "finished",
  "built-in-budget",
  "review-verdict",
  "findings-resolved",
  "no-new-blocking",
  "skills-loaded",
  "ready",
];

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
      ? planCriteria(entry, planOutcome(outcome))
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

function planCriteria(entry: PlanCase, outcome: PlanOutcome): CriterionResult[] {
  return [
    finishedResult(outcome),
    planResult(outcome),
    skillsResult(entry, outcome, outcome.plan?.loads ?? null),
  ];
}

function changeCriteria(entry: ChangeCase, outcome: ChangeOutcome): CriterionResult[] {
  const criteria = [finishedResult(outcome), builtResult(outcome), verdictResult(entry, outcome)];
  if (isFixCase(entry)) {
    criteria.push(findingsResult(entry, outcome), blockingResult(entry, outcome));
  }
  criteria.push(skillsResult(entry, outcome, outcome.change?.loads ?? null));
  criteria.push(readyResult(outcome));
  return criteria;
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

/** The re-review a fix-round case's criteria read, or the result of having none. */
type ReReviewRead = { ok: true; review: Review } | { ok: false; result: CriterionResult };

function reReviewOf(outcome: ChangeOutcome, criterion: Criterion): ReReviewRead {
  if (!outcome.finished || outcome.change === null) {
    return { ok: false, result: missing(outcome, criterion) };
  }
  const review = outcome.change.fix;
  if (review === null) {
    return { ok: false, result: failed(criterion, "no re-review recorded a review") };
  }
  return { ok: true, review };
}

/**
 * Every finding the case records must be judged `resolved` by the re-review. `judgedFindings()`
 * is the factory's own rule: a blocking finding the re-review left unjudged is still open, and a
 * finding it did not judge at all is counted here, so a round that says nothing resolves nothing.
 */
function findingsResult(entry: FixCase, outcome: ChangeOutcome): CriterionResult {
  const read = reReviewOf(outcome, "findings-resolved");
  if (!read.ok) return read.result;
  const judged = judgedFindings(caseReReview(entry, read.review));
  const open = judged.find((one) => one.state === "still-open");
  if (open !== undefined) {
    return failed(
      "findings-resolved",
      `the re-review left finding ${open.finding} (${open.recorded.path}:${open.recorded.line}) open: ${open.reason}`,
    );
  }
  const recorded = entry.fix.review.findings.length;
  if (judged.length < recorded) {
    return failed(
      "findings-resolved",
      `the re-review judged ${judged.length} of the ${recorded} findings`,
    );
  }
  return passed("findings-resolved");
}

/** A finding's place in a review, as `reReviewed()` matches a re-review's own to a recorded one. */
function findingKey(finding: { path: string; line: number; severity: string }): string {
  return `${finding.path}:${finding.line}:${finding.severity}`;
}

/**
 * The re-review must raise no blocking finding of its own. A blocking finding at the place of one
 * the case records is that finding reported again, which `findings-resolved` already judges; one
 * anywhere else is new, and blocks the merge whatever the earlier round did.
 */
function blockingResult(entry: FixCase, outcome: ChangeOutcome): CriterionResult {
  const read = reReviewOf(outcome, "no-new-blocking");
  if (!read.ok) return read.result;
  const recorded = new Set(entry.fix.review.findings.map(findingKey));
  const raised = read.review.findings.find(
    (finding) => finding.severity === "blocking" && !recorded.has(findingKey(finding)),
  );
  if (raised !== undefined) {
    return failed(
      "no-new-blocking",
      `the re-review raised a new blocking finding at ${raised.path}:${raised.line}`,
    );
  }
  return passed("no-new-blocking");
}

/** Whether two lists name the same skills: a set's order says nothing, and a repeat says nothing. */
function sameSkills(loaded: readonly string[], expected: readonly string[]): boolean {
  const one = new Set(loaded);
  const other = new Set(expected);
  if (one.size !== other.size) return false;
  for (const name of one) if (!other.has(name)) return false;
  return true;
}

/** Skill names for a failure's reason, sorted, or `(none)` when the set is empty. */
function listed(names: readonly string[]): string {
  const set = [...new Set(names)].sort();
  return set.length === 0 ? "(none)" : set.join(", ");
}

/**
 * `skills-loaded`: the skills the turn loaded before it started the work are exactly the case's
 * `expected.loads`, not a superset of them. A run that loads every skill its prompt lists read
 * ones that do not apply, so it fails a case that expects none. An absent `expected.loads`
 * expects no loads at all.
 */
function skillsResult(
  entry: EvalCase,
  outcome: EvalOutcome,
  loads: readonly string[] | null,
): CriterionResult {
  if (!outcome.finished || loads === null) return missing(outcome, "skills-loaded");
  const expected = entry.expected.loads ?? [];
  if (sameSkills(loads, expected)) return passed("skills-loaded");
  return failed(
    "skills-loaded",
    `the turn loaded ${listed(loads)}; the case expects ${listed(expected)}`,
  );
}

function readyResult(outcome: ChangeOutcome): CriterionResult {
  if (!outcome.finished || outcome.change === null) return missing(outcome, "ready");
  if (!outcome.change.ready) return failed("ready", "vp run ready failed on the change");
  return passed("ready");
}
