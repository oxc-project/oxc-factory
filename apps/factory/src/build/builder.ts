/**
 * The `Builder` the scheduler hands work to (`plan/advance.ts`): one build agent per task, whose
 * runs are named by task, attempt and fix round (`buildRunId()`), so a repeated dispatch starts
 * nothing new.
 */
import { buildAgent, hasBuildAgent } from "../agents.ts";
import { log } from "../log.ts";
import type { Builder } from "../plan/advance.ts";
import { buildTrigger, currentRunId } from "./trigger.ts";

/**
 * The builder, or null while the Worker has no build agent bound (row 7 of the M2 spec's §8 binds
 * it): the scheduler then starts nothing and records nothing.
 */
export function createBuilder(env: Env): Builder | null {
  if (!hasBuildAgent(env)) return null;
  return {
    async outcome(issue, task) {
      const agent = await buildAgent(env, issue, task.id);
      return agent.outcome(currentRunId(issue, task));
    },
    /**
     * The review agent's recorded verdict. Row 5 of the spec's §8 hands builds to the review agent
     * and records its verdict; until then every open pull request reads as `pending`, so the
     * scheduler neither calls it ready nor starts a fix round from it.
     */
    async review() {
      return "pending";
    },
    async dispatch(issue, action) {
      const trigger = buildTrigger(issue, action);
      const agent = await buildAgent(env, issue, action.task);
      const result = await agent.enqueue(trigger);
      log("build-dispatched", { trigger, ...result });
    },
  };
}
