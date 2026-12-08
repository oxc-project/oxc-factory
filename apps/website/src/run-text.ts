/**
 * A run's log as plain text, like `apps/factory/scripts/logs.ts` prints it: the run's status
 * and steps, then one line per log entry. The `/api` routes serve it to agent sessions, for
 * which a CI-like log reads in far fewer tokens than the JSON. Pure, so it is unit-tested.
 */
import type { LogEntry, RunSummary, RunView } from "./run-view.ts";

/** How much of a command's output the default view keeps, from its end. */
export const OUTPUT_TAIL_CHARS = 600;
/** How much of a command line the default view keeps. */
export const COMMAND_CHARS = 200;

function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

function indent(text: string): string {
  return text.trimEnd().replaceAll("\n", "\n            ");
}

function entryText(entry: LogEntry, verbose: boolean): string {
  const head = `${clock(entry.time)} ${entry.level.toUpperCase().padEnd(5)}`;
  if (entry.kind === "platform") return `${head} platform  ${entry.title}`;
  if (entry.kind === "event" || !entry.exec) {
    const fields = entry.fieldsJson ? JSON.stringify(JSON.parse(entry.fieldsJson)) : "";
    return fields ? `${head} ${entry.title}  ${fields}` : `${head} ${entry.title}`;
  }
  const { exec } = entry;
  const max = verbose ? Number.POSITIVE_INFINITY : OUTPUT_TAIL_CHARS;
  const line = exec.command.replaceAll("\n", "; ");
  const command =
    !verbose && line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS)}…` : line;
  const lines = [
    `${head} [${exec.source}] ${command} → exit ${exec.exitCode} (${exec.durationMs}ms)`,
  ];
  for (const stream of ["stdout", "stderr"] as const) {
    const text = exec[stream];
    if (text.trim()) lines.push(`    ${stream}: ${indent(tail(text, max))}`);
  }
  return lines.join("\n");
}

/** One run: status, steps with their failed attempts, error, output, then the log. */
export function runText(
  runId: string,
  view: { run: RunView; logs: LogEntry[]; truncated: boolean },
  verbose = false,
): string {
  const { run, logs, truncated } = view;
  const lines = [`Run ${runId}: ${run.status}`];
  if (run.trigger) lines.push(`  trigger: ${run.trigger}`);
  for (const step of run.steps) {
    const mark = step.success === true ? "ok" : step.success === false ? "FAILED" : "running";
    const attempts = step.attemptCount > 1 ? ` (${step.attemptCount} attempts)` : "";
    lines.push(`  ${step.name.padEnd(20)} ${mark}${attempts}`);
    for (const error of step.errors) lines.push(`    attempt error: ${indent(error)}`);
  }
  if (run.error) lines.push(`  error: ${indent(run.error)}`);
  if (run.outputJson) lines.push(`  output: ${run.outputJson}`);
  lines.push("");
  for (const entry of logs) lines.push(entryText(entry, verbose));
  if (logs.length === 0) {
    lines.push("No log entries yet. Logs can take a minute to arrive after a run.");
  }
  if (truncated) lines.push("", "(Hit the log query's page limit; later entries may be missing.)");
  return `${lines.join("\n")}\n`;
}

/** An agent's runs, one per line, newest first. */
export function runsText(runs: RunSummary[]): string {
  if (runs.length === 0) return "No runs.\n";
  return `${runs.map((run) => `${run.createdOn}  ${run.status.padEnd(10)}  ${run.id}`).join("\n")}\n`;
}
