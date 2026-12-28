/** What several agents' prompts share. */
import { untrusted } from "../core/agent.ts";
import type { Item, Task } from "../core/types.ts";

/** What people wrote since the last run. A maintainer's word is an instruction, others' is not. */
export function discussion(item: Item): string {
  return (item.data.comments ?? [])
    .map(({ author, writer, text }) =>
      writer ? `Maintainer ${author} wrote:\n${text}` : untrusted(`comment by ${author}`, text),
    )
    .join("\n\n");
}

/** The goals a report may name: the file's list items and sentences, without their bullets. */
export const goalLines = (goals: string): string[] =>
  goals
    .split("\n")
    .map((line) => line.replace(/^\s*[-*]\s+/, "").trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

export function taskText(task: Task): string {
  return [
    `# ${task.title} (${task.kind})`,
    task.brief,
    `Planned paths: ${task.paths.join(", ")}`,
    `Done when:\n${task.acceptance.map((text) => `- ${text}`).join("\n")}`,
  ].join("\n\n");
}
