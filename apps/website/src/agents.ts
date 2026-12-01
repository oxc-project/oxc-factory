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
      "Triages each new issue: follows the repository's triage skill to reproduce it and find the cause, comments and labels, and opens a fix pull request for confirmed bugs. It never merges.",
    workflow: "triage",
  },
];

export function findAgent(id: string): Agent | undefined {
  return AGENTS.find((agent) => agent.id === id);
}
