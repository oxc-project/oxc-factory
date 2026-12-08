/**
 * Turns Cloudflare API results into the run views: a Workflows instance into a `RunView`, and
 * Workers Logs events into a run's `LogEntry` lines. Pure, so it is unit-tested.
 */
import type { LogEntry, RunStep, RunView } from "./run-view.ts";
import type { Instance, TelemetryEvent } from "./server/cloudflare.ts";

export function toRunView(instance: Instance): RunView {
  const steps: RunStep[] = (instance.steps ?? [])
    .filter((step) => step.type === "step")
    .map((step) => ({
      name: step.name,
      start: step.start ?? null,
      end: step.end ?? null,
      success: step.success ?? null,
      attemptCount: step.attempts?.length ?? 0,
      errors: (step.attempts ?? []).flatMap((attempt) =>
        attempt.error ? [attempt.error.message.trim()] : [],
      ),
    }));
  return {
    status: instance.status,
    queued: instance.queued ?? null,
    start: instance.start ?? null,
    end: instance.end ?? null,
    trigger: instance.trigger?.source ?? null,
    error: instance.error?.message.trim() ?? null,
    outputJson:
      instance.output === undefined || instance.output === null
        ? null
        : JSON.stringify(instance.output),
    steps,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function level(event: TelemetryEvent): LogEntry["level"] {
  const value = event.$metadata.level;
  return value === "debug" || value === "warn" || value === "error" ? value : "info";
}

/** One-line preview of an event's fields. */
function summarize(fields: Record<string, unknown>): string {
  const text = Object.entries(fields)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join("  ");
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** Keeps this run's structured logs and the platform events worth seeing; drops the rest. */
export function toLogEntry(event: TelemetryEvent, runId: string): LogEntry | null {
  const { source } = event;
  const id = event.$metadata.id;
  const time = event.timestamp;

  if (isRecord(source) && typeof source.event === "string") {
    if (source.runId !== runId) return null;
    const { event: name, runId: _runId, ...fields } = source;
    if (name === "exec") {
      const argv = Array.isArray(fields.argv) ? fields.argv.map((arg) => asString(arg)) : [];
      const command = argv.join(" ");
      return {
        id,
        time,
        level: level(event),
        kind: "exec",
        title: command,
        exec: {
          source: asString(fields.source, "factory"),
          command,
          cwd: typeof fields.cwd === "string" ? fields.cwd : null,
          exitCode: Number(fields.exitCode),
          durationMs: Number(fields.durationMs),
          stdout: asString(fields.stdout),
          stderr: asString(fields.stderr),
          stdinChars: typeof fields.stdinChars === "number" ? fields.stdinChars : null,
        },
      };
    }
    const hasFields = Object.keys(fields).length > 0;
    return {
      id,
      time,
      level: level(event),
      kind: "event",
      title: name,
      summary: hasFields ? summarize(fields) : undefined,
      fieldsJson: hasFields ? JSON.stringify(fields, null, 2) : undefined,
    };
  }

  // Platform events: container lifecycle, and errors or warnings from this run's invocations.
  const message = event.$metadata.message;
  if (!message) return null;
  const isContainer = event.$metadata.type === "cf-container";
  const isThisRun = event.$workers?.instanceId === runId;
  const eventLevel = level(event);
  if (isContainer || (isThisRun && eventLevel !== "info")) {
    return { id, time, level: eventLevel, kind: "platform", title: message };
  }
  return null;
}
