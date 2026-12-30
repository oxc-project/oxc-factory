/** Looks for work nobody reported, and opens a few issues about it. */
import { defineAgent } from "../core/agent.ts";
import { comment, title } from "../core/markdown.ts";
import { ownIssue } from "../core/render.ts";
import { scoutSchema } from "../core/types.ts";
import skill from "../../skills/scout.md?raw";

export const scout = defineAgent({
  name: "scout",
  skill,
  tools: ["run_command", "github_get"],
  minutes: 45,
  output: scoutSchema,
  model: (settings) => settings.reviewModel,
  prompt: async ({ params }) => {
    const what =
      params.mode === "weekly"
        ? "This is the weekly look back. Read the reviews and reverts of the last month's pull requests. Where the same finding came back at least three times, propose one rule for AGENTS.md or one lint rule that would have prevented it. Report nothing else."
        : "This is the daily look for work: failing or flaky CI on the default branch, outdated dependencies, and drift between the code and the project's own rules.";
    return `${what}\n\nReport at most ${params.room} problems. None is a good answer.\n\nThe maintainers' goals:\n${params.goals || "None are written down."}`;
  },
  check: async ({ params }, report) =>
    report.issues.length > params.room ? `Report at most ${params.room}, the most useful.` : null,
  act: async (ctx, report) => {
    const hub = await ctx.hub();
    const opened = ctx.kept<number>("opened") ?? 0;
    for (const [i, issue] of report.issues.entries()) {
      if (i < opened) continue;
      const number = await hub.openIssue(
        title(issue.title),
        ownIssue(issue.body),
        `${ctx.params.id}-${i}`,
      );
      ctx.keep("opened", i + 1);
      ctx.note(`${number ? `Opened #${number}` : "Would open"}: ${comment(issue.title)}`);
    }
    return { agent: "scout" };
  },
});
