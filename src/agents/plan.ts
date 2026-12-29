/** Splits work that is too large for one pull request into tasks that can merge one by one. */
import { defineAgent, untrusted } from "../core/agent.ts";
import { planSchema } from "../core/types.ts";
import skill from "../../skills/plan.md?raw";
import { discussion } from "./shared.ts";

export const plan = defineAgent({
  name: "plan",
  skill,
  tools: ["run_command", "github_get"],
  minutes: 30,
  output: planSchema,
  model: (settings) => settings.reviewModel,
  prompt: async ({ params }) => {
    const { number, title, author, data } = params.item!;
    return [
      `Plan the work for issue #${number}.`,
      `The triage report:\n${JSON.stringify(data.triage, null, 1)}`,
      untrusted(`issue by ${author}`, `${title}\n\n${data.body ?? ""}`),
      discussion(params.item!),
      `The maintainers' goals (.agents/goals.md):\n${params.goals || "None are written down."}`,
      data.approvedBy ? "A maintainer approved this issue." : "",
    ].join("\n\n");
  },
  check: async (_, report) => {
    if (report.questions.length > 0) return null;
    if (report.tasks.length === 0) return "Give at least one task, or a question that blocks you.";
    const bad = report.tasks.findIndex((task, i) => task.dependsOn.some((on) => on >= i));
    return bad < 0 ? null : `Task ${bad} may only depend on tasks before it.`;
  },
  act: async (_, report) => ({ agent: "plan", report }),
});
