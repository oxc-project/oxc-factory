/**
 * The eval's report: one run's scores per model and per case, with per-criterion totals, and the
 * comparison of two runs. Ordering is by code unit (`compareText()`), never by the order the runs
 * finished in, so two runs' reports line up case by case.
 */
import { compareText } from "./case.ts";
import { CRITERIA, type CaseScore, type Criterion } from "./score.ts";

/** One criterion's totals over a model's cases. */
export interface CriterionTotal {
  criterion: Criterion;
  /** The cases the run scored on it. */
  scored: number;
  passed: number;
}

/** One model's scores: every case it ran, sorted by id, and its totals. */
export interface ModelReport {
  model: string;
  cases: CaseScore[];
  /** Every criterion, in `CRITERIA` order, whether or not a case scored on it. */
  totals: CriterionTotal[];
  /** The cases that passed every criterion. */
  passed: number;
}

/** One run's report: its models, sorted by name. */
export interface EvalReport {
  /** The run's name, when it has one, so two runs' reports tell apart. */
  run: string | null;
  models: ModelReport[];
}

/**
 * Groups a run's scores by model, sorts the models by name and each model's cases by id, and
 * totals every criterion over the cases that scored on it.
 */
export function buildReport(scores: readonly CaseScore[], run: string | null = null): EvalReport {
  const byModel = new Map<string, CaseScore[]>();
  for (const score of scores) {
    const cases = byModel.get(score.model);
    if (cases === undefined) byModel.set(score.model, [ordered(score)]);
    else cases.push(ordered(score));
  }
  const models = [...byModel.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([model, cases]) => {
      cases.sort((a, b) => compareText(a.id, b.id));
      return {
        model,
        cases,
        totals: totals(cases),
        passed: cases.filter((score) => score.passed).length,
      };
    });
  return { run, models };
}

/** A score with its criteria in `CRITERIA` order, whatever order they were given in. */
function ordered(score: CaseScore): CaseScore {
  return {
    ...score,
    criteria: [...score.criteria].sort(
      (a, b) => CRITERIA.indexOf(a.criterion) - CRITERIA.indexOf(b.criterion),
    ),
  };
}

function totals(cases: readonly CaseScore[]): CriterionTotal[] {
  return CRITERIA.map((criterion) => {
    let scored = 0;
    let passed = 0;
    for (const score of cases) {
      const result = score.criteria.find((each) => each.criterion === criterion);
      if (result === undefined) continue;
      scored += 1;
      if (result.passed) passed += 1;
    }
    return { criterion, scored, passed };
  });
}

/** One criterion's passed count in each run, and their difference. */
export interface CriterionDelta {
  criterion: Criterion;
  before: number;
  after: number;
  delta: number;
}

/** A case whose result changed between two runs. */
export interface CaseChange {
  case: string;
  before: boolean;
  after: boolean;
}

/** One model in two runs: its totals' deltas and the cases whose result changed. */
export interface ModelDiff {
  model: string;
  /** The model's report in the earlier run, or null when that run did not run it. */
  before: ModelReport | null;
  after: ModelReport | null;
  /** Every criterion, in `CRITERIA` order; a count is 0 where a run did not score it. */
  criteria: CriterionDelta[];
  /** The cases both runs have whose result changed, sorted by id. */
  changed: CaseChange[];
}

/** What changed between two runs of the same cases. */
export interface ReportDiff {
  /** Every model either run has, sorted by name. */
  models: ModelDiff[];
}

/**
 * Compares two runs, aligned by model name and then by case id: each criterion's passed count in
 * each run and their difference, and the cases whose result changed. A model or a case only one
 * run has is left out of the deltas; the run's own report shows it.
 */
export function compareReports(before: EvalReport, after: EvalReport): ReportDiff {
  const names = [
    ...new Set([...before.models, ...after.models].map((report) => report.model)),
  ].sort(compareText);
  return {
    models: names.map((model) => {
      const earlier = before.models.find((report) => report.model === model) ?? null;
      const later = after.models.find((report) => report.model === model) ?? null;
      return {
        model,
        before: earlier,
        after: later,
        criteria: CRITERIA.map((criterion) => {
          const from = passedOn(earlier, criterion);
          const to = passedOn(later, criterion);
          return { criterion, before: from, after: to, delta: to - from };
        }),
        changed: changes(earlier, later),
      };
    }),
  };
}

function passedOn(report: ModelReport | null, criterion: Criterion): number {
  return report?.totals.find((total) => total.criterion === criterion)?.passed ?? 0;
}

function changes(before: ModelReport | null, after: ModelReport | null): CaseChange[] {
  const ids = [...new Set([...(before?.cases ?? []), ...(after?.cases ?? [])].map((c) => c.id))];
  const changed: CaseChange[] = [];
  for (const id of ids.sort(compareText)) {
    const was = before?.cases.find((score) => score.id === id)?.passed;
    const is = after?.cases.find((score) => score.id === id)?.passed;
    if (was === undefined || is === undefined || was === is) continue;
    changed.push({ case: id, before: was, after: is });
  }
  return changed;
}

/** The report as Markdown: per model, a table of its cases and its totals, then its failures. */
export function renderReport(report: EvalReport): string {
  const lines = [`# Eval report${report.run === null ? "" : `: ${report.run}`}`];
  if (report.models.length === 0) lines.push("", "No scores.");
  for (const model of report.models) {
    lines.push("", `## ${model.model}`, "");
    lines.push(`${model.passed} of ${model.cases.length} cases passed.`, "");
    lines.push(`| case | agent | known | ${CRITERIA.join(" | ")} | result |`);
    lines.push(`| --- | --- | --- | ${CRITERIA.map(() => "---").join(" | ")} | --- |`);
    for (const score of model.cases) {
      const cells = CRITERIA.map((criterion) => cell(score, criterion));
      lines.push(
        `| ${score.id} | ${score.agent} | ${score.known} | ${cells.join(" | ")} | ${result(score.passed)} |`,
      );
    }
    lines.push("", totalsLine(model.totals));
    const failures = model.cases.flatMap((score) =>
      score.criteria
        .filter((criterion) => !criterion.passed)
        .map((criterion) => `- ${score.id}: ${criterion.criterion} — ${criterion.reason}`),
    );
    if (failures.length > 0) lines.push("", ...failures);
  }
  return `${lines.join("\n")}\n`;
}

function cell(score: CaseScore, criterion: Criterion): string {
  const result = score.criteria.find((each) => each.criterion === criterion);
  if (result === undefined) return "—";
  return result.passed ? "pass" : "fail";
}

function result(passed: boolean): string {
  return passed ? "pass" : "fail";
}

function totalsLine(totals: readonly CriterionTotal[]): string {
  return `Totals: ${totals.map((total) => `${total.criterion} ${total.passed}/${total.scored}`).join(", ")}`;
}

/** The comparison as Markdown: per model, the criteria that moved and the cases that changed. */
export function renderDiff(diff: ReportDiff): string {
  const lines = ["# Eval comparison"];
  if (diff.models.length === 0) lines.push("", "Nothing to compare.");
  for (const model of diff.models) {
    lines.push("", `## ${model.model}`);
    const moved = model.criteria
      .filter((criterion) => criterion.delta !== 0)
      .map(
        (criterion) =>
          `${criterion.criterion} ${criterion.before} → ${criterion.after} (${signed(criterion.delta)})`,
      );
    lines.push("", moved.length === 0 ? "No criterion moved." : `Moved: ${moved.join(", ")}`);
    if (model.changed.length === 0) {
      lines.push("", "No case changed.");
      continue;
    }
    lines.push("");
    for (const change of model.changed) {
      lines.push(`- ${change.case}: ${result(change.before)} → ${result(change.after)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}
