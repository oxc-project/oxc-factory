/** What several agents' prompts share. */
import { maintainer, untrusted } from "../core/agent.ts";
import type { Item, Task } from "../core/types.ts";

/** What people wrote since the last run. A maintainer's word is an instruction, others' is not. */
export function discussion(item: Item): string {
  return (item.data.comments ?? [])
    .map(({ author, writer, text }) =>
      writer ? maintainer(author, text) : untrusted(`comment by ${author}`, text),
    )
    .join("\n\n");
}

/** Whether `goal` is a list item or sentence of the goals, copied with its bullet or without. */
export function isGoal(goals: string, goal: string): boolean {
  const said = goal.trim();
  return goals.split("\n").some((line) => {
    const text = line.replace(/^\s*[-*+]\s+/, "").trim();
    return text !== "" && !text.startsWith("#") && (said === text || said === line.trim());
  });
}

export function taskText(task: Task): string {
  return [
    `# ${task.title} (${task.kind})`,
    task.brief,
    `Planned paths: ${task.paths.join(", ")}`,
    `Done when:\n${task.acceptance.map((text) => `- ${text}`).join("\n")}`,
  ].join("\n\n");
}
