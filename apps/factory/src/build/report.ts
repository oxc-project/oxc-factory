/**
 * The build agent's output schema and what the factory writes from it: the pull request's title
 * and body, and the implementer's own report as the agent records it for a fix round's prompt.
 * Pure, so it is unit-tested. Every piece of board or agent text reaches GitHub through
 * `src/markdown.ts`.
 */
import { z } from "zod";
import { agentMarkdown, blobLink, inlineCode, neutralize, neutralizeTitle } from "../markdown.ts";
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
    .describe("Markdown: what the change does and how it meets each done condition"),
  tests: z.array(z.string()).describe("Paths of the tests you added or changed"),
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

/** Test paths a fix round's prompt shows at most, and the code points kept of one. */
export const MAX_REPORT_TESTS = 20;
const MAX_TEST_PATH = 500;

/**
 * The implementer's own report as the build agent records it for a fix round
 * (`BuildAgent.recordReport()`): what it built and how it met the done conditions, and the tests it
 * added or changed, each capped so the record stays small, as `fixFindings()` caps a review's. The
 * factory's own record of the report, never the pull request's body, which a writer can edit.
 */
export interface RecordedReport {
  summary: string;
  tests: string[];
}

/** `report` as the build agent records it, for the head its pull-request step produced. */
export function recordedReport(report: BuildReport): RecordedReport {
  return {
    summary: cap(report.summary.trim(), MAX_FIX_TEXT),
    tests: report.tests.slice(0, MAX_REPORT_TESTS).map((path) => cap(path, MAX_TEST_PATH)),
  };
}

/**
 * The pull request title of a task: the approved task's own title, defused. Cut before defusing,
 * as triage's titles are, so a keyword kept because text followed it never ends up at the cut.
 */
export function buildPrTitle(task: Pick<BoardTask, "id" | "title">, issue: number): string {
  const title = neutralizeTitle(truncate(oneLine(task.title), 200));
  return title || `Build ${task.id} of the plan for #${issue}`;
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
  /** The paths the commit changes. */
  paths: readonly string[];
  /** The paths among `paths` that run in CI or at deploy (`isSensitivePath()`). */
  sensitive: readonly string[];
  /**
   * Whether the task is the board's last (`closingPull()` in `plan/schedule.ts`): its pull
   * request then ends with `Closes #<issue>`, so its merge closes the issue.
   */
  closes: boolean;
}

/**
 * The pull request body of a task's build. It names the issue and links the approved board
 * revision, and says `Part of #<issue>`, so the issue's timeline lists it. A task that is the
 * board's last (`closes`) ends it with `Closes #<issue>`, whose merge closes the issue; the
 * scheduler adds that line to the board's last pull request, and takes it off every other
 * (`withClosingLine()`). A pull request body can become the squash commit's message, so the text
 * goes through `neutralize()` without `comment`.
 */
export function renderBuildPrBody(input: BuildPrBodyInput): string {
  const { task } = input;
  const board = (text: string) => neutralize(text);
  const lines: string[] = [
    `Builds task ${inlineCode(task.id)} of the plan for #${input.issue}, as approved at ${blobLink(input.repo, input.approvedSha, "board.json")}.`,
    "",
    "Automated by the oxc-factory **build** agent from an approved plan. The factory checked that every path it changes is within the task's area and outside the paths it never commits. Review it as you would a contribution from a stranger.",
    "",
    "### Task",
    "",
    `**${board(oneLine(task.title))}**`,
    "",
    board(task.brief.trim()) || "_No brief._",
    "",
    "### Done when",
    "",
  ];
  for (const done of task.done) lines.push(`- ${board(oneLine(done))}`);
  if (task.done.length === 0) lines.push("_No conditions listed._");
  lines.push("", "### Area", "");
  for (const pattern of task.files) lines.push(`- ${inlineCode(pattern)}`);
  lines.push(
    "",
    "### Changes",
    "",
    agentMarkdown(input.report.summary.trim(), input.repo, input.headSha) || "_No summary._",
    "",
    "### Tests",
    "",
  );
  if (input.report.tests.length === 0) lines.push("_None reported._");
  for (const test of input.report.tests) lines.push(`- ${inlineCode(test)}`);
  lines.push("", "### Files", "");
  for (const path of input.paths) lines.push(`- ${inlineCode(path)}`);
  if (input.sensitive.length > 0) {
    lines.push(
      "",
      `> [!WARNING]`,
      `> This changes files that run in CI or at deploy time: ${input.sensitive.map((path) => inlineCode(path)).join(", ")}. Check them closely.`,
    );
  }
  lines.push(
    "",
    `<sub>Run \`${input.runId}\`. \`vp run ready\` passed in the factory sandbox before this PR was opened.</sub>`,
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
