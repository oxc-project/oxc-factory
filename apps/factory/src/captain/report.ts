/**
 * The captain's report and the reply it becomes.
 *
 * A turn returns one report (`docs/design/captain-agent.md` §5): an `answer` with a short list of
 * `findings` the factory keeps for later requests on the thread, or `needs` instead of an answer
 * when it must have a sandbox or more history first. It may also propose `actions`, each from the
 * closed list in `actions.ts`: the agent proposes and the Workflow does every write, in a step of
 * its own, so an action outside the list or over a cap fails the report and the turn continues
 * once with the schema error. Every byte the factory posts reaches GitHub through `markdown.ts`
 * (`agentMarkdown()`, `inlineCode()`), so the reply mentions no one and forges no marker, and the
 * note a request the queue could not take gets is fixed text, never the model's.
 */
import { z } from "zod";
import { agentMarkdown, inlineCode } from "../markdown.ts";
import { captainActionsSchema } from "./actions.ts";

/**
 * What the captain returns. Either an answer or what it needs first: a report with both, or with
 * neither, is not usable (`reportProblem()`), so the factory never posts an empty reply and never
 * starts a sandbox for a turn that already answered.
 */
export const answerReportSchema = z.object({
  answer: z
    .string()
    .describe(
      "Markdown: your reply to the request, at most about 300 words. What you found, with the issue numbers, commits and paths it rests on. Empty when you return `needs`",
    ),
  findings: z
    .array(z.string())
    .describe(
      "At most five short lines, each one thing you found, such as `#12 fixed it at abc1234`. The factory keeps them for later requests on this thread, so write facts, not advice. Empty if you found nothing",
    ),
  // The writes the turn proposes: the factory does each one after the reply, in its own step.
  actions: captainActionsSchema.optional(),
  needs: z
    .object({
      sandbox: z
        .boolean()
        .optional()
        .describe(
          "true: start a sandbox at the commit the request is about and continue this conversation, to run code",
        ),
      history: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "How many commits of git history to deepen the clone to, for log, blame or bisect",
        ),
    })
    .optional()
    .describe("Instead of an answer: what the factory must give you before you can answer"),
});

export type AnswerReport = z.infer<typeof answerReportSchema>;

/** What a turn needs before it can answer: a sandbox, more history, or both. */
export interface CaptainNeeds {
  sandbox: boolean;
  /** How many commits of history to deepen the clone to; 0 when it needs none. */
  history: number;
}

/** Why a report cannot be used: it answered nothing, answered and asked at once, or asked nothing. */
export type ReportProblem = "no-answer" | "both" | "empty-needs";

/** Why `report` is not a report the factory can act on, or null when it is. */
export function reportProblem(report: AnswerReport): ReportProblem | null {
  const answered = report.answer.trim() !== "";
  if (answered && report.needs !== undefined) return "both";
  if (!answered && report.needs === undefined) return "no-answer";
  if (
    report.needs !== undefined &&
    report.needs.sandbox !== true &&
    report.needs.history === undefined
  ) {
    return "empty-needs";
  }
  return null;
}

/** What `report` asks the factory for, or null when it answers instead. */
export function needsOf(report: AnswerReport): CaptainNeeds | null {
  if (reportProblem(report) !== null) return null;
  const needs = report.needs;
  if (needs === undefined) return null;
  return { sandbox: needs.sandbox === true, history: needs.history ?? 0 };
}

/** Most findings the record keeps from one answer, and most characters of each. */
export const MAX_FINDINGS = 5;
export const MAX_FINDING_CHARS = 300;

/** Most characters of a request the reply quotes, and the record keeps. */
export const MAX_REQUEST_LINE = 120;

/** The first `max` code points of `text`, with an ellipsis when it was longer. */
function cut(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join("")}…` : text;
}

/** `text` on one line, with its whitespace collapsed. */
function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/**
 * The request's first non-blank line, on one line and cut to `MAX_REQUEST_LINE`: what the reply
 * quotes and the record keeps, so neither carries a whole body.
 */
export function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((one) => one.trim() !== "") ?? "";
  return cut(oneLine(line), MAX_REQUEST_LINE);
}

/**
 * The findings a report's answer leaves for the record: on one line each, without blanks, at most
 * `MAX_FINDINGS`, each cut to `MAX_FINDING_CHARS`.
 */
export function findingsOf(report: AnswerReport): string[] {
  return report.findings
    .map((finding) => oneLine(finding))
    .filter((finding) => finding !== "")
    .slice(0, MAX_FINDINGS)
    .map((finding) => cut(finding, MAX_FINDING_CHARS));
}

/** Identifies a run's reply, so a retried step updates it instead of posting a second one. */
export function replyMarker(runId: string): string {
  return `<!-- oxc-factory:captain run=${runId} -->`;
}

/** What the reply needs to be rendered: the request it answers, and the answer. */
export interface ReplyInput {
  runId: string;
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string;
  /** The commit the turn read at. */
  headSha: string;
  /** The comment the request came from: the reply links it. */
  comment: number;
  /**
   * Where that comment lives: an issue or pull request comment (`#issuecomment-<id>`), or a pull
   * request review comment (`#discussion_r<id>`), which GitHub anchors another way. Default
   * `comment`.
   */
  anchor?: "comment" | "review-comment";
  /** The issue or pull request the comment is on. */
  subject: { kind: "issue" | "pull_request"; number: number };
  /** The request's text, re-read live: the reply quotes its first line and links it. */
  request: string;
  /** The answer the report returned. */
  answer: string;
}

/**
 * The reply: the request's first line, quoted and linked so the thread shows what was asked, then
 * the answer as the agent wrote it, then one fixed footer. `agentMarkdown()` makes relative links
 * absolute and defuses mentions and closing keywords, so the reply mentions no one and closes
 * nothing.
 */
export function renderAnswer(input: ReplyInput): string {
  const path = input.subject.kind === "pull_request" ? "pull" : "issues";
  const fragment =
    input.anchor === "review-comment"
      ? `discussion_r${input.comment}`
      : `issuecomment-${input.comment}`;
  const link = `https://github.com/${input.repo}/${path}/${input.subject.number}#${fragment}`;
  const quote = inlineCode(firstLine(input.request) || "(empty)", { comment: true });
  return [
    replyMarker(input.runId),
    `Answering [${quote}](${link}):`,
    "",
    agentMarkdown(input.answer.trim(), input.repo, input.headSha, {
      comment: true,
      startsLine: true,
    }),
    "",
    `<sub>oxc-factory captain agent (a language model; it can be wrong) at ${input.headSha.slice(0, 7)} · run \`${input.runId}\`</sub>`,
  ].join("\n");
}

/**
 * The note a request gets when the captain's queue could not take it, because another run was
 * already waiting: fixed text, never the model's, so a maintainer who asked still gets one honest
 * reply and no answer is invented.
 */
export function renderNotTaken(runId: string): string {
  return [
    replyMarker(runId),
    "The factory could not take this request: another captain run was already waiting. Mention the captain again once that run ends.",
  ].join("\n");
}
