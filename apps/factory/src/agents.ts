/**
 * The agents' Durable Objects, by what each one is for. The bindings refer to this Worker by
 * name, so their generated types are untyped.
 *
 * One deployment may serve several repositories: `TARGET_REPO`, `TRIAGE_REPO`, `REVIEW_REPO`,
 * `PLAN_REPO`, `REBASE_REPO` and `CAPTAIN_REPO` list them (see `repositories()`), and every
 * instance is named after the repository it serves (`${repository}#${issue}`), so two
 * repositories' issues with the same number never share a conversation, a sandbox or a run
 * queue. The lookups below take the repository their run works on, and each agent answers its
 * own (`repositoryOf()` of its name).
 */
import { getAgentByName } from "agents";
import type { BuildAgent } from "./build/agent.ts";
import type { CaptainAgent } from "./captain/agent.ts";
import type { RepositoryConfig } from "./environment.ts";
import type { FilingAgent } from "./filing/agent.ts";
import type { PlanAgent } from "./plan/agent.ts";
import type { RebaseAgent } from "./rebase/agent.ts";
import type { RebaseQueueAgent } from "./rebase/queue.ts";
import type { ReviewAgent } from "./review/agent.ts";
import type { RunnerCoordinator } from "./runner/coordinator.ts";
import type { TriageAgent } from "./triage/agent.ts";

/**
 * The repositories a list binding names: `owner/repo` values separated by commas, or by any
 * whitespace. A binding that names one repository is a list of one.
 */
export function repositories(binding: string): string[] {
  return binding.split(/[\s,]+/).filter((repository) => repository !== "");
}

/** The repository `binding` lists that `fullName` names, in the list's own spelling, or null. */
export function matchRepository(binding: string, fullName: string | undefined): string | null {
  if (fullName === undefined) return null;
  const wanted = fullName.toLowerCase();
  return repositories(binding).find((repository) => repository.toLowerCase() === wanted) ?? null;
}

/** Whether `binding` lists `repository`, whatever the case of either. */
export function servesRepository(binding: string, repository: string): boolean {
  return matchRepository(binding, repository) !== null;
}

/**
 * An agent a repository may turn off: the names of `.agents/environment.json`'s `agents` keys
 * that stand for an agent of the factory (`self_filing` is not one: it is what the runs do, not
 * an agent of its own). Each is also the name its agent logs under (`agentName`).
 */
export type AgentName = "build" | "bump-deps" | "captain" | "plan" | "rebase" | "review" | "triage";

/**
 * Whether the repository's config leaves `agent` on (`agents` in `.agents/environment.json`),
 * which every switch is by default: a repository that names none behaves as the factory always
 * has. Read from the repository's default branch, never from a delivery that would start the run.
 */
export function agentEnabled(config: Pick<RepositoryConfig, "agents">, agent: AgentName): boolean {
  return config.agents[agent];
}

/**
 * The repository an agent instance serves: its name's part before the `#`, since every lookup
 * here names an instance `${repository}#${issue}`. So a run asks its own agent for its
 * repository, and one deployment's runs on two repositories never mix.
 */
export function repositoryOf(name: string): string {
  const hash = name.indexOf("#");
  if (hash <= 0) throw new Error(`The agent's name ${name} names no repository`);
  return name.slice(0, hash);
}

/** One triage agent (conversation, sandbox, and run queue) per issue of `repository`. */
export function triageAgent(env: Env, repository: string, issue: number) {
  const namespace = env.TRIAGE_AGENT as DurableObjectNamespace<TriageAgent>;
  return getAgentByName<Env, TriageAgent>(namespace, `${repository}#${issue}`);
}

/** One captain agent (conversation, record, and run queue) per issue or pull request of `repository`. */
export function captainAgent(env: Env, repository: string, issue: number) {
  const namespace = env.CAPTAIN_AGENT as DurableObjectNamespace<CaptainAgent>;
  return getAgentByName<Env, CaptainAgent>(namespace, `${repository}#${issue}`);
}

/** One review agent (conversation, sandbox, and run queue) per pull request of `repository`. */
export function reviewAgent(env: Env, repository: string, pr: number) {
  const namespace = env.REVIEW_AGENT as DurableObjectNamespace<ReviewAgent>;
  return getAgentByName<Env, ReviewAgent>(namespace, `${repository}#${pr}`);
}

/** One rebase agent (conversation, sandbox, and run queue) per pull request of `repository`. */
export function rebaseAgent(env: Env, repository: string, pr: number) {
  const namespace = env.REBASE_AGENT as DurableObjectNamespace<RebaseAgent>;
  return getAgentByName<Env, RebaseAgent>(namespace, `${repository}#${pr}`);
}

/**
 * The rebase queue of `repository`, which orders its entries and starts their runs: one Durable
 * Object per repository, named after it, so two repositories' queues never wait on each other.
 */
export function rebaseQueueAgent(
  env: Env,
  repository: string,
): DurableObjectStub<RebaseQueueAgent> {
  const namespace = env.REBASE_QUEUE_AGENT as DurableObjectNamespace<RebaseQueueAgent>;
  return namespace.getByName(repository);
}

/**
 * The repository's runner coordinator, one per repository, keyed by the repository's numeric id
 * rather than its name: the record it writes at dispatch and the one the sandbox route fetches
 * through the verified `repository_id` are then the same object.
 */
export function runnerCoordinator(
  env: Env,
  repositoryId: string | number,
): DurableObjectStub<RunnerCoordinator> {
  const namespace = env.RUNNER_COORDINATOR as DurableObjectNamespace<RunnerCoordinator>;
  return namespace.getByName(String(repositoryId));
}

/**
 * The repository's filing records: one plain Durable Object per repository (no container, no
 * sandbox), which holds its key → issue map, its day's ledger, its boards and its pending opens
 * (`src/filing/agent.ts`).
 */
export function filingAgent(env: Env, repository: string): DurableObjectStub<FilingAgent> {
  const namespace = env.FILING_AGENT as DurableObjectNamespace<FilingAgent>;
  return namespace.getByName(repository);
}

/** One plan agent (conversation, sandbox, and run queue) per direction issue of `repository`. */
export function planAgent(env: Env, repository: string, issue: number) {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return getAgentByName<Env, PlanAgent>(namespace, `${repository}#${issue}`);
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

/**
 * One build agent (conversation, sandbox, and run queue) per planned task of `repository`:
 * `owner/repo#N/tNN`.
 */
export function buildAgent(env: Env, repository: string, issue: number, task: string) {
  const namespace = buildNamespace(env);
  if (!namespace) throw new Error("The Worker has no BUILD_AGENT binding");
  return getAgentByName<Env, BuildAgent>(namespace, `${repository}#${issue}/${task}`);
}
