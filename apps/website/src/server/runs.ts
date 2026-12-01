import { notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { findAgent } from "../agents.ts";
import type { LogEntry, RunStep, RunSummary, RunView } from "../run-view.ts";
import {
  getInstance,
  listInstances,
  queryEvents,
  type Instance,
  type TelemetryEvent,
} from "./cloudflare.ts";

/** Margin around a run's start and end when collecting its logs. */
const LOG_MARGIN_MS = 60_000;

function agentOrNotFound(id: string) {
  const agent = findAgent(id);
  if (!agent) throw notFound();
  return agent;
}

export const listRuns = createServerFn({ method: "GET" })
  .validator((data: { agent: string }) => data)
  .handler(async ({ data }) => {
    const agent = agentOrNotFound(data.agent);
    const runs = await listInstances(agent.workflow);
    return runs.map((run): RunSummary => ({
      id: run.id,
      status: run.status,
      createdOn: run.created_on,
      startedOn: run.started_on ?? null,
      endedOn: run.ended_on ?? null,
      trigger: run.trigger_source ?? null,
    }));
  });

export const getRun = createServerFn({ method: "GET" })
  .validator((data: { agent: string; runId: string }) => data)
  .handler(async ({ data }) => {
    const agent = agentOrNotFound(data.agent);
    const instance = await getInstance(agent.workflow, data.runId);
    const start = Date.parse(instance.start ?? instance.queued ?? new Date().toISOString());
    const end = instance.end ? Date.parse(instance.end) : Date.now();
    const { events, truncated } = await queryEvents(start - LOG_MARGIN_MS, end + LOG_MARGIN_MS);
    const logs: LogEntry[] = events.flatMap((event) => toLogEntry(event, data.runId) ?? []);
    return { run: toRunView(instance), logs, truncated };
  });

function toRunView(instance: Instance): RunView {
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
function toLogEntry(event: TelemetryEvent, runId: string): LogEntry | null {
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
