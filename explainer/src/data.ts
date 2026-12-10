// Content of the explainer, drawn from README.md, AGENTS.md and docs/ on main.

export type StepKind = "agent" | "write" | "check";

export interface Step {
  name: string;
  kind: StepKind;
  note: string;
}

export interface Phase {
  title: string;
  steps: Step[];
}

export interface Agent {
  id: string;
  name: string;
  durableObject: string;
  startedBy: string;
  does: string;
  concurrency: string;
  merges: string;
  phases: Phase[];
}

const a = (name: string, note: string): Step => ({ name, kind: "agent", note });
const w = (name: string, note: string): Step => ({ name, kind: "write", note });
const c = (name: string, note: string): Step => ({ name, kind: "check", note });

export const AGENTS: Agent[] = [
  {
    id: "triage",
    name: "triage",
    durableObject: "TriageAgent, one per issue",
    startedBy: "An issue opened or reopened, a writer's /triage comment, or POST /triage.",
    does: "Reproduces a bug, finds its cause and opens a fix. Evaluates a feature request, assigns it to its code owners, and suggests the label to build it with.",
    concurrency: "Two issues at once; per issue one run active and at most one pending.",
    merges: "Its fix goes to review. Review merges it only when the repository policy's auto_merge[\"triage-fix\"] lists every changed path (here: README.md and docs/**/*.md).",
    phases: [
      {
        title: "Investigate",
        steps: [
          c("load-issue", "Reads the issue live; a /triage rerun's author must pass a live write-access check."),
          c("reset-conversation", "Every run starts with a fresh conversation; history lives on GitHub."),
          c("prepare", "Starts a fresh sandbox and clones with a read-only token that is revoked in the same step."),
          c("read-skill", "Reads .agents/skills/triage/SKILL.md, what to do on this repository."),
          a("investigate", "The model reproduces and classifies the issue inside the sandbox."),
          w("record-investigation", "Keeps the structured report for the steps after it."),
        ],
      },
      {
        title: "Confirmed bug",
        steps: [
          c("read-policy", "Reads .agents/policy.json through the API at the default branch's head."),
          c("reset-workspace", "Checks out the head commit again, whatever the investigation did."),
          a("fix", "The model writes the fix and runs the checks."),
          c("verify", "The factory runs vp run ready itself and refuses .github/, .agents/, .vite-hooks/ and policy-forbidden paths."),
          w("pull-request", "Commits on factory/triage-<n> by compare-and-swap and opens the pull request."),
          w("request-review", "Hands the pull request to the review agent."),
        ],
      },
      {
        title: "Feature request",
        steps: [
          c("find-owners", "Matches the files the model named against CODEOWNERS; owners must pass a live write-access check."),
          w("assign", "Assigns those owners. The model names files, never people."),
        ],
      },
      {
        title: "Wrap up",
        steps: [
          w("comment", "Posts the findings, neutralized so they cannot mention people or close issues."),
          w("labels", "The factory, not the model, decides the state label."),
          c("cleanup", "Destroys the sandbox."),
        ],
      },
    ],
  },
  {
    id: "review",
    name: "review",
    durableObject: "ReviewAgent, one per pull request",
    startedBy: "A pull request opened, reopened, pushed to or marked ready; a writer's /review; a rebase handed over by the merge queue.",
    does: "Reviews the change, posts a GitHub review with inline findings, and merges what it approves when the merge gate allows.",
    concurrency: "Two pull requests at once; one run active and one pending per pull request.",
    merges: "mergeDecision() decides, not the model. It squash-merges exactly the reviewed commit once the required checks pass, or enqueues it where the branch has a merge queue.",
    phases: [
      {
        title: "Review",
        steps: [
          c("load-pr", "Re-reads the pull request; stops on closed, draft, review: skip or a base other than the default branch."),
          c("prepare", "Checks out exactly the head it read; a push since then makes the run superseded."),
          c("read-skill", "Reads the review skill from the base commit through the API, so a pull request cannot instruct its own reviewer."),
          a("review", "The model returns a verdict, a summary, line findings and the checks it ran."),
          w("record-review", "Keeps the report."),
        ],
      },
      {
        title: "Decide",
        steps: [
          c("compare", "Lists every changed file against the base; a list at the API's cap never merges."),
          c("merge-decision", "The factory's rules decide whether this may merge, recorded once."),
          w("post-review", "Posts the review with the decision; on the App's own pull requests only a comment."),
          c("cleanup", "The sandbox goes before any waiting starts."),
        ],
      },
      {
        title: "Merge",
        steps: [
          c("merge-check / merge-wait", "Waits up to 30 minutes for the required checks; a push, close, retarget, draft or review: skip stops it."),
          w("merge", "Squash-merges the reviewed SHA, or enqueues it into GitHub's merge queue and waits for GitHub to merge."),
          w("report-not-merged", "Says why on the pull request when it said it would merge and could not."),
        ],
      },
    ],
  },
  {
    id: "bump-deps",
    name: "bump-deps",
    durableObject: "BumpAgent, one per repository",
    startedBy: "The cron, Mondays at 02:00 UTC, or the Run an agent workflow.",
    does: "Upgrades dependencies and toolchain pins, fixes what breaks, and opens a pull request on factory/bump-deps.",
    concurrency: "One run at a time; a redelivered cron joins that day's bump-<date> run.",
    merges: "Its own auto-merge step merges only when auto_merge[\"bump-deps\"] lists every path and CI passes. That list is empty here, so a person merges.",
    phases: [
      {
        title: "Upgrade",
        steps: [
          c("prepare", "Fresh sandbox, restored from the tools snapshot."),
          c("read-policy", "An invalid policy fails the run without retries."),
          c("read-skill", "Reads .agents/skills/bump-deps/SKILL.md."),
          a("upgrade", "The model upgrades, installs and fixes breakage."),
        ],
      },
      {
        title: "Check and ship",
        steps: [
          c("verify", "Manifests may change only registry versions; nothing under the forbidden paths; vp run ready passes."),
          w("pull-request", "Commits on top of the head it cloned, never the sandbox's history; refuses someone else's pull request on the branch."),
          w("auto-merge", "Only when the policy lists every changed path."),
          c("cleanup", "Destroys the sandbox."),
        ],
      },
    ],
  },
  {
    id: "plan",
    name: "plan",
    durableObject: "PlanAgent, one per direction issue",
    startedBy: "plan: run, plan: approved, plan: stop or implement: run on an issue; a tick or quote-reply on the status comment; a build pull request closing.",
    does: "Turns a direction issue into a task board on the factory/plan-<n> branch, records the approval, then acts as the board's scheduler until every task is merged.",
    concurrency: "Two issues at once; every kind of trigger shares the issue's queue.",
    merges: "Nothing. It schedules builds and keeps the board's status; review and people merge.",
    phases: [
      {
        title: "Plan run",
        steps: [
          c("load-direction", "The labeler must still be the label's last adder and pass a live write-access check."),
          w("remove-run-label", "Removes plan: run and sets plan: planning, so adding it again plans again."),
          c("read-policy, read-skill", "Through the API at the default branch's head, never from the sandbox."),
          a("questions", "The planner may first ask design questions, each with options and a recommendation."),
          a("plan", "Tasks with a brief, done conditions, a file area, dependencies and a size."),
          c("validate-plan", "Shape, caps, dependency cycles, disjoint areas; the factory sets who builds each task."),
          w("publish-board", "Commits board.json to factory/plan-<n> by compare-and-swap."),
          w("status, labels, comment", "Renders the status comment and sets plan: ready."),
        ],
      },
      {
        title: "Approval",
        steps: [
          c("load-approval", "The tip was committed before the label, no plan run was in progress, and the issue still hashes to the board's direction."),
          c("check-board", "The board passes the checks against today's policy."),
          w("record", "Commits approval.json with the approver from the issue's events."),
          w("reconcile", "Advances the board in the same run: building starts."),
        ],
      },
      {
        title: "Advance (scheduler)",
        steps: [
          c("advance", "Reads the approved board, status.json and live facts; nextActions() decides; writeStatus() commits."),
          w("advance-dispatch", "Starts builds and fix rounds, at most three running per board."),
          w("advance-labels", "Sets plan: building; removes a recorded plan: stop."),
          w("advance-status", "Re-renders the status comment with a state per task and close-out boxes."),
        ],
      },
    ],
  },
  {
    id: "build",
    name: "build",
    durableObject: "BuildAgent, one per task",
    startedBy: "Only the plan agent's scheduler: a build when a task's dependencies are merged, a fix round on findings, a conflict or a writer's /fix.",
    does: "Builds one task inside its file area, checks it, opens a pull request from factory/build-<n>-<task> and hands it to review.",
    concurrency: "Six at once across boards, at most three per board.",
    merges: "Review merges it only when auto_merge[\"planned-task\"] lists every changed path (here: README.md, AGENTS.md, docs/**/*.md) and every path is in the task's area; anything else waits for a person.",
    phases: [
      {
        title: "Build",
        steps: [
          c("load-task", "The board must still be approved and status.json must name this run as the task's current one."),
          c("prepare, read-policy, read-skill", "Fresh sandbox at the default branch's head."),
          a("implement", "The model builds the task within a step budget by size; out of steps, it continues in the same conversation."),
          c("verify", "Every path in the task's area, no symbolic link, no forbidden path, no package-manager settings change, then vp run ready."),
          a("fix-gate", "One extra turn when only vp run ready failed."),
        ],
      },
      {
        title: "Ship",
        steps: [
          w("pull-request", "Approval checked again; commits on factory/build-<n>-<task> by compare-and-swap, no closing keyword."),
          w("draft (for .github/ tasks)", "Pushes nothing: posts the diff in a draft comment for a person to apply."),
          w("request-review", "A build trigger on the review agent, named after the head commit."),
          w("record, hand-back", "Records the result, then asks the scheduler to advance."),
        ],
      },
    ],
  },
  {
    id: "rebase",
    name: "rebase",
    durableObject: "RebaseQueueAgent per repository, RebaseAgent per pull request",
    startedBy: "A writer's merge: run label or /merge comment on a pull request into the default branch.",
    does: "Queues the pull request, rebases it onto the newest default head, resolves conflicts, and hands it to review, which merges it.",
    concurrency: "One entry at a time per repository, so each rebase lands on the head that includes the previous merge.",
    merges: "Review merges the rebased head on the writer's label or /merge.",
    phases: [
      {
        title: "Queue",
        steps: [
          c("add", "Checks the labeler or commenter's write access live before the entry holds a slot."),
          c("load-pr", "Still labeled or still /merge by a writer, open, not draft, head in this repository."),
        ],
      },
      {
        title: "Rebase",
        steps: [
          c("prepare, read-skill", "Clones with history at the pull request's head."),
          a("rebase", "The model rebases and resolves each conflict."),
          c("verify", "Descends from the default head, changes only paths the pull request touched, resolutions avoid forbidden paths."),
          w("push", "Recreates the commits through the Git Data API with a Factory-Rebase trailer, compare-and-swap."),
          w("comment", "Says what conflicted and how each file was resolved."),
          w("request-review", "Hands the rebased head to review and waits for it."),
        ],
      },
    ],
  },
];

export type TriggerKind = "label" | "command" | "event" | "schedule" | "tick";

export interface Trigger {
  what: string;
  kind: TriggerKind;
  on: "issue" | "pull request" | "repository";
  who: string;
  agents: string[];
  effect: string;
}

export const TRIGGERS: Trigger[] = [
  { what: "Issue opened or reopened", kind: "event", on: "issue", who: "Anyone", agents: ["triage"], effect: "Investigates; fixes a bug or assesses a feature request." },
  { what: "/triage", kind: "command", on: "issue", who: "Writer", agents: ["triage"], effect: "Runs triage again." },
  { what: "Pull request opened, pushed or ready", kind: "event", on: "pull request", who: "Anyone, same-repository head", agents: ["review"], effect: "Reviews; merges if the merge gate allows." },
  { what: "/review", kind: "command", on: "pull request", who: "Writer", agents: ["review"], effect: "Reviews again; the only way a fork's pull request is reviewed." },
  { what: "review: skip", kind: "label", on: "pull request", who: "Writer", agents: ["review"], effect: "Review skips it and any pending merge stops." },
  { what: "Monday 02:00 UTC", kind: "schedule", on: "repository", who: "Cron", agents: ["bump-deps"], effect: "Upgrades dependencies and opens a pull request." },
  { what: "plan: run", kind: "label", on: "issue", who: "Writer", agents: ["plan"], effect: "Plans the direction, or re-plans it." },
  { what: "Tick a question's box", kind: "tick", on: "issue", who: "Writer", agents: ["plan"], effect: "Records the answer and plans again." },
  { what: "Quote-reply a question or Task tNN: line", kind: "command", on: "issue", who: "Writer", agents: ["plan"], effect: "An answer or task feedback; plans again." },
  { what: "plan: approved", kind: "label", on: "issue", who: "Writer", agents: ["plan", "build"], effect: "Approves the board's tip and starts building; added again, resumes a stopped board." },
  { what: "plan: stop", kind: "label", on: "issue", who: "Writer", agents: ["plan"], effect: "Pauses the board: nothing new starts." },
  { what: "implement: run", kind: "label", on: "issue", who: "Writer", agents: ["plan", "build"], effect: "A one-task board approved by the label itself, built at once. No planner." },
  { what: "Tick a close-out box", kind: "tick", on: "issue", who: "Writer", agents: ["plan"], effect: "Marks a person's or a draft task merged; dependents start." },
  { what: "Build pull request closed", kind: "event", on: "pull request", who: "Person merging or closing", agents: ["plan"], effect: "Advances the board: the next tasks start." },
  { what: "/fix", kind: "command", on: "pull request", who: "Writer", agents: ["build"], effect: "A fix round on a build pull request, while rounds are left." },
  { what: "merge: run", kind: "label", on: "pull request", who: "Writer", agents: ["rebase", "review"], effect: "Enters the merge queue: rebase, review, merge." },
  { what: "/merge", kind: "command", on: "pull request", who: "Writer", agents: ["rebase", "review"], effect: "Same as merge: run." },
  { what: "rebase: skip", kind: "label", on: "pull request", who: "Writer", agents: ["rebase"], effect: "The queue leaves the pull request alone." },
];

export interface Stage {
  short: string;
  title: string;
  actor: "person" | "factory";
  body: string;
  see: string;
}

export const LOOP: Stage[] = [
  { short: "Direction", title: "A writer opens a direction issue", actor: "person", body: "Any issue can be a direction: what to build and why. A writer adds plan: run. Triage skips any issue with a plan: or implement: label.", see: "Issue with plan: run; the factory swaps it for plan: planning." },
  { short: "Questions", title: "The planner may ask first", actor: "factory", body: "In a sandbox with the repository cloned, the planner can publish a questions round: design questions, each with options and a recommended one, before any task.", see: "Status comment with a checkbox per option." },
  { short: "Answers", title: "Writers answer in place", actor: "person", body: "Tick a box, or quote-reply a question with free text. Only writers count, checked live. Each answer is recorded on the board and the planner runs again with it.", see: "Ticks re-rendered from the board; untrusted ticks undone." },
  { short: "Board", title: "A board is published", actor: "factory", body: "board.json on the orphan branch factory/plan-<n>: tasks with a brief, done conditions, a file area, dependencies and a size. The factory, not the planner, decides who builds each task: the factory, a person (forbidden paths), or a draft (.github/).", see: "plan: ready, a task table, and the board page on the website." },
  { short: "Feedback", title: "Feedback re-plans", actor: "person", body: "Quote-reply a task's Task tNN: line to ask for a change, or comment and add plan: run again. Comments by writers are amendments to the issue.", see: "A new revision on the board branch." },
  { short: "Approve", title: "A writer approves", actor: "person", body: "plan: approved approves the branch's tip, if it was committed before the label, no plan run was in progress, the issue text is unchanged and the board passes today's policy.", see: "approval.json on the branch; plan: building." },
  { short: "Schedule", title: "The scheduler advances", actor: "factory", body: "Every advance recomputes from GitHub: status.json, pull requests, labels. A task starts when every task it depends on is merged; at most three run per board within a 12-hour sandbox budget.", see: "State column in the status comment." },
  { short: "Build", title: "Each task is built", actor: "factory", body: "A build agent per task works in its own sandbox, may change only the task's area, and must pass vp run ready. A .github/ task becomes a draft diff on the issue instead.", see: "A progress comment per task; a factory/build-<n>-tNN pull request." },
  { short: "Review", title: "Review and fix rounds", actor: "factory", body: "The review agent reviews the build pull request and records its verdict on that commit. Blocking findings or a conflict start a fix round, at most two; a writer can ask for one with /fix.", see: "A review comment; the task moves in-review → fixing → ready." },
  { short: "Merge", title: "Review or a person merges", actor: "person", body: "Review merges a task itself only when the policy's auto_merge[\"planned-task\"] lists every path it changes (here README.md, AGENTS.md and Markdown under docs/), the task is still on the approved board and every path is inside its area. Anything else, code included, waits for a person. merge: run or /merge sends it through the rebase queue, which rebases and hands it to review to merge.", see: "The pull request merged; the task merged." },
  { short: "Next", title: "Dependents start", actor: "factory", body: "A closed build pull request advances the board, and the tasks waiting on it start. A person's task or a draft is merged when a writer ticks its close-out box.", see: "New build runs; close-out boxes for person tasks." },
  { short: "Done", title: "The board is done", actor: "factory", body: "When every task is merged the scheduler removes plan: building and says the board is done. plan: stop pauses at any point; plan: approved again resumes.", see: "Final status comment." },
];

export interface TaskStateInfo {
  id: string;
  body: string;
  path: "main" | "side";
}

export const TASK_STATES: TaskStateInfo[] = [
  { id: "waiting", path: "main", body: "Not started; it starts once every task it depends on is merged." },
  { id: "building", path: "main", body: "A build attempt is running in its sandbox." },
  { id: "in-review", path: "main", body: "Its pull request waits for the review agent's verdict on its head." },
  { id: "fixing", path: "main", body: "A fix round is running on its pull request: findings, a conflict, or a writer's /fix. At most two per attempt." },
  { id: "ready", path: "main", body: "Approved by review, waiting for a merge." },
  { id: "merged", path: "main", body: "Done. Its dependents may start." },
  { id: "failed", path: "side", body: "Its attempts failed after one automatic retry. plan: approved again re-dispatches it once." },
  { id: "needs-person", path: "side", body: "A person must act: the fix rounds are used up, or a round failed." },
  { id: "person-builds", path: "side", body: "The area touches forbidden paths, so a person builds it and a writer closes it out by ticking its box." },
  { id: "drafted", path: "side", body: "A .github/ task: the diff is posted on the issue for a person to apply, then closed out." },
];

export const POLICY = {
  floor: [".github/", ".agents/", ".vite-hooks/"],
  triageFix: ["README.md", "docs/**/*.md"],
  bumpDeps: [] as string[],
  plannedTask: ["README.md", "AGENTS.md", "docs/**/*.md"],
};
