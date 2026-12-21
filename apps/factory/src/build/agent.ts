import type { PrepareStepContext, TurnConfig, TurnContext } from "@cloudflare/think";
import { BUILD_MODELS, fallbackFirst } from "../model.ts";
import type { RunOutcome } from "../plan/schedule.ts";
import { repositoryOf } from "../agents.ts";
import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import type { TurnSteps } from "./budget.ts";
import {
  legacyOutcome,
  runOutcome,
  type BuildResult,
  type LiveRun,
  type RunRecord,
} from "./outcome.ts";
import { applyProgress, runBaseOf, type TaskProgress } from "./progress.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { recordedReport, type BuildReport, type RecordedReport } from "./report.ts";
import { buildRunId, type LegacyBuildTrigger } from "./trigger.ts";

/** Durable Object storage: each run's recorded result, by run id. */
const RESULT_PREFIX = "result:";
/** Durable Object storage: the task's progress comment and its runs (`TaskProgress`). */
const PROGRESS_KEY = "progress";
/** Durable Object storage: the implementer's report for each head it produced, by commit. */
const REPORT_PREFIX = "report:";
/** Durable Object storage: the newest turn's budget and the steps it started (`TurnSteps`). */
const TURN_STEPS_KEY = "turnSteps";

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
  /** The code default the run's models come from when the factory names none (`src/model.ts`). */
  protected override readonly codeModels = BUILD_MODELS;

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  /**
   * Sets the step budget of the next turn (`build/budget.ts`) and starts its step count. Called
   * from the workflow, in a step, before each `step.prompt`: `step.prompt` takes no `maxSteps`,
   * so `beforeTurn()` reads it from here. Started here, not in `beforeTurn()`, so a turn Think
   * runs again after a restart keeps its count instead of starting over or keeping an older turn's.
   */
  async setStepBudget(budget: number, onFallback = false): Promise<void> {
    const turn: TurnSteps = { steps: 0, budget, ...(onFallback ? { fallbackFirst: true } : {}) };
    await this.ctx.storage.put(TURN_STEPS_KEY, turn);
  }

  /**
   * The newest turn's budget and the steps it started, as Think numbered them (`beforeStep()`), or
   * null before any budget was set. The task's runs never overlap and run one turn at a time, so
   * the workflow reads its own turn here, in the step right after the prompt.
   */
  async turnSteps(): Promise<TurnSteps | null> {
    return (await this.ctx.storage.get<TurnSteps>(TURN_STEPS_KEY)) ?? null;
  }

  /**
   * Caps the turn at the budget the workflow set. A turn Think runs again after a restart gets the
   * whole budget again, so it can take up to twice its budget; its count only rises, so running
   * out is still read as such. A turn the workflow set to run on the fallback first
   * (`continueOnFallback()`) gets the run's resolved models (`models`, from `prepare()`) in that
   * order.
   */
  override async beforeTurn(ctx?: TurnContext): Promise<TurnConfig> {
    const config = await super.beforeTurn(ctx);
    const turn = await this.turnSteps();
    return {
      ...config,
      maxSteps: turn?.budget ?? this.maxSteps,
      ...(turn?.fallbackFirst ? { model: this.modelFor(fallbackFirst(this.models)) } : {}),
    };
  }

  /**
   * Counts the turn's steps, for `turnSteps()`: before each model call, with Think's own step
   * number, the one it compares with `maxSteps` to leave only the report tool. Counted here rather
   * than in `onStepEnd()`, which Think calls for the last step only as the turn ends, after the
   * submission that the workflow waits on is settled.
   */
  override async beforeStep(ctx: PrepareStepContext): Promise<void> {
    const current = await this.turnSteps();
    if (current && ctx.stepNumber + 1 > current.steps) {
      await this.ctx.storage.put(TURN_STEPS_KEY, { ...current, steps: ctx.stepNumber + 1 });
    }
  }

  /** Whether run `runId` recorded how it ended (`recordResult()`). */
  async hasResult(runId: string): Promise<boolean> {
    return (await this.ctx.storage.get(`${RESULT_PREFIX}${runId}`)) !== undefined;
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

  /**
   * Records the implementer's own report for head `head`, the commit its pull-request step
   * produced, capped (`recordedReport()`), so a later fix round's prompt shows what it built and
   * why. The factory's own record of the report, never the pull request's body, which a writer can
   * edit. Called from the workflow, in its pull-request step.
   */
  async recordReport(head: string, report: BuildReport): Promise<void> {
    await this.ctx.storage.put(`${REPORT_PREFIX}${head}`, recordedReport(report));
  }

  /**
   * The implementer's report for head `head`, or null when the factory kept none (a head built
   * before it recorded one). Read by a fix round's load, for the head the review asked to change.
   */
  async report(head: string): Promise<RecordedReport | null> {
    return (await this.ctx.storage.get<RecordedReport>(`${REPORT_PREFIX}${head}`)) ?? null;
  }

  /** The task's progress record, for the issue's builds comment that another task's run writes. */
  async readProgress(): Promise<TaskProgress | null> {
    return (await this.ctx.storage.get<TaskProgress>(PROGRESS_KEY)) ?? null;
  }

  /** Records the id of the issue's builds comment, once a write of this task's created or found it. */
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
    const progress = (await this.ctx.storage.get<TaskProgress>(PROGRESS_KEY)) ?? null;
    // The legacy id is read only when the new one shows nothing, so a failed read of it never
    // fails an advance whose run is known.
    if (current.recorded || current.live.status !== "missing") {
      return this.#based(runOutcome(current.recorded, current.live), runBaseOf(progress, runId));
    }
    const legacy = await this.#run(legacyRunId);
    const createdAt = this.getWorkflow(legacyRunId)?.createdAt?.getTime() ?? null;
    const proven =
      (progress?.approvedSha === board && progress.runs.some((run) => run.runId === legacyRunId)) ||
      (createdAt !== null && Number.isFinite(approvedAt) && createdAt > approvedAt);
    return this.#based(legacyOutcome(current, legacy, proven), runBaseOf(progress, legacyRunId));
  }

  /**
   * `outcome` with the commit its run was based on (`RunProgress.baseSha`, from the task's
   * progress record), which the scheduler reads to judge a gate failure by that commit's own
   * checks (`RunOutcome.failed.base`): a failure the record holds no base for keeps none.
   */
  #based(outcome: RunOutcome, base: string | null): RunOutcome {
    if (outcome.kind !== "failed" || base === null) return outcome;
    return { ...outcome, base };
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

  /**
   * The repository this task's runs work on: its instance's own, since the agent is named
   * `${repository}#${issue}/${task}` (`buildAgent()`). Public, so the run it started reads it
   * from the agent, which is the only place a deployment of several repositories keeps it.
   */
  override repository(): string {
    return repositoryOf(this.name);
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
