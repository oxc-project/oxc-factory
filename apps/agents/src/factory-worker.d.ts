/**
 * What this app uses of the factory's Worker (`apps/factory/src/index.ts`), for the type checker
 * only. The factory is checked in its own package against its own `Env`; this app's checker sees
 * this boundary instead of the factory's sources, whose global types differ from Void's.
 */
import type { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";

type AgentClass = new (ctx: DurableObjectState, env: never) => DurableObject<never>;
// oxlint-disable-next-line typescript/no-explicit-any -- matches `indexed()`'s mixin constructor
type WorkflowClass = new (ctx: ExecutionContext, env: any) => WorkflowEntrypoint<never, never>;

export declare const TriageAgent: AgentClass;
export declare const ReviewAgent: AgentClass;
export declare const CaptainAgent: AgentClass;
export declare const PlanAgent: AgentClass;
export declare const BuildAgent: AgentClass;
export declare const RebaseAgent: AgentClass;
export declare const RebaseQueueAgent: AgentClass;
export declare const FilingAgent: AgentClass;
export declare const SnapshotRegistry: AgentClass;
export declare const RunnerCoordinator: AgentClass;

export declare const TriageWorkflow: WorkflowClass;
export declare const ReviewWorkflow: WorkflowClass;
export declare const CaptainWorkflow: WorkflowClass;
export declare const PlanWorkflow: WorkflowClass;
export declare const BuildWorkflow: WorkflowClass;
export declare const RebaseWorkflow: WorkflowClass;
export declare const WeeklyWorkflow: WorkflowClass;
export declare const SweepWorkflow: WorkflowClass;

/** The factory's Worker handlers: its router and its cron dispatch. */
declare const worker: {
  fetch(request: Request, env: unknown): Promise<Response>;
  scheduled(controller: ScheduledController, env: unknown): Promise<void>;
};
export default worker;
