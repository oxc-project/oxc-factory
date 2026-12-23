/**
 * The factory's agents. Each page under /agents/$agent is generic over this list, so adding
 * an agent here is enough to get its runs and logs on the website.
 */
export interface Agent {
  /** URL segment, e.g. /agents/triage. */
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
    id: "sweep",
    name: "sweep",
    description:
      "The hourly sweep of the default branch: it reads the checks on main and keeps the record the build hold is judged by, so a red main holds new builds until a full sweep sees it green, and a release wakes every approved board. It files what only a clock finds — a red main, a broken environment, a stuck run, an idle App pull request, a command with no answer — as one `factory: self-filed` issue per problem, which a repeat comments on or reopens at most once a day. A self-filed issue starts no run.",
    workflow: "sweep",
    schedule: "Hourly, all day UTC",
  },
  {
    id: "triage",
    name: "triage",
    description:
      "Triages each new issue: follows the repository's triage skill to reproduce it and find the cause, comments and labels, and hands confirmed bugs to the plan agent, which plans and builds the fix; it opens no pull request itself. Feature requests get a recommendation. The factory assigns feature requests to their code owners unless the repository's config turns it off.",
    workflow: "triage",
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
      "Turns a direction issue into a task board when a maintainer labels it plan: run: follows the repository's plan skill to write tasks with file areas and done conditions, commits the board to factory/plan-<number>, and labels the issue plan: ready. A maintainer's plan: approved starts the build: plan schedules the board's tasks and records their progress in status.json, shown on the board page at /plans/<owner>/<repository>/<number>. Each week's cron files the weekly dependency upgrade as an issue and hands it to plan, which writes it as a one-task board and approves it as the factory's own hand-off.",
    workflow: "plan",
  },
  {
    id: "build",
    name: "build",
    description:
      "Builds one task of an approved plan board: follows the repository's build skill to implement it within the task's file area, opens a pull request from factory/build-<number>-<task> for the review agent, and runs fix rounds on review findings, a conflict or a writer's /fix comment. A bump board's task is the weekly dependency upgrade, built under the repository's bump-deps skill. The review agent merges a task only when the policy lists every path it changes: auto_merge[\"planned-task\"] for a planned task, auto_merge[\"bump-deps\"] for a bump task; otherwise a person merges it.",
    workflow: "build",
  },
  {
    id: "rebase",
    name: "rebase",
    description:
      "Rebases a pull request onto the default branch's head when a writer labels it merge: run, resolving its conflicts while keeping both sides' intent, and hands the rebased head to the review agent. The review agent merges it only on the writer's label or the author's own push or /review, and through GitHub's merge queue where the branch requires one.",
    workflow: "rebase",
  },
  {
    id: "captain",
    name: "captain",
    description:
      "Answers one maintainer's request when their comment starts with @oxc-captain on an issue or pull request: it reads the thread, the code, the checks and the logs, and asks for a sandbox or git history only when it needs them. It posts one reply, and the factory does the writes the request asks for, each in a step of its own: an issue it opens, a triage, a cross-reference, or the implement: run or plan: run label on the issue. Every write needs maintain or admin, checked live.",
    workflow: "captain",
  },
];

export function findAgent(id: string): Agent | undefined {
  return AGENTS.find((agent) => agent.id === id);
}
