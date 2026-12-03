import type { WorkflowStatus } from "agents/workflows";
import { describeError, log } from "./log.ts";
import { SandboxAgent } from "./sandbox-agent.ts";

/** The single queued trigger, run after the active one. A newer trigger replaces it. */
const PENDING_KEY = "pendingTrigger";
const ACTIVE_STATUSES = ["queued", "running", "paused", "waiting", "waitingForPause"] as const;
const ACTIVE = new Set<string>(ACTIVE_STATUSES);

export type Disposition = "started" | "queued" | "duplicate";

/**
 * A sandbox agent whose runs queue: one active and at most one pending, so runs never overlap
 * on its sandbox and the newest request is not lost. One instance per issue (triage) or pull
 * request (review). `T` is the trigger, which is also the Workflow's params.
 */
export abstract class QueuedSandboxAgent<T> extends SandboxAgent {
  /** The Workflow binding the runs use, e.g. `TRIAGE_WORKFLOW`. */
  protected abstract readonly workflow: string;
  /** Prefixes the queue's log events: `<agent>-started`, `<agent>-queued`, ... */
  protected abstract readonly agentName: string;
  /** The Workflow instance id for a trigger; the same trigger always gets the same id. */
  protected abstract runId(trigger: T): string;
  /** What the `<agent>-started` log says about a trigger, besides its run id. */
  protected abstract describeTrigger(trigger: T): Record<string, unknown>;

  /** Starts a run for `trigger`, or queues it behind the active one. */
  async enqueue(trigger: T): Promise<{ disposition: Disposition; id: string }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const id = this.runId(trigger);
      const active = await this.#activeRun();
      const pending = await this.ctx.storage.get<T>(PENDING_KEY);
      if (active === id || (pending && this.runId(pending) === id)) {
        return { disposition: "duplicate", id };
      }
      if (active) {
        await this.ctx.storage.put(PENDING_KEY, trigger);
        log(`${this.agentName}-queued`, {
          runId: active,
          queued: id,
          replaced: pending ? this.runId(pending) : undefined,
        });
        return { disposition: "queued", id };
      }
      // Nothing is running, so any leftover pending trigger is older than this one.
      await this.ctx.storage.delete(PENDING_KEY);
      return { disposition: await this.#start(trigger), id };
    });
  }

  // The Agents SDK has already marked the run done in its tracking table when these run.

  override async onWorkflowComplete(workflowName: string, workflowId: string): Promise<void> {
    if (workflowName === this.workflow) await this.#startPending(workflowId);
  }

  override async onWorkflowError(
    workflowName: string,
    workflowId: string,
    error: string,
  ): Promise<void> {
    if (workflowName !== this.workflow) return;
    log(`${this.agentName}-run-failed`, { runId: workflowId, error }, "warn");
    await this.#startPending(workflowId);
  }

  /**
   * Called by the run that just finished (still running while it reports), so it is excluded.
   * Idempotent: the completion report is a retried workflow step.
   */
  async #startPending(finished: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const pending = await this.ctx.storage.get<T>(PENDING_KEY);
        if (!pending || (await this.#activeRun(finished))) return;
        await this.#start(pending);
        await this.ctx.storage.delete(PENDING_KEY);
      } catch (error) {
        log(
          `${this.agentName}-pending-failed`,
          { runId: finished, ...describeError(error) },
          "error",
        );
      }
    });
  }

  async #start(trigger: T): Promise<Disposition> {
    const id = this.runId(trigger);
    try {
      await this.runWorkflow(this.workflow, trigger, { id });
    } catch (error) {
      // A redelivered webhook, or a run that already finished: GitHub ids are per delivery.
      if (error instanceof Error && /already exists/i.test(error.message)) return "duplicate";
      throw error;
    }
    log(`${this.agentName}-started`, { runId: id, ...this.describeTrigger(trigger) });
    return "started";
  }

  /**
   * The running run, if any, other than `except`. The Agents SDK marks a run done when it
   * reports; terminated runs never report, so each candidate is checked with the Workflows
   * API too.
   */
  async #activeRun(except?: string): Promise<string | null> {
    const { workflows } = this.getWorkflows({
      workflowName: this.workflow,
      status: [...ACTIVE_STATUSES] satisfies WorkflowStatus[],
      limit: 10,
    });
    for (const workflow of workflows) {
      if (workflow.workflowId === except) continue;
      if (await this.#isActive(workflow.workflowId)) return workflow.workflowId;
    }
    return null;
  }

  async #isActive(id: string): Promise<boolean> {
    try {
      const { status } = await this.getWorkflowStatus(this.workflow, id);
      return ACTIVE.has(status);
    } catch (error) {
      // Past retention, the instance is gone, so it is finished. Any other failure might hide
      // a live run, and two runs must never share the sandbox: assume it is still active.
      const gone = error instanceof Error && /not.?found/i.test(error.message);
      log(`${this.agentName}-status-failed`, { runId: id, gone, ...describeError(error) }, "warn");
      return !gone;
    }
  }
}
