import type { RunOutcome } from "../plan/schedule.ts";
import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import {
  legacyOutcome,
  runOutcome,
  type BuildResult,
  type LiveRun,
  type RunRecord,
} from "./outcome.ts";
import { applyProgress, type TaskProgress } from "./progress.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { buildRunId, type LegacyBuildTrigger } from "./trigger.ts";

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
export class BuildAgent extends QueuedSandboxAgent<LegacyBuildTrigger> {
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
   * How the task's current run stands, for the scheduler: `runId` on board revision `board`, its
   * recorded result, else the Workflows API's status. Past retention, or before a queued trigger
   * starts, there is no instance, which reads as `none`. `legacyRunId` is the same attempt's id
   * from before runs were named by revision, read as `legacyOutcome()` says: a legacy run that
   * ended counts only when it ran on `board`, which the task's progress record shows, or which
   * its start after `board` was approved (`approvedAt`, epoch milliseconds) implies, since only
   * the scheduler of the board approved last dispatches. Throws when a status cannot be read, so
   * the advance's step retries instead of guessing.
   */
  async outcome(
    runId: string,
    board: string,
    legacyRunId: string,
    approvedAt: number,
  ): Promise<RunOutcome> {
    const current = await this.#run(runId);
    // The legacy id is read only when the new one shows nothing, so a failed read of it never
    // fails an advance whose run is known.
    if (current.recorded || current.live.status !== "missing") {
      return runOutcome(current.recorded, current.live);
    }
    const legacy = await this.#run(legacyRunId);
    const progress = (await this.ctx.storage.get<TaskProgress>(PROGRESS_KEY)) ?? null;
    const createdAt = this.getWorkflow(legacyRunId)?.createdAt?.getTime() ?? null;
    const proven =
      (progress?.approvedSha === board && progress.runs.some((run) => run.runId === legacyRunId)) ||
      (createdAt !== null && Number.isFinite(approvedAt) && createdAt > approvedAt);
    return legacyOutcome(current, legacy, proven);
  }

  /** Run `runId`'s recorded result, and its Workflow's status when it recorded none. */
  async #run(runId: string): Promise<RunRecord> {
    const recorded = (await this.ctx.storage.get<BuildResult>(`${RESULT_PREFIX}${runId}`)) ?? null;
    if (recorded) return { recorded, live: { status: "missing" } };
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
    return { recorded: null, live };
  }

  protected repository(): string {
    return this.env.PLAN_REPO;
  }

  protected runId(trigger: LegacyBuildTrigger): string {
    return buildRunId(trigger);
  }

  /**
   * Only the scheduler sends triggers, after it recorded them in `status.json`, and the run checks
   * that record again: an event, so a newer attempt replaces a pending older one.
   */
  protected authority(_trigger: LegacyBuildTrigger): Authority {
    return { kind: "event" };
  }

  protected describeTrigger(trigger: LegacyBuildTrigger): Record<string, unknown> {
    return {
      issue: trigger.issue,
      task: trigger.task,
      trigger: trigger.kind,
      attempt: trigger.attempt,
      ...(trigger.kind === "fix" ? { round: trigger.round, cause: trigger.cause } : {}),
    };
  }
}
