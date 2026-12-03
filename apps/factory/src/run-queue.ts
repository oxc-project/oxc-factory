import type { WorkflowStatus } from "agents/workflows";
import { appCredentials, connectApp, hasWriteAccess, parseRepo } from "./github.ts";
import { describeError, log } from "./log.ts";
import { type Authority, decide, retryDelay } from "./run-queue-decision.ts";
import { SandboxAgent } from "./sandbox-agent.ts";

/** The single queued trigger, run after the active one. */
const PENDING_KEY = "pendingTrigger";
/** How many times starting the pending trigger has failed. */
const FAILURES_KEY = "pendingStartFailures";
const ACTIVE_STATUSES = ["queued", "running", "paused", "waiting", "waitingForPause"] as const;
const ACTIVE = new Set<string>(ACTIVE_STATUSES);

/** `dropped`: the trigger was not queued, because it may not displace the pending one. */
export type Disposition = "started" | "queued" | "duplicate" | "dropped";

/**
 * A sandbox agent whose runs queue: one active and at most one pending, so runs never overlap
 * on its sandbox and the newest trusted request is not lost (see `decide()`). One instance per
 * issue (triage) or pull request (review). `T` is the trigger, which is also the Workflow's
 * params.
 */
export abstract class QueuedSandboxAgent<T> extends SandboxAgent {
  /** The Workflow binding the runs use, e.g. `TRIAGE_WORKFLOW`. */
  protected abstract readonly workflow: string;
  /** Prefixes the queue's log events: `<agent>-started`, `<agent>-queued`, ... */
  protected abstract readonly agentName: string;
  /** The repository the runs work on, `owner/repo`, for the live write-access check. */
  protected abstract repository(): string;
  /** The Workflow instance id for a trigger; the same trigger always gets the same id. */
  protected abstract runId(trigger: T): string;
  /** How far the queue may trust a trigger before its run checks it. */
  protected abstract authority(trigger: T): Authority;
  /** What the `<agent>-started` log says about a trigger, besides its run id. */
  protected abstract describeTrigger(trigger: T): Record<string, unknown>;

  /** Starts a run for `trigger`, queues it behind the active one, or drops it. */
  async enqueue(trigger: T): Promise<{ disposition: Disposition; id: string }> {
    const id = this.runId(trigger);
    const authority = this.authority(trigger);
    const first = await this.ctx.blockConcurrencyWhile(() =>
      this.#enqueue(trigger, id, authority.kind),
    );
    if (first) return { disposition: first, id };
    // A command would displace the pending trigger. The check calls GitHub, so it runs outside
    // blockConcurrencyWhile, and the queue is read again after it.
    const canPush = authority.kind === "writer" && (await this.#canPush(authority.login, id));
    const second = await this.ctx.blockConcurrencyWhile(() =>
      this.#enqueue(trigger, id, authority.kind, canPush),
    );
    return { disposition: second ?? "dropped", id };
  }

  /** Applies `decide()`; null when it asks for the live check first. */
  async #enqueue(
    trigger: T,
    id: string,
    authority: Authority["kind"],
    canPush?: boolean,
  ): Promise<Disposition | null> {
    const active = await this.#activeRun();
    const pending = await this.ctx.storage.get<T>(PENDING_KEY);
    const pendingId = pending ? this.runId(pending) : null;
    const decision = decide({ active, pending: pendingId }, id, authority, canPush);
    switch (decision.action) {
      case "duplicate":
        return "duplicate";
      case "check":
        return null;
      case "queue":
        await this.#setPending(trigger);
        log(`${this.agentName}-queued`, {
          runId: active,
          queued: id,
          replaced: decision.replaces ?? undefined,
        });
        return "queued";
      case "keep-pending":
        log(`${this.agentName}-dropped`, { runId: active, dropped: id, pending: pendingId });
        return "dropped";
      case "start": {
        const disposition = await this.#startOrKeep(trigger);
        if (!decision.dropPending || !pending || disposition === "queued") return disposition;
        if (disposition === "started") {
          await this.#clearPending();
          log(`${this.agentName}-pending-replaced`, { runId: id, replaced: pendingId });
        } else {
          // This trigger's run already exists, so nothing runs yet: the pending one may.
          await this.#startPendingNow(pending);
        }
        return disposition;
      }
      case "start-pending": {
        const started = pending ? await this.#startPendingNow(pending) : "duplicate";
        if (started === false) {
          log(`${this.agentName}-dropped`, { dropped: id, pending: pendingId });
          return "dropped";
        }
        // The pending run already existed, so nothing runs yet: this one may start.
        if (started === "duplicate") return this.#startOrKeep(trigger);
        await this.#setPending(trigger);
        log(`${this.agentName}-queued`, { runId: pendingId, queued: id });
        return "queued";
      }
    }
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

  /** Scheduled after a pending trigger fails to start; tries again if nothing is running. */
  async retryPendingStart(): Promise<void> {
    await this.#startPending();
  }

  /**
   * Starts the pending trigger unless a run other than `finished` is active. Called by the run
   * that just finished (still running while it reports), so it is excluded. Idempotent: the
   * completion report is a retried workflow step.
   */
  async #startPending(finished?: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const pending = await this.ctx.storage.get<T>(PENDING_KEY);
        if (!pending || (await this.#activeRun(finished))) return;
        await this.#startPendingNow(pending);
      } catch (error) {
        log(
          `${this.agentName}-pending-failed`,
          { runId: finished, ...describeError(error) },
          "error",
        );
      }
    });
  }

  /**
   * Starts `trigger`, nothing being active or pending. On failure it becomes the pending
   * trigger, to be tried again rather than lost.
   */
  async #startOrKeep(trigger: T): Promise<Disposition> {
    try {
      return await this.#start(trigger);
    } catch (error) {
      await this.#setPending(trigger);
      await this.#startFailed(this.runId(trigger), error);
      return "queued";
    }
  }

  /**
   * Starts `pending`, nothing being active, and clears it; `duplicate` when its run already
   * existed. On failure it stays pending, to be tried again, and this returns false.
   */
  async #startPendingNow(pending: T): Promise<"started" | "duplicate" | false> {
    let disposition: Disposition;
    try {
      disposition = await this.#start(pending);
    } catch (error) {
      await this.#startFailed(this.runId(pending), error);
      return false;
    }
    await this.#clearPending();
    return disposition === "duplicate" ? "duplicate" : "started";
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

  async #setPending(trigger: T): Promise<void> {
    await this.ctx.storage.put(PENDING_KEY, trigger);
    await this.ctx.storage.delete(FAILURES_KEY);
  }

  async #clearPending(): Promise<void> {
    await this.ctx.storage.delete([PENDING_KEY, FAILURES_KEY]);
  }

  /** Counts a failed start of the pending trigger `id`, and schedules the next try. */
  async #startFailed(id: string, error: unknown): Promise<void> {
    const failures = ((await this.ctx.storage.get<number>(FAILURES_KEY)) ?? 0) + 1;
    await this.ctx.storage.put(FAILURES_KEY, failures);
    const delay = retryDelay(failures);
    // Deduplicated, so failures never pile up timers; the retry checks again that nothing runs.
    if (delay !== null) {
      await this.schedule(delay, "retryPendingStart", undefined, { idempotent: true });
    }
    log(
      `${this.agentName}-start-failed`,
      { queued: id, failures, retryIn: delay ?? undefined, ...describeError(error) },
      "error",
    );
  }

  /** Whether `login` can push, checked live; a failed check counts as no. */
  async #canPush(login: string, id: string): Promise<boolean> {
    try {
      const ref = parseRepo(this.repository());
      // Only the Durable Object holds this client, for this one call; never the sandbox.
      const { github } = await connectApp(appCredentials(this.env), ref);
      return await hasWriteAccess(github, ref, login);
    } catch (error) {
      log(
        `${this.agentName}-access-check-failed`,
        { queued: id, login, ...describeError(error) },
        "warn",
      );
      return false;
    }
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
