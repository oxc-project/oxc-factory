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
import { agentMarkdown, inlineCode, neutralizeTitle } from "../markdown.ts";
import { captainActionsSchema, type CaptainAction } from "./actions.ts";
import type { RecordedAction } from "./prompt.ts";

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

/**
 * The three actions that write without an approving label (`docs/design/captain-agent.md` §3):
 * `open_issue`, `triage` and `cross_reference`. The Workflow does each one in a step of its own,
 * after it has checked the request's author live; the approving actions are the label step's.
 */
export type CaptainSafeAction = Extract<
  CaptainAction,
  { action: "open_issue" | "triage" | "cross_reference" }
>;

/** Whether `action` is one the run writes without an approving label. */
export function isSafeAction(action: CaptainAction): action is CaptainSafeAction {
  return (
    action.action === "open_issue" ||
    action.action === "triage" ||
    action.action === "cross_reference"
  );
}

/**
 * The report's safe writes, each with its index in `actions`, in the report's order: what the
 * Workflow does in its own steps, and what its reply and record list.
 */
export function safeWrites(
  actions: readonly CaptainAction[],
): { index: number; action: CaptainSafeAction }[] {
  const writes: { index: number; action: CaptainSafeAction }[] = [];
  for (const [index, action] of actions.entries()) {
    if (isSafeAction(action)) writes.push({ index, action });
  }
  return writes;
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

/**
 * Identifies the issue one run's `open_issue` action opened: a fixed line the factory adds to
 * the issue's body, never the model's text (which `agentMarkdown()` would defuse). A retried
 * step finds the issue by it in the repository's issues, so it never opens a second one.
 */
export function openIssueMarker(runId: string, action: number): string {
  return `<!-- oxc-factory:captain-issue run=${runId} action=${action} -->`;
}

/** Identifies the comment one run's `cross_reference` action posted, so a retry edits it. */
export function crossReferenceMarker(runId: string, action: number): string {
  return `<!-- oxc-factory:captain-note run=${runId} action=${action} -->`;
}

/** Identifies the note a run that failed after a write posts, so a retry posts one note. */
export function failureMarker(runId: string): string {
  return `<!-- oxc-factory:captain-failure run=${runId} -->`;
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
  /** What the run's write steps wrote, which the reply lists: never the turn's text. */
  writes?: readonly RecordedAction[];
  /**
   * Fixed lines the factory adds below the writes, such as why the label a request asked for was
   * not added: fixed text in this file, never the turn's.
   */
  notes?: readonly string[];
}

/**
 * The reply: the request's first line, quoted and linked so the thread shows what was asked, then
 * the answer as the agent wrote it, then one fixed footer. `agentMarkdown()` makes relative links
 * absolute and defuses mentions and closing keywords, so the reply mentions no one and closes
 * nothing.
 */
export function renderAnswer(input: ReplyInput): string {
  const link = requestLink(input);
  const quote = inlineCode(firstLine(input.request) || "(empty)", { comment: true });
  const writes = input.writes ?? [];
  const listed = writes.length === 0 ? [] : ["", "The factory wrote:", ...writeLines(writes)];
  const notes = input.notes ?? [];
  return [
    replyMarker(input.runId),
    `Answering [${quote}](${link}):`,
    "",
    agentMarkdown(input.answer.trim(), input.repo, input.headSha, {
      comment: true,
      startsLine: true,
    }),
    ...listed,
    ...(notes.length === 0 ? [] : ["", ...notes]),
    "",
    `<sub>oxc-factory captain agent (a language model; it can be wrong) at ${input.headSha.slice(0, 7)} · run \`${input.runId}\`</sub>`,
  ].join("\n");
}

/** What the request's comment is, for the link to the thread the reply is posted in. */
export interface RequestLinkInput {
  /** `owner/repo`, for absolute links. */
  repo: string;
  /** The issue or pull request the comment is on. */
  subject: { kind: "issue" | "pull_request"; number: number };
  /** The comment the request came from. */
  comment: number;
  /** Where that comment lives: `comment` by default. */
  anchor?: "comment" | "review-comment";
}

/**
 * The link to the request's comment, which is the thread the reply is posted in. A write that
 * says where the reply is (a `cross_reference` note) links this: every write lands before the
 * reply, so the reply's own permalink does not exist yet.
 */
export function requestLink(input: RequestLinkInput): string {
  const path = input.subject.kind === "pull_request" ? "pull" : "issues";
  const fragment =
    input.anchor === "review-comment"
      ? `discussion_r${input.comment}`
      : `issuecomment-${input.comment}`;
  return `https://github.com/${input.repo}/${path}/${input.subject.number}#${fragment}`;
}

/** The writes a reply, a record entry or a failed run's note lists: one fixed line each. */
function writeLines(writes: readonly RecordedAction[]): string[] {
  return writes.map((write) => `- \`${write.name}\`: ${write.result}`);
}

/** Most characters of a title the factory opens an issue with. */
export const MAX_ISSUE_TITLE_CHARS = 200;

/**
 * The title of an issue a run opens: one line, cut to `MAX_ISSUE_TITLE_CHARS`, through
 * `neutralizeTitle()`, so it mentions no one and closes nothing.
 */
export function openIssueTitle(title: string): string {
  const points = Array.from(oneLine(title));
  const cut =
    points.length > MAX_ISSUE_TITLE_CHARS
      ? `${points.slice(0, MAX_ISSUE_TITLE_CHARS).join("")}…`
      : points.join("");
  return neutralizeTitle(cut);
}

/** What `renderOpenIssue()` needs: the body the report wrote, and what the step read live. */
export interface OpenIssueInput {
  runId: string;
  /** The action's index in the report. */
  action: number;
  /** `owner/repo`, for absolute links. */
  repo: string;
  /** The commit the turn read at. */
  headSha: string;
  /** The body the report wrote. */
  body: string;
  /** The related numbers the step read live in this repository. */
  related: readonly number[];
}

/**
 * The body of an issue a run opens: the run's marker as a fixed first line, then the report's
 * body through `agentMarkdown()`, then the related numbers the step read live. The marker is
 * the factory's, and `agentMarkdown()` defuses an `<!--` the model wrote, so a body can never
 * pass for one the factory marked.
 */
export function renderOpenIssue(input: OpenIssueInput): string {
  const lines = [
    openIssueMarker(input.runId, input.action),
    agentMarkdown(input.body.trim(), input.repo, input.headSha, {
      comment: true,
      startsLine: true,
    }),
  ];
  if (input.related.length > 0) {
    lines.push("", `Related: ${input.related.map((number) => `#${number}`).join(", ")}`);
  }
  return lines.join("\n");
}

/** What `renderCrossReference()` needs: the note the report wrote, and where the reply goes. */
export interface CrossReferenceInput {
  runId: string;
  /** The action's index in the report. */
  action: number;
  /** `owner/repo`, for absolute links. */
  repo: string;
  /** The commit the turn read at. */
  headSha: string;
  /** The one-line note the report wrote. */
  note: string;
  /** The link to the request's comment, where the reply is posted (`requestLink()`). */
  reply: string;
}

/**
 * The comment a `cross_reference` action posts on another issue or pull request: the run's
 * marker, the report's note on one line through `agentMarkdown()`, and a fixed line linking the
 * request's thread, where the reply is. The note is a quote, so a reader sees it as the
 * captain's finding and not as the thread's own text.
 */
export function renderCrossReference(input: CrossReferenceInput): string {
  return [
    crossReferenceMarker(input.runId, input.action),
    `> ${agentMarkdown(oneLine(input.note), input.repo, input.headSha, { comment: true })}`,
    "",
    `<sub>oxc-factory captain agent, answering [a maintainer's request](${input.reply}): its reply is in that thread.</sub>`,
  ].join("\n");
}

/**
 * The note a run that failed after it wrote posts, in fixed words: what the run's own record of
 * writes holds, so a maintainer sees what landed even though no answer came. It carries its own
 * marker, so it never replaces the answer a run already posted.
 */
export function renderFailedRun(input: {
  runId: string;
  writes: readonly RecordedAction[];
}): string {
  return [
    failureMarker(input.runId),
    "The factory's captain run failed before it could post its answer. It had already written:",
    ...writeLines(input.writes),
    "",
    "It wrote nothing else. Mention the captain again to ask it to try again.",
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

/**
 * Why the captain did not add the label an approving action asked for (`docs/design/captain-agent.md`
 * §4, §10 G): one fixed phrase each, so a reply never carries the model's words for it. The label
 * stays a maintainer's own unless a request whose first word is a listed verb, on an issue the
 * captain may approve, asks for it.
 */
export type CaptainLabelRefusal =
  | "no-verb"
  | "other-issue"
  | "not-open"
  | "labeled"
  | "board"
  | "building"
  | "edited"
  | "no-agent"
  | "agent-off"
  | "request-changed"
  | "no-maintain";

/** What a refusal's phrase names: the label the action would have added, and the issue it named. */
export interface LabelRefusalInput {
  /** The label the approving action would have added, as GitHub spells it. */
  label: string;
  /** The issue the approving action named. */
  issue: number;
}

/** One fixed phrase per refusal, each naming the label a maintainer would add. */
const LABEL_REFUSALS: Readonly<Record<CaptainLabelRefusal, (input: LabelRefusalInput) => string>> =
  {
    "no-verb": ({ label }) =>
      `I did not add \`${label}\`: the request's first word asks for no build and no plan. A maintainer adds \`${label}\` to an issue to start one.`,
    "other-issue": ({ label, issue }) =>
      `I did not add \`${label}\` to #${issue}: the captain approves the issue the request is on, or one it opened in the same request. A maintainer adds \`${label}\` to #${issue} if it should run.`,
    "not-open": ({ label, issue }) =>
      `I did not add \`${label}\` to #${issue}: it is not an open issue. A maintainer adds \`${label}\` to an open one to start it.`,
    labeled: ({ label, issue }) =>
      `I did not add \`${label}\` to #${issue}: it already carries a \`plan:\` or \`implement:\` label. A maintainer adds \`${label}\` there if it should run anyway.`,
    board: ({ label, issue }) =>
      `I did not add \`${label}\` to #${issue}: it already has a plan board, so a one-task build from the issue as it stands is not what it needs. A maintainer adds \`${label}\` there if it should run anyway.`,
    building: ({ label, issue }) =>
      `I did not add \`${label}\` to #${issue}: its board is building, or a plan run is going on. A maintainer adds \`${label}\` there once that ends.`,
    edited: ({ label, issue }) =>
      `I did not add \`${label}\` to #${issue}: its title or body was edited after the request, so it is not the issue the request read. Ask again once it settles.`,
    "no-agent": ({ label, issue }) =>
      `I did not add \`${label}\` to #${issue}: the factory's plan agent does not serve this repository.`,
    "agent-off": ({ label, issue }) =>
      `I did not add \`${label}\` to #${issue}: the repository turns the factory's plan agent off, so a label would start no run. A maintainer can turn it on in \`.agents/environment.json\`.`,
    "request-changed": ({ label }) =>
      `I did not add \`${label}\`: the request no longer stands as it was delivered. Mention the captain again.`,
    "no-maintain": ({ label }) =>
      `I did not add \`${label}\`: the request's author is not a maintainer of the repository now.`,
  };

/** The fixed line a reply carries when the captain did not add the label: why, in fixed words. */
export function captainLabelRefusalNote(
  refusal: CaptainLabelRefusal,
  input: LabelRefusalInput,
): string {
  return LABEL_REFUSALS[refusal](input);
}

/**
 * The run's one reply when a label it added was taken off before the run it asks for could
 * start: the captain adds no label a person removed, and hands nothing on. Fixed text, under the
 * reply's marker, because the label step runs before the reply and the answer never posted.
 */
export function renderLabelStopped(input: LabelRefusalInput & { runId: string }): string {
  return [
    replyMarker(input.runId),
    `I added \`${input.label}\` to #${input.issue}, but it was taken off before the run it asks for could start. I did not add it again, and nothing was handed on. A maintainer adds \`${input.label}\` themselves to start it.`,
  ].join("\n");
}

/** Identifies the follow-up a run posts when its hand-on never started the run it asked for. */
export function handOffMarker(runId: string, action: number): string {
  return `<!-- oxc-factory:captain-hand-off run=${runId} action=${action} -->`;
}

/**
 * The follow-up a run posts when the plan agent's queue did not take its hand-on: the label came
 * off again, so the issue is not left labeled with no run. It carries its own marker, so a
 * retried step edits it instead of posting a second one: the reply is already up.
 */
export function renderHandOffDropped(
  input: LabelRefusalInput & { runId: string; action: number },
): string {
  return [
    handOffMarker(input.runId, input.action),
    `I added \`${input.label}\` to #${input.issue}, but the factory could not start the run it asks for. I took the label off again, so the issue is not left labeled with no run. A maintainer adds \`${input.label}\` themselves to try again.`,
  ].join("\n");
}
