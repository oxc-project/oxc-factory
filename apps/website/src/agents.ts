/**
 * The factory's agents. Each page under /agents/$agent is generic over this list, so adding
 * an agent here is enough to get its runs and logs on the website.
 */
export interface Agent {
  /** URL segment, e.g. /agents/bump-deps. */
  id: string;
  name: string;
  description: string;
  /** Name of the Cloudflare Workflow that runs it. */
  workflow: string;
  /** Human-readable schedule, if it runs on a cron. */
  schedule?: string;
}

export const AGENTS: readonly Agent[] = [
  {
    id: "bump-deps",
    name: "bump-deps",
    description:
      "Follows the repository's bump-deps skill to upgrade dependencies and toolchain pins, fixes breaking changes until `vp run ready` passes, and opens an auto-merging pull request.",
    workflow: "bump-deps",
    schedule: "Mondays 02:00 UTC",
  },
  {
    id: "triage",
    name: "triage",
    description:
      "Triages each new issue: follows the repository's triage skill to reproduce it and find the cause, comments and labels, and opens a fix pull request for confirmed bugs, which the review agent reviews. Feature requests get a recommendation and are assigned to their code owners.",
    workflow: "triage",
  },
  {
    id: "implement",
    name: "implement",
    description:
      "Implements standalone feature issues that an assignee with write access labels implement: run. It verifies the change and opens a pull request for human review and merge.",
    workflow: "implement",
  },
  {
    id: "review",
    name: "review",
    description:
      "Reviews each pull request against the repository's review skill and posts the review. It merges what it approves when a maintainer or the triage agent wrote it, its checks pass (the ones the base branch requires, or every check if it requires none), and it changes nothing under .github/, .agents/ or .vite-hooks/.",
    workflow: "review",
  },
  {
    id: "plan",
    name: "plan",
    description:
      "Turns a direction issue into a task board when a maintainer labels it plan: run: follows the repository's plan skill to write tasks with file areas and done conditions, commits the board to factory/plan-<number>, labels the issue plan: ready, and records a maintainer's plan: approved. It builds nothing yet.",
    workflow: "plan",
  },
];

export function findAgent(id: string): Agent | undefined {
  return AGENTS.find((agent) => agent.id === id);
}
