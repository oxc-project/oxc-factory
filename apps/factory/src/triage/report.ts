import { z } from "zod";
import {
  agentMarkdown,
  fence,
  inlineCode,
  neutralizeTitle,
  neutralizeAfterKeyword,
} from "../markdown.ts";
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
  }),
});

export type Investigation = z.infer<typeof investigationSchema>;

/** What the agent returns after trying to fix the issue. */
export const fixSchema = z.object({
  fixed: z.boolean().describe("Whether the workspace now holds a fix that passes verification"),
  reason: z.string().describe("If not fixed: why. Otherwise empty"),
  title: z
    .string()
    .describe("Conventional-commit pull request title, e.g. `fix(website): ...`, or empty"),
  summary: z.string().describe("Markdown: what the fix changes and why"),
  tests: z.array(z.string()).describe("Paths of the regression tests you added or changed"),
});

export type FixReport = z.infer<typeof fixSchema>;

/** What happened to the fix, as the comment reports it. */
export type FixOutcome =
  /** `policyInvalid`: the repository's policy file is invalid, so the factory tried no fix. */
  | { status: "not-attempted"; reason: string; policyInvalid?: true }
  | { status: "not-fixed"; reason: string }
  | { status: "discarded"; reason: string }
  | { status: "human-pr"; url: string }
  | { status: "pr-opened"; number: number; url: string };

/** Whether `fix` was not attempted because the repository's policy file is invalid. */
export function isPolicyInvalid(fix: FixOutcome): boolean {
  return fix.status === "not-attempted" && fix.policyInvalid === true;
}

/** Who decides a feature request, as the comment reports it. */
export type OwnerOutcome =
  | { status: "assigned"; owners: string[] }
  /** Someone assigned the issue already; the factory leaves assignees alone then. */
  | { status: "already-assigned" }
  | { status: "no-owner" };

/** Whether the investigation is solid enough to try a fix. */
export function shouldFix(investigation: Investigation): boolean {
  return (
    investigation.kind === "bug" &&
    investigation.reproduction.status === "reproduced" &&
    investigation.confidence !== "low"
  );
}

/** Why `shouldFix` said no, for the comment. */
export function noFixReason(investigation: Investigation): string {
  if (investigation.kind !== "bug") return `this looks like a ${KIND_NAMES[investigation.kind]}`;
  if (investigation.reproduction.status !== "reproduced") return "the bug was not reproduced";
  return "the root cause is not certain enough";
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
  fixProposed: "bug confirmed, fix proposed",
  notReproduced: "could not reproduce",
  accept: "feature request, recommended",
  decline: "feature request, not recommended",
  discuss: "feature request, needs a decision",
  featureProposed: "feature approved, implementation proposed",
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
  fix: FixOutcome;
  /** `duplicateOf`, if it is another open issue the workflow loaded; otherwise null. */
  duplicateOf: number | null;
  /** Who decides it, for a feature request; otherwise null. */
  owners: OwnerOutcome | null;
}

export function renderComment(input: CommentInput): string {
  const { investigation: inv, fix } = input;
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
  } else {
    lines.push("", "#### Fix", "", renderFix(fix, agentText));
  }

  if (inv.reproduction.status === "needs-info" && inv.questions.length > 0) {
    lines.push("", "#### What I need", "");
    for (const question of inv.questions) lines.push(`- ${agentText(question.trim())}`);
    lines.push("", "Reply on this issue and I'll try again.");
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

function renderFix(fix: FixOutcome, agentText: (text: string) => string): string {
  switch (fix.status) {
    case "pr-opened":
      return `I opened #${fix.number} with a fix and a regression test. The factory's review agent reviews it, and merges it if it approves and the fix touches no file that runs in CI or at deploy time; otherwise a maintainer does.`;
    case "human-pr":
      return `A fix branch already has commits from someone else (${fix.url}), so I left it alone.`;
    case "discarded":
      return `I wrote a fix but discarded it: ${agentText(fix.reason)}`;
    case "not-fixed":
      return `I tried to fix it but could not: ${agentText(fix.reason)}`;
    case "not-attempted":
      return `I did not try a fix: ${fix.reason}.`;
  }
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

/** The pull request title: the agent's conventional-commit title, or one from the issue. */
export function prTitle(fix: FixReport, issueTitle: string, issue: number): string {
  // Cut before defusing: a keyword kept because text followed it must not end up at the cut.
  const title = neutralizeTitle(truncate(fix.title.replaceAll(/\s+/g, " ").trim(), 200));
  if (title) return title;
  // An issue titled `fix: crash` would otherwise give `fix: fix: crash`.
  const subject = issueTitle
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^(?:fix(?:\([^()]*\))?!?:\s*)+/i, "");
  if (!subject) return `fix: issue #${issue}`;
  // The literal `fix: ` stays the type; a leading reference in the subject is defused instead.
  return `fix: ${neutralizeAfterKeyword(truncate(subject, 150))} (#${issue})`;
}

/** The first `max` code points of `text`, so a cut never splits a surrogate pair. */
function truncate(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}

export interface PrBodyInput {
  runId: string;
  issue: number;
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string;
  /** The commit the investigation and the fix are based on, for absolute links. */
  headSha: string;
  investigation: Investigation;
  fix: FixReport;
  /** Changed paths. */
  paths: string[];
  /** Changed paths that run in CI or at deploy time; see `isSensitivePath`. */
  sensitive: string[];
}

export function renderPrBody(input: PrBodyInput): string {
  // `neutralize()` defuses closing keywords in the agent's text, so this line is the only one
  // that closes an issue on merge.
  const agentText = (text: string) => agentMarkdown(text, input.repo, input.headSha);
  const lines: string[] = [
    `Fixes #${input.issue}.`,
    "",
    "Automated fix by the oxc-factory **triage** agent, written from the issue's report. The factory's **review** agent reviews it and merges it if it approves, its checks pass (the ones the base branch requires, or every check if it requires none), and it changes no file that runs in CI or at deploy time, nor one the repository's policy leaves to a person to merge. Review it as you would a contribution from a stranger.",
    "",
    "### Changes",
    "",
    agentText(input.fix.summary.trim()) || "_No summary._",
  ];
  if (input.investigation.rootCause.trim()) {
    lines.push("", "### Root cause", "", agentText(input.investigation.rootCause.trim()));
  }
  lines.push("", "### Tests", "");
  if (input.fix.tests.length === 0) lines.push("_None reported._");
  for (const test of input.fix.tests) lines.push(`- ${inlineCode(test)}`);
  lines.push("", "### Files", "");
  for (const path of input.paths) lines.push(`- ${inlineCode(path)}`);
  if (input.sensitive.length > 0) {
    lines.push(
      "",
      `> [!WARNING]`,
      `> This fix changes files that run in CI or at deploy time: ${input.sensitive.map((path) => inlineCode(path)).join(", ")}. Check them closely.`,
    );
  }
  lines.push(
    "",
    `<sub>Run \`${input.runId}\`. \`vp run ready\` passed in the factory sandbox before this PR was opened.</sub>`,
  );
  return lines.join("\n");
}

/** What the agent returns after implementing an approved feature request. */
export const featureSchema = z.object({
  implemented: z
    .boolean()
    .describe("Whether the workspace now holds the feature and passes verification"),
  reason: z.string().describe("If not implemented: why, or your questions. Otherwise empty"),
  title: z
    .string()
    .describe("Conventional-commit pull request title, e.g. `feat(factory): ...`, or empty"),
  summary: z.string().describe("Markdown: what the change adds and how it works"),
  tests: z.array(z.string()).describe("Paths of the tests you added or changed"),
  maintainerNotes: z
    .string()
    .describe(
      "Markdown: what a maintainer must add by hand, such as files under .github/, .agents/ or .vite-hooks/ and their contents, or setup the feature needs. Empty if none",
    ),
});

export type FeatureReport = z.infer<typeof featureSchema>;

/** The pull request title for a feature: the agent's, or one from the issue. */
export function featurePrTitle(report: FeatureReport, issueTitle: string, issue: number): string {
  // Cut before defusing, as `prTitle()` does.
  const title = neutralizeTitle(truncate(report.title.replaceAll(/\s+/g, " ").trim(), 200));
  if (title) return title;
  const subject = issueTitle
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^(?:feat(?:\([^()]*\))?!?:\s*)+/i, "");
  if (!subject) return `feat: issue #${issue}`;
  return neutralizeTitle(`feat: ${truncate(subject, 150)} (#${issue})`);
}

export interface FeaturePrBodyInput {
  runId: string;
  issue: number;
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string;
  headSha: string;
  /** Who approved it: a login the factory checked. */
  approver: string;
  report: FeatureReport;
  paths: string[];
  sensitive: string[];
}

export function renderFeaturePrBody(input: FeaturePrBodyInput): string {
  // `neutralize()` defuses closing keywords in the agent's text, so this line is the only one
  // that closes an issue on merge.
  const agentText = (text: string) => agentMarkdown(text, input.repo, input.headSha);
  const lines: string[] = [
    `Closes #${input.issue}.`,
    "",
    `Automated implementation by the oxc-factory **triage** agent of a feature request ${inlineCode(input.approver)} approved by labeling it \`triage: implement\`. The factory's **review** agent reviews it, but never merges it: its code owner does. Review it as you would a contribution from a stranger.`,
    "",
    "### Changes",
    "",
    agentText(input.report.summary.trim()) || "_No summary._",
    "",
    "### Tests",
    "",
  ];
  if (input.report.tests.length === 0) lines.push("_None reported._");
  for (const test of input.report.tests) lines.push(`- ${inlineCode(test)}`);
  if (input.report.maintainerNotes.trim()) {
    lines.push("", "### For the maintainer", "", agentText(input.report.maintainerNotes.trim()));
  }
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
  );
  return lines.join("\n");
}

export interface ImplementCommentInput {
  runId: string;
  repo: string;
  headSha: string;
  approver: string;
  report: FeatureReport | null;
  outcome: FixOutcome;
}

/** The issue comment an implement run posts. */
export function renderImplementComment(input: ImplementCommentInput): string {
  const agentText = (text: string) =>
    agentMarkdown(text, input.repo, input.headSha, { comment: true });
  const approver = inlineCode(input.approver, { comment: true });
  const opened = input.outcome.status === "pr-opened";
  const lines: string[] = [
    commentMarker(input.runId),
    `### Triage: ${opened ? "feature implemented" : "feature not implemented"}`,
    "",
  ];
  switch (input.outcome.status) {
    case "pr-opened":
      lines.push(
        `As ${approver} approved, I implemented it in #${input.outcome.number} and asked them to review it. The factory's review agent reviews it too, but only a maintainer merges it.`,
      );
      break;
    case "human-pr":
      lines.push(
        `The feature branch already has someone else's work (${input.outcome.url}), so I left it alone.`,
      );
      break;
    case "discarded":
      lines.push(`I implemented it but discarded the change: ${agentText(input.outcome.reason)}`);
      break;
    case "not-fixed":
    case "not-attempted":
      lines.push(`I could not implement it: ${agentText(input.outcome.reason)}`);
      break;
  }
  const notes = input.report?.maintainerNotes.trim();
  if (opened && notes) lines.push("", "#### For the maintainer", "", agentText(notes));
  if (!opened) {
    lines.push(
      "",
      "To try again, add guidance in a comment and label the issue `triage: implement` again.",
    );
  }
  lines.push(
    "",
    "---",
    `<sub>Automated by the oxc-factory **triage** agent at ${input.headSha.slice(0, 7)}, run \`${input.runId}\`. It is a language model and can be wrong.</sub>`,
  );
  return lines.join("\n");
}
