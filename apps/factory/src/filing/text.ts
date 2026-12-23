/**
 * What a filed issue says: a fixed title, and a body holding only the kind, the run or pull
 * request it came from, the factory's own fixed phrase and a link to the website. Nothing else:
 * no log text, nothing copied from an issue or a pull request, and never the implementer's stated
 * reason — `report.ts` keeps that out of a report by construction, and this module takes only
 * numbers, ids and the factory's own phrases. A repeat of the same key goes in one capped comment
 * (`repeatComment()`), or only in the day's note. A group's issue (`./group.ts`) is the one body
 * the factory edits: its run list, rendered again from the group's record when a report of the
 * same cause joins (`groupBody()`), bounded by `MAX_GROUP_ROWS` rows and `MAX_GROUP_BODY_CHARS`.
 *
 * Paths appear only inside the phrases `failurePhrase()` and `failureSummary()` write, already
 * through `inlineCode()`, so no closing keyword stays live; the ids this module adds go through
 * `inlineCode()` too. A report whose issue is filed in a different repository from the one it is
 * about names that issue `owner/repo#12` in code, so no bare `#12` links to the wrong issue and no
 * mention reaches the other repository. Pure: no Durable Object, no I/O, so it is unit-tested.
 */
import { failurePhrase, websiteUrl } from "../build/progress.ts";
import { inlineCode } from "../markdown.ts";
import { failureSummary } from "../plan/report.ts";
import {
  GROUP_WINDOW_MS,
  MAX_GROUP_ROWS,
  type FilingGroup,
  type GroupMember,
  type GroupedReport,
} from "./group.ts";
import {
  FAILED_RUN_EVENT,
  isEventName,
  isLogReport,
  reportKey,
  reportSource,
  type ErrorsReport,
  type LogAgent,
  type LoggedRun,
  type LogReport,
  type Report,
  type TurnReport,
  type UnansweredReport,
} from "./report.ts";

/** The window of `GROUP_WINDOW_MS` in hours, as a group's body says it. */
const GROUP_WINDOW_HOURS = GROUP_WINDOW_MS / (60 * 60 * 1000);

/** The most repeat lines the one repeat comment holds; later repeats add no line. */
export const MAX_REPEAT_LINES = 10;

/**
 * A report key's hash, as 16 hex digits (FNV-1a, 64-bit): the marker holds this, never the key, so
 * a person reading a filed issue learns nothing of the run, the revision or the comment behind it.
 * A key holds only letters, digits and `. _ ~ : / @ # -`, so its hash is stable across runtimes.
 */
export function keyHash(key: string): string {
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  let hash = 0xcbf29ce484222325n;
  for (const character of key) {
    hash = ((hash ^ BigInt(character.codePointAt(0) ?? 0)) * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** The marker of a filed issue's body, by which a repeat of its key finds it again. */
export function filedMarker(key: string): string {
  return `<!-- oxc-factory:self-filed key-hash=${keyHash(key)} -->`;
}

/**
 * Whether `body` is the body of the issue `key` filed: the one place a marker is matched. A step
 * reads it only on an issue the App authored that carries `SELF_FILED_LABEL`, so a person's issue
 * that copies a marker matches nothing.
 */
export function hasFiledMarker(body: string | null | undefined, key: string): boolean {
  return body !== null && body !== undefined && body.includes(filedMarker(key));
}

/** The marker of the one comment a key's repeats go in. */
export function repeatMarker(key: string): string {
  return `<!-- oxc-factory:self-filed-comment key-hash=${keyHash(key)} -->`;
}

/** `#225` for a positive whole number, `#?` for anything else: a title and body hold no other text. */
function issueLabel(number: number): string {
  return Number.isInteger(number) && number > 0 ? `#${number}` : "#?";
}

/**
 * The report's own issue as the filed issue names it: `#12` when it is filed in the repository the
 * report is about, where GitHub links it to that issue; `owner/repo#12` in code when it is filed
 * elsewhere, where a bare `#12` would link to the wrong issue and a mention would reach the other
 * repository. `filedIn` unset writes `#12`, as every caller did before a report could be filed
 * away from its own repository.
 */
function issueRef(report: Report, number: number, filedIn: string | null | undefined): string {
  if (filedIn === null || filedIn === undefined || filedIn === report.repo) {
    return issueLabel(number);
  }
  return inlineCode(`${report.repo}${issueLabel(number)}`);
}

/** The board's task id (`t01`), or null when the text is not one: never a task's title. */
function taskId(task: string): string | null {
  return /^t\d{2}$/.test(task) ? task : null;
}

/** The task id as the body shows it: in code, or `a task` when it is not an id. */
function taskLabel(task: string): string {
  return inlineCode(taskId(task) ?? "a task");
}

/**
 * The agents a report names, as a title and a body write them: the Worker's own line has no run
 * and no page, so it is `the Worker` and not `the worker agent`.
 */
function agentLabel(agent: LogAgent): string {
  return agent === "worker" ? "the Worker" : `the ${agent} agent`;
}

/**
 * An event name as a title and a body write it: in code when it is one (`isEventName()`), and
 * `unknown` otherwise, so the text the logs did not write never reaches an issue.
 */
function eventLabel(event: string): string {
  return isEventName(event) ? inlineCode(event) : "unknown";
}

/**
 * The event names a body lists, oldest name first: every name that is an event name
 * (`isEventName()`), each in code, once. Null when none of them is one, so the line is left out.
 */
function eventList(events: readonly string[]): string | null {
  const names = [...new Set(events.filter((event) => isEventName(event)))].sort();
  return names.length === 0 ? null : names.map((event) => inlineCode(event)).join(", ");
}

/**
 * The name of `model` in a body: as it is when `allowed` names it, and `another model` otherwise.
 * `allowed` is what `FACTORY_MODELS` names (`FactoryModels.allow` in `src/model.ts`), so a body
 * never names a model the factory does not run.
 */
export function modelLabel(model: string, allowed: readonly string[]): string {
  return allowed.includes(model) ? inlineCode(model) : "another model";
}

/** A measure as a body writes it: at most three decimals, and `?` for a value that is not one. */
function measureText(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value * 1000) / 1000) : "?";
}

/** A count of runs, as a title and a body write it: `1 run`, `3 runs`. */
function runsText(runs: number): string {
  return runs === 1 ? "1 run" : `${runs} runs`;
}

/** The factory's own fixed phrase for `report`, never text from a log, a model or an issue. */
export function reportPhrase(report: Report): string {
  switch (report.kind) {
    case "build":
      return failurePhrase(report.why);
    case "plan":
      return failureSummary(report.cause);
    case "review":
      return report.why === "sandbox"
        ? "the review found its sandbox gone on every retry, so it posted no review"
        : "the review's report had no usable assessment on every turn, so it posted no review";
    case "main":
      return "the default branch's own checks are red, so every build would fail the same way";
    case "stuck":
      return "the run has not moved for longer than the factory allows, so nothing will finish it";
    case "idle":
      return "the factory's own pull request has waited for a person to merge it longer than the factory allows";
    case "command":
      return "a writer's command has had no answer from the factory";
    case "env":
      return "the environment's build failed twice in a row, so every run in this repository waits for it to be fixed";
    case "errors":
      return "the factory's logs hold errors that repeat, and none of them has an issue yet";
    case "repeat":
      return "the same error repeats in the factory's logs";
    case "warning":
      return "a warning event takes a larger share of the agent's runs than the day before";
    case "turn":
      return "a turn measure got worse than the day before";
  }
}

/**
 * The fixed issue title, from the kind and its numbers alone: e.g.
 * `Factory: #225 t01 build failed (gate)`. It never holds a task's, a pull request's or a
 * branch's title, and nothing copied from anywhere.
 */
export function reportTitle(report: Report, filedIn?: string): string {
  switch (report.kind) {
    case "build":
      return `Factory: ${issueRef(report, report.issue, filedIn)} ${taskId(report.task) ?? "a task"} build failed (${reportSource(report)})`;
    case "plan":
      return `Factory: ${issueRef(report, report.issue, filedIn)} plan run failed (${reportSource(report)})`;
    case "review":
      return `Factory: ${issueRef(report, report.pr, filedIn)} review posted nothing (${reportSource(report)})`;
    case "main":
      return "Factory: the default branch is red";
    case "stuck":
      return `Factory: ${issueRef(report, report.issue, filedIn)} ${taskId(report.task) ?? "a task"} run is stuck`;
    case "idle":
      return `Factory: ${issueRef(report, report.pr, filedIn)} App pull request is idle`;
    case "command":
      return `Factory: ${issueRef(report, report.issue, filedIn)} a command has no answer`;
    case "env":
      return "Factory: the environment is broken";
    case "errors":
      return `Factory: the logs repeat ${report.errors.length === 1 ? "1 error" : `${report.errors.length} errors`}`;
    case "repeat":
      return report.event === FAILED_RUN_EVENT
        ? `Factory: ${agentLabel(report.agent)} failed ${runsText(report.runs.length)}`
        : `Factory: ${agentLabel(report.agent)} logs ${eventLabel(report.event)} ${runsText(report.runs.length)}`;
    case "warning":
      return `Factory: ${agentLabel(report.agent)} warnings rise (${eventLabel(report.event)})`;
    case "turn":
      return `Factory: ${agentLabel(report.agent)} turns got worse (${inlineCode(report.measure)})`;
  }
}

/** The body's first line: the kind and the numbers of the problem, in the factory's own words. */
function headline(report: Report, filedIn?: string): string {
  const repo = inlineCode(report.repo);
  const kind = inlineCode(reportSource(report));
  switch (report.kind) {
    case "build":
      return `**Build failure** (${kind}): ${issueRef(report, report.issue, filedIn)} ${taskLabel(report.task)} at ${inlineCode(report.rev)}, run ${inlineCode(report.run)} in ${repo}.`;
    case "plan":
      return `**Plan failure** (${kind}): ${issueRef(report, report.issue, filedIn)} at ${inlineCode(report.rev)}, run ${inlineCode(report.run)} in ${repo}.`;
    case "review":
      return `**Review failure** (${kind}): pull request ${issueRef(report, report.pr, filedIn)} at ${inlineCode(report.rev)}, run ${inlineCode(report.run)} in ${repo}.`;
    case "main":
      return `**Red default branch**: ${repo}.`;
    case "stuck":
      return `**Stuck run** (${kind}): ${issueRef(report, report.issue, filedIn)} ${taskLabel(report.task)}, run ${inlineCode(report.run)} in ${repo}.`;
    case "idle":
      return `**Idle App pull request** (${kind}): pull request ${issueRef(report, report.pr, filedIn)} in ${repo}.`;
    case "command":
      return `**Unanswered command** (${kind}): ${issueRef(report, report.issue, filedIn)}, ${commandLabel(report)} in ${repo}.`;
    case "env":
      return `**Broken environment** (${kind}): ${repo}.`;
    case "errors":
      return `**Repeating errors** (${kind}): ${report.errors.length === 1 ? "1 error" : `${report.errors.length} errors`} in ${repo}.`;
    case "repeat":
      return `**Repeating error** (${kind}): ${agentLabel(report.agent)}, ${runsText(report.runs.length)} in ${repo}.`;
    case "warning":
      return `**Rising warning** (${kind}): ${agentLabel(report.agent)}, ${measureText(report.share)} of ${runsText(report.runs)} in ${repo}.`;
    case "turn":
      return `**Worse turn measure** (${kind}): ${agentLabel(report.agent)}, ${measureText(report.value)} from ${measureText(report.before)} in ${repo}.`;
  }
}

/** What a command is called: the comment that gave it, or the run that never answered it. */
function commandLabel(report: UnansweredReport): string {
  return report.comment === null
    ? `run ${inlineCode(report.run)}`
    : `comment ${inlineCode(String(report.comment))}`;
}

/**
 * The website's plan page for `report`: `/plans/<issue>` for an issue filed in the repository the
 * command was written in, which the page opens by default, and `/plans/<owner>/<repo>/<issue>`
 * for one filed away from it, which names the board's own repository.
 */
function planPath(report: UnansweredReport, filedIn: string | null | undefined): string {
  const issue = encodeURIComponent(String(report.issue));
  if (filedIn === null || filedIn === undefined || filedIn === report.repo) {
    return `/plans/${issue}`;
  }
  const [owner = "", name = ""] = report.repo.split("/");
  return `/plans/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${issue}`;
}

/** The body's link to the website, or null when `website` is unset or not a URL. */
function websiteLink(report: Report, website: string | null, filedIn?: string): string | null {
  if (website === null) return null;
  switch (report.kind) {
    case "build":
      return `[The run on the website](${website}/agents/build/runs/${encodeURIComponent(report.run)})`;
    case "plan":
      return `[The run on the website](${website}/agents/plan/runs/${encodeURIComponent(report.run)})`;
    case "review":
      return `[The run on the website](${website}/agents/review/runs/${encodeURIComponent(report.run)})`;
    case "stuck":
      return `[The run on the website](${website}/agents/${report.agent}/runs/${encodeURIComponent(report.run)})`;
    case "idle":
      return `[The review agent on the website](${website}/agents/review)`;
    case "command":
      return `[The plan on the website](${website}${planPath(report, filedIn)})`;
    case "main":
      return `[The build agent on the website](${website}/agents/build)`;
    case "env":
      return `[The build agent on the website](${website}/agents/build)`;
    // A log report can name the Worker, which has no page, and a first check's issue covers
    // several agents, so the link is the website's own list of the agents and their runs.
    case "errors":
    case "repeat":
    case "warning":
    case "turn":
      return `[The factory's runs on the website](${website}/)`;
  }
}

/** What a body is written from: the website's URL, the repository it is filed in, and the models. */
export interface BodyOptions {
  website?: string | undefined;
  /**
   * The repository the issue is filed in: the numbers are a bare `#N` there when it is the
   * report's own repository, and `owner/repo#N` in code when it is not.
   */
  filedIn?: string | undefined;
  /** The models `FACTORY_MODELS` names (`modelLabel()`); a model it does not is `another model`. */
  models?: readonly string[] | undefined;
}

/**
 * The body of a filed issue: a marker with the report's key, the kind and the numbers, the
 * factory's fixed phrase, and a link to the website when `options.website` is one
 * (`websiteUrl()`). A log report adds the factory's own facts it found — the runs and when they
 * began, the errors, the models, the commits, the checks — in rows bounded by `MAX_GROUP_ROWS`
 * and `MAX_GROUP_BODY_CHARS`. Nothing else, ever: this body is never edited, so a repeat adds a
 * comment (a group's run list is, `groupBody()`). `options.filedIn` is the repository the issue is
 * filed in.
 */
export function reportBody(report: Report, options: BodyOptions = {}): string {
  if (isLogReport(report)) return logBody(report, options);
  const lines = [
    filedMarker(reportKey(report)),
    headline(report, options.filedIn),
    "",
    reportPhrase(report),
  ];
  const link = websiteLink(report, websiteUrl(options.website), options.filedIn);
  if (link !== null) lines.push("", link);
  return lines.join("\n");
}

/**
 * The body of a log report's issue: its head, the rows of the factory's own facts it found, and
 * the website's link. At most `MAX_GROUP_ROWS` rows are listed and the rest counted, and rows are
 * dropped until the body fits `MAX_GROUP_BODY_CHARS`, so a long list never reaches GitHub's own
 * limit.
 */
function logBody(report: LogReport, options: BodyOptions): string {
  const rows = logRows(report, options.models ?? []);
  const head = [
    filedMarker(reportKey(report)),
    headline(report, options.filedIn),
    "",
    reportPhrase(report),
    "",
  ];
  const link = websiteLink(report, websiteUrl(options.website), options.filedIn);
  const tail = link === null ? [] : ["", link];
  let listed = Math.min(rows.listed.length, MAX_GROUP_ROWS);
  const render = (): string =>
    [
      ...head,
      ...rows.listed.slice(0, listed),
      ...(listed < rows.count ? [rows.more(rows.count - listed)] : []),
      ...tail,
    ].join("\n");
  let body = render();
  while (body.length > MAX_GROUP_BODY_CHARS && listed > 0) {
    listed--;
    body = render();
  }
  return body;
}

/** The rows a log report lists, how many there are, and the line that counts the rest. */
interface LogRows {
  listed: readonly string[];
  count: number;
  more: (rest: number) => string;
}

/** The rows a log report's body lists, from the factory's own facts alone. */
function logRows(report: LogReport, models: readonly string[]): LogRows {
  switch (report.kind) {
    case "errors":
      return {
        listed: report.errors.map(errorsRow),
        count: report.errors.length,
        more: (rest) => `- …and ${rest === 1 ? "1 more error" : `${rest} more errors`}.`,
      };
    case "repeat":
      return {
        listed: report.runs.map(runRow),
        count: report.runs.length,
        more: (rest) => `- …and ${rest === 1 ? "1 more run" : `${rest} more runs`}.`,
      };
    case "warning":
      return fixedRows([
        `- ${measureText(report.share)} of ${runsText(report.runs)} logged it, from ${measureText(report.before)} the day before`,
        ...windowRows(report.windows),
      ]);
    case "turn":
      return fixedRows([
        `- now ${measureText(report.value)}, from ${measureText(report.before)}`,
        modelRow(report, models),
        commitRow(report),
        ...windowRows(report.windows),
      ]);
  }
}

/** Rows a report lists whole: a warning's or a turn's handful, never more than `MAX_GROUP_ROWS`. */
function fixedRows(rows: readonly string[]): LogRows {
  return { listed: rows, count: rows.length, more: () => "" };
}

/** The rows that say when each daily check a part-3 report counts began, in UTC. */
function windowRows(windows: readonly number[]): string[] {
  return windows.length === 0 ? [] : [`- checks began at ${windows.map(utcStamp).join(", ")}`];
}

/** The models a turn report's turns ran on: named when `FACTORY_MODELS` names them, else generic. */
function modelRow(report: TurnReport, models: readonly string[]): string {
  const named = report.models.map((model) => modelLabel(model, models));
  return `- models: ${named.length === 0 ? "none named" : [...new Set(named)].join(", ")}`;
}

/** The commits deployed between a turn report's two values, each in code. */
function commitRow(report: TurnReport): string {
  const commits = report.commits.map((commit) => inlineCode(commit));
  return `- commits: ${commits.length === 0 ? "none" : commits.join(", ")}`;
}

/** One error the logs' first check found: its event, its agent, and how many runs logged it. */
function errorsRow(error: ErrorsReport["errors"][number]): string {
  return `- ${eventLabel(error.event)}: ${agentLabel(error.agent)}, ${runsText(error.runs.length)}`;
}

/** One run a part-2 report counts: its id, when it started, and the other errors it logged. */
function runRow(run: LoggedRun): string {
  const events = run.events === undefined ? null : eventList(run.events);
  const at = `- run ${inlineCode(run.run)} at ${utcStamp(run.started)}`;
  return events === null ? at : `${at}, errors ${events}`;
}

/** `now` as the comment's line: UTC, to the second, e.g. `2026-01-02T03:04:05Z`. */
function utcStamp(now: number): string {
  return new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The one comment a repeat of `key` goes in: the first repeat starts it, each later one adds a
 * line, and a repeat past `MAX_REPEAT_LINES` is null: the comment is left as it is, and the
 * repeat leaves only the day's note (`filed()`), since the issue already shows the problem and
 * its last ten sightings. `current` is the comment as it is, or null when the key has none yet.
 */
export function repeatComment(input: {
  key: string;
  current: string | null;
  at: number;
}): string | null {
  const marker = repeatMarker(input.key);
  const line = `- ${utcStamp(input.at)}`;
  if (input.current === null || !input.current.startsWith(marker)) {
    return [marker, "The factory saw this again:", line].join("\n");
  }
  const seen = input.current.split("\n").filter((one) => one.startsWith("- ")).length;
  return seen < MAX_REPEAT_LINES ? [input.current, line].join("\n") : null;
}

/**
 * The most characters a group's body may hold: well under GitHub's 65,536, so the count line and
 * the link always fit. Rows past it are counted instead of listed, as rows past `MAX_GROUP_ROWS`
 * are.
 */
export const MAX_GROUP_BODY_CHARS = 60_000;

/**
 * A group's title: the first member's own title while it is the only one, so a cause seen once
 * reads as before; then the kind and its source alone, since the issue covers many runs.
 */
export function groupTitle(group: Pick<FilingGroup, "count" | "rows">, filedIn?: string): string {
  const first = group.rows[0]?.report;
  if (first === undefined) return "Factory: runs failed";
  if (group.count <= 1) return reportTitle(first, filedIn);
  const source = reportSource(first);
  switch (first.kind) {
    case "build":
      return `Factory: several builds failed (${source})`;
    case "plan":
      return `Factory: several plan runs failed (${source})`;
    case "review":
      return `Factory: several reviews posted nothing (${source})`;
    case "stuck":
      return "Factory: several runs are stuck";
    case "command":
      return "Factory: several commands have no answer";
  }
}

/** The agent whose run a grouped report names, for the website's run page. */
function runAgent(report: GroupedReport): string | null {
  switch (report.kind) {
    case "build":
      return "build";
    case "plan":
      return "plan";
    case "review":
      return "review";
    case "stuck":
      return report.agent;
    case "command":
      return null;
  }
}

/** The run a row names: its id in code, linked to the website's run page when there is one. */
function runCell(report: GroupedReport, website: string | null): string {
  const id = inlineCode(report.run);
  const agent = runAgent(report);
  if (website === null || agent === null) return `run ${id}`;
  return `run [${id}](${website}/agents/${agent}/runs/${encodeURIComponent(report.run)})`;
}

/** One row of a group's run list: the numbers of one member, from the factory's own facts. */
export function groupRow(member: GroupMember, website: string | null, filedIn?: string): string {
  const report = member.report;
  const run = runCell(report, website);
  const at = utcStamp(member.at);
  switch (report.kind) {
    case "build":
      return `- ${issueRef(report, report.issue, filedIn)} ${taskLabel(report.task)} at ${inlineCode(report.rev)}, ${run}, ${at}`;
    case "plan":
      return `- ${issueRef(report, report.issue, filedIn)} at ${inlineCode(report.rev)}, ${run}, ${at}`;
    case "review":
      return `- pull request ${issueRef(report, report.pr, filedIn)} at ${inlineCode(report.rev)}, ${run}, ${at}`;
    case "stuck":
      return `- ${issueRef(report, report.issue, filedIn)} ${taskLabel(report.task)}, ${run}, ${at}`;
    case "command":
      return `- ${issueRef(report, report.issue, filedIn)}, ${commandLabel(report)}, ${at}`;
  }
}

/** The kind of run a group covers, in the body's first line. */
function groupNoun(report: GroupedReport): string {
  switch (report.kind) {
    case "build":
      return "Build failures";
    case "plan":
      return "Plan failures";
    case "review":
      return "Review failures";
    case "stuck":
      return "Stuck runs";
    case "command":
      return "Unanswered commands";
  }
}

/**
 * The body of a group's issue: the group's marker and its first member's key marker (by which a
 * step that lost its record adopts the issue), the kind, the cause, the factory's fixed phrase,
 * every run it covers with its link (the first `MAX_GROUP_ROWS`, then a count of the rest), and a
 * link to the website. Only the factory's own facts: kinds, numbers, ids and its own phrases.
 * Rows that would take the body past `maxChars` are counted instead of listed.
 */
export function groupBody(
  group: Pick<FilingGroup, "id" | "cause" | "repo" | "count" | "rows" | "last">,
  options: { website?: string | undefined; maxChars?: number; filedIn?: string | undefined } = {},
): string {
  const first = group.rows[0];
  if (first === undefined) return filedMarker(group.id);
  const website = websiteUrl(options.website);
  const maxChars = options.maxChars ?? MAX_GROUP_BODY_CHARS;
  const report = first.report;
  const runs = group.count === 1 ? "1 run" : `${group.count} runs`;
  const head = [
    filedMarker(group.id),
    filedMarker(first.key),
    `**${groupNoun(report)}** (${inlineCode(reportSource(report))}): one cause, ${runs} in ${inlineCode(report.repo)}.`,
    "",
    reportPhrase(report),
    "",
    `The factory groups the runs that failed this way: ${inlineCode(group.cause)}. A run of the same cause joins this list until none has for ${GROUP_WINDOW_HOURS} hours, or this issue is closed.`,
    "",
    `Runs (${group.count}):`,
  ];
  const link = websiteLink(report, website, options.filedIn);
  const tail = link === null ? [] : ["", link];
  const rows = group.rows.map((row) => groupRow(row, website, options.filedIn));
  const more = (listed: number): string[] =>
    listed < group.count
      ? [`- …and ${group.count - listed} more, the last at ${utcStamp(group.last)}.`]
      : [];
  let listed = rows.length;
  const render = (): string =>
    [...head, ...rows.slice(0, listed), ...more(listed), ...tail].join("\n");
  let body = render();
  while (body.length > maxChars && listed > 0) {
    listed--;
    body = render();
  }
  return body;
}
