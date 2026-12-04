import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { planAuthority, planRunId, type PlanTrigger } from "./webhook.ts";

/**
 * The plan agent: one instance per direction issue (`owner/repo#N`). Its Durable Object holds
 * the planner's conversation and sandbox, and queues the issue's plan and approval runs, so the
 * two never overlap (see `QueuedSandboxAgent`).
 */
export class PlanAgent extends QueuedSandboxAgent<PlanTrigger> {
  protected readonly snapshotName = "plan";
  protected readonly workflow = "PLAN_WORKFLOW";
  protected readonly agentName = "plan";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  protected repository(): string {
    return this.env.PLAN_REPO;
  }

  protected runId(trigger: PlanTrigger): string {
    return planRunId(trigger);
  }

  protected authority(trigger: PlanTrigger): Authority {
    return planAuthority(trigger);
  }

  protected describeTrigger(trigger: PlanTrigger): Record<string, unknown> {
    return { issue: trigger.issue, trigger: trigger.kind };
  }
}
