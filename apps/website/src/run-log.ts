/**
 * Turns Cloudflare API results into the run views: a Workflows instance into a `RunView`, and
 * Workers Logs events into a run's `LogEntry` lines. Pure, so it is unit-tested.
 */
import type { LogEntry, RunStep, RunView } from "./run-view.ts";
import type { Instance, TelemetryEvent } from "./server/factory-api.ts";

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

/** The `turn-end` event's `skillsLoaded`: the skills its turn loaded with `activate_skill`. */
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

/** A commit's short form, as GitHub shows it: the first seven characters. */
function shortSha(sha: string): string {
  return sha.length > 7 ? sha.slice(0, 7) : sha;
}

/** `2026-12-08 10:00 UTC` for an epoch-millisecond time, or "" when the value is not one. */
function utcMinute(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  const date = new Date(value);
  // A finite number can still be past a date's range, and `toISOString()` throws on that.
  if (Number.isNaN(date.getTime())) return "";
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The `#12, #14` list of the issues a sweep event names, or "" when it names none. */
function issueList(value: unknown): string {
  return items(value)
    .filter((one): one is number => typeof one === "number" && Number.isFinite(one))
    .map((issue) => `#${issue}`)
    .join(", ");
}

/** The issue number a field holds, or null when it is not one. */
function issueOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The `sweep-main` event: what the default branch's checks said, and the hold's judgement. */
function mainReadLine(fields: Record<string, unknown>): string | null {
  const repo = asString(fields.repo);
  const state = asString(fields.state);
  if (!repo || !state) return null;
  const facts: string[] = [];
  const sha = asString(fields.sha);
  if (sha) facts.push(`at ${shortSha(sha)}`);
  const head = asString(fields.head);
  if (head === "") facts.push("the head could not be read");
  else if (head !== sha) facts.push(`the head moved to ${shortSha(head)}`);
  if (fields.filing === false) facts.push("self filing off");
  if (fields.held === true) facts.push("new builds held");
  if (fields.released === true) facts.push("the hold released");
  return `${repo}: main ${state}${facts.length === 0 ? "" : ` (${facts.join(", ")})`}`;
}

/** What each of the filing step's actions did, in words a reader of the log follows. */
const FILED_VERBS: Readonly<Record<string, string>> = {
  open: "filed as",
  comment: "commented on",
  reopen: "reopened",
  // A `record` is the day's cap turning the report away, or an issue that already took today's
  // comment (`filingDecision()`), and the event logs no reason: name neither of them.
  record: "recorded without a new issue",
  wait: "waiting to file",
};

/** The `sweep-filed` event: the kind of report the sweep filed, and what it did with it. */
function filedLine(fields: Record<string, unknown>): string | null {
  const repo = asString(fields.repo);
  const kind = asString(fields.kind);
  if (!repo || !kind) return null;
  // The step logs a null action when the repository files nothing (`agents.self_filing` off).
  if (fields.action === null) return `${repo}: ${kind} filed nothing (self filing off)`;
  const verb = FILED_VERBS[asString(fields.action)];
  if (verb === undefined) return null;
  const issue = issueOf(fields.issue);
  return `${repo}: ${kind} ${verb}${issue === null ? "" : ` #${issue}`}`;
}

/** The `sweep-kept` event: the reports the day's cap turned away, each with its kind and time. */
function keptLines(fields: Record<string, unknown>): string[] | null {
  const repo = asString(fields.repo);
  const reports = fields.reports;
  if (!repo || !Array.isArray(reports)) return null;
  const lines = [
    reports.length === 0
      ? `${repo}: no report kept over the day's cap`
      : `${repo}: ${counted(reports.length, "report")} kept over the day's cap`,
  ];
  for (const report of reports) {
    if (!isRecord(report)) continue;
    const kind = asString(report.kind);
    const title = asString(report.title);
    const text = kind === "" ? title : title === "" ? kind : `${kind}: ${title}`;
    if (text === "") continue;
    const at = utcMinute(report.at);
    lines.push(at === "" ? text : `${at}  ${text}`);
  }
  return lines;
}

/** The `sweep-release` event: the boards the release woke, and those it left to their advance. */
function releaseLine(fields: Record<string, unknown>): string | null {
  const repo = asString(fields.repo);
  if (!repo) return null;
  const facts: string[] = [];
  const started = issueList(fields.started);
  if (started !== "") facts.push(`started ${started}`);
  const busy = items(fields.busy).length;
  if (busy > 0) facts.push(`${counted(busy, "board")} busy`);
  const failed = items(fields.failed).length;
  if (failed > 0) facts.push(`${counted(failed, "board")} failed to start`);
  return facts.length === 0
    ? `${repo}: released the hold, waking no board`
    : `${repo}: released the hold: ${facts.join(", ")}`;
}

/** The `sweep-env` event: whether the stored environment failures say the environment is broken. */
function environmentLine(fields: Record<string, unknown>): string | null {
  const repo = asString(fields.repo);
  if (!repo) return null;
  return fields.broken === true
    ? `${repo}: the environment is broken`
    : `${repo}: the environment is not broken`;
}

/** The `sweep-close-main` event: the `main:red` issue the release closed, or that it found none. */
function closeMainLine(fields: Record<string, unknown>): string | null {
  const repo = asString(fields.repo);
  if (!repo) return null;
  const issue = issueOf(fields.issue);
  return issue === null
    ? `${repo}: no main:red issue to close`
    : `${repo}: closed the main:red issue #${issue}`;
}

/** The `sweep-no-repository` event: a tick with no repository to sweep. */
function noRepositoryLine(fields: Record<string, unknown>): string | null {
  const tick = utcMinute(fields.tick);
  return tick === "" ? "no repository to sweep" : `no repository to sweep at ${tick}`;
}

/**
 * The readable lines for an event about a sweep, or null for any other event: the default branch
 * read and the hold's judgement, each report the sweep filed, the reports the day's cap kept, the
 * boards a release woke, the environment's state, and the `main:red` issue it closed. The fields
 * are the ones `sweep/workflow.ts` logs; a shape this does not know reads as its fields.
 */
export function sweepLines(name: string, fields: Record<string, unknown>): string[] | null {
  const one = (line: string | null) => (line === null ? null : [line]);
  switch (name) {
    case "sweep-main":
      return one(mainReadLine(fields));
    case "sweep-filed":
      return one(filedLine(fields));
    case "sweep-kept":
      return keptLines(fields);
    case "sweep-release":
      return one(releaseLine(fields));
    case "sweep-env":
      return one(environmentLine(fields));
    case "sweep-close-main":
      return one(closeMainLine(fields));
    case "sweep-no-repository":
      return one(noRepositoryLine(fields));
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
    const lines = skillLines(name, fields) ?? sweepLines(name, fields);
    // An event's lines say all its fields say, so the page shows the lines alone. A turn's end
    // keeps its fields: they are its numbers, and the line only names the skills it loaded.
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
