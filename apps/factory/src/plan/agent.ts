import { appCredentials, createScopedToken, Octokit, parseRepo } from "../github.ts";
import { describeError, log } from "../log.ts";
import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent, type Disposition } from "../run-queue.ts";
import { readLabeled } from "./direction.ts";
import { inProgressAt, type Planning } from "./planning.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { planAuthority, planRunId, triggerLabel, type PlanTrigger } from "./webhook.ts";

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

  /**
   * Reads who last added the trigger's label from the issue's events, never from the webhook
   * payload, then queues the trigger with them as its labeler, whose write access the queue
   * checks live when the pending slot is at stake. Throws when GitHub cannot be read, so the
   * delivery fails visibly instead of being dropped.
   */
  override async enqueue(trigger: PlanTrigger): Promise<{ disposition: Disposition; id: string }> {
    const ref = parseRepo(this.repository());
    let labeler: string | undefined;
    try {
      // Only the Durable Object holds this token, for this one read; never the sandbox. It can
      // only read metadata and issues, which is enough to read the issue's events.
      const token = await createScopedToken(appCredentials(this.env), ref, {
        metadata: "read",
        issues: "read",
      });
      try {
        const labeled = await readLabeled(
          new Octokit({ auth: token.token }),
          ref,
          trigger.issue,
          triggerLabel(trigger.kind),
        );
        labeler = labeled && !labeled.bot && labeled.actor ? labeled.actor : undefined;
      } finally {
        await token.revoke().catch((error: unknown) => {
          log(
            "plan-token-revoke-failed",
            { issue: trigger.issue, ...describeError(error) },
            "warn",
          );
        });
      }
    } catch (error) {
      log("plan-labeler-check-failed", { issue: trigger.issue, ...describeError(error) }, "error");
      throw error;
    }
    return super.enqueue({ ...trigger, labeler });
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

  /** The plan run that was in progress at `at` (`inProgressAt()`), or null. */
  async planningAt(at: string): Promise<string | null> {
    return inProgressAt(await this.ctx.storage.get<Planning>(PLANNING_KEY), at);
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
    return { issue: trigger.issue, trigger: trigger.kind, labeler: trigger.labeler };
  }
}
