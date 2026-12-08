/**
 * What starts a build agent's run, and its name. Pure, so it is unit-tested. Only the scheduler
 * (`PlanWorkflow`'s advance, through `Builder.dispatch()`) sends these, after it recorded the
 * attempt or fix round in `status.json`; the run checks that record again (`load-task`).
 */
import type { BuildAction } from "../plan/advance.ts";
import type { TaskStatus } from "../plan/status.ts";

/**
 * A request to the task's build agent; also the BuildWorkflow's params.
 * - `build`: build attempt `attempt` from the default branch's head;
 * - `fix`: fix round `round` of attempt `attempt` on the task's pull request `pr` at `head`.
 */
export type BuildTrigger =
  | { issue: number; task: string; kind: "build"; attempt: number }
  | {
      issue: number;
      task: string;
      kind: "fix";
      attempt: number;
      round: number;
      cause: "review" | "conflict";
      pr: number;
      head: string;
    };

/** The trigger that starts `action` on `issue`'s board. */
export function buildTrigger(issue: number, action: BuildAction): BuildTrigger {
  if (action.kind === "build") {
    return { issue, task: action.task, kind: "build", attempt: action.attempt };
  }
  const { task, attempt, round, cause, pr, head } = action;
  return { issue, task, kind: "fix", attempt, round, cause, pr, head };
}

/**
 * The Workflow instance id of a trigger: `[A-Za-z0-9_-]`, at most 100 characters. Named by
 * issue, task, attempt and fix round only, so the same attempt or round always gets the same id
 * and a repeated dispatch starts nothing new.
 */
export function buildRunId(
  trigger: Pick<BuildTrigger, "issue" | "task" | "attempt"> & { kind: string; round?: number },
): string {
  const base = `build-${trigger.issue}-${trigger.task}-a${trigger.attempt}`;
  return trigger.kind === "fix" ? `${base}-f${trigger.round}` : base;
}

/**
 * The run id of the task's current run, as `status.json` names it: fix round `fix_rounds` while
 * the task is `fixing`, else build attempt `attempt`.
 */
export function currentRunId(issue: number, task: TaskStatus): string {
  return task.state === "fixing"
    ? buildRunId({
        issue,
        task: task.id,
        kind: "fix",
        attempt: task.attempt,
        round: task.fix_rounds,
      })
    : buildRunId({ issue, task: task.id, kind: "build", attempt: task.attempt });
}

/**
 * Whether the task's `status.json` entry names `trigger` as its current run: `building` at this
 * attempt, or `fixing` at this attempt and round, for the same cause, pull request and head.
 * Pure, so it is unit-tested.
 */
export function namesRun(
  current: Pick<TaskStatus, "state" | "attempt" | "fix_rounds" | "fix_cause" | "pr" | "head">,
  trigger: BuildTrigger,
): boolean {
  if (current.attempt !== trigger.attempt) return false;
  if (trigger.kind === "build") return current.state === "building";
  return (
    current.state === "fixing" &&
    current.fix_rounds === trigger.round &&
    current.fix_cause === trigger.cause &&
    current.pr === trigger.pr &&
    current.head === trigger.head
  );
}
