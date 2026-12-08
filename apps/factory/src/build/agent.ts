import type { RunOutcome } from "../plan/schedule.ts";
import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import { runOutcome, type BuildResult, type LiveRun } from "./outcome.ts";
import { applyProgress, type TaskProgress } from "./progress.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { buildRunId, type BuildTrigger } from "./trigger.ts";

/** Durable Object storage: each run's recorded result, by run id. */
const RESULT_PREFIX = "result:";
/** Durable Object storage: the task's progress comment and its runs (`TaskProgress`). */
const PROGRESS_KEY = "progress";

/**
 * The build agent: one instance per planned task (`owner/repo#N/tNN`). Its Durable Object holds
 * the implementer's conversation and sandbox, queues the task's build attempts and fix rounds so
 * they never overlap (see `QueuedSandboxAgent`), and keeps each run's result for the scheduler
 * (`outcome()`).
 */
export class BuildAgent extends QueuedSandboxAgent<BuildTrigger> {
  protected readonly snapshotName = "build";
  protected readonly workflow: string = "BUILD_WORKFLOW";
  protected readonly agentName = "build";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  /** Records how run `runId` ended. Called from its workflow, in a step, before it hands back. */
  async recordResult(runId: string, result: BuildResult): Promise<void> {
    await this.ctx.storage.put(`${RESULT_PREFIX}${runId}`, result);
  }

  /**
   * Records `update` to run `runId` of the task, for its progress comment, and returns the task's
   * record, or null when there is nothing to show (`applyProgress()`). Called from the workflow,
   * in a step; the runs of one task never overlap, so nothing else writes it meanwhile.
   */
  async updateProgress(
    input: Omit<Parameters<typeof applyProgress>[1], "now">,
  ): Promise<TaskProgress | null> {
    const current = (await this.ctx.storage.get<TaskProgress>(PROGRESS_KEY)) ?? null;
    const next = applyProgress(current, { ...input, now: Date.now() });
    if (next) await this.ctx.storage.put(PROGRESS_KEY, next);
    return next;
  }

  /** Records the id of the task's progress comment, once a write created or found it. */
  async setProgressComment(commentId: number): Promise<void> {
    const current = await this.ctx.storage.get<TaskProgress>(PROGRESS_KEY);
    if (current) await this.ctx.storage.put(PROGRESS_KEY, { ...current, commentId });
  }

  /**
   * How run `runId` stands, for the scheduler (`runOutcome()`): its recorded result, else the
   * Workflows API's status. Past retention, or before a queued trigger starts, there is no
   * instance, which reads as `none`. Throws when the status cannot be read, so the advance's step
   * retries instead of guessing.
   */
  async outcome(runId: string): Promise<RunOutcome> {
    const recorded = (await this.ctx.storage.get<BuildResult>(`${RESULT_PREFIX}${runId}`)) ?? null;
    if (recorded) return runOutcome(recorded, { status: "missing" });
    let live: LiveRun;
    try {
      const { status } = await this.getWorkflowStatus(this.workflow, runId);
      const tracked = this.getWorkflow(runId);
      const elapsedMs =
        tracked?.completedAt && tracked.createdAt
          ? tracked.completedAt.getTime() - tracked.createdAt.getTime()
          : null;
      live = { status, elapsedMs };
    } catch (error) {
      if (!(error instanceof Error && /not.?found/i.test(error.message))) throw error;
      live = { status: "missing" };
    }
    return runOutcome(null, live);
  }

  protected repository(): string {
    return this.env.PLAN_REPO;
  }

  protected runId(trigger: BuildTrigger): string {
    return buildRunId(trigger);
  }

  /**
   * Only the scheduler sends triggers, after it recorded them in `status.json`, and the run checks
   * that record again: an event, so a newer attempt replaces a pending older one.
   */
  protected authority(_trigger: BuildTrigger): Authority {
    return { kind: "event" };
  }

  protected describeTrigger(trigger: BuildTrigger): Record<string, unknown> {
    return {
      issue: trigger.issue,
      task: trigger.task,
      trigger: trigger.kind,
      attempt: trigger.attempt,
      ...(trigger.kind === "fix" ? { round: trigger.round, cause: trigger.cause } : {}),
    };
  }
}
