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

/** A heading over what the maintainers do not want. Too wide is safe: a person decides then. */
const REFUSAL = /refus|reject|declin|unwanted|never|\bnot?\b|n['’]t\b|\bnon\b|out of scope|avoid/i;

/**
 * Whether `goal` is a list item or sentence of the goals, copied with its bullet or without. What
 * stands under a heading like "Refused", or under one below it, is no goal.
 */
export function isGoal(goals: string, goal: string): boolean {
  const said = goal.trim();
  /** The level of the heading that refuses what follows, or 0. */
  let refused = 0;
  for (const line of goals.split(/[\r\n\u2028\u2029]/)) {
    const text = line.replace(/^\s*[-*+]\s+/, "").trim();
    const heading = /^\s*(#{1,6})\s+(.*)/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (refused === 0 || level <= refused) refused = REFUSAL.test(heading[2]!) ? level : 0;
    } else if (refused === 0 && text !== "" && !text.startsWith("#")) {
      if (said === text || said === line.trim()) return true;
    }
  }
  return false;
}

export function taskText(task: Task): string {
  return [
    `# ${task.title} (${task.kind})`,
    task.brief,
    `Planned paths: ${task.paths.join(", ")}`,
    `Done when:\n${task.acceptance.map((text) => `- ${text}`).join("\n")}`,
  ].join("\n\n");
}
