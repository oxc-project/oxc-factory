/**
 * A run's log as plain text, like `apps/factory/scripts/logs.ts` prints it: the run's status
 * and steps, then one line per log entry. The `/api` routes serve it to agent sessions, for
 * which a CI-like log reads in far fewer tokens than the JSON. Pure, so it is unit-tested.
 */
import type { LogEntry, RunSummary, RunView } from "./run-view.ts";
import type { InstanceStatus } from "./server/factory-api.ts";

/** How much of a command's output the default view keeps, from its end. */
export const OUTPUT_TAIL_CHARS = 600;
/** How much of a command line the default view keeps. */
export const COMMAND_CHARS = 200;
/** How much of an event's fields, an error or the run's output the default view keeps. */
export const FIELD_CHARS = 2000;

const TERMINAL = new Set<InstanceStatus>(["errored", "terminated", "complete"]);

function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

/** Continues a multi-line value under its first line, which follows a prefix of `width`. */
function indent(text: string, width: number): string {
  return text.trimEnd().replaceAll("\n", `\n${" ".repeat(width)}`);
}

/** A value the default view cuts to its start: event fields, errors, the run's output. */
function head(text: string, verbose: boolean): string {
  return !verbose && text.length > FIELD_CHARS ? `${text.slice(0, FIELD_CHARS)}…` : text;
}

function numberOr(value: number, fallback: string): string {
  return Number.isFinite(value) ? String(value) : fallback;
}

/** Prints `value` after `prefix`, its later lines aligned under its first. */
function labeled(prefix: string, value: string): string {
  return `${prefix}${indent(value, prefix.length)}`;
}

function entryText(entry: LogEntry, verbose: boolean): string {
  const time = `${clock(entry.time)} ${entry.level.toUpperCase().padEnd(5)}`;
  if (entry.kind === "platform") return `${time} platform  ${entry.title}`;
  if (entry.kind === "event" || !entry.exec) {
    const fields = entry.fieldsJson ? JSON.stringify(JSON.parse(entry.fieldsJson)) : "";
    const details = entry.details ?? [];
    if (details.length > 0) {
      const [first = "", ...rest] = details;
      return [
        `${time} ${entry.title}  ${first}`,
        ...rest.map((detail) => `    ${detail}`),
        ...(fields ? [`    ${head(fields, verbose)}`] : []),
      ].join("\n");
    }
    return fields ? `${time} ${entry.title}  ${head(fields, verbose)}` : `${time} ${entry.title}`;
  }
  const { exec } = entry;
  const max = verbose ? Number.POSITIVE_INFINITY : OUTPUT_TAIL_CHARS;
  const line = exec.command.replaceAll("\n", "; ");
  const command =
    !verbose && line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS)}…` : line;
  const lines = [
    `${time} [${exec.source}] ${command} → exit ${numberOr(exec.exitCode, "?")} (${numberOr(exec.durationMs, "?")}ms)`,
  ];
  for (const stream of ["stdout", "stderr"] as const) {
    const text = exec[stream];
    if (text.trim()) lines.push(labeled(`    ${stream}: `, tail(text, max)));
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
  const ended = TERMINAL.has(run.status);
  if (run.trigger) lines.push(`  trigger: ${run.trigger}`);
  for (const step of run.steps) {
    const mark =
      step.success === true
        ? "ok"
        : step.success === false
          ? "FAILED"
          : ended
            ? "not finished"
            : "running";
    const attempts = step.attemptCount > 1 ? ` (${step.attemptCount} attempts)` : "";
    lines.push(`  ${step.name.padEnd(20)} ${mark}${attempts}`);
    for (const error of step.errors) {
      lines.push(labeled("    attempt error: ", head(error, verbose)));
    }
  }
  if (run.error) lines.push(labeled("  error: ", head(run.error, verbose)));
  if (run.outputJson) lines.push(`  output: ${head(run.outputJson, verbose)}`);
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
