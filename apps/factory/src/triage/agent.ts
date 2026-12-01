import type { WorkflowStatus } from "agents/workflows";
import { describeError, log } from "../log.ts";
import { SandboxAgent } from "../sandbox-agent.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { triageRunId, type Trigger } from "./webhook.ts";

const WORKFLOW = "TRIAGE_WORKFLOW";
/** The single queued trigger, run after the active one. A newer trigger replaces it. */
const PENDING_KEY = "pendingTrigger";
const ACTIVE_STATUSES = ["queued", "running", "paused", "waiting", "waitingForPause"] as const;
const ACTIVE = new Set<string>(ACTIVE_STATUSES);

export type Disposition = "started" | "queued" | "duplicate";

/**
 * The triage agent: one instance per issue (`owner/repo#N`). Its Durable Object holds the
 * issue's model conversation and sandbox, and queues the issue's runs: one active and at most
 * one pending, so runs on an issue never overlap and the newest request is not lost.
 */
export class TriageAgent extends SandboxAgent {
  protected readonly snapshotName = "triage";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  /** Starts a run for `trigger`, or queues it behind the active one. */
  async enqueue(trigger: Trigger): Promise<{ disposition: Disposition; id: string }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const id = triageRunId(trigger);
      const active = await this.#activeRun();
      const pending = await this.ctx.storage.get<Trigger>(PENDING_KEY);
      if (active === id || (pending && triageRunId(pending) === id)) {
        return { disposition: "duplicate", id };
      }
      if (active) {
        await this.ctx.storage.put(PENDING_KEY, trigger);
        log("triage-queued", {
          runId: active,
          queued: id,
          replaced: pending ? triageRunId(pending) : undefined,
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
    if (workflowName === WORKFLOW) await this.#startPending(workflowId);
  }

  override async onWorkflowError(
    workflowName: string,
    workflowId: string,
    error: string,
  ): Promise<void> {
    if (workflowName !== WORKFLOW) return;
    log("triage-run-failed", { runId: workflowId, error }, "warn");
    await this.#startPending(workflowId);
  }

  /**
   * Called by the run that just finished (still running while it reports), so it is excluded.
   * Idempotent: the completion report is a retried workflow step.
   */
  async #startPending(finished: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const pending = await this.ctx.storage.get<Trigger>(PENDING_KEY);
        if (!pending || (await this.#activeRun(finished))) return;
        await this.#start(pending);
        await this.ctx.storage.delete(PENDING_KEY);
      } catch (error) {
        log("triage-pending-failed", { runId: finished, ...describeError(error) }, "error");
      }
    });
  }

  async #start(trigger: Trigger): Promise<Disposition> {
    const id = triageRunId(trigger);
    try {
      await this.runWorkflow(WORKFLOW, trigger, { id });
    } catch (error) {
      // A redelivered webhook, or a run that already finished: GitHub ids are per delivery.
      if (error instanceof Error && /already exists/i.test(error.message)) return "duplicate";
      throw error;
    }
    log("triage-started", { runId: id, issue: trigger.issue, trigger: trigger.kind });
    return "started";
  }

  /**
   * The issue's running triage, if any, other than `except`. The Agents SDK marks a run done
   * when it reports; terminated runs never report, so each candidate is checked with the
   * Workflows API too.
   */
  async #activeRun(except?: string): Promise<string | null> {
    const { workflows } = this.getWorkflows({
      workflowName: WORKFLOW,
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
      const { status } = await this.getWorkflowStatus(WORKFLOW, id);
      return ACTIVE.has(status);
    } catch (error) {
      // Past retention, the instance is gone, so it is finished. Any other failure might hide
      // a live run, and two runs must never share the sandbox: assume it is still active.
      const gone = error instanceof Error && /not.?found/i.test(error.message);
      log("triage-status-failed", { runId: id, gone, ...describeError(error) }, "warn");
      return !gone;
    }
  }
}
