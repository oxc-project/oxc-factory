import { z } from "zod";
import { agentMarkdown, fence, inlineCode } from "../markdown.ts";
import type { IssueComment } from "./context.ts";
import type { BugHandOff } from "../plan/webhook.ts";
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
        "Files the feature would add or change, relative to the repository root, most central first. The factory assigns the issue to their code owners. Empty if not a feature request",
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
 * writer's `plan: approved`.
 */
export type HandOff =
  | { status: "handed-off"; approved?: boolean }
  | { status: "not-handed-off"; reason: string };

/** Who decides a feature request, as the comment reports it. */
export type OwnerOutcome =
  | { status: "assigned"; owners: string[] }
  /** Someone assigned the issue already; the factory leaves assignees alone then. */
  | { status: "already-assigned" }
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
 * When the factory posted its newest triage report among `comments` (a bot's comment that starts
 * with a run's marker), or null when none of them is one: the earlier investigation a comment's
 * run weighs the newer comments against.
 */
export function lastReportAt(comments: readonly IssueComment[]): string | null {
  const report = comments.findLast(
    (comment) => comment.bot && comment.body.startsWith(REPORT_PREFIX),
  );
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
}

export function renderComment(input: CommentInput): string {
  const { investigation: inv, handOff } = input;
  const agentText = (text: string) =>
    agentMarkdown(text, input.repo, input.headSha, { comment: true });
  // For text the comment puts at the start of a line, after a blank line.
  const agentBlock = (text: string) =>
    agentMarkdown(text, input.repo, input.headSha, { comment: true, startsLine: true });
  const lines: string[] = [commentMarker(input.runId)];
  lines.push(`### Triage: ${HEADLINES[input.state]}`, "", agentBlock(inv.summary.trim()), "");
  const finding = isFeature(inv)
    ? `**Recommendation:** ${inv.feature.recommendation}`
    : `**Reproduction:** ${inv.reproduction.status}`;
  lines.push(
    `**Kind:** ${KIND_NAMES[inv.kind]} · ${finding} · **Confidence:** ${inv.confidence} · **Label:** \`${STATE_LABELS[input.state].name}\``,
  );

  if (inv.reproduction.steps.trim()) {
    lines.push("", "#### Reproduction", "", agentBlock(inv.reproduction.steps.trim()));
  }
  if (inv.reproduction.evidence.trim()) {
    lines.push(
      "",
      "<details><summary>Output</summary>",
      "",
      fence(inv.reproduction.evidence, "text"),
      "",
      "</details>",
    );
  }
  if (inv.rootCause.trim()) {
    lines.push("", "#### Root cause", "", agentBlock(inv.rootCause.trim()));
  }
  if (input.duplicateOf !== null) {
    lines.push("", "#### Possible duplicate", "", `This may duplicate #${input.duplicateOf}.`);
  }

  if (isFeature(inv)) {
    lines.push("", "#### Recommendation", "");
    lines.push(agentBlock(inv.feature.rationale.trim()) || "_No reasons given._");
    lines.push("", "#### Owner", "", renderOwners(input.owners));
  } else if (handOff !== null) {
    lines.push("", "#### Hand-off", "", renderHandOff(handOff));
  }

  if (inv.reproduction.status === "needs-info" && inv.questions.length > 0) {
    lines.push("", "#### What I need", "");
    for (const question of inv.questions) lines.push(`- ${agentText(question.trim())}`);
    lines.push("", "Reply on this issue and I'll try again.");
  }

  // The suggestion comes last, after the reasons: it names a label only a writer can add.
  const next = nextStep(inv, input.state);
  if (next !== null) {
    lines.push(
      "",
      "#### Next step",
      "",
      `${agentText(next.reason)} To have the factory build it, a writer adds \`${next.label}\` to this issue. Only a writer can add it: I suggest the label, and never add a \`plan:\` or \`implement:\` label myself.`,
    );
  }

  lines.push(
    "",
    "---",
    `<sub>Automated triage by the oxc-factory **triage** agent at ${input.headSha.slice(0, 7)}, run \`${input.runId}\`. It is a language model and can be wrong. Maintainers can rerun it by commenting \`/triage\`.</sub>`,
  );
  return lines.join("\n");
}

/** Whether the comment reports a feature recommendation instead of a fix. */
function isFeature(investigation: Investigation): boolean {
  return investigation.kind === "feature";
}

/** The comment's hand-off section: what was handed over, and what starts the build. */
export function renderHandOff(handOff: HandOff): string {
  if (handOff.status === "not-handed-off") {
    return `I did not hand it to the plan agent: ${handOff.reason}.`;
  }
  if (handOff.approved) {
    return "I handed it to the factory's plan agent, which writes a one-task board for the fix on this issue. This repository's config builds such a bug without waiting for a writer's approval, so the hand-off approves the board it writes: the build agent builds it, the review agent reviews its pull request, and a person still merges it.";
  }
  return "I handed it to the factory's plan agent, which writes a one-task board for the fix on this issue. The board waits for a writer: adding `plan: approved` to this issue has the build agent build it, and the review agent reviews its pull request.";
}

/** Owners are logins from CODEOWNERS, not agent text, and are left unlinked: assigning notifies them. */
function renderOwners(owners: OwnerOutcome | null): string {
  switch (owners?.status) {
    case "assigned": {
      const plural = owners.owners.length > 1;
      return `I assigned it to ${owners.owners.map((owner) => inlineCode(owner, { comment: true })).join(", ")}, the code owner${plural ? "s" : ""} of what it would change, to decide whether to take it. This recommendation is not a decision.`;
    }
    case "already-assigned":
      return "It already has an assignee, so I left its assignees alone. This recommendation is not a decision.";
    default:
      return "No code owner who can push owns what it would change (see `CODEOWNERS`), so a maintainer decides.";
  }
}

/** The first `max` code points of `text`, so a cut never splits a surrogate pair. */
function truncate(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}
