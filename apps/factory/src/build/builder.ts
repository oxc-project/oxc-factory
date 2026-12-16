/**
 * The `Builder` the scheduler hands work to (`plan/advance.ts`): one build agent per task, whose
 * runs are named by board revision, task, attempt and fix round (`buildRunId()`), so a repeated
 * dispatch starts nothing new and a re-plan's runs never reuse the replaced board's.
 */
import { buildAgent, hasBuildAgent, reviewAgent } from "../agents.ts";
import { log } from "../log.ts";
import type { Builder } from "../plan/advance.ts";
import { scheduleVerdict } from "../review/planned.ts";
import { buildTrigger, currentRunId } from "./trigger.ts";

/**
 * The builder for the runs of `repository` (the plan run's own, since one deployment serves
 * several), or null while the Worker has no build agent bound (row 7 of the M2 spec's §8 binds
 * it): the scheduler then starts nothing and records nothing.
 */
export function createBuilder(env: Env, repository: string): Builder | null {
  if (!hasBuildAgent(env)) return null;
  return {
    async outcome(issue, board, task, approvedAt) {
      const agent = await buildAgent(env, repository, issue, task.id);
      // The same attempt's id from before runs were named by revision (`LegacyBuildTrigger`).
      return agent.outcome(
        currentRunId(issue, board, task),
        board,
        currentRunId(issue, undefined, task),
        Date.parse(approvedAt),
      );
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
