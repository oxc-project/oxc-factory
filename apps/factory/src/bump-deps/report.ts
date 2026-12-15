import { z } from "zod";
import { inlineCode, neutralize } from "../markdown.ts";

/** Structured result the agent returns at the end of its turn. */
export const reportSchema = z.object({
  upgraded: z
    .array(
      z.object({
        kind: z
          .string()
          .describe("What was upgraded: npm, package-manager, node, github-action, or similar"),
        name: z.string().describe("Package, tool, or action name"),
        from: z.string().describe("Previous version or range"),
        to: z.string().describe("New version or range"),
        // Empty unless the upgrade is major: the prompt asks for the link to the notes the agent
        // read, and a report that cites none reads as empty rather than failing.
        releaseNotes: z
          .string()
          .default("")
          .describe(
            "Link to the release notes or changelog read for the new version: required for a major upgrade (npm package, pnpm, Node.js, action), empty otherwise",
          ),
        notes: z.string().describe("Breaking changes handled, or empty"),
      }),
    )
    .describe("Everything that was upgraded"),
  skipped: z
    .array(
      z.object({
        kind: z.string().describe("Same kinds as in upgraded"),
        name: z.string(),
        latest: z.string().describe("Latest available version"),
        reason: z.string().describe("Why the upgrade was not applied"),
      }),
    )
    .describe("Available upgrades that were deliberately left alone"),
  codeChanges: z
    .string()
    .describe("Summary of source code changes made to fix breaking changes, or empty"),
});

export type Report = z.infer<typeof reportSchema>;

/** Agent text as a table cell: one line, with its pipes escaped. */
function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/\s+/g, " ").trim() || "—";
}

/** Agent prose as a table cell, neutralized once it is one line, as GitHub will parse it. */
function proseCell(text: string): string {
  return neutralize(cell(text));
}

export function prTitle(report: Report): string {
  const count = report.upgraded.length;
  return `chore(deps): upgrade ${count} ${count === 1 ? "dependency" : "dependencies"}`;
}

export function renderPrBody(report: Report, runId: string): string {
  const lines: string[] = [];
  lines.push("Automated dependency upgrade by the oxc-factory **bump-deps** agent.", "");

  lines.push("### Upgraded", "");
  if (report.upgraded.length === 0) {
    lines.push("_None._");
  } else {
    lines.push(
      "| Kind | Name | From | To | Release notes | Notes |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const dep of report.upgraded) {
      lines.push(
        `| ${proseCell(dep.kind)} | ${inlineCode(cell(dep.name))} | ${proseCell(dep.from)} | ${proseCell(dep.to)} | ${proseCell(dep.releaseNotes)} | ${proseCell(dep.notes)} |`,
      );
    }
  }

  if (report.skipped.length > 0) {
    lines.push(
      "",
      "### Skipped",
      "",
      "| Kind | Name | Latest | Reason |",
      "| --- | --- | --- | --- |",
    );
    for (const dep of report.skipped) {
      lines.push(
        `| ${proseCell(dep.kind)} | ${inlineCode(cell(dep.name))} | ${proseCell(dep.latest)} | ${proseCell(dep.reason)} |`,
      );
    }
  }

  if (report.codeChanges.trim()) {
    lines.push("", "### Code changes", "", neutralize(report.codeChanges.trim()));
  }

  lines.push(
    "",
    `<sub>Run \`${runId}\`. \`vp run ready\` passed in the factory sandbox before this PR was opened.</sub>`,
  );
  return lines.join("\n");
}
