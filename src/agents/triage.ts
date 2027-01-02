/** Reads one issue: reproduces it, finds the cause, and says whether work can start. */
import { defineAgent, untrusted } from "../core/agent.ts";
import { triageSchema } from "../core/types.ts";
import skill from "../../skills/triage.md?raw";
import { discussion, isGoal } from "./shared.ts";

export const triage = defineAgent({
  name: "triage",
  skill,
  tools: ["run_command", "write_file", "github_get"],
  minutes: 40,
  output: triageSchema,
  model: (settings) => settings.reviewModel,
  prompt: async ({ params }) => {
    const item = params.item!;
    return [
      `Triage issue #${item.number} of ${params.repo}.`,
      untrusted(`issue by ${item.author}`, `${item.title}\n\n${item.data.body ?? ""}`),
      discussion(item),
      `Allowed labels: ${params.config.labels.join(", ") || "none"}.`,
      `The maintainers' goals (.agents/goals.md):\n${params.goals || "None are written down."}`,
    ].join("\n\n");
  },
  check: async ({ params }, report) => {
    const problems: string[] = [];
    // A goal starts work on its own, so it must be a line the maintainers really wrote.
    if (report.goal && !isGoal(params.goals, report.goal)) {
      problems.push(
        "`goal` must be one line copied exactly from the goals above, and not one they refuse, or empty.",
      );
    }
    const unknown = report.labels.filter((label) => !params.config.labels.includes(label));
    if (unknown.length > 0) problems.push(`These labels are not allowed: ${unknown.join(", ")}.`);
    if (report.reproduced && !report.evidence.trim()) {
      problems.push("`reproduced` is true, so `evidence` must hold the commands and their output.");
    }
    if (report.duplicateOf === params.item!.number)
      problems.push("An issue cannot duplicate itself.");
    const work = ["bug", "feature", "chore"].includes(report.kind) && report.questions.length === 0;
    if (work && report.size === "one-task" && report.task === null) {
      problems.push("`size` is one-task, so `task` must describe it.");
    }
    return problems.length > 0 ? `Correct your report:\n- ${problems.join("\n- ")}` : null;
  },
  act: async ({ params, hub }, report) => {
    if (report.labels.length > 0) await (await hub()).addLabels(params.item!.number, report.labels);
    return { agent: "triage", report };
  },
});
