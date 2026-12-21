import { repositoryOf } from "../agents.ts";
import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { failedRunsAfter, triageRunId, triggerAuthority, type Trigger } from "./webhook.ts";

/** The issue's runs that failed in a row, newest last (`failedRunsAfter()`). */
const FAILED_RUNS_KEY = "failedRuns";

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

  /**
   * The repository this issue's runs work on: its instance's own, since the agent is named
   * `${repository}#${issue}` (`triageAgent()`). Public, so the run it started reads it from the
   * agent, which is the only place a deployment of several repositories keeps it.
   */
  override repository(): string {
    return repositoryOf(this.name);
  }

  /** How many of the issue's runs failed in a row, which caps `comment` triggers (`MAX_FAILED_RUNS`). */
  async failedRuns(): Promise<number> {
    return ((await this.ctx.storage.get<string[]>(FAILED_RUNS_KEY)) ?? []).length;
  }

  /**
   * Records how run `runId` ended: a failure adds it to the issue's failed runs in a row, and any
   * other end clears them. Idempotent, so a retried step records it once.
   */
  async recordRunEnd(runId: string, failed: boolean): Promise<void> {
    const previous = (await this.ctx.storage.get<string[]>(FAILED_RUNS_KEY)) ?? [];
    await this.ctx.storage.put(FAILED_RUNS_KEY, failedRunsAfter(previous, runId, failed));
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
