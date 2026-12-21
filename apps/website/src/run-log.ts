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

/** The items of a field that should be a list, in order; none for any other value. */
function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The number at `index` of a list field, or null when it is not one. */
function numberOf(list: unknown[], index: number): number | null {
  const value = list[index];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** `3 skills`, but `1 skill`: a count and its unit. */
function counted(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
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

/**
 * The `skills-indexed` event as lines: how many skills the run's set holds, then each skill's
 * size, source and hash, from the four lists the read logs side by side. Null when the event
 * does not carry a list of names, so a shape this page does not know still shows its fields.
 */
function indexLines(fields: Record<string, unknown>): string[] | null {
  const names = fields.names;
  if (!Array.isArray(names)) return null;
  const sizes = items(fields.sizes);
  const sources = items(fields.sources);
  const hashes = items(fields.hashes);
  const set = asString(fields.set) || asString(fields.agent);
  const count = names.length === 0 ? "no skills" : counted(names.length, "skill");
  const lines = [`index: ${count}${set ? ` in the ${set} set` : ""}`];
  names.forEach((value, index) => {
    const name = asString(value);
    if (!name) return;
    const facts: string[] = [];
    const size = numberOf(sizes, index);
    if (size !== null) facts.push(counted(size, "character"));
    const source = asString(sources[index]);
    if (source) facts.push(`source ${source}`);
    const hash = asString(hashes[index]);
    if (hash) facts.push(`hash ${hash}`);
    lines.push(facts.length === 0 ? name : `${name}: ${facts.join(", ")}`);
  });
  return lines;
}

/** The `skill-loaded` event: which skill the agent read, from where, and in which step. */
function loadLine(fields: Record<string, unknown>): string | null {
  const skill = asString(fields.skill);
  if (!skill) return null;
  const facts: string[] = [];
  for (const [label, value] of [
    ["source", fields.source],
    ["hash", fields.hash],
    ["set", fields.set],
    ["step", fields.step],
  ] as const) {
    const text = asString(value);
    if (text) facts.push(`${label} ${text}`);
  }
  return facts.length === 0 ? `loaded ${skill}` : `loaded ${skill}: ${facts.join(", ")}`;
}

/** The `extra-skill-invalid` event: the path left out of the index, and why. */
function leftOutLine(fields: Record<string, unknown>): string | null {
  const path = asString(fields.path);
  if (!path) return null;
  const reason = asString(fields.reason);
  return reason ? `left out ${path}: ${reason}` : `left out ${path}`;
}

/** The `core-skill-default` event: the missing core skill the factory's own copy stood in for. */
function coreDefaultLine(fields: Record<string, unknown>): string | null {
  const path = asString(fields.path);
  return path ? `core skill: the factory's default stands in for ${path}` : null;
}

/** The `turn-end` event's `skillsLoaded`: the skills its turn loaded with `load_skill`. */
function turnSkillsLine(fields: Record<string, unknown>): string | null {
  const names = items(fields.skillsLoaded)
    .map((value) => asString(value))
    .filter((name) => name !== "");
  return names.length === 0 ? null : `skills loaded this turn: ${names.join(", ")}`;
}

/**
 * The readable lines for an event about skills, or null for any other event: the index a run
 * got, each skill it loaded, each skill left out with its reason, the factory's default standing
 * in for a missing core skill, and the names a turn's end says it loaded. The fields are the
 * ones `skills-read.ts` and `SandboxAgent` log; a shape this does not know reads as its fields.
 */
export function skillLines(name: string, fields: Record<string, unknown>): string[] | null {
  const one = (line: string | null) => (line === null ? null : [line]);
  switch (name) {
    case "skills-indexed":
      return indexLines(fields);
    case "skill-loaded":
      return one(loadLine(fields));
    case "extra-skill-invalid":
      return one(leftOutLine(fields));
    case "core-skill-default":
      return one(coreDefaultLine(fields));
    case "turn-end":
      return one(turnSkillsLine(fields));
    default:
      return null;
  }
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
    const lines = skillLines(name, fields);
    // A skill event's lines say all its fields say, so the page shows the lines alone. A turn's
    // end keeps its fields: they are its numbers, and the line only names the skills it loaded.
    const keepsFields = name === "turn-end";
    return {
      id,
      time,
      level: level(event),
      kind: "event",
      title: name,
      summary:
        lines !== null && !keepsFields ? lines[0] : hasFields ? summarize(fields) : undefined,
      details: lines ?? undefined,
      fieldsJson:
        hasFields && (lines === null || keepsFields) ? JSON.stringify(fields, null, 2) : undefined,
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
