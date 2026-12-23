/**
 * Triage's report: its output schema, what a confirmed bug hands to the plan agent, the bug fast
 * path's decision, and how the comment reads on GitHub.
 */
import { z } from "zod";
import { agentMarkdown, fence, fencedBlocks, inlineCode } from "../markdown.ts";
import type { IssueComment } from "./context.ts";
import { noHtml } from "../plan/report.ts";
import type { BugHandOff } from "../plan/webhook.ts";
import { withinPattern } from "../policy.ts";
import { STATE_LABELS, type TriageState } from "./labels.ts";

/** What the agent returns after investigating. Every field is required; see the sentinels. */
export const investigationSchema = z.object({
  kind: z
    .enum(["bug", "feature", "question", "docs", "duplicate", "invalid"])
    .describe("What the issue is"),
  summary: z.string().describe("Two or three sentences: what is reported and what you found"),
  reproduction: z.object({
    status: z
      .enum(["reproduced", "not-reproduced", "needs-info", "not-applicable"])
      .describe(
        "reproduced: you saw the reported behavior in the sandbox. not-reproduced: you followed the report and it did not happen. needs-info: the report lacks what you need to try. not-applicable: nothing to reproduce, or it cannot run in the sandbox",
      ),
    steps: z.string().describe("Markdown: what you ran to reproduce, or empty"),
    evidence: z
      .string()
      .describe("Plain text: a short excerpt of the output that shows the behavior, or empty"),
  }),
  rootCause: z
    .string()
    .describe("Markdown: the cause in the code, with file:line references, or empty if unknown"),
  confidence: z
    .enum(["high", "medium", "low"])
    .describe(
      "How sure you are of your conclusion: the reproduction and the root cause of a bug, or the recommendation for a feature request",
    ),
  duplicateOf: z.number().int().describe("The number of the open issue this duplicates, or 0"),
  questions: z
    .array(z.string())
    .describe("For needs-info: what the reporter should tell us. Otherwise empty"),
  labels: z
    .array(z.string())
    .describe("Labels from the repository's list that fit this issue, per the skill"),
  newInformation: z
    .boolean()
    .describe(
      "For a run a comment started, as the prompt says: false when that comment adds nothing that could change this triage, so the factory keeps its earlier report. true otherwise, and for every other run",
    ),
  bug: z.object({
    files: z
      .array(z.string())
      .describe(
        "For a bug: the files its fix would change, relative to the repository root, most central first. Empty otherwise",
      ),
  }),
  feature: z.object({
    recommendation: z
      .enum(["accept", "decline", "discuss", "none"])
      .describe(
        "For a feature request, judged by the skill's criteria. accept: it fits the project and could be built as described. decline: it does not fit. discuss: it may fit, but needs a maintainer's decision first. none: the issue is not a feature request",
      ),
    rationale: z
      .string()
      .describe("Markdown: why, against the skill's criteria, or empty if not a feature request"),
    paths: z
      .array(z.string())
      .describe(
        "Files the feature would add or change, relative to the repository root, most central first. The factory assigns the issue to their code owners, unless the repository's config turns assignment off. Empty if not a feature request",
      ),
    suggestion: z
      .enum(["implement", "plan", "none"])
      .describe(
        "For an accepted request, the label a writer should add to have the factory build it: implement when it is one task's worth in one area, plan when it spans several areas, has open design questions, or takes more than one pull request. none otherwise",
      ),
    suggestionReason: z
      .string()
      .describe("One sentence: why that label is the next step. Empty when there is no suggestion"),
  }),
});

export type Investigation = z.infer<typeof investigationSchema>;

/**
 * What happened to a confirmed bug, as the comment reports it: handed to the issue's plan agent,
 * which writes a one-task board for it (`BugTrigger`), or not, and why. A hand-off whose
 * repository's config opts in to building such a bug (`triage.fast_path`) approves the board it
 * writes (`bugHandOff()`), and carries `approved: true`; otherwise the board waits for a
 * writer's `plan: approved`. `rule` is the rule that kept the fast path from approving the
 * board, for the log and a shadow run's record; the comment does not print it.
 */
export type HandOff =
  | { status: "handed-off"; approved?: boolean; rule?: FastPathStop | null }
  | { status: "not-handed-off"; reason: string };

/** Who decides a feature request, as the comment reports it. */
export type OwnerOutcome =
  | { status: "assigned"; owners: string[] }
  /** Someone assigned the issue already; the factory leaves assignees alone then. */
  | { status: "already-assigned" }
  /** The repository's config turns assignment off, so nobody was assigned. */
  | { status: "assignment-off" }
  | { status: "no-owner" };

/** Whether the investigation is solid enough to hand the bug to the plan agent. */
export function shouldHandOff(investigation: Investigation): boolean {
  return (
    investigation.kind === "bug" &&
    investigation.reproduction.status === "reproduced" &&
    investigation.confidence !== "low"
  );
}

/** Why `shouldHandOff` said no, for the comment. */
export function noHandOffReason(investigation: Investigation): string {
  if (investigation.kind !== "bug") return `this looks like a ${KIND_NAMES[investigation.kind]}`;
  if (investigation.reproduction.status !== "reproduced") return "the bug was not reproduced";
  return "the root cause is not certain enough";
}

/** The rule `shouldHandOff()` reads that a hand-off did not pass, named for the log. */
export type NoHandOffRule = "kind" | "reproduction" | "confidence";

/** Which rule of `shouldHandOff()` stopped the hand-off, for the log. */
export function noHandOffRule(investigation: Investigation): NoHandOffRule {
  if (investigation.kind !== "bug") return "kind";
  if (investigation.reproduction.status !== "reproduced") return "reproduction";
  return "confidence";
}

/**
 * Why a confirmed bug with assignees was not handed off, for the comment: the fix is theirs, as
 * a feature request with an assignee is left to them (`already-assigned`). The logins are the
 * issue's assignees, read live, never agent text.
 */
export function assignedReason(assignees: readonly string[]): string {
  const names = assignees.map((login) => inlineCode(login, { comment: true })).join(", ");
  const them = assignees.length > 1 ? "them" : "that person";
  return `it is assigned to ${names}, so the fix stays with ${them}`;
}

/**
 * Why a confirmed bug was not handed off, for the comment: a person's open pull request already
 * closes the issue, so the work is under way. The number is GitHub's, never agent text.
 */
export function closingPullReason(pull: number): string {
  return `pull request ${inlineCode(`#${pull}`, { comment: true })} already closes it`;
}

/**
 * The files the investigation names, as the hand-off carries them: trimmed, without blanks,
 * duplicates or paths over `MAX_HAND_OFF_PATH`, at most `MAX_HAND_OFF_FILES`.
 */
export function handOffFiles(investigation: Investigation): string[] {
  const files = investigation.bug.files
    .map((file) => file.trim())
    .filter((file) => file !== "" && Array.from(file).length <= MAX_HAND_OFF_PATH);
  return [...new Set(files)].slice(0, MAX_HAND_OFF_FILES);
}

/** Most characters of each piece of text a hand-off carries; the plan run caps the brief again. */
export const MAX_HAND_OFF_CHARS = 4000;
/** Most files a hand-off names, and most characters of each. */
export const MAX_HAND_OFF_FILES = 20;
const MAX_HAND_OFF_PATH = 300;

/**
 * What the hand-off carries to the plan agent (`BugHandOff`): the investigation's summary,
 * reproduction, root cause and files, each capped. `approved` is whether it approves the board it
 * writes, so the factory builds it with no person in between: only where the repository's config
 * opts in (`triage.fast_path`), which the run decides after reading the issue's author and labels
 * (`fastPathAllowed()`), and only for an unassigned bug it reproduced and diagnosed confidently
 * (the run reads the assignees live). Elsewhere the brief is the investigation, which text from
 * outside the issue's writers can steer (the issue's comments, any page the agent fetched), so a
 * writer reads the board and adds `plan: approved` to build it. Either way the text is the
 * agent's, so the plan run treats it as data and writes it through `src/markdown.ts`.
 */
export function bugHandOff(investigation: Investigation, approved = false): BugHandOff {
  const text = (value: string) => truncate(value.trim(), MAX_HAND_OFF_CHARS);
  const files = handOffFiles(investigation);
  return {
    summary: text(investigation.summary),
    steps: text(investigation.reproduction.steps),
    evidence: text(investigation.reproduction.evidence),
    rootCause: text(investigation.rootCause),
    files,
    approved,
  };
}

/** The rule that stopped the fast path, named for the `bug-approval` log and the shadow report. */
export type FastPathStop =
  /** `fastPathAllowed()`: the issue is the factory's own, or carries a `factory:` label. */
  | "own-issue"
  /** The open pull requests could not be read, so no rule could be checked. */
  | "pulls-unreadable"
  /** The issue author's push access could not be read. */
  | "author-unreadable"
  /** The issue's author can push, so a writer already owns the fix. */
  | "author-can-push"
  /** The investigation names no file the fix would change, and the config names paths. */
  | "no-files"
  /** A file the investigation names lies outside `triage.fast_path_paths`. */
  | "outside-paths"
  /** `triage.fast_path_max_open`: the unfinished fast-path boards already reach the cap. */
  | "cap"
  /** The repository's boards could not be read, so the cap was not counted. */
  | "boards-unreadable";

/** What the fast path decided about a confirmed bug, and the rule that stopped it, if one did. */
export interface FastPathDecision {
  /** Whether the hand-off approves the board it writes. */
  approved: boolean;
  /** The rule that stopped it; null when it approved the board. */
  rule: FastPathStop | null;
}

/** One sentence for each rule, for the shadow report. */
const FAST_PATH_REASONS: Record<FastPathStop, string> = {
  "own-issue": "the issue is the factory's own, or carries a `factory:` label",
  "pulls-unreadable": "the repository's open pull requests could not be read",
  "author-unreadable": "the issue author's push access could not be read",
  "author-can-push": "the issue's author can push to the repository",
  "no-files": "the investigation names no file the fix would change",
  "outside-paths": "a file the investigation names lies outside the fast path's paths",
  cap: "the repository has as many unfinished fast-path boards as its cap allows",
  "boards-unreadable": "the repository's boards could not be read",
};

/** Why the fast path did not approve a board, in words the shadow report uses. */
function fastPathStopReason(rule: FastPathStop): string {
  return FAST_PATH_REASONS[rule];
}

/** What `fastPathDecision()` reads: the repository's opt-in, the issue and the investigation. */
export interface FastPathInput {
  /** `triage.fast_path`: whether the repository builds such a bug with no writer in between. */
  enabled: boolean;
  /** Whether `fastPathAllowed()` allows the issue: not the factory's own. */
  allowed: boolean;
  /** Whether the issue's author can push; null when that read failed. */
  authorWrites: boolean | null;
  /** Whether the open pull requests could be read; false when that read failed. */
  pullsReadable: boolean;
  /** `triage.fast_path_paths`: the patterns a fast-path bug may touch; null for every path. */
  paths: readonly string[] | null;
  /** The files the investigation names, as the agent returned them. */
  files: readonly string[];
}

/**
 * Whether the fast path approves the board a confirmed bug's hand-off writes, and the rule that
 * stopped it if it does not. A writer's issue waits, an issue of the factory's own waits, and so
 * does a bug whose reads failed: nothing approves a board without the rules checked. Where the
 * config names `triage.fast_path_paths`, the investigation must name at least one file and every
 * file must lie inside those patterns (`withinPattern()`, the matcher board areas use). Every
 * non-blank entry of `files` counts, not `handOffFiles()`: a file the hand-off drops for its cap
 * still says where the fix goes. `enabled` off answers `approved: false` with no rule: the
 * repository never opted in, so no rule stopped anything.
 */
export function fastPathDecision(input: FastPathInput): FastPathDecision {
  if (!input.enabled) return { approved: false, rule: null };
  if (!input.allowed) return { approved: false, rule: "own-issue" };
  if (!input.pullsReadable) return { approved: false, rule: "pulls-unreadable" };
  if (input.authorWrites === null) return { approved: false, rule: "author-unreadable" };
  if (input.authorWrites) return { approved: false, rule: "author-can-push" };
  const { paths } = input;
  if (paths !== null) {
    const files = input.files.map((file) => file.trim()).filter((file) => file !== "");
    if (files.length === 0) return { approved: false, rule: "no-files" };
    const outside = files.some((file) => !paths.some((pattern) => withinPattern(file, pattern)));
    if (outside) return { approved: false, rule: "outside-paths" };
  }
  return { approved: true, rule: null };
}

/** What the fast path's last rule, the cap, reads (`fastPathCap()`). */
export interface FastPathCapInput {
  /** `triage.fast_path_max_open`: the most unfinished fast-path boards; null for no cap. */
  maxOpen: number | null;
  /** The unfinished fast-path boards counted, or null when the count could not be read. */
  open: number | null;
}

/**
 * Whether the cap on unfinished fast-path boards (`triage.fast_path_max_open`) leaves room for the
 * board this hand-off writes, and the rule that stopped it if it does not. The count is read only
 * once every other rule passed (`fastPathDecision()`), so a repository at the cap costs a few
 * reads; `open` is that count, up to the cap. `maxOpen` null answers `approved: true` with no
 * rule: the repository sets no cap. A count that could not be read leaves the board waiting, and
 * the rule says which read it was.
 */
export function fastPathCap(input: FastPathCapInput): FastPathDecision {
  if (input.maxOpen === null) return { approved: true, rule: null };
  if (input.open === null) return { approved: false, rule: "boards-unreadable" };
  if (input.open >= input.maxOpen) return { approved: false, rule: "cap" };
  return { approved: true, rule: null };
}

/** The next step a writer can take on an accepted feature request, as the comment suggests it. */
export interface NextStep {
  /** The label a writer adds; the factory never does. */
  label: "implement: run" | "plan: run";
  /** One sentence, from the agent, or the factory's when it gave none. */
  reason: string;
}

/**
 * Top-level directories whose children are separate areas of the repository: a change under
 * `apps/factory` and one under `apps/website` are two areas, not one.
 */
const GROUPINGS = new Set(["apps", "packages", "crates", "examples"]);

/** The area a path belongs to: its first segment, or its first two under a grouping directory. */
function area(path: string): string {
  const [first = "", second = ""] = path.trim().split("/").filter(Boolean);
  return GROUPINGS.has(first) && second ? `${first}/${second}` : first;
}

/** Whether the files a feature would change reach more than one area, so it needs a plan. */
export function spansAreas(paths: readonly string[]): boolean {
  return new Set(paths.map(area).filter(Boolean)).size > 1;
}

/** What to say when the agent gave no reason, which the schema asks for but cannot require. */
const NEXT_STEP_REASONS: Record<NextStep["label"], string> = {
  "implement: run":
    "It is one task's worth of change in one area, so it can be built as it stands.",
  "plan: run": "It is more than one task's worth of change, so it needs a plan first.",
};

/**
 * The label the comment suggests for a feature request, and why. Only an accepted request has
 * one: a decline, a discussion, or anything that is not a feature request gets no suggestion.
 * Decided here, not by the agent: it may only say which of the two, and an `implement` for a
 * change that reaches several areas is planned instead, since one task cannot build it.
 */
export function nextStep(investigation: Investigation, state: TriageState): NextStep | null {
  if (state !== "accept" || investigation.kind !== "feature") return null;
  const { suggestion, suggestionReason } = investigation.feature;
  const label: NextStep["label"] =
    suggestion === "implement" && !spansAreas(investigation.feature.paths)
      ? "implement: run"
      : "plan: run";
  const reason = suggestionReason.replaceAll(/\s+/g, " ").trim();
  return {
    label,
    reason: reason ? (reason.endsWith(".") ? reason : `${reason}.`) : NEXT_STEP_REASONS[label],
  };
}

const KIND_NAMES: Record<Investigation["kind"], string> = {
  bug: "bug",
  feature: "feature request",
  question: "question",
  docs: "documentation issue",
  duplicate: "duplicate",
  invalid: "report the factory cannot act on",
};

/** Identifies a run's comment, so a retried step updates it instead of posting again. */
export function commentMarker(runId: string): string {
  return `<!-- oxc-factory:triage run=${runId} -->`;
}

/** What every run's comment starts with (`commentMarker()`), whatever its run. */
const REPORT_PREFIX = commentMarker("").replace(/ -->$/, "");

/**
 * Whether `comment` is one of the factory's triage reports: a bot's comment that starts with a
 * run's marker. A comment's run weighs the newer comments against the newest of them, and says
 * there is no earlier report when the issue has none.
 */
export function isReportComment(comment: Pick<IssueComment, "bot" | "body">): boolean {
  return comment.bot && comment.body.startsWith(REPORT_PREFIX);
}

/**
 * When the factory posted its newest triage report among `comments`, or null when none of them
 * is one (or when the newest lies before the comments shown): the earlier investigation a
 * comment's run weighs the newer comments against.
 */
export function lastReportAt(comments: readonly IssueComment[]): string | null {
  const report = comments.findLast((comment) => isReportComment(comment));
  return report?.createdAt ?? null;
}

/**
 * Identifies the comment of a failed run (`failureComment()`). Fixed, not per run, so a failure
 * that comes after the run's own comment never replaces the report, and repeated failures keep
 * one comment.
 */
export function failureMarker(): string {
  return "<!-- oxc-factory:triage failed -->";
}

/**
 * The comment of a run that failed: the run id, and how to try again. It never quotes the error:
 * the error's text can hold anything the agent read, and the run log has it.
 */
export function failureComment(runId: string): string {
  return [
    failureMarker(),
    `The triage run failed. See the run log (\`${runId}\`). A maintainer can comment \`/triage\` to try again.`,
  ].join("\n");
}

const HEADLINES: Record<TriageState, string> = {
  inProgress: "in progress",
  needsInfo: "more information needed",
  confirmed: "bug confirmed",
  notReproduced: "could not reproduce",
  accept: "feature request, recommended",
  decline: "feature request, not recommended",
  discuss: "feature request, needs a decision",
  done: "triaged",
  failed: "failed",
};

export interface CommentInput {
  runId: string;
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string;
  headSha: string;
  state: TriageState;
  investigation: Investigation;
  /** What happened to a bug; null for anything else. */
  handOff: HandOff | null;
  /** `duplicateOf`, if it is another open issue the workflow loaded; otherwise null. */
  duplicateOf: number | null;
  /** Who decides it, for a feature request; otherwise null. */
  owners: OwnerOutcome | null;
  /** For a shadow run: what the hand-off would have decided, since it wrote nothing; else null. */
  shadow?: ShadowRecord | null;
}

/** Most words of the summary the comment shows before it folds the rest away. */
export const MAX_SUMMARY_WORDS = 60;

/** The summary the comment shows, and whether the whole one is folded below it. */
export interface ShownSummary {
  /** The summary as the visible part shows it. */
  text: string;
  /** Whether it was cut, so the folded section carries the whole of it. */
  cut: boolean;
}

/**
 * The summary as the comment shows it: its words up to `MAX_SUMMARY_WORDS`, cut after the last
 * whole sentence that fits. When the first sentence alone is too long, the cut falls at a word,
 * with `…`. A sentence ends only where whitespace or the end of the text follows its full stop,
 * so `file.rs:12` and `v1.2` end none, and neither do a list number or an abbreviation.
 */
export function shownSummary(summary: string): ShownSummary {
  const text = summary.trim();
  const words = [...text.matchAll(/\S+/g)].map((word) => ({
    start: word.index,
    end: word.index + word[0].length,
  }));
  if (words.length <= MAX_SUMMARY_WORDS) return { text, cut: false };
  let fit = 0;
  for (const end of sentenceEnds(text)) {
    if (words.filter((word) => word.end <= end).length > MAX_SUMMARY_WORDS) break;
    fit = end;
  }
  if (fit > 0) return { text: text.slice(0, fit).trimEnd(), cut: true };
  const last = words[MAX_SUMMARY_WORDS - 1]!;
  return { text: `${text.slice(0, last.end)}…`, cut: true };
}

/** Text that ends with a list item's number (`1.`) or an abbreviation, whose full stop ends no sentence. */
const NOT_SENTENCE_END = /(?:^|\n)[ \t]*\d{1,9}\.$|(?:^|[^A-Za-z.])(?:e\.g|i\.e|vs|cf)\.$/i;

/**
 * Where a sentence in `text` ends: after a full stop that whitespace or the text's end follows,
 * unless it belongs to a list number or an abbreviation (`NOT_SENTENCE_END`).
 */
function sentenceEnds(text: string): number[] {
  const ends: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== ".") continue;
    const after = text[i + 1];
    if (after !== undefined && !/\s/.test(after)) continue;
    // The last characters are enough for the test, and keep a long text linear.
    if (!NOT_SENTENCE_END.test(text.slice(Math.max(0, i - 40), i + 1))) ends.push(i + 1);
  }
  return ends;
}

/** A line that may open a code fence, as `prose()` in the plan report reads it. */
const FENCE_LINE = /^[ \t]*(?:```|~~~)/m;

/**
 * Agent prose with every `<` outside a fenced code block escaped (`noHtml()`), so it can neither
 * close the comment's folded section nor swallow the footer. Text inside a fence keeps its `<` as
 * written, so `Vec<u8>` in a closed ```rust block stays as it is. Where the fences are uncertain
 * (`fencedBlocks()` answers none: an unclosed, indented, nested or `~~~` one, and a cut that
 * leaves one open), the whole text becomes one `fence()` block, as `prose()` does in the plan
 * report.
 */
function escapedProse(text: string): string {
  if (!FENCE_LINE.test(text)) return noHtml(text);
  // Outside a fence `noHtml()` keeps a `<` only inside a code span on one line, so none can start
  // an HTML block there. Hiding them keeps `fencedBlocks()` from calling the fences uncertain over
  // prose such as `<T> is wrong`. One character replaces one, so the offsets still fit `text`.
  const blocks = fencedBlocks(text.replaceAll("<", "x"), true);
  if (blocks === null) return fence(text);
  let out = "";
  let at = 0;
  for (const [start, end] of blocks) {
    out += noHtml(text.slice(at, start)) + text.slice(start, end);
    at = end;
  }
  return out + noHtml(text.slice(at));
}

/** The folded section's first line, which says what a reader finds inside. */
const FOLDED_SUMMARY = "<details><summary>Evidence and reasoning</summary>";

/**
 * The comment: the headline, a summary of at most `MAX_SUMMARY_WORDS` words, the status line, one
 * sentence each on what the factory did, what the issue may duplicate and the next step, and the
 * reporter's questions in full. The full summary when it was cut, the reproduction, its evidence,
 * the root cause and the reasons behind the recommendation and the label go into one folded
 * section, so the comment reads in seconds and the evidence is one click away. Agent text is
 * escaped there (`escapedProse()`), so it can neither close the section nor swallow the footer.
 */
export function renderComment(input: CommentInput): string {
  const { investigation: inv, handOff } = input;
  const agentText = (text: string) =>
    escapedProse(
      agentMarkdown(text, input.repo, input.headSha, { comment: true, startsLine: true }),
    );
  const summary = shownSummary(inv.summary);
  const finding = isFeature(inv)
    ? `**Recommendation:** ${inv.feature.recommendation}`
    : `**Reproduction:** ${inv.reproduction.status}`;
  const next = nextStep(inv, input.state);
  const blocks: string[] = [
    `### Triage: ${HEADLINES[input.state]}`,
    agentText(summary.text),
    `**Kind:** ${KIND_NAMES[inv.kind]} · ${finding} · **Confidence:** ${inv.confidence} · **Label:** \`${STATE_LABELS[input.state].name}\``,
  ];

  // One sentence each: what the factory did with the issue, what it may duplicate, and the one
  // step a writer can take. A shadow run's report is for the log, and stays visible in full.
  if (input.shadow) blocks.push(renderShadow(input.shadow));
  else if (isFeature(inv)) blocks.push(renderOwners(input.owners));
  else if (handOff !== null) blocks.push(renderHandOff(handOff));
  if (input.duplicateOf !== null) blocks.push(`This may duplicate #${input.duplicateOf}.`);
  if (next !== null) blocks.push(nextStepText(next));

  if (inv.reproduction.status === "needs-info" && inv.questions.length > 0) {
    blocks.push(
      [
        "#### What I need",
        ...inv.questions.map((question) => agentText(question.trim())),
        "Reply on this issue and I'll try again.",
      ].join("\n\n"),
    );
  }

  // The evidence and the reasons, one click away.
  const folded: string[] = [];
  if (summary.cut) folded.push("#### Full summary", agentText(inv.summary.trim()));
  if (inv.reproduction.steps.trim()) {
    folded.push("#### Reproduction", agentText(inv.reproduction.steps.trim()));
  }
  if (inv.reproduction.evidence.trim()) {
    folded.push("#### Output", fence(inv.reproduction.evidence, "text"));
  }
  if (inv.rootCause.trim()) folded.push("#### Root cause", agentText(inv.rootCause.trim()));
  if (isFeature(inv)) {
    const rationale = inv.feature.rationale.trim();
    folded.push("#### Reasons", rationale ? agentText(rationale) : "_No reasons given._");
  }
  if (next !== null) folded.push("#### Why this label", agentText(next.reason));
  if (folded.length > 0) blocks.push([FOLDED_SUMMARY, ...folded, "</details>"].join("\n\n"));

  blocks.push(
    "---",
    `<sub>Automated triage by the oxc-factory **triage** agent at ${input.headSha.slice(0, 7)}, run \`${input.runId}\`. It is a language model and can be wrong. Maintainers can rerun it by commenting \`/triage\`.</sub>`,
  );
  return [commentMarker(input.runId), ...blocks].join("\n\n");
}

/** The visible next-step line: the label a writer adds, and that only a writer adds it. */
function nextStepText(next: NextStep): string {
  return `To have the factory build it, a writer adds \`${next.label}\` to this issue, and only a writer can add it: I suggest the label, and never add a \`plan:\` or \`implement:\` label myself.`;
}

/** Whether the comment reports a feature recommendation instead of a fix. */
function isFeature(investigation: Investigation): boolean {
  return investigation.kind === "feature";
}

/** The comment's hand-off line: what was handed over, and what starts the build. */
export function renderHandOff(handOff: HandOff): string {
  if (handOff.status === "not-handed-off") {
    return `I did not hand it to the plan agent: ${handOff.reason}.`;
  }
  if (handOff.approved) {
    return "I handed it to the factory's plan agent, which writes a one-task board for the fix on this issue: this repository's config approves that board, so the build agent builds it, the review agent reviews its pull request, and a person still merges it.";
  }
  return "I handed it to the factory's plan agent, which writes a one-task board for the fix on this issue: the board waits for a writer, so adding `plan: approved` to this issue has the build agent build it and the review agent review its pull request.";
}

/**
 * What a shadow run decided about a bug, for its log-only report: the hand-off it would have made,
 * the rule behind the fast path's answer, and the repository's agent switches, which stop the
 * hand-off before any rule does. A shadow run writes nothing and hands nothing over, so this is
 * the only place its decision goes.
 */
export interface ShadowRecord {
  /** What the hand-off would have done, with the rule that stopped the fast path if one did. */
  handOff: HandOff;
  /** Whether the repository's plan agent is on. */
  plan: boolean;
  /** Whether its build agent is on. */
  build: boolean;
}

/** What the repository's agent switches would do to the hand-off, apart from what the rules say. */
function agentsOffText(record: ShadowRecord): string {
  if (!record.plan && !record.build) {
    return "This repository turns the plan and build agents off, so nothing would be handed over and no board would be built.";
  }
  if (!record.plan) {
    return "This repository turns the plan agent off, so nothing would be handed over.";
  }
  if (!record.build) {
    return "This repository turns the build agent off, so a board would wait for it.";
  }
  return "";
}

/**
 * The hand-off a shadow run would have made, as its log-only report says it: what the rules
 * decide and the rule behind it, and, said apart, the agents its repository turns off. The run
 * wrote nothing to GitHub and handed nothing over, whatever this says.
 */
export function renderShadow(record: ShadowRecord): string {
  const { handOff } = record;
  const rule = handOff.status === "handed-off" ? (handOff.rule ?? null) : null;
  const decided =
    handOff.status === "not-handed-off"
      ? `I would not hand it to the plan agent: ${handOff.reason}.`
      : handOff.approved
        ? "I would hand it to the plan agent, and the fast path would approve the board it writes, so the build would start: its rules hold."
        : rule === null
          ? "I would hand it to the plan agent, and the board would wait for a writer's `plan: approved`."
          : `I would hand it to the plan agent, and the board would wait for a writer's \`plan: approved\`: ${fastPathStopReason(rule)}.`;
  return [
    decided,
    agentsOffText(record),
    "This shadow run wrote nothing to GitHub and handed nothing over.",
  ]
    .filter((line) => line !== "")
    .join(" ");
}

/**
 * Who decides the request, in one sentence. Owners are logins from CODEOWNERS, not agent text, and
 * are left unlinked: assigning notifies them.
 */
function renderOwners(owners: OwnerOutcome | null): string {
  switch (owners?.status) {
    case "assigned": {
      const plural = owners.owners.length > 1;
      return `I assigned it to ${owners.owners.map((owner) => inlineCode(owner, { comment: true })).join(", ")}, the code owner${plural ? "s" : ""} of what it would change, to decide whether to take it.`;
    }
    case "already-assigned":
      return "It already has an assignee, so I left its assignees alone.";
    case "assignment-off":
      return "This repository's config turns assignment off, so a maintainer decides.";
    default:
      return "No code owner who can push owns what it would change (see `CODEOWNERS`), so a maintainer decides.";
  }
}

/** The first `max` code points of `text`, so a cut never splits a surrogate pair. */
function truncate(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}
