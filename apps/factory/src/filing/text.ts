/**
 * What a filed issue says: a fixed title, and a body holding only the kind, the run or pull
 * request it came from, the factory's own fixed phrase and a link to the website. Nothing else:
 * no log text, nothing copied from an issue or a pull request, and never the implementer's stated
 * reason — `report.ts` keeps that out of a report by construction, and this module takes only
 * numbers, ids and the factory's own phrases. A filed body is never edited; a repeat of the same
 * key goes in one capped comment (`repeatComment()`), or only in the ledger's kept records.
 *
 * Paths appear only inside the phrases `failurePhrase()` and `failureSummary()` write, already
 * through `inlineCode()`, so no closing keyword stays live; the ids this module adds go through
 * `inlineCode()` too. Pure: no Durable Object, no I/O, so it is unit-tested.
 */
import { failurePhrase, websiteUrl } from "../build/progress.ts";
import { inlineCode } from "../markdown.ts";
import { failureSummary } from "../plan/report.ts";
import { reportKey, reportSource, type Report, type UnansweredReport } from "./report.ts";

/** The most repeat lines the one repeat comment holds; later repeats stay in the record alone. */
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

/** The board's task id (`t01`), or null when the text is not one: never a task's title. */
function taskId(task: string): string | null {
  return /^t\d{2}$/.test(task) ? task : null;
}

/** The task id as the body shows it: in code, or `a task` when it is not an id. */
function taskLabel(task: string): string {
  return inlineCode(taskId(task) ?? "a task");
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
  }
}

/**
 * The fixed issue title, from the kind and its numbers alone: e.g.
 * `Factory: #225 t01 build failed (gate)`. It never holds a task's, a pull request's or a
 * branch's title, and nothing copied from anywhere.
 */
export function reportTitle(report: Report): string {
  switch (report.kind) {
    case "build":
      return `Factory: ${issueLabel(report.issue)} ${taskId(report.task) ?? "a task"} build failed (${reportSource(report)})`;
    case "plan":
      return `Factory: ${issueLabel(report.issue)} plan run failed (${reportSource(report)})`;
    case "review":
      return `Factory: ${issueLabel(report.pr)} review posted nothing (${reportSource(report)})`;
    case "main":
      return "Factory: the default branch is red";
    case "stuck":
      return `Factory: ${issueLabel(report.issue)} ${taskId(report.task) ?? "a task"} run is stuck`;
    case "idle":
      return `Factory: ${issueLabel(report.pr)} App pull request is idle`;
    case "command":
      return `Factory: ${issueLabel(report.issue)} a command has no answer`;
    case "env":
      return "Factory: the environment is broken";
  }
}

/** The body's first line: the kind and the numbers of the problem, in the factory's own words. */
function headline(report: Report): string {
  const repo = inlineCode(report.repo);
  const kind = inlineCode(reportSource(report));
  switch (report.kind) {
    case "build":
      return `**Build failure** (${kind}): ${issueLabel(report.issue)} ${taskLabel(report.task)} at ${inlineCode(report.rev)}, run ${inlineCode(report.run)} in ${repo}.`;
    case "plan":
      return `**Plan failure** (${kind}): ${issueLabel(report.issue)} at ${inlineCode(report.rev)}, run ${inlineCode(report.run)} in ${repo}.`;
    case "review":
      return `**Review failure** (${kind}): pull request ${issueLabel(report.pr)} at ${inlineCode(report.rev)}, run ${inlineCode(report.run)} in ${repo}.`;
    case "main":
      return `**Red default branch**: ${repo}.`;
    case "stuck":
      return `**Stuck run** (${kind}): ${issueLabel(report.issue)} ${taskLabel(report.task)}, run ${inlineCode(report.run)} in ${repo}.`;
    case "idle":
      return `**Idle App pull request** (${kind}): pull request ${issueLabel(report.pr)} in ${repo}.`;
    case "command":
      return `**Unanswered command** (${kind}): ${issueLabel(report.issue)}, ${commandLabel(report)} in ${repo}.`;
    case "env":
      return `**Broken environment** (${kind}): ${repo}.`;
  }
}

/** What a command is called: the comment that gave it, or the run that never answered it. */
function commandLabel(report: UnansweredReport): string {
  return report.comment === null
    ? `run ${inlineCode(report.run)}`
    : `comment ${inlineCode(String(report.comment))}`;
}

/** The body's link to the website, or null when `website` is unset or not a URL. */
function websiteLink(report: Report, website: string | null): string | null {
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
      return `[The plan on the website](${website}/plans/${report.issue})`;
    case "main":
      return `[The build agent on the website](${website}/agents/build)`;
    case "env":
      return `[The build agent on the website](${website}/agents/build)`;
  }
}

/**
 * The body of a filed issue: a marker with the report's key, the kind and the numbers, the
 * factory's fixed phrase, and a link to the website when `options.website` is one
 * (`websiteUrl()`). Nothing else, ever: the body is never edited, so a repeat adds a comment.
 */
export function reportBody(report: Report, options: { website?: string | undefined } = {}): string {
  const lines = [filedMarker(reportKey(report)), headline(report), "", reportPhrase(report)];
  const link = websiteLink(report, websiteUrl(options.website));
  if (link !== null) lines.push("", link);
  return lines.join("\n");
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
