/**
 * What the eval's CLI runs, kept out of it so it is pure and tested: the flags, the cases a run
 * picks, the name a run's report carries, and the files it writes. The CLI around this is the
 * filesystem, git, the model and the network, and nothing else.
 */
import { compareText, type EvalAgent, type EvalCase, type PlanCase } from "./case.ts";
import { renderReport, type EvalReport } from "./report.ts";

/** Where the cases live, relative to `apps/factory`: one JSON file per case. */
export const CASES_DIR = "src/eval/cases";

/** Where the report goes when `--out` is omitted, relative to the directory the CLI runs in. */
export const DEFAULT_OUT = "eval-out";

/** How the CLI is called, for its usage line and its errors. */
export const USAGE =
  "vpx apps/factory/scripts/eval.ts --model <id> [--case <id>] [--limit <steps>] [--out <dir>]";

/** The eval's flags. */
export interface EvalOptions {
  /** The Workers AI model id every case runs on. */
  model: string;
  /** The case to run, or null for every loaded case. */
  case: string | null;
  /** The model calls a case's turn may make, or null for the case's own cap. */
  limit: number | null;
  /** The directory the report is written to. */
  out: string;
}

export type OptionsCheck = { ok: true; options: EvalOptions } | { ok: false; error: string };

/** The flags the CLI takes. */
const FLAGS: ReadonlySet<string> = new Set(["--model", "--case", "--limit", "--out"]);

/**
 * Parses the CLI's flags: `--model` (required), `--case`, `--limit` (a positive whole number) and
 * `--out`. An unknown flag, a flag without its value, or a value that is not what the flag takes
 * is an error, so a mistyped run costs no model call.
 */
export function parseEvalOptions(argv: readonly string[]): OptionsCheck {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (!FLAGS.has(flag)) {
      return { ok: false, error: `unknown flag ${JSON.stringify(flag)}\n${USAGE}` };
    }
    const value = argv[i + 1];
    if (value === undefined || FLAGS.has(value)) {
      return { ok: false, error: `${flag} needs a value\n${USAGE}` };
    }
    values.set(flag, value);
    i += 1;
  }
  const model = values.get("--model");
  if (model === undefined || model.trim() === "") {
    return { ok: false, error: `--model is required\n${USAGE}` };
  }
  const limitText = values.get("--limit");
  let limit: number | null = null;
  if (limitText !== undefined) {
    if (!/^\d+$/.test(limitText) || Number(limitText) < 1) {
      return {
        ok: false,
        error: `--limit takes a positive whole number of model calls, not ${JSON.stringify(limitText)}`,
      };
    }
    limit = Number(limitText);
  }
  return {
    ok: true,
    options: {
      model,
      case: values.get("--case") ?? null,
      limit,
      out: values.get("--out") ?? DEFAULT_OUT,
    },
  };
}

/** The cases a run runs, and the loaded cases this harness cannot run. */
export interface PickedCases {
  /** The plan cases to run, sorted by id. */
  cases: PlanCase[];
  /** The loaded cases whose agent's runner is not this one, sorted by id. */
  skipped: { id: string; agent: EvalAgent }[];
}

export type CasePick = { ok: true; picked: PickedCases } | { ok: false; error: string };

/**
 * Picks the cases a run runs: the one `--case` names, or every loaded case this harness can run.
 * A named case that is not a plan case, or that is not loaded, is an error: a run asked for a
 * case it cannot score should say so before it calls a model.
 */
export function pickCases(cases: readonly EvalCase[], id: string | null): CasePick {
  if (id !== null) {
    const found = cases.find((entry) => entry.id === id);
    if (found === undefined) {
      const ids = cases.map((entry) => entry.id).sort(compareText);
      return {
        ok: false,
        error: `there is no case ${JSON.stringify(id)}; the cases are ${ids.length === 0 ? "(none)" : ids.join(", ")}`,
      };
    }
    if (found.agent !== "plan") {
      return {
        ok: false,
        error: `the harness runs planner cases; ${JSON.stringify(id)} is a ${found.agent} case`,
      };
    }
    return { ok: true, picked: { cases: [found], skipped: [] } };
  }
  const sorted = [...cases].sort((a, b) => compareText(a.id, b.id));
  return {
    ok: true,
    picked: {
      cases: sorted.filter((entry): entry is PlanCase => entry.agent === "plan"),
      skipped: sorted
        .filter((entry) => entry.agent !== "plan")
        .map((entry) => ({ id: entry.id, agent: entry.agent })),
    },
  };
}

/**
 * A run's name: the factory's own commit, so a report says which code it measured, and two runs
 * of the same cases compare.
 */
export function evalRunName(commit: string): string {
  return `factory@${commit}`;
}

/** One file the CLI writes for a run. */
export interface ReportFile {
  name: string;
  text: string;
}

/** The report as the CLI writes it: the Markdown a person reads, and the JSON two runs compare. */
export function reportFiles(report: EvalReport): ReportFile[] {
  return [
    { name: "report.md", text: renderReport(report) },
    { name: "report.json", text: `${JSON.stringify(report, null, 2)}\n` },
  ];
}
