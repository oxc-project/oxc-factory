import { z } from "zod";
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
    .describe("How sure you are of the reproduction and the root cause"),
  duplicateOf: z.number().int().describe("The number of the open issue this duplicates, or 0"),
  questions: z
    .array(z.string())
    .describe("For needs-info: what the reporter should tell us. Otherwise empty"),
  labels: z
    .array(z.string())
    .describe("Labels from the repository's list that fit this issue, per the skill"),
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
  | { status: "not-attempted"; reason: string }
  | { status: "not-fixed"; reason: string }
  | { status: "discarded"; reason: string }
  | { status: "human-pr"; url: string }
  | { status: "pr-opened"; number: number; url: string };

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

/**
 * Makes agent-written text safe to post: `@name` does not notify anyone, and `<!--` cannot
 * open an HTML comment (which could forge the factory's markers or hide text).
 */
export function neutralize(text: string): string {
  return text.replaceAll(/@(?=[A-Za-z0-9])/g, "@​").replaceAll("<!--", "<​!--");
}

/** A code block around `text` that `text` cannot close, whatever backticks it contains. */
export function fence(text: string, lang = ""): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${lang}\n${text.trimEnd()}\n${ticks}`;
}

const HEADLINES: Record<TriageState, string> = {
  inProgress: "in progress",
  needsInfo: "more information needed",
  confirmed: "bug confirmed",
  fixProposed: "bug confirmed, fix proposed",
  notReproduced: "could not reproduce",
  done: "triaged",
  failed: "failed",
};

export interface CommentInput {
  runId: string;
  headSha: string;
  state: TriageState;
  investigation: Investigation;
  fix: FixOutcome;
  /** `duplicateOf`, if it is another open issue the workflow loaded; otherwise null. */
  duplicateOf: number | null;
}

export function renderComment(input: CommentInput): string {
  const { investigation: inv, fix } = input;
  const lines: string[] = [commentMarker(input.runId)];
  lines.push(`### Triage: ${HEADLINES[input.state]}`, "", neutralize(inv.summary.trim()), "");
  lines.push(
    `**Kind:** ${KIND_NAMES[inv.kind]} · **Reproduction:** ${inv.reproduction.status} · **Confidence:** ${inv.confidence} · **Label:** \`${STATE_LABELS[input.state].name}\``,
  );

  if (inv.reproduction.steps.trim()) {
    lines.push("", "#### Reproduction", "", neutralize(inv.reproduction.steps.trim()));
  }
  if (inv.reproduction.evidence.trim()) {
    lines.push(
      "",
      "<details><summary>Output</summary>",
      "",
      fence(neutralize(inv.reproduction.evidence), "text"),
      "",
      "</details>",
    );
  }
  if (inv.rootCause.trim()) {
    lines.push("", "#### Root cause", "", neutralize(inv.rootCause.trim()));
  }
  if (input.duplicateOf !== null) {
    lines.push("", "#### Possible duplicate", "", `This may duplicate #${input.duplicateOf}.`);
  }

  lines.push("", "#### Fix", "");
  switch (fix.status) {
    case "pr-opened":
      lines.push(
        `I opened #${fix.number} with a fix and a regression test. It does not merge on its own; a maintainer needs to review it.`,
      );
      break;
    case "human-pr":
      lines.push(
        `A fix branch already has commits from someone else (${fix.url}), so I left it alone.`,
      );
      break;
    case "discarded":
      lines.push(`I wrote a fix but discarded it: ${neutralize(fix.reason)}`);
      break;
    case "not-fixed":
      lines.push(`I tried to fix it but could not: ${neutralize(fix.reason)}`);
      break;
    case "not-attempted":
      lines.push(`I did not try a fix: ${fix.reason}.`);
      break;
  }

  if (inv.reproduction.status === "needs-info" && inv.questions.length > 0) {
    lines.push("", "#### What I need", "");
    for (const question of inv.questions) lines.push(`- ${neutralize(question.trim())}`);
    lines.push("", "Reply on this issue and I'll try again.");
  }

  lines.push(
    "",
    "---",
    `<sub>Automated triage by the oxc-factory **triage** agent at ${input.headSha.slice(0, 7)}, run \`${input.runId}\`. It is a language model and can be wrong. Maintainers can rerun it by commenting \`/triage\`.</sub>`,
  );
  return lines.join("\n");
}

/** The pull request title: the agent's conventional-commit title, or one from the issue. */
export function prTitle(fix: FixReport, issueTitle: string, issue: number): string {
  const title = neutralize(fix.title.replaceAll(/\s+/g, " ").trim());
  if (title) return title.slice(0, 200);
  return `fix: ${neutralize(issueTitle.replaceAll(/\s+/g, " ").trim()).slice(0, 150)} (#${issue})`;
}

export interface PrBodyInput {
  runId: string;
  issue: number;
  investigation: Investigation;
  fix: FixReport;
  /** Changed paths. */
  paths: string[];
  /** Changed paths that run in CI or at deploy time; see `isSensitivePath`. */
  sensitive: string[];
}

export function renderPrBody(input: PrBodyInput): string {
  const lines: string[] = [
    `Fixes #${input.issue}.`,
    "",
    "Automated fix by the oxc-factory **triage** agent, written from the issue's report. Review it as you would a contribution from a stranger: it is not merged automatically.",
    "",
    "### Changes",
    "",
    neutralize(input.fix.summary.trim()) || "_No summary._",
  ];
  if (input.investigation.rootCause.trim()) {
    lines.push("", "### Root cause", "", neutralize(input.investigation.rootCause.trim()));
  }
  lines.push("", "### Tests", "");
  if (input.fix.tests.length === 0) lines.push("_None reported._");
  for (const test of input.fix.tests) lines.push(`- \`${neutralize(test).replaceAll("`", "")}\``);
  lines.push("", "### Files", "");
  for (const path of input.paths) lines.push(`- \`${path.replaceAll("`", "")}\``);
  if (input.sensitive.length > 0) {
    lines.push(
      "",
      `> [!WARNING]`,
      `> This fix changes files that run in CI or at deploy time: ${input.sensitive.map((path) => `\`${path.replaceAll("`", "")}\``).join(", ")}. Check them closely.`,
    );
  }
  lines.push(
    "",
    `<sub>Run \`${input.runId}\`. \`vp run ready\` passed in the factory sandbox before this PR was opened.</sub>`,
  );
  return lines.join("\n");
}
