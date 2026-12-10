/**
 * The eval's runner: what a run of the cases is made of, in one place, so a test runs it without
 * a model, a network or a clone. It reads the CLI's flags, selects the cases a run runs, runs the
 * harness on a case and scores it with `scoreCase()`, and builds the report that names the model,
 * the cases and the factory's own commit.
 *
 * The Node side — cloning a case's commit, the tools that run there, reading the policy and the
 * skill from the clone, writing the report — is `apps/factory/scripts/local.ts` and
 * `apps/factory/scripts/eval.ts`, since the app's typecheck has the Workers' types and not
 * Node's. Everything here is pure: the CLI injects the model, the tools and what it read.
 */
import type { RepoPolicy } from "../policy.ts";
import type { EvalCase, PlanCase } from "./case.ts";
import type { EvalModel, EvalTools } from "./harness.ts";
import { runPlanTurn } from "./harness.ts";
import { buildReport, renderReport, type EvalReport } from "./report.ts";
import { type CaseScore, type EvalOutcome, scoreCase } from "./score.ts";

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
  /** The most model calls a case's turn may make; the case's own cap when null. */
  limit: number | null;
  /** The directory the report is written to, as the CLI resolves it. */
  out: string;
}

export type ParsedArgs = { ok: true; args: RunArgs } | { ok: false; error: string };

/**
 * Reads the CLI's flags: `--model` is required, `--case` runs one case (every loaded case when
 * absent), `--limit` overrides the case's step cap, and `--out` names the report's directory.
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

/** A case the run loaded but the harness does not run yet. */
export interface RunSkip {
  case: string;
  reason: string;
}

export type CaseSelection =
  | { ok: true; run: PlanCase[]; skipped: RunSkip[] }
  | { ok: false; error: string };

/**
 * The cases a run runs: the one `id` names, or every loaded case. The harness drives the plan
 * agent's turn, so a build or triage case is skipped with the reason in the report — and is an
 * error when `id` asked for it, since a run of one case that cannot run has nothing to report.
 */
export function selectCases(cases: readonly EvalCase[], id: string | null): CaseSelection {
  const runsOnly = "the harness runs plan cases only";
  if (id !== null) {
    const entry = cases.find((each) => each.id === id);
    if (entry === undefined) {
      const known = cases.map((each) => each.id).join(", ") || "(none)";
      return { ok: false, error: `there is no case ${JSON.stringify(id)}; the cases are ${known}` };
    }
    if (entry.agent !== "plan") {
      return { ok: false, error: `${runsOnly}: ${id} is a ${entry.agent} case` };
    }
    return { ok: true, run: [entry], skipped: [] };
  }
  return {
    ok: true,
    run: cases.filter((entry): entry is PlanCase => entry.agent === "plan"),
    skipped: cases
      .filter((entry) => entry.agent !== "plan")
      .map((entry) => ({ case: entry.id, reason: `${runsOnly}: this is a ${entry.agent} case` })),
  };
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
  /** The most model calls the turn may make; the case's cap when absent. */
  limit?: number;
}

/**
 * Runs one plan case and scores it: the harness runs the turn on the case's clone, and
 * `scoreCase()` reads what it ended with — whether it finished, and whether the plan it reported
 * passed `validatePlan()` the first time it was checked.
 */
export async function runPlanCase(entry: PlanCase, options: PlanRunOptions): Promise<CaseScore> {
  const turn = await runPlanTurn({
    entry,
    model: options.client,
    tools: options.tools,
    skill: options.skill,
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
        : { plan: turn.plan, policy: options.policy, root: [...options.root] },
  };
  return scoreCase(entry, outcome);
}

/**
 * A plan case's score when its run could not start: the policy at the case's commit is invalid,
 * and the plan step refuses to plan on one, so the run ends unfinished and the report says why.
 */
export function invalidPolicyScore(entry: PlanCase, model: string, error: string): CaseScore {
  return scoreCase(entry, {
    case: entry.id,
    model,
    agent: "plan",
    finished: false,
    reason: `the policy at the case's commit is invalid: ${error}`,
    plan: null,
  });
}

/** One run's report: the factory's commit, every model's scores, and the cases it skipped. */
export interface RunReport extends EvalReport {
  /** The oxc-factory commit the run is of: its prompts, checks, scorers and harness. */
  factory: string;
  /** The cases the run loaded but the harness does not run yet. */
  skipped: RunSkip[];
}

/** Groups a run's scores into its report, as `buildReport()` does, and adds what it skipped. */
export function buildRunReport(input: {
  factory: string;
  scores: readonly CaseScore[];
  skipped: readonly RunSkip[];
  name?: string | null;
}): RunReport {
  return {
    ...buildReport(input.scores, input.name ?? null),
    factory: input.factory,
    skipped: [...input.skipped],
  };
}

/**
 * The run's report as Markdown: `renderReport()`'s, under a line naming the factory's commit, and
 * the cases the run skipped. The model is each section's heading and the case each row, so a
 * report says which model and case every score is of.
 */
export function renderRun(report: RunReport): string {
  const [heading = "# Eval report", ...rest] = renderReport(report).split("\n");
  const lines = [heading, "", `Factory commit: \`${report.factory}\``];
  if (report.skipped.length > 0) {
    lines.push("", "Skipped:", ...report.skipped.map((skip) => `- ${skip.case}: ${skip.reason}`));
  }
  return [...lines, ...rest].join("\n");
}

/** The run's report as JSON text: the same fields, for a later run to compare against. */
export function renderRunJson(report: RunReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
