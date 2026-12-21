/**
 * The `Builder` the scheduler hands work to (`plan/advance.ts`): one build agent per task, whose
 * runs are named by board revision, task, attempt and fix round (`buildRunId()`), so a repeated
 * dispatch starts nothing new and a re-plan's runs never reuse the replaced board's.
 */
import { buildAgent, hasBuildAgent, reviewAgent } from "../agents.ts";
import { describeError, log } from "../log.ts";
import type { Builder } from "../plan/advance.ts";
import { scheduleVerdict } from "../review/planned.ts";
import type { FailureWhy, TaskProgress } from "./progress.ts";
import { buildTrigger, currentRunId } from "./trigger.ts";

/**
 * Why the run the scheduler reads failed, as the task's progress record has it: the typed
 * `FailureWhy` of the first of `runIds` (the run's id, then the same attempt's legacy id) whose
 * run ended `failed`. Null when the record holds no such run: a run that ended without recording
 * its end, one the record no longer keeps, or a task with no record. `BuildResult` keeps only a
 * string reason, so this is the one place the typed failure is read.
 */
export function failureOf(
  progress: TaskProgress | null,
  runIds: readonly string[],
): FailureWhy | null {
  for (const runId of runIds) {
    const end = progress?.runs.find((run) => run.runId === runId)?.end;
    if (end?.kind === "failed") return end.why;
  }
  return null;
}

/**
 * The builder for the runs of `repository` (the plan run's own, since one deployment serves
 * several), or null while the Worker has no build agent bound (row 7 of the M2 spec's §8 binds
 * it): the scheduler then starts nothing and records nothing.
 */
export function createBuilder(env: Env, repository: string): Builder | null {
  if (!hasBuildAgent(env)) return null;
  return {
    /**
     * The run's outcome, as the task's build agent reads it, and for a failure the typed reason
     * the run recorded in the task's progress record (`failureOf()`): the scheduler's own reading
     * of the run never depends on it, so a record the agent cannot read leaves it out, logged,
     * and fails nothing.
     */
    async outcome(issue, board, task, approvedAt) {
      const agent = await buildAgent(env, repository, issue, task.id);
      const runId = currentRunId(issue, board, task);
      // The same attempt's id from before runs were named by revision (`LegacyBuildTrigger`).
      const legacyRunId = currentRunId(issue, undefined, task);
      const outcome = await agent.outcome(runId, board, legacyRunId, Date.parse(approvedAt));
      if (outcome.kind !== "failed" || outcome.why !== undefined) return outcome;
      let progress: TaskProgress | null;
      try {
        progress = await agent.readProgress();
      } catch (error) {
        log(
          "build-failure-unread",
          { issue, task: task.id, runId, ...describeError(error) },
          "warn",
        );
        return outcome;
      }
      const why = failureOf(progress, [runId, legacyRunId]);
      return why === null ? outcome : { ...outcome, why };
    },
    /**
     * What the review agent recorded on the pull request's head: the verdict (`scheduleVerdict()`,
     * `pending` until a review of that commit posts one, so a push since the review is never ready
     * on the old commit's approval), and the findings that review posted, for the board's measures
     * (`null` on a verdict recorded before the factory kept them).
     */
    async review(_issue, _task, pr, head) {
      const agent = await reviewAgent(env, repository, pr);
      const recorded = await agent.verdict(head);
      return { verdict: scheduleVerdict(recorded), counts: recorded?.counts ?? null };
    },
    async dispatch(issue, action) {
      const trigger = buildTrigger(issue, action);
      const agent = await buildAgent(env, repository, issue, action.task);
      const result = await agent.enqueue(trigger);
      log("build-dispatched", { trigger, ...result });
    },
  };
}
