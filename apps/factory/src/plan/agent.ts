import { repositoryOf } from "../agents.ts";
import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import { inProgressAt, runEnded, type Planning } from "./planning.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { planAuthority, planRunId, type PlanTrigger } from "./webhook.ts";

/** Durable Object storage: the plan runs' start and end times, for `planningAt()`. */
const PLANNING_KEY = "planning";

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

  /** Records that plan run `runId` started. Called from its workflow, in a step. */
  async planStarted(runId: string): Promise<void> {
    const planning: Planning = { runId, startedAt: new Date().toISOString() };
    await this.ctx.storage.put(PLANNING_KEY, planning);
  }

  /** Records that plan run `runId` ended, if it is still the latest. */
  async planEnded(runId: string): Promise<void> {
    const planning = await this.ctx.storage.get<Planning>(PLANNING_KEY);
    if (planning?.runId !== runId || planning.endedAt) return;
    await this.ctx.storage.put(PLANNING_KEY, { ...planning, endedAt: new Date().toISOString() });
  }

  /**
   * The plan run that was in progress at `at` (`inProgressAt()`), or null. A run that has not
   * recorded its end counts only while the Workflows API says it still runs: a terminated run
   * never records its end, and must not block approvals until someone plans again. Its board, if
   * it published one, is still checked against the label's time. Throws when the status cannot
   * be read, so the step retries instead of approving.
   */
  async planningAt(at: string): Promise<string | null> {
    const planning = await this.ctx.storage.get<Planning>(PLANNING_KEY);
    const runId = inProgressAt(planning, at);
    if (runId === null || planning?.endedAt !== undefined) return runId;
    try {
      const { status } = await this.getWorkflowStatus(this.workflow, runId);
      return runEnded(status) ? null : runId;
    } catch (error) {
      // Past retention, the instance is gone, so it has ended.
      if (error instanceof Error && /not.?found/i.test(error.message)) return null;
      throw error;
    }
  }

  /**
   * The repository this issue's runs work on: its instance's own, since the agent is named
   * `${repository}#${issue}` (`planAgent()`). Public, so the run it started reads it from the
   * agent, which is the only place a deployment of several repositories keeps it.
   */
  override repository(): string {
    return repositoryOf(this.name);
  }

  protected runId(trigger: PlanTrigger): string {
    return planRunId(trigger);
  }

  protected authority(trigger: PlanTrigger): Authority {
    return planAuthority(trigger);
  }

  protected describeTrigger(trigger: PlanTrigger): Record<string, unknown> {
    return { issue: trigger.issue, trigger: trigger.kind, labeler: trigger.labeler };
  }
}
