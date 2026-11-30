import { z } from "zod";

/** Structured result the agent returns at the end of its turn. */
export const reportSchema = z.object({
  upgraded: z
    .array(
      z.object({
        name: z.string().describe("Package name"),
        from: z.string().describe("Previous version or range"),
        to: z.string().describe("New version or range"),
        notes: z.string().describe("Breaking changes handled, or empty"),
      }),
    )
    .describe("Dependencies that were upgraded"),
  skipped: z
    .array(
      z.object({
        name: z.string(),
        latest: z.string().describe("Latest available version"),
        reason: z.string().describe("Why the upgrade was not applied"),
      }),
    )
    .describe("Outdated dependencies that were deliberately left alone"),
  codeChanges: z
    .string()
    .describe("Summary of source code changes made to fix breaking changes, or empty"),
});

export type Report = z.infer<typeof reportSchema>;

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ").trim() || "—";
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
    lines.push("| Package | From | To | Notes |", "| --- | --- | --- | --- |");
    for (const dep of report.upgraded) {
      lines.push(
        `| \`${cell(dep.name)}\` | ${cell(dep.from)} | ${cell(dep.to)} | ${cell(dep.notes)} |`,
      );
    }
  }

  if (report.skipped.length > 0) {
    lines.push("", "### Skipped", "", "| Package | Latest | Reason |", "| --- | --- | --- |");
    for (const dep of report.skipped) {
      lines.push(`| \`${cell(dep.name)}\` | ${cell(dep.latest)} | ${cell(dep.reason)} |`);
    }
  }

  if (report.codeChanges.trim()) {
    lines.push("", "### Code changes", "", report.codeChanges.trim());
  }

  lines.push(
    "",
    `<sub>Run \`${runId}\`. \`vp run ready\` passed in the factory sandbox before this PR was opened.</sub>`,
  );
  return lines.join("\n");
}
