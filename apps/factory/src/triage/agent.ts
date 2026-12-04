import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { triageRunId, triggerAuthority, type Trigger } from "./webhook.ts";

/**
 * The triage agent: one instance per issue (`owner/repo#N`). Its Durable Object holds the
 * issue's model conversation and sandbox, and queues the issue's runs (see
 * `QueuedSandboxAgent`).
 */
export class TriageAgent extends QueuedSandboxAgent<Trigger> {
  protected readonly snapshotName = "triage";
  protected readonly workflow = "TRIAGE_WORKFLOW";
  protected readonly agentName = "triage";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  protected repository(): string {
    return this.env.TRIAGE_REPO;
  }

  protected runId(trigger: Trigger): string {
    return triageRunId(trigger);
  }

  protected authority(trigger: Trigger): Authority {
    return triggerAuthority(trigger);
  }

  protected describeTrigger(trigger: Trigger): Record<string, unknown> {
    return { issue: trigger.issue, trigger: trigger.kind };
  }
}
