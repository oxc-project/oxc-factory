/** Answers a maintainer who mentions the factory, and does what they ask from a fixed list. */
import { defineAgent, untrusted } from "../core/agent.ts";
import { reply } from "../core/render.ts";
import { captainSchema } from "../core/types.ts";
import skill from "../../skills/captain.md?raw";

export const captain = defineAgent({
  name: "captain",
  skill,
  tools: ["run_command", "github_get"],
  minutes: 20,
  output: captainSchema,
  model: (settings) => settings.reviewModel,
  prompt: async ({ params }) => {
    const { number, by, text } = params.request!;
    const { item } = params;
    return [
      `Maintainer ${by} wrote this on #${number} of ${params.repo}:\n\n${text}`,
      item
        ? `The factory's record of it: ${JSON.stringify({ state: item.state, note: item.note, triage: item.data.triage, plan: item.data.plan, pr: item.data.pr })}`
        : "The factory has no record of it.",
      item
        ? untrusted(`#${item.number} by ${item.author}`, `${item.title}\n\n${item.data.body ?? ""}`)
        : "",
    ].join("\n\n");
  },
  check: async (_, report) => {
    const bad = report.actions.find(
      ({ action, title, text }) =>
        (action === "open-issue" && !title.trim()) || (action === "fix" && !text.trim()),
    );
    return bad
      ? `The action ${bad.action} needs ${bad.action === "fix" ? "text" : "a title"}.`
      : null;
  },
  act: async (ctx, report) => {
    const { number, by } = ctx.params.request!;
    if (!ctx.kept("replied")) {
      await (await ctx.hub()).comment(number, reply(report.reply));
      ctx.keep("replied", true);
    }
    return {
      agent: "captain",
      actions: report.actions.map((action) => ({ ...action, number: action.number ?? number, by })),
    };
  },
});
