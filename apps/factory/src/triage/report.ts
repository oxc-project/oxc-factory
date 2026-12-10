import { z } from "zod";
import { agentMarkdown, fence, inlineCode } from "../markdown.ts";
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
  bug: z.object({
    size: z
      .enum(["small", "large", "none"])
      .describe(
        "For a confirmed bug, as the skill defines it. small: its fix is one task's worth of change in one area. large: it is more. none: the issue is not a bug, or it was not reproduced",
      ),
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
 * which writes a one-task board for it (`BugTrigger`), or not, and why.
 */
export type HandOff =
  | {
      status: "handed-off";
      /** Whether the hand-off approves the board, so its build starts without a writer (q2). */
      approved: boolean;
      /** Whether the bug is small (`isSmallBug()`). */
      small: boolean;
      /** Whether the issue's author can push, checked live. */
      authorCanPush: boolean;
      /**
       * Whether every comment the investigation read is the factory's own or a writer's, checked
       * live (`MAX_COMMENTER_CHECKS`): someone who cannot push may not steer an approved brief.
       */
      commentsFromWriters: boolean;
    }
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
 * Whether a confirmed bug is small: the agent says so, and the files its fix would change are
 * named and lie in one area (`spansAreas()`). Decided here, not by the agent alone: a fix that
 * reaches several areas is never small, whatever the agent says.
 */
export function isSmallBug(investigation: Investigation): boolean {
  const files = handOffFiles(investigation);
  return investigation.bug.size === "small" && files.length > 0 && !spansAreas(files);
}

/**
 * The files the investigation names, as the hand-off carries them: trimmed, without blanks,
 * duplicates or paths over `MAX_HAND_OFF_PATH`, at most `MAX_HAND_OFF_FILES`. `isSmallBug()` reads
 * the same list, so a bug is never small by a file the board does not name.
 */
export function handOffFiles(investigation: Investigation): string[] {
  const files = investigation.bug.files
    .map((file) => file.trim())
    .filter((file) => file !== "" && Array.from(file).length <= MAX_HAND_OFF_PATH);
  return [...new Set(files)].slice(0, MAX_HAND_OFF_FILES);
}

/**
 * Whether the hand-off approves the bug's board, so its build starts without a writer (q2 of
 * #137): only a small bug (`isSmallBug()`) whose author can push, and whose every comment the
 * investigation read is the factory's own or a writer's, both checked live by the caller: the
 * brief is the investigation, and no one who cannot push may steer a build no writer approved.
 * Every other bug's board waits for a writer's `plan: approved`.
 */
export function handOffApproves(
  investigation: Investigation,
  authorCanPush: boolean,
  commentsFromWriters: boolean,
): boolean {
  return authorCanPush && commentsFromWriters && isSmallBug(investigation);
}

/** Most commenters whose push access the hand-off checks; more leaves the board to a writer. */
export const MAX_COMMENTER_CHECKS = 10;

/** Most characters of each piece of text a hand-off carries; the plan run caps the brief again. */
export const MAX_HAND_OFF_CHARS = 4000;
/** Most files a hand-off names, and most characters of each. */
export const MAX_HAND_OFF_FILES = 20;
const MAX_HAND_OFF_PATH = 300;

/**
 * What the hand-off carries to the plan agent (`BugHandOff`): the investigation's summary,
 * reproduction, root cause and files, each capped, and whether it approves the board. The text is
 * the agent's, so the plan run treats it as data and writes it through `src/markdown.ts`.
 */
export function bugHandOff(investigation: Investigation, approved: boolean): BugHandOff {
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
  const handed =
    "I handed it to the factory's plan agent, which writes a one-task board for the fix on this issue: the build agent builds it, and the review agent reviews its pull request.";
  if (handOff.approved) {
    return `${handed} It is a small bug and its author can push, so the hand-off approves the board and the build starts on its own. A writer's \`plan: stop\` stops it.`;
  }
  const why = !handOff.small
    ? "It is not a small bug"
    : !handOff.authorCanPush
      ? "Its author cannot push to the repository"
      : "Someone who cannot push commented on it, and the investigation read their comments";
  return `${handed} ${why}, so the board waits for a writer: adding \`plan: approved\` to this issue starts the build.`;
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
