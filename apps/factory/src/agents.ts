/**
 * The agents' Durable Objects, by what each one is for. The bindings refer to this Worker by
 * name, so their generated types are untyped.
 */
import { getAgentByName } from "agents";
import type { BuildAgent } from "./build/agent.ts";
import type { BumpAgent } from "./bump-deps/agent.ts";
import type { CaptainAgent } from "./captain/agent.ts";
import type { PlanAgent } from "./plan/agent.ts";
import type { RebaseAgent } from "./rebase/agent.ts";
import type { RebaseQueueAgent } from "./rebase/queue.ts";
import type { ReviewAgent } from "./review/agent.ts";
import type { TriageAgent } from "./triage/agent.ts";

/** One bump-deps agent (and sandbox) per target repository. */
export function bumpAgent(env: Env) {
  const namespace = env.BUMP_AGENT as DurableObjectNamespace<BumpAgent>;
  return getAgentByName<Env, BumpAgent>(namespace, env.TARGET_REPO);
}

/** One triage agent (conversation, sandbox, and run queue) per issue. */
export function triageAgent(env: Env, issue: number) {
  const namespace = env.TRIAGE_AGENT as DurableObjectNamespace<TriageAgent>;
  return getAgentByName<Env, TriageAgent>(namespace, `${env.TRIAGE_REPO}#${issue}`);
}

/** One captain agent (conversation, record, and run queue) per issue or pull request. */
export function captainAgent(env: Env, issue: number) {
  const namespace = env.CAPTAIN_AGENT as DurableObjectNamespace<CaptainAgent>;
  return getAgentByName<Env, CaptainAgent>(namespace, `${env.CAPTAIN_REPO}#${issue}`);
}

/** One review agent (conversation, sandbox, and run queue) per pull request. */
export function reviewAgent(env: Env, pr: number) {
  const namespace = env.REVIEW_AGENT as DurableObjectNamespace<ReviewAgent>;
  return getAgentByName<Env, ReviewAgent>(namespace, `${env.REVIEW_REPO}#${pr}`);
}

/** One rebase agent (conversation, sandbox, and run queue) per pull request. */
export function rebaseAgent(env: Env, pr: number) {
  const namespace = env.REBASE_AGENT as DurableObjectNamespace<RebaseAgent>;
  return getAgentByName<Env, RebaseAgent>(namespace, `${env.REBASE_REPO}#${pr}`);
}

/** The repository's rebase queue, which orders its entries and starts their runs. */
export function rebaseQueueAgent(env: Env): DurableObjectStub<RebaseQueueAgent> {
  const namespace = env.REBASE_QUEUE_AGENT as DurableObjectNamespace<RebaseQueueAgent>;
  return namespace.getByName(env.REBASE_REPO);
}

/** One plan agent (conversation, sandbox, and run queue) per direction issue. */
export function planAgent(env: Env, issue: number) {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return getAgentByName<Env, PlanAgent>(namespace, `${env.PLAN_REPO}#${issue}`);
}

/** The build agents' namespace, or null while the Worker has no `BUILD_AGENT` binding. */
function buildNamespace(env: Env): DurableObjectNamespace<BuildAgent> | null {
  const namespace = (env as { BUILD_AGENT?: unknown }).BUILD_AGENT;
  return namespace ? (namespace as DurableObjectNamespace<BuildAgent>) : null;
}

/**
 * Whether the Worker binds the build agent. Without the `BUILD_AGENT` binding the scheduler has
 * no builder and builds nothing.
 */
export function hasBuildAgent(env: Env): boolean {
  return buildNamespace(env) !== null;
}

/** One build agent (conversation, sandbox, and run queue) per planned task: `owner/repo#N/tNN`. */
export function buildAgent(env: Env, issue: number, task: string) {
  const namespace = buildNamespace(env);
  if (!namespace) throw new Error("The Worker has no BUILD_AGENT binding");
  return getAgentByName<Env, BuildAgent>(namespace, `${env.PLAN_REPO}#${issue}/${task}`);
}
