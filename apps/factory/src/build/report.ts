/**
 * The build agent's output schema and what the factory writes from it: the pull request's title
 * and body, and the implementer's own report as the agent records it for a fix round's prompt.
 * Pure, so it is unit-tested. Every piece of board or agent text reaches GitHub through
 * `src/markdown.ts`.
 */
import { z } from "zod";
import { agentMarkdown, blobLink, inlineCode, neutralizeTitle } from "../markdown.ts";
import type { BoardTask } from "../plan/board.ts";
import { MAX_FIX_TEXT } from "../review/planned.ts";

/** What the implementer returns at the end of its turn. */
export const buildSchema = z.object({
  implemented: z
    .boolean()
    .describe("Whether the workspace now holds the task's change and passes verification"),
  reason: z.string().describe("If not implemented: why, or your questions. Otherwise empty"),
  summary: z
    .string()
    .describe(
      "Markdown, a few short lines: Why (the problem), Behavior (before and after, in user terms), Risk (what could break and what you could not check in the sandbox). No file or test lists, no per-file walk-through, no restated task, no headings",
    ),
  /**
   * Set when the task's done conditions already hold on the default branch, with
   * `implemented: false`: the paths that show it, and one line why. The builder reads the diff
   * since the board's base before it builds (`base-diff.ts`), which is what tells it so. Optional,
   * so a turn written against the older schema still parses.
   */
  already_done: z
    .object({
      paths: z
        .array(z.string())
        .describe("The paths on the default branch that show the task is done"),
      why: z.string().describe("One line: why the done conditions already hold"),
    })
    .optional()
    .describe(
      "Set when the done conditions already hold on the default branch, with implemented false; leave out otherwise",
    ),
  // Optional and unused, so a turn written against the old schema still validates.
  tests: z.array(z.string()).optional().describe("Unused; leave out"),
});

export type BuildReport = z.infer<typeof buildSchema>;

/** The first `max` code points of `text`, so a cut never splits a surrogate pair. */
function truncate(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}

/** One line of board text: its whitespace collapsed. */
function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/** The first `max` code points of `text`, with an ellipsis when it was longer. */
function cap(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join("")}…` : text;
}

/**
 * The implementer's own report as the build agent records it for a fix round
 * (`BuildAgent.recordReport()`): what it built and why, capped so the record stays small, as
 * `fixFindings()` caps a review's. The factory's own record of the report, never the pull request's body, which a writer can edit.
 */
export interface RecordedReport {
  summary: string;
}

/** `report` as the build agent records it, for the head its pull-request step produced. */
export function recordedReport(report: BuildReport): RecordedReport {
  return {
    summary: cap(report.summary.trim(), MAX_FIX_TEXT),
  };
}

/**
 * The literal text a title pattern asks for before its subject, so the task's title can be fitted
 * into it: an alternation uses its first branch, an optional group is left out, an escaped
 * character is its own, and the walk stops at the pattern's wildcard (a `.*` or `.+`) or at
 * anything it cannot write out (a character class, a lookaround, a word boundary).
 */
function literalPrefix(pattern: string): string {
  /** The index just past the group that opens at `start`, or -1 when it never closes. */
  const groupEnd = (start: number): number => {
    let depth = 0;
    for (let index = start; index < pattern.length; index++) {
      const char = pattern[index];
      if (char === "\\") index++;
      else if (char === "(") depth++;
      else if (char === ")" && --depth === 0) return index + 1;
    }
    return -1;
  };
  /** The text before the first top-level `|` of a group's body. */
  const firstBranch = (body: string): string => {
    let depth = 0;
    for (let index = 0; index < body.length; index++) {
      const char = body[index];
      if (char === "\\") index++;
      else if (char === "(") depth++;
      else if (char === ")") depth--;
      else if (char === "|" && depth === 0) return body.slice(0, index);
    }
    return body;
  };
  let prefix = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (index === 0 && char === "^") continue;
    if (char === "$" || char === "[" || char === "|") break;
    if (char === "*" || char === "+" || char === "?" || char === "{" || char === "}") break;
    if (char === "." && (pattern[index + 1] === "*" || pattern[index + 1] === "+")) break;
    if (char === "\\") {
      const next = pattern[index + 1];
      // A word or class escape (`\d`, `\w`, ...) is not a character to write out.
      if (next === undefined || /[A-Za-z0-9]/.test(next)) break;
      prefix += next;
      index++;
      continue;
    }
    if (char === "(") {
      const end = groupEnd(index);
      if (end < 0) break;
      const body = pattern.slice(index + 1, end - 1);
      const optional = pattern[end] === "?";
      const lookaround = body.startsWith("?");
      if (lookaround && !body.startsWith("?:")) break;
      if (optional) {
        // The group and its `?` are both left out.
        index = end;
        continue;
      }
      prefix += literalPrefix(firstBranch(lookaround ? body.slice(2) : body));
      index = end - 1;
      continue;
    }
    if (char === ")") break;
    prefix += char;
  }
  return prefix;
}

/**
 * `title` fitted into `pattern`, the repository's `pull_request.title_pattern`: a title that
 * already matches is used as it is, else the pattern's literal prefix goes before the neutralized
 * task title. A pattern the title cannot be fitted into leaves the title as it is.
 */
function fitTitle(pattern: string, title: string): string {
  if (new RegExp(pattern).test(title)) return title;
  const prefix = literalPrefix(pattern);
  const fitted = `${prefix}${title}`;
  return prefix !== "" && new RegExp(pattern).test(fitted) ? fitted : title;
}

/**
 * The pull request title of a task: the approved task's own title, defused, fitted into the
 * repository's title pattern when it sets one. Cut before defusing, as triage's titles are, so a
 * keyword kept because text followed it never ends up at the cut.
 */
export function buildPrTitle(
  task: Pick<BoardTask, "id" | "title">,
  issue: number,
  pattern: string | null = null,
): string {
  const title =
    neutralizeTitle(truncate(oneLine(task.title), 200)) ||
    `Build ${task.id} of the plan for #${issue}`;
  return pattern === null ? title : fitTitle(pattern, title);
}

export interface BuildPrBodyInput {
  runId: string;
  repo: string;
  issue: number;
  /** The approved board commit the task was read from. */
  approvedSha: string;
  /** The default branch's commit the change is built on. */
  headSha: string;
  task: BoardTask;
  report: BuildReport;
  /** The paths among the commit's that run in CI or at deploy (`isSensitivePath()`). */
  sensitive: readonly string[];
  /**
   * Whether the task is the board's last (`closingPull()` in `plan/schedule.ts`): its pull
   * request then ends with `Closes #<issue>`, so its merge closes the issue.
   */
  closes: boolean;
  /** The website's base URL (`websiteUrl()`), for a link to the task's brief on the board page. */
  website?: string | null;
  /** The gate verify ran (`SandboxAgent.verify()`); `vp run ready` when absent. */
  gate?: string;
  /** Lines the repository's `pull_request.body_lines` requires, as written. */
  bodyLines?: readonly string[];
}

/**
 * The pull request body of a task's build: the task it builds, the implementer's summary (why,
 * behavior, risk), what the factory verified, and a warning when CI or deploy files change. It
 * lists no files or tests, and does not restate the brief: the reviewer reads the approved task
 * from the board, and the diff shows the files. It says `Part of #<issue>`, so the issue's
 * timeline lists it. A task that is the board's last (`closes`) ends it with `Closes #<issue>`,
 * whose merge closes the issue; the scheduler adds that line to the board's last pull request,
 * and takes it off every other (`withClosingLine()`). A pull request body can become the squash
 * commit's message, so the summary goes through `agentMarkdown()`, never with `comment`.
 */
export function renderBuildPrBody(input: BuildPrBodyInput): string {
  const { task } = input;
  const brief = input.website
    ? `[brief](${input.website}/plans/${input.issue}#${encodeURIComponent(task.id)}), `
    : "";
  const lines: string[] = [
    `Builds task ${inlineCode(task.id)} of #${input.issue} (${brief}approved ${blobLink(input.repo, input.approvedSha, "board.json")}), by the oxc-factory build agent. Review it like a change from a stranger.`,
    "",
    agentMarkdown(input.report.summary.trim(), input.repo, input.headSha) || "_No summary._",
  ];
  if (input.sensitive.length > 0) {
    lines.push(
      "",
      `> [!WARNING]`,
      `> This changes files that run in CI or at deploy time: ${input.sensitive.map((path) => inlineCode(path)).join(", ")}. Check them closely.`,
    );
  }
  if (input.bodyLines && input.bodyLines.length > 0) lines.push("", ...input.bodyLines);
  lines.push(
    "",
    `Verified: \`${input.gate ?? "vp run ready"}\` passed in the factory sandbox.`,
    "",
    `<sub>Run \`${input.runId}\`</sub>`,
    "",
    `Part of #${input.issue}.`,
  );
  if (input.closes) lines.push("", closingLine(input.issue));
  return lines.join("\n");
}

/** The closing keyword line of the board's last pull request: the factory's own fixed text. */
export function closingLine(issue: number): string {
  return `Closes #${issue}`;
}

/**
 * `body` ending with the closing keyword line when `closes`, and without it otherwise: only that
 * line changes, so a body a fix round wrote is never rewritten. A pull request that is no longer
 * the board's last loses the line, as when a re-plan adds tasks.
 */
export function withClosingLine(body: string, issue: number, closes: boolean): string {
  const line = closingLine(issue);
  const trimmed = body.replace(/\s+$/, "");
  const closing = trimmed === line || trimmed.endsWith(`\n\n${line}`);
  const rest = closing ? (trimmed === line ? "" : trimmed.slice(0, -(line.length + 2))) : body;
  if (!closes) return rest;
  return rest === "" ? line : `${rest}\n\n${line}`;
}
