import { z } from "zod";
import { agentMarkdown, inlineCode, neutralizeTitle } from "../markdown.ts";
import { truncateHead as truncate } from "../tools.ts";
import type { FixOutcome } from "../triage/report.ts";

export function commentMarker(runId: string): string {
  return `<!-- oxc-factory:implement run=${runId} -->`;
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
    `Automated implementation by the oxc-factory **implement** agent of a feature request ${inlineCode(input.approver)} approved by labeling it \`implement: run\`. The factory's **review** agent reviews it, but never merges it: its code owner does. Review it as you would a contribution from a stranger.`,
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
    `### Implementation: ${opened ? "feature implemented" : "feature not implemented"}`,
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
      "To try again, add guidance in a comment and label the issue `implement: run` again.",
    );
  }
  lines.push(
    "",
    "---",
    `<sub>Automated by the oxc-factory **implement** agent at ${input.headSha.slice(0, 7)}, run \`${input.runId}\`. It is a language model and can be wrong.</sub>`,
  );
  return lines.join("\n");
}
