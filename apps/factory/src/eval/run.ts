/**
 * The eval's runner: what a run of the cases is made of, in one place, so a test runs it without
 * a model, a network or a clone. It reads the CLI's flags, selects the cases a run runs, runs the
 * harness on a case — the planner's turn, or the implement turn of a build or triage case and the
 * review that follows it — and scores it with `scoreCase()`, and builds the report that names the
 * model, the cases and the factory's own commit. The same flags and the same report serve the
 * three agents' cases.
 *
 * The Node side — cloning a case's commit, the tools that run there, reading the policy, the skill
 * and the board from the clone, committing the turn's change, running `vp run ready`, writing the
 * report — is `apps/factory/scripts/local.ts` and `apps/factory/scripts/eval.ts`, since the app's
 * typecheck has the Workers' types and not Node's. Everything here is pure: the CLI injects the
 * model, the tools and what it read.
 */
import type { Board } from "../plan/board.ts";
import type { RepoPolicy } from "../policy.ts";
import type { SkillFile } from "../skills.ts";
import { type ChangeCase, type EvalCase, isFixCase, type PlanCase } from "./case.ts";
import {
  type ChangeDiff,
  type CommandRun,
  changePrompt,
  changeStepBudget,
  changeSystemPrompt,
  readChangeReport,
  readFixReview,
  readReview,
  reviewCallInput,
} from "./change.ts";
import {
  changeTurnSkills,
  type EvalModel,
  type EvalTools,
  runChangeTurn,
  runPlanTurn,
  runReviewCall,
} from "./harness.ts";
import { buildReport, renderReport, type EvalReport } from "./report.ts";
import { type CaseScore, type ChangeRun, type EvalOutcome, scoreCase } from "./score.ts";

/** The cases' directory, relative to the repository root: the eval's only data. */
export const CASES_DIR = "apps/factory/src/eval/cases";

/** Where a run writes its report when `--out` names no directory. */
export const DEFAULT_OUT = "eval-report";

export const USAGE =
  "vpx apps/factory/scripts/eval.ts --model <id> [--case <id>] [--limit <steps>] [--out <dir>]";

/** What a run of the eval was asked for. */
export interface RunArgs {
  /** The Workers AI model every case's turn asks. */
  model: string;
  /** The one case to run, or null for every loaded case. */
  case: string | null;
  /** The most model calls a case's turn may make; the case's own budget when null. */
  limit: number | null;
  /** The directory the report is written to, as the CLI resolves it. */
  out: string;
}

export type ParsedArgs = { ok: true; args: RunArgs } | { ok: false; error: string };

/**
 * Reads the CLI's flags: `--model` is required, `--case` runs one case (every loaded case when
 * absent), `--limit` overrides the case's step budget, and `--out` names the report's directory.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  let model = "";
  let caseId: string | null = null;
  let limit: number | null = null;
  let out = DEFAULT_OUT;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag !== "--model" && flag !== "--case" && flag !== "--limit" && flag !== "--out") {
      return { ok: false, error: `unknown argument ${JSON.stringify(flag)}; ${USAGE}` };
    }
    const value = argv[index + 1]?.trim() ?? "";
    if (value === "" || value.startsWith("--")) {
      return { ok: false, error: `${flag} needs a value; ${USAGE}` };
    }
    index += 1;
    if (flag === "--model") model = value;
    else if (flag === "--case") caseId = value;
    else if (flag === "--out") out = value;
    else {
      const steps = Number(value);
      if (!Number.isInteger(steps) || steps <= 0) {
        return {
          ok: false,
          error: `--limit takes a positive whole number of steps, not ${JSON.stringify(value)}`,
        };
      }
      limit = steps;
    }
  }
  if (model === "") return { ok: false, error: `--model names the model to run; ${USAGE}` };
  return { ok: true, args: { model, case: caseId, limit, out } };
}

export type CaseSelection = { ok: true; run: EvalCase[] } | { ok: false; error: string };

/**
 * The cases a run runs: the one `id` names, or every loaded case, whichever agent's case it is —
 * the harness runs the planner's turn, and the implement turn of a build or triage case. A case that
 * is not loaded is an error, since a run of one case that cannot run has nothing to report.
 */
export function selectCases(cases: readonly EvalCase[], id: string | null): CaseSelection {
  if (id === null) return { ok: true, run: [...cases] };
  const entry = cases.find((each) => each.id === id);
  if (entry === undefined) {
    const known = cases.map((each) => each.id).join(", ") || "(none)";
    return { ok: false, error: `there is no case ${JSON.stringify(id)}; the cases are ${known}` };
  }
  return { ok: true, run: [entry] };
}

export interface PlanRunOptions {
  /** The model the run asked for, as the report names it. */
  model: string;
  /** The model the harness drives. */
  client: EvalModel;
  /** The tools the turn's model calls run, on the case's clone. */
  tools: EvalTools;
  /** The repository's policy at the case's commit, which `validatePlan()` reads. */
  policy: RepoPolicy;
  /** The names at the repository's root at the case's commit (`validatePlan()`'s `root`). */
  root: readonly string[];
  /** The repository's plan skill at the case's commit, as the plan prompt shows it. */
  skill: string;
  /** The extras at the case's clone, which join the case's skills in the turn's index. */
  cloneSkills?: readonly SkillFile[];
  /** The most model calls the turn may make; the case's cap when absent. */
  limit?: number;
}

/**
 * Runs one plan case and scores it: the harness runs the turn on the case's clone, and
 * `scoreCase()` reads what it ended with — whether it finished, whether the plan it reported
 * passed `validatePlan()` the first time it was checked, and the skills it loaded before its
 * report.
 */
export async function runPlanCase(entry: PlanCase, options: PlanRunOptions): Promise<CaseScore> {
  const turn = await runPlanTurn({
    entry,
    model: options.client,
    tools: options.tools,
    skill: options.skill,
    ...(options.cloneSkills === undefined ? {} : { cloneSkills: options.cloneSkills }),
    limit: options.limit,
  });
  const outcome: EvalOutcome = {
    case: entry.id,
    model: options.model,
    agent: "plan",
    finished: turn.finished,
    reason: turn.reason,
    plan:
      turn.plan === null
        ? null
        : {
            plan: turn.plan,
            policy: options.policy,
            root: [...options.root],
            loads: [...turn.loads],
          },
  };
  return scoreCase(entry, outcome);
}

export interface ChangeRunOptions {
  /** The model the run asked for, as the report names it. */
  model: string;
  /** The model the harness drives. */
  client: EvalModel;
  /** The tools the turn's model calls run, on the case's clone. */
  tools: EvalTools;
  /**
   * The tools the review's calls run, when they differ from the turn's: the runner makes the
   * review's `run_command` read-only, by putting the clone back after each one (`reviewTools()`
   * in `scripts/local.ts`). The turn's when absent.
   */
  reviewTools?: EvalTools;
  /** The repository's build skill at the case's commit, as the turn's prompt shows it. */
  skill: string;
  /** The repository's review skill at the case's commit, as the review's prompt shows it. */
  reviewSkill: string;
  /** The extras at the case's clone for the build agent, which join the case's skills. */
  cloneSkills?: readonly SkillFile[];
  /**
   * The board the case builds: a build case's approved board, checked with `checkBoard()`, or a
   * triage case's bug board (`caseBugBoard()`).
   */
  board: Board | null;
  /** The change the turn left, as the review reads it; the CLI commits it in the clone first. */
  diff: () => Promise<ChangeDiff>;
  /** Runs `vp run ready` in the clone, as CI does. */
  ready: () => Promise<CommandRun>;
  /** The most model calls the turn may make; the case's step budget when absent. */
  limit?: number;
}

/**
 * Runs one build or triage case and scores it: the harness runs the case's turn — a build's
 * implement turn or a recorded fix round, or a triage case's on its bug board, under the task's
 * step budget — and then, when the turn reported the change built, `vp run ready` runs in the
 * clone and the review agent is asked for its verdict over the diff the turn left, reading the
 * clone with `run_command`. `scoreCase()` reads whether the turn finished, whether it built within
 * its steps, `vp run ready`'s result, the review's verdict, the skills the turn loaded before its
 * first `write_file` and, for a fix-round case, how the re-review judged each recorded finding. A turn that reported the task not built is not verified
 * or reviewed: there is nothing to verify.
 */
export async function runChangeCase(
  entry: ChangeCase,
  options: ChangeRunOptions,
): Promise<CaseScore> {
  const budget = options.limit ?? changeStepBudget(entry, options.board);
  // The turn's skills: the case's, and the extras at its clone, as the prompt's `<skills>` block
  // lists them and `load_skill` answers from them.
  const skills = changeTurnSkills(entry, options.cloneSkills);
  const prepared = changePrompt({
    entry,
    skill: options.skill,
    index: skills.index,
    board: options.board,
    steps: budget,
  });
  if (!prepared.ok) return unrunnableScore(entry, options.model, prepared.error);
  const turn = await runChangeTurn({
    entry,
    model: options.client,
    tools: options.tools,
    system: changeSystemPrompt(),
    prompt: prepared.prompt,
    skills: skills.skills,
    limit: budget,
  });
  const outcome = (finished: boolean, reason: string, change: ChangeRun | null): EvalOutcome => ({
    case: entry.id,
    model: options.model,
    agent: entry.agent,
    finished,
    reason,
    change,
  });
  if (!turn.finished) return scoreCase(entry, outcome(false, turn.reason, null));
  const reported = readChangeReport(turn.report);
  if (!reported.ok) {
    return scoreCase(
      entry,
      outcome(false, `the report does not match its schema: ${reported.error}`, null),
    );
  }
  const change: ChangeRun = {
    built: reported.built,
    loads: [...turn.loads],
    steps: turn.steps,
    verdict: null,
    fix: null,
    ready: false,
  };
  if (!reported.built) return scoreCase(entry, outcome(true, reported.reason, change));
  const diff = await options.diff();
  change.ready = (await options.ready()).passed;
  const review = await runReviewCall({
    model: options.client,
    tools: options.reviewTools ?? options.tools,
    ...reviewCallInput({ entry, skill: options.reviewSkill, diff }),
  });
  if (review.finished) {
    const read = isFixCase(entry) ? readFixReview(entry, review.report) : readReview(review.report);
    change.verdict = read.ok ? read.verdict : null;
    change.fix = read.ok && isFixCase(entry) ? read.review : null;
  }
  return scoreCase(entry, outcome(true, "", change));
}

/**
 * A case's score when its run could not start — the policy at its commit is invalid, the board
 * fails the factory's checks, or the dependencies would not install. Nothing was planned, built or
 * reviewed, and the report says why.
 */
export function unrunnableScore(entry: EvalCase, model: string, reason: string): CaseScore {
  return scoreCase(
    entry,
    entry.agent === "plan"
      ? { case: entry.id, model, agent: "plan", finished: false, reason, plan: null }
      : { case: entry.id, model, agent: entry.agent, finished: false, reason, change: null },
  );
}

/**
 * A plan case's score when its run could not start: the policy at the case's commit is invalid,
 * and the plan step refuses to plan on one, so the run ends unfinished and the report says why.
 */
export function invalidPolicyScore(entry: PlanCase, model: string, error: string): CaseScore {
  return unrunnableScore(entry, model, `the policy at the case's commit is invalid: ${error}`);
}

/** One run's report: the factory's commit and every model's scores. */
export interface RunReport extends EvalReport {
  /** The oxc-factory commit the run is of: its prompts, checks, scorers and harness. */
  factory: string;
}

/** Groups a run's scores into its report, as `buildReport()` does, and adds the factory's commit. */
export function buildRunReport(input: {
  factory: string;
  scores: readonly CaseScore[];
  name?: string | null;
}): RunReport {
  return {
    ...buildReport(input.scores, input.name ?? null),
    factory: input.factory,
  };
}

/**
 * The run's report as Markdown: `renderReport()`'s, under a line naming the factory's commit. The
 * model is each section's heading and the case each row, so a report says which model and case
 * every score is of.
 */
export function renderRun(report: RunReport): string {
  const [heading = "# Eval report", ...rest] = renderReport(report).split("\n");
  return [heading, "", `Factory commit: \`${report.factory}\``, ...rest].join("\n");
}

/** The run's report as JSON text: the same fields, for a later run to compare against. */
export function renderRunJson(report: RunReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
