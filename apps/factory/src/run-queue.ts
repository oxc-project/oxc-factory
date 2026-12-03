import type { WorkflowStatus } from "agents/workflows";
import { appCredentials, createScopedToken, hasWriteAccess, Octokit, parseRepo } from "./github.ts";
import { describeError, log } from "./log.ts";
import { type Authority, decide, retryDelay } from "./run-queue-decision.ts";
import { SandboxAgent } from "./sandbox-agent.ts";

/** The single queued trigger, run after the active one. */
const PENDING_KEY = "pendingTrigger";
/** How many times starting the pending trigger has failed. */
const FAILURES_KEY = "pendingStartFailures";
/** The arrival order of the pending trigger, kept only when it is trusted. */
const PENDING_ORDER_KEY = "pendingOrder";
/** The last arrival order handed out; see `QueueState.pendingNewer`. */
const ORDER_KEY = "triggerOrder";
/**
 * A run this agent started that the Agents SDK does not track: its create succeeded, but the
 * response was lost, so the SDK never recorded it. It still reports when it finishes.
 */
const UNTRACKED_KEY = "untrackedRun";
const ACTIVE_STATUSES = ["queued", "running", "paused", "waiting", "waitingForPause"] as const;
const ACTIVE = new Set<string>(ACTIVE_STATUSES);

/** `dropped`: the trigger was not queued, because it may not take or displace the pending slot. */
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

  /**
   * Starts a run for `trigger`, queues it behind the active one, or drops it. Throws when the
   * live write-access check fails, so the delivery fails visibly instead of being dropped.
   */
  async enqueue(trigger: T): Promise<{ disposition: Disposition; id: string }> {
    const id = this.runId(trigger);
    const authority = this.authority(trigger);
    const first = await this.ctx.blockConcurrencyWhile(async () => {
      const order = ((await this.ctx.storage.get<number>(ORDER_KEY)) ?? 0) + 1;
      await this.ctx.storage.put(ORDER_KEY, order);
      return { order, disposition: await this.#enqueue(trigger, id, authority.kind, order) };
    });
    if (first.disposition) return { disposition: first.disposition, id };
    // A command would take or displace the pending slot. The check calls GitHub, so it runs
    // outside blockConcurrencyWhile, and the queue is read again after it.
    const canPush = authority.kind === "writer" && (await this.#canPush(authority.login, id));
    const second = await this.ctx.blockConcurrencyWhile(() =>
      this.#enqueue(trigger, id, authority.kind, first.order, canPush),
    );
    return { disposition: second ?? "dropped", id };
  }

  /** Applies `decide()`; null when it asks for the live check first. */
  async #enqueue(
    trigger: T,
    id: string,
    authority: Authority["kind"],
    order: number,
    canPush?: boolean,
  ): Promise<Disposition | null> {
    const active = (await this.#activeRun())?.id ?? null;
    const pending = await this.ctx.storage.get<T>(PENDING_KEY);
    const pendingId = pending ? this.runId(pending) : null;
    const pendingOrder = await this.ctx.storage.get<number>(PENDING_ORDER_KEY);
    const pendingNewer = pendingOrder !== undefined && pendingOrder > order;
    const decision = decide({ active, pending: pendingId, pendingNewer }, id, authority, canPush);
    // Its arrival order, kept with it while it is pending, if it is trusted.
    const rank = authority === "event" || canPush === true ? order : undefined;
    switch (decision.action) {
      case "duplicate":
        return "duplicate";
      case "check":
        return null;
      case "queue":
        await this.#setPending(trigger, rank);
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
        const disposition = await this.#startOrKeep(trigger, rank);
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
        if (started === "duplicate") return this.#startOrKeep(trigger, rank);
        await this.#setPending(trigger, rank);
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

  /**
   * Scheduled after a pending trigger fails to start; tries again if nothing is running. The
   * payload only makes each try's timer distinct (see `#startFailed`).
   */
  async retryPendingStart(_attempt?: { failures: number }): Promise<void> {
    await this.#startPending();
  }

  /**
   * Starts the pending trigger unless a run other than `finished` is active. Called by the run
   * that just finished (still running while it reports), so it is excluded. Idempotent: the
   * completion report is a retried workflow step.
   */
  async #startPending(finished?: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      let pending: T | undefined;
      try {
        pending = await this.ctx.storage.get<T>(PENDING_KEY);
        if (!pending) return;
        const active = await this.#activeRun(finished);
        if (!active) {
          await this.#startPendingNow(pending);
        } else if (!active.confirmed) {
          // A confirmed run starts the pending one when it reports. This one's status could not
          // be read, so it may have ended without reporting: try again later.
          await this.#startFailed(
            this.runId(pending),
            new Error(`The status of run ${active.id} could not be read`),
          );
        }
      } catch (error) {
        log(
          `${this.agentName}-pending-failed`,
          { runId: finished, ...describeError(error) },
          "error",
        );
        if (pending) {
          await this.#startFailed(this.runId(pending), error).catch(() => {
            // Logged above; the next completion or trigger tries again.
          });
        }
      }
    });
  }

  /**
   * Starts `trigger`, nothing being active or pending. On failure it becomes the pending
   * trigger, to be tried again rather than lost.
   */
  async #startOrKeep(trigger: T, rank: number | undefined): Promise<Disposition> {
    try {
      return await this.#start(trigger);
    } catch (error) {
      await this.#setPending(trigger, rank);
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
      if (!(error instanceof Error && /already exists/i.test(error.message))) throw error;
      // A redelivered webhook, or a run that already finished: GitHub ids are per delivery.
      if ((await this.#runState(id)) === "finished") return "duplicate";
      // An earlier try created it but lost the response, so the SDK does not track it. It is
      // running: keep it in view so nothing starts beside it.
      await this.ctx.storage.put(UNTRACKED_KEY, id);
      log(`${this.agentName}-adopted`, { runId: id, ...this.describeTrigger(trigger) }, "warn");
      return "started";
    }
    log(`${this.agentName}-started`, { runId: id, ...this.describeTrigger(trigger) });
    return "started";
  }

  /** `rank`: its arrival order if it is trusted, so an older trusted trigger can't replace it. */
  async #setPending(trigger: T, rank: number | undefined): Promise<void> {
    await this.ctx.storage.put(PENDING_KEY, trigger);
    if (rank === undefined) await this.ctx.storage.delete([FAILURES_KEY, PENDING_ORDER_KEY]);
    else {
      await this.ctx.storage.put(PENDING_ORDER_KEY, rank);
      await this.ctx.storage.delete(FAILURES_KEY);
    }
  }

  async #clearPending(): Promise<void> {
    await this.ctx.storage.delete([PENDING_KEY, FAILURES_KEY, PENDING_ORDER_KEY]);
  }

  /** Counts a failed start of the pending trigger `id`, and schedules the next try. */
  async #startFailed(id: string, error: unknown): Promise<void> {
    const failures = ((await this.ctx.storage.get<number>(FAILURES_KEY)) ?? 0) + 1;
    await this.ctx.storage.put(FAILURES_KEY, failures);
    const delay = retryDelay(failures);
    // Deduplicated per try, so one try never sets two timers. The payload must differ per try:
    // a retry that fails again schedules the next one from inside its own job, which an
    // identical payload would dedupe onto and then delete when the job ends.
    if (delay !== null) {
      await this.schedule(delay, "retryPendingStart", { failures }, { idempotent: true });
    }
    log(
      `${this.agentName}-start-failed`,
      { queued: id, failures, retryIn: delay ?? undefined, ...describeError(error) },
      "error",
    );
  }

  /**
   * Whether `login` can push, checked live. Throws when the check fails, so a GitHub outage
   * fails the delivery (which the relay shows) instead of silently dropping a maintainer's
   * command.
   */
  async #canPush(login: string, id: string): Promise<boolean> {
    try {
      const ref = parseRepo(this.repository());
      // Only the Durable Object holds this token, for this one call; never the sandbox. It can
      // only read metadata, which is enough to read a collaborator's permission.
      const token = await createScopedToken(appCredentials(this.env), ref, { metadata: "read" });
      try {
        return await hasWriteAccess(new Octokit({ auth: token.token }), ref, login);
      } finally {
        await token.revoke().catch((error: unknown) => {
          log(
            `${this.agentName}-token-revoke-failed`,
            { queued: id, ...describeError(error) },
            "warn",
          );
        });
      }
    } catch (error) {
      log(
        `${this.agentName}-access-check-failed`,
        { queued: id, login, ...describeError(error) },
        "error",
      );
      throw error;
    }
  }

  /**
   * The running run, if any, other than `except`; `confirmed` is false when its status could
   * not be read and it is only assumed to run. The Agents SDK marks a run done when it
   * reports; terminated runs never report, so each candidate is checked with the Workflows API
   * too. A run the SDK lost track of (`UNTRACKED_KEY`) is a candidate as well.
   */
  async #activeRun(except?: string): Promise<{ id: string; confirmed: boolean } | null> {
    const { workflows } = this.getWorkflows({
      workflowName: this.workflow,
      status: [...ACTIVE_STATUSES] satisfies WorkflowStatus[],
      limit: 10,
    });
    const ids = workflows.map((workflow) => workflow.workflowId);
    const untracked = await this.ctx.storage.get<string>(UNTRACKED_KEY);
    if (untracked === except) await this.ctx.storage.delete(UNTRACKED_KEY);
    else if (untracked && !ids.includes(untracked)) ids.push(untracked);
    for (const id of ids) {
      if (id === except) continue;
      const state = await this.#runState(id);
      if (state !== "finished") return { id, confirmed: state === "active" };
      if (id === untracked) await this.ctx.storage.delete(UNTRACKED_KEY);
    }
    return null;
  }

  /** `unknown` when the status could not be read and the run might be live. */
  async #runState(id: string): Promise<"active" | "finished" | "unknown"> {
    try {
      const { status } = await this.getWorkflowStatus(this.workflow, id);
      return ACTIVE.has(status) ? "active" : "finished";
    } catch (error) {
      // Past retention, the instance is gone, so it is finished. Any other failure might hide
      // a live run, and two runs must never share the sandbox: callers treat it as active.
      const gone = error instanceof Error && /not.?found/i.test(error.message);
      log(`${this.agentName}-status-failed`, { runId: id, gone, ...describeError(error) }, "warn");
      return gone ? "finished" : "unknown";
    }
  }
}
