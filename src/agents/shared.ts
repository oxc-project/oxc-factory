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

const withoutBullet = (line: string): string => line.replace(/^\s*[-*+]\s+/, "").trim();

/** Whether `goal` is a list item or sentence of the goals, copied with its bullet or without. */
export const isGoal = (goals: string, goal: string): boolean =>
  // One line only: a bullet with the text below it would lose the line break with the bullet.
  !/[\r\n]/.test(goal.trim()) &&
  goals
    .split("\n")
    .map(withoutBullet)
    .some(
      (line) =>
        line !== "" &&
        !line.startsWith("#") &&
        (line === goal.trim() || line === withoutBullet(goal)),
    );

export function taskText(task: Task): string {
  return [
    `# ${task.title} (${task.kind})`,
    task.brief,
    `Planned paths: ${task.paths.join(", ")}`,
    `Done when:\n${task.acceptance.map((text) => `- ${text}`).join("\n")}`,
  ].join("\n\n");
}
