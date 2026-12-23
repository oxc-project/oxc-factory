/**
 * The run queue that every agent with a sandbox is built on: one active run, at most one pending,
 * kept and retried when its start fails.
 */
import type { WorkflowStatus } from "agents/workflows";
import { filingAgent } from "./agents.ts";
import { appCredentials, createScopedToken, hasWriteAccess, Octokit, parseRepo } from "./github.ts";
import { describeError, log } from "./log.ts";
import { type Authority, decide, needsLiveCheck, retryDelay } from "./run-queue-decision.ts";
import { SandboxAgent } from "./sandbox-agent.ts";
import { readStatusState, recordStatusEvent, type StatusStore } from "./status/owner.ts";
import type { StatusEvent, StatusState } from "./status/events.ts";

/** The single queued trigger, run after the active one. */
const PENDING_KEY = "pendingTrigger";
/** How many times starting the pending trigger has failed. */
const FAILURES_KEY = "pendingStartFailures";
/**
 * How many times the pending trigger has waited on a run whose status could not be read.
 * Counted apart from `FAILURES_KEY`, because no start was tried.
 */
const STATUS_RETRIES_KEY = "pendingStatusRetries";
/** The arrival order of the pending trigger, kept only when it is trusted. */
const PENDING_ORDER_KEY = "pendingOrder";
/** The last arrival order handed out; see `QueueState.pendingNewer`. */
const ORDER_KEY = "triggerOrder";
/**
 * A run this agent started that the Agents SDK does not track: its create succeeded, but the
 * response was lost, so the SDK never recorded it. It still reports when it finishes.
 */
const UNTRACKED_KEY = "untrackedRun";
/**
 * A run that reported an error but may still be going: the engine wakes a run whose turn timed
 * out when the turn's event arrives, so its error is not its end. The queue keeps it in view
 * until the Workflows API says it ended, so nothing starts beside it.
 */
const ERRORED_KEY = "erroredRun";
const ACTIVE_STATUSES = ["queued", "running", "paused", "waiting", "waitingForPause"] as const;
const ACTIVE = new Set<string>(ACTIVE_STATUSES);

/** `dropped`: the trigger was not queued, because it may not take or displace the pending slot. */
export type Disposition = "started" | "queued" | "duplicate" | "dropped";

/**
 * `enqueueIfIdle()`'s answer: `started`, `busy` (an active or pending run holds the queue, so
 * nothing was started or queued), or `duplicate` (its run already exists and finished).
 */
export type IdleDisposition = "started" | "busy" | "duplicate";

/**
 * What `#enqueue()` decided, and the status boundaries the decision makes true: a trigger that now
 * waits, and one whose wait is over because a newer trigger replaced it or its run had finished.
 * `enqueue()` records them once the queue's block has ended, never inside it.
 */
interface Enqueued {
  disposition: Disposition;
  events: StatusEvent[];
}

/**
 * The trigger's run already exists, but its status could not be read: it may be running, or it
 * may have finished. It is kept in view (`UNTRACKED_KEY`) so nothing starts beside it.
 */
class RunStateUnknown extends Error {}

/** The run `ERRORED_KEY` holds, and how many timers have looked for its end already. */
interface ErroredRun {
  id: string;
  tries: number;
}

/**
 * What `retryPendingStart` was scheduled for: a failed start, a status that could not be read,
 * or a run that reported an error and may still be going. The payload only makes each try's
 * timer distinct (see `#scheduleRetry`).
 */
type RetryAttempt =
  | { failures: number }
  | { statusRetries: number }
  | { errored: string; at: number };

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
  /** The repository the runs work on, `owner/repo`, for the live permission check. */
  protected abstract repository(): string;
  /** The Workflow instance id for a trigger; the same trigger always gets the same id. */
  protected abstract runId(trigger: T): string;
  /** How far the queue may trust a trigger before its run checks it. */
  protected abstract authority(trigger: T): Authority;
  /** What the `<agent>-started` log says about a trigger, besides its run id. */
  protected abstract describeTrigger(trigger: T): Record<string, unknown>;

  /**
   * How long a command this queue takes may go unanswered before the sweep files it, in
   * milliseconds: its run's own timeouts plus the wait for a slot in the queue, as this agent
   * defines them (`commandLimitMs` of `./review/agent.ts` and `./captain/agent.ts`). Null, the
   * default, when the queue records no commands: triage and plan take no command, so they record
   * nothing (`commandOf()`).
   */
  protected readonly commandLimitMs: number | null = null;

  /**
   * The command `trigger` carries, when it is one a writer gave: the issue or pull request it was
   * given on, and the comment that gave it (null when the trigger names none, as a `/review`
   * does). Null when the trigger is no command, so it is never recorded.
   */
  protected commandOf(_trigger: T): { issue: number; comment: number | null } | null {
    return null;
  }

  /**
   * The status boundary a trigger shows while it waits for a slot, before its run starts: its agent
   * and the phase its line names (`status/events.ts`). Null, the default, when this queue's comment
   * shows no such boundary; the review queue is the one that does (t06).
   */
  protected queuedStatus(_trigger: T): { agent: string; phase: string } | null {
    return null;
  }

  /**
   * Records one run boundary in this object's status owner (`recordStatusEvent()` in
   * `status/owner.ts`): it needs the storage alone, so no GitHub client and no step result, and
   * the queue and `enqueue()` call it outside any Workflow step (t05, t06). Two records at once
   * are serialized by the object's `blockConcurrencyWhile`, so neither boundary is lost.
   */
  async recordStatusEvent(event: StatusEvent): Promise<void> {
    await recordStatusEvent(this.#statusStore(), event);
  }

  /**
   * The state this object's status owner holds, which a Workflow step's write reads as its
   * `StatusReader` (`StatusOwner` in `status/owner.ts`).
   */
  async statusState(): Promise<StatusState> {
    return await readStatusState(this.#statusStore());
  }

  /** The owner's store in this object: its storage, and the object's own concurrency guard. */
  #statusStore(): StatusStore {
    return {
      get: async <T>(key: string) => await this.ctx.storage.get<T>(key),
      put: async <T>(key: string, value: T) => await this.ctx.storage.put<T>(key, value),
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) =>
        await this.ctx.blockConcurrencyWhile(fn),
    };
  }

  /**
   * Starts a run for `trigger`, queues it behind the active one, or drops it. Throws when the
   * live permission check fails, so the delivery fails visibly instead of being dropped.
   */
  async enqueue(trigger: T): Promise<{ disposition: Disposition; id: string }> {
    const id = this.runId(trigger);
    const authority = this.authority(trigger);
    const first = await this.ctx.blockConcurrencyWhile(async () => {
      const order = ((await this.ctx.storage.get<number>(ORDER_KEY)) ?? 0) + 1;
      await this.ctx.storage.put(ORDER_KEY, order);
      return { order, decided: await this.#enqueue(trigger, id, authority.kind, order) };
    });
    if (first.decided) {
      await this.#recordStatusEvents(first.decided.events);
      await this.#recordCommand(trigger, id, authority, first.decided.disposition);
      return { disposition: first.decided.disposition, id };
    }
    // A command would take or displace the pending slot. The check calls GitHub, so it runs
    // outside blockConcurrencyWhile, and the queue is read again after it.
    let canPush = false;
    if (authority.kind === "writer" || authority.kind === "maintainer") {
      try {
        canPush = await this.canPush(authority.login, id);
      } catch (error) {
        // A pending run stuck after a failed start would have started before this command's
        // check; it still starts while GitHub's permission API fails.
        await this.#startPending();
        throw error;
      }
    }
    const second = await this.ctx.blockConcurrencyWhile(() =>
      this.#enqueue(trigger, id, authority.kind, first.order, canPush),
    );
    const decided = second ?? { disposition: "dropped" as Disposition, events: [] };
    await this.#recordStatusEvents(decided.events);
    await this.#recordCommand(trigger, id, authority, decided.disposition, canPush);
    return { disposition: decided.disposition, id };
  }

  /**
   * The boundary `trigger` shows while it waits for a slot (`queuedStatus()`), or null when this
   * queue records none. Recorded by `enqueue()` once the queue's block ended, so no storage call
   * runs inside it, and the run's first step replaces it.
   */
  #queuedEvent(trigger: T, at: string): StatusEvent | null {
    const queued = this.queuedStatus(trigger);
    if (queued === null) return null;
    return {
      runId: this.runId(trigger),
      agent: queued.agent,
      kind: "phase",
      phase: queued.phase,
      at,
    };
  }

  /**
   * The boundary that ends `trigger`'s wait, so a queued line never outlives its run: a newer
   * trigger replaced it, or its run had already finished.
   */
  #endedWait(trigger: T, at: string): StatusEvent | null {
    const queued = this.queuedStatus(trigger);
    if (queued === null) return null;
    return { runId: this.runId(trigger), agent: queued.agent, kind: "ended", at };
  }

  /**
   * Records the boundaries a queue decision makes true, outside the queue's own block: best effort,
   * so a failed record is logged and never fails the delivery, which the comment catches up on.
   */
  async #recordStatusEvents(events: readonly StatusEvent[]): Promise<void> {
    for (const event of events) {
      try {
        await this.recordStatusEvent(event);
      } catch (error) {
        log(
          `${this.agentName}-status-record-failed`,
          { runId: event.runId, ...describeError(error) },
          "warn",
        );
      }
    }
  }

  /**
   * Records `trigger`'s command in the filing object, when this queue records commands
   * (`commandLimitMs`), the trigger is one (`commandOf()`), its author could give it (the live
   * check said yes, or was not needed), and the queue took it. The sweep files a command whose run
   * never answers it; the run's end clears the record (`#clearCommand()`). Best effort: a record
   * that cannot be written is logged, and the command still runs.
   */
  async #recordCommand(
    trigger: T,
    run: string,
    authority: Authority,
    disposition: Disposition,
    canPush?: boolean,
  ): Promise<void> {
    const limit = this.commandLimitMs;
    if (limit === null) return;
    if (!needsLiveCheck(authority.kind) || canPush === false) return;
    if (disposition !== "started" && disposition !== "queued") return;
    const command = this.commandOf(trigger);
    if (command === null) return;
    const repo = this.repository();
    try {
      await filingAgent(this.env, repo).recordCommand({
        repo,
        issue: command.issue,
        comment: command.comment,
        run,
        workflow: this.workflow,
        agent: this.agentName,
        at: Date.now(),
        limit,
      });
      log(`${this.agentName}-command-recorded`, {
        runId: run,
        issue: command.issue,
        comment: command.comment,
      });
    } catch (error) {
      log(
        `${this.agentName}-command-record-failed`,
        { runId: run, ...describeError(error) },
        "warn",
      );
    }
  }

  /**
   * Clears the record of run `run`, which has ended: it answered its command, or it did not and
   * the sweep files that. Best effort, for the same reason as `#recordCommand()`.
   */
  async #clearCommand(run: string): Promise<void> {
    if (this.commandLimitMs === null) return;
    try {
      const cleared = await filingAgent(this.env, this.repository()).clearCommand({ run });
      if (cleared > 0) log(`${this.agentName}-command-cleared`, { runId: run });
    } catch (error) {
      log(
        `${this.agentName}-command-clear-failed`,
        { runId: run, ...describeError(error) },
        "warn",
      );
    }
  }

  /**
   * Starts `trigger` only when the queue is idle: no run active, none pending. One decision
   * inside `blockConcurrencyWhile`, so a caller that must not queue anything — a fan-out that
   * wakes every open board after a merge (`plan/merged.ts`) — neither takes the pending slot nor
   * is dropped by one; the queue answers `busy` instead. Nothing is queued on its behalf: the run
   * that holds the queue ends by advancing its board anyway.
   */
  async enqueueIfIdle(trigger: T): Promise<IdleDisposition> {
    const id = this.runId(trigger);
    const idle = await this.ctx.blockConcurrencyWhile(async (): Promise<IdleDisposition> => {
      if (await this.#activeRun()) return "busy";
      if (await this.ctx.storage.get<T>(PENDING_KEY)) return "busy";
      try {
        return (await this.#start(trigger)) === "duplicate" ? "duplicate" : "started";
      } catch (error) {
        // Its run exists, but its status could not be read: it may be live, so never start a
        // second one beside it.
        if (error instanceof RunStateUnknown) {
          log(`${this.agentName}-idle-unknown`, { runId: id, ...describeError(error) }, "warn");
          return "busy";
        }
        throw error;
      }
    });
    // Its run already finished, so a wait it never had would stay on the comment: end it.
    const ended = idle === "duplicate" ? this.#endedWait(trigger, new Date().toISOString()) : null;
    if (ended !== null) await this.#recordStatusEvents([ended]);
    return idle;
  }

  /** Applies `decide()`; null when it asks for the live check first. */
  async #enqueue(
    trigger: T,
    id: string,
    authority: Authority["kind"],
    order: number,
    canPush?: boolean,
  ): Promise<Enqueued | null> {
    const at = () => new Date().toISOString();
    const activeRun = await this.#activeRun();
    const active = activeRun?.id ?? null;
    const pending = await this.ctx.storage.get<T>(PENDING_KEY);
    const pendingId = pending ? this.runId(pending) : null;
    const pendingOrder = await this.ctx.storage.get<number>(PENDING_ORDER_KEY);
    const pendingNewer = pendingOrder !== undefined && pendingOrder > order;
    const decision = decide({ active, pending: pendingId, pendingNewer }, id, authority, canPush);
    // Its arrival order, kept with it while it is pending, unless it is known to be untrusted.
    // A command that starts on an idle queue was never checked, so it keeps its order too: an
    // older command whose check ends later must not replace it.
    const rank =
      authority === "event" || (needsLiveCheck(authority) && canPush !== false) ? order : undefined;
    switch (decision.action) {
      case "duplicate":
        // The trigger is the run going or the one waiting (a redelivery, a retried hand-over): its
        // line is still true, so nothing ends.
        return { disposition: "duplicate", events: [] };
      case "check":
        return null;
      case "queue": {
        await this.#setPending(trigger, rank);
        log(`${this.agentName}-queued`, {
          runId: active,
          queued: id,
          replaced: decision.replaces ?? undefined,
        });
        // A confirmed run starts the pending one when it reports. One that reported an error
        // reports nothing more, and one whose status could not be read may have ended without
        // reporting: look again later for both.
        if (activeRun?.errored) await this.#retryErrored(activeRun.id);
        else if (activeRun && !activeRun.confirmed) await this.#retryStatusLater(activeRun.id);
        // A trigger whose wait this one replaced no longer waits: its line ends with the wait.
        return {
          disposition: "queued",
          events: this.#waits([
            pending && decision.replaces === pendingId ? this.#endedWait(pending, at()) : null,
            this.#queuedEvent(trigger, at()),
          ]),
        };
      }
      case "keep-pending":
        log(`${this.agentName}-dropped`, { runId: active, dropped: id, pending: pendingId });
        return { disposition: "dropped", events: [] };
      case "start": {
        if (!decision.dropPending || !pending) return this.#started(trigger, rank, at());
        let disposition: Disposition;
        try {
          disposition = await this.#start(trigger);
        } catch (error) {
          if (!(error instanceof RunStateUnknown)) {
            await this.#setPending(trigger, rank);
            await this.#startFailed(id, error);
            return {
              disposition: "queued",
              events: this.#waits([this.#queuedEvent(trigger, at())]),
            };
          }
          // This trigger's run exists and may have finished (a redelivery), so it must not
          // replace the pending trigger. That one starts once the run is seen to have ended. Its
          // own line stays: a run whose status could not be read may be the one going.
          await this.#retryStatusLater(id);
          return { disposition: "duplicate", events: [] };
        }
        if (disposition === "started") {
          await this.#clearPending();
          log(`${this.agentName}-pending-replaced`, { runId: id, replaced: pendingId });
          return { disposition, events: this.#waits([this.#endedWait(pending, at())]) };
        }
        // This trigger's run already exists, so nothing runs yet: the pending one may.
        const next = await this.#startPendingNow(pending);
        return {
          disposition,
          events: this.#waits([
            this.#endedWait(trigger, at()),
            next === "duplicate" ? this.#endedWait(pending, at()) : null,
          ]),
        };
      }
      case "start-pending": {
        const started = pending ? await this.#startPendingNow(pending) : "duplicate";
        if (started === false || !decision.queueAfter) {
          log(`${this.agentName}-dropped`, { dropped: id, pending: pendingId });
          return { disposition: "dropped", events: [] };
        }
        // The pending run already existed, so nothing runs yet: this one may start.
        if (started === "duplicate") {
          const kept = await this.#startOrKeep(trigger, rank);
          return {
            disposition: kept,
            events: this.#waits([
              pending ? this.#endedWait(pending, at()) : null,
              kept === "duplicate" ? this.#endedWait(trigger, at()) : null,
            ]),
          };
        }
        await this.#setPending(trigger, rank);
        log(`${this.agentName}-queued`, { runId: pendingId, queued: id });
        return { disposition: "queued", events: this.#waits([this.#queuedEvent(trigger, at())]) };
      }
    }
  }

  /** The boundaries that are not null, in the order the decision made them true. */
  #waits(events: readonly (StatusEvent | null)[]): StatusEvent[] {
    return events.filter((event): event is StatusEvent => event !== null);
  }

  /**
   * `#startOrKeep()`'s decision, with its boundary: a run that already finished ends the wait, and
   * a start that failed leaves the trigger waiting, which its queued line shows.
   */
  async #started(trigger: T, rank: number | undefined, at: string): Promise<Enqueued> {
    const disposition = await this.#startOrKeep(trigger, rank);
    return {
      disposition,
      events: this.#waits([
        disposition === "duplicate"
          ? this.#endedWait(trigger, at)
          : disposition === "queued"
            ? this.#queuedEvent(trigger, at)
            : null,
      ]),
    };
  }

  // The Agents SDK has already marked the run done in its tracking table when these run.

  override async onWorkflowComplete(workflowName: string, workflowId: string): Promise<void> {
    if (workflowName !== this.workflow) return;
    await this.#clearCommand(workflowId);
    await this.#startPending(workflowId);
  }

  override async onWorkflowError(
    workflowName: string,
    workflowId: string,
    error: string,
  ): Promise<void> {
    if (workflowName !== this.workflow) return;
    log(`${this.agentName}-run-failed`, { runId: workflowId, error }, "warn");
    // First, before the filing call: that is remote, and a trigger arriving during it would
    // otherwise see an idle queue. The run may still be going, so it is not excluded here: the
    // queue waits until the Workflows API says it ended.
    await this.ctx.storage.put(ERRORED_KEY, { id: workflowId, tries: 0 } satisfies ErroredRun);
    await this.#clearCommand(workflowId);
    await this.#startPending();
  }

  /**
   * Scheduled after a pending trigger fails to start, or while it waits on a run whose status
   * could not be read or which reported an error; tries again if nothing is running. The
   * payload only makes each try's timer distinct (see `#scheduleRetry`).
   */
  async retryPendingStart(_attempt?: RetryAttempt): Promise<void> {
    await this.#startPending();
  }

  /**
   * Starts the pending trigger unless a run other than `finished` is active. Called by the run
   * that just finished (still running while it reports), so it is excluded. Idempotent: the
   * completion report is a retried workflow step.
   */
  async #startPending(finished?: string): Promise<void> {
    const ended = await this.ctx.blockConcurrencyWhile(async (): Promise<StatusEvent | null> => {
      let pending: T | undefined;
      try {
        pending = await this.ctx.storage.get<T>(PENDING_KEY);
        if (!pending) return null;
        const active = await this.#activeRun(finished);
        if (!active) {
          // Its run had already finished, so its wait is over with no run to say so.
          if ((await this.#startPendingNow(pending)) === "duplicate") {
            return this.#endedWait(pending, new Date().toISOString());
          }
        } else if (active.errored) {
          // It reported an error, which a run does once, and it may still be going: only a
          // timer notices when it ends.
          await this.#retryErrored(active.id);
        } else if (!active.confirmed) {
          // A confirmed run starts the pending one when it reports. This one's status could not
          // be read, so it may have ended without reporting: look again later.
          await this.#retryStatusLater(active.id);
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
      return null;
    });
    if (ended !== null) await this.#recordStatusEvents([ended]);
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
      if (error instanceof RunStateUnknown) await this.#retryStatusLater(this.runId(trigger));
      else await this.#startFailed(this.runId(trigger), error);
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
      if (error instanceof RunStateUnknown) await this.#retryStatusLater(this.runId(pending));
      else await this.#startFailed(this.runId(pending), error);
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
      const state = await this.#runState(id);
      if (state === "finished") return "duplicate";
      // Either an earlier try created it but lost the response, so the SDK does not track it,
      // or its status could not be read. Keep it in view so nothing starts beside it.
      await this.ctx.storage.put(UNTRACKED_KEY, id);
      if (state === "unknown") {
        // It may have finished: it is not adopted as started, so the caller keeps the pending
        // trigger, which starts once the run is seen to have ended.
        throw new RunStateUnknown(`Run ${id} exists, but its status could not be read`);
      }
      log(`${this.agentName}-adopted`, { runId: id, ...this.describeTrigger(trigger) }, "warn");
      return "started";
    }
    log(`${this.agentName}-started`, { runId: id, ...this.describeTrigger(trigger) });
    return "started";
  }

  /** `rank`: its arrival order if it is trusted, so an older trusted trigger can't replace it. */
  async #setPending(trigger: T, rank: number | undefined): Promise<void> {
    await this.ctx.storage.put(PENDING_KEY, trigger);
    if (rank === undefined) {
      await this.ctx.storage.delete([FAILURES_KEY, STATUS_RETRIES_KEY, PENDING_ORDER_KEY]);
    } else {
      await this.ctx.storage.put(PENDING_ORDER_KEY, rank);
      await this.ctx.storage.delete([FAILURES_KEY, STATUS_RETRIES_KEY]);
    }
  }

  async #clearPending(): Promise<void> {
    await this.ctx.storage.delete([
      PENDING_KEY,
      FAILURES_KEY,
      STATUS_RETRIES_KEY,
      PENDING_ORDER_KEY,
    ]);
  }

  /** Counts a failed start of the pending trigger `id`, and schedules the next try. */
  async #startFailed(id: string, error: unknown): Promise<void> {
    const failures = ((await this.ctx.storage.get<number>(FAILURES_KEY)) ?? 0) + 1;
    await this.ctx.storage.put(FAILURES_KEY, failures);
    const delay = retryDelay(failures);
    log(
      `${this.agentName}-start-failed`,
      { queued: id, failures, retryIn: delay ?? undefined, ...describeError(error) },
      "error",
    );
    await this.#scheduleRetry(delay, { failures });
  }

  /**
   * Schedules another look at the pending trigger, which waits on run `id` that reported an
   * error and may still be going. No start was tried, so it does not count as a failed start,
   * and it never gives up: a run that is still active is looked at again, at most hourly.
   */
  async #retryErrored(id: string): Promise<void> {
    const stored = await this.ctx.storage.get<ErroredRun>(ERRORED_KEY);
    const tries = (stored?.tries ?? 0) + 1;
    await this.ctx.storage.put(ERRORED_KEY, { id, tries } satisfies ErroredRun);
    const delay = retryDelay(tries) ?? 3600;
    log(`${this.agentName}-errored-wait`, { runId: id, tries, retryIn: delay }, "warn");
    await this.#scheduleRetry(delay, { errored: id, at: Date.now() });
  }

  /**
   * Schedules another look at the pending trigger, which waits on run `id` whose status could
   * not be read. No start was tried, so it does not count as a failed start.
   */
  async #retryStatusLater(id: string): Promise<void> {
    const statusRetries = ((await this.ctx.storage.get<number>(STATUS_RETRIES_KEY)) ?? 0) + 1;
    await this.ctx.storage.put(STATUS_RETRIES_KEY, statusRetries);
    const delay = retryDelay(statusRetries);
    log(
      `${this.agentName}-status-unknown`,
      { runId: id, statusRetries, retryIn: delay ?? undefined },
      "warn",
    );
    await this.#scheduleRetry(delay, { statusRetries });
  }

  /**
   * Schedules `retryPendingStart` in `delay` seconds, unless `delay` is null. Never throws: a
   * failed schedule is logged, and the next completion or trigger tries again. Deduplicated per
   * try, so one try never sets two timers. The payload must differ per try: a retry that fails
   * again schedules the next one from inside its own job, which an identical payload would
   * dedupe onto and then delete when the job ends.
   */
  async #scheduleRetry(delay: number | null, attempt: RetryAttempt): Promise<void> {
    if (delay === null) return;
    try {
      await this.schedule(delay, "retryPendingStart", attempt, { idempotent: true });
    } catch (error) {
      log(`${this.agentName}-schedule-failed`, { ...attempt, ...describeError(error) }, "error");
    }
  }

  /**
   * Whether `login` may give the trigger's command, checked live: the writer check
   * (`hasWriteAccess()`) every agent but the captain uses. A subclass may override it to ask
   * for something else, as the captain does with `mayAskCaptain()` (`maintain`, `admin` or an
   * organization member); an
   * override creates and revokes its own token, as this one does. Throws when the check fails,
   * so a GitHub outage fails the delivery (which the relay shows) instead of silently dropping
   * a maintainer's command.
   */
  protected async canPush(login: string, id: string): Promise<boolean> {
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
   * not be read and it is only assumed to run, and `errored` is true when the run reported an
   * error and may still be going. The Agents SDK marks a run done when it reports, which an
   * error also does; terminated runs never report, so each candidate is checked with the
   * Workflows API too. A run the SDK lost track of (`UNTRACKED_KEY`) and one that reported an
   * error (`ERRORED_KEY`) are candidates as well. A confirmed run is preferred to one whose
   * status could not be read.
   */
  async #activeRun(
    except?: string,
  ): Promise<{ id: string; confirmed: boolean; errored: boolean } | null> {
    const { workflows } = this.getWorkflows({
      workflowName: this.workflow,
      status: [...ACTIVE_STATUSES] satisfies WorkflowStatus[],
      limit: 10,
    });
    const ids = workflows.map((workflow) => workflow.workflowId);
    const untracked = await this.ctx.storage.get<string>(UNTRACKED_KEY);
    if (untracked === except) await this.ctx.storage.delete(UNTRACKED_KEY);
    else if (untracked && !ids.includes(untracked)) ids.push(untracked);
    const erroredRun = await this.ctx.storage.get<ErroredRun>(ERRORED_KEY);
    const errored = erroredRun?.id;
    if (errored === except) await this.ctx.storage.delete(ERRORED_KEY);
    else if (errored && !ids.includes(errored)) ids.push(errored);
    let unconfirmed: string | null = null;
    for (const id of ids) {
      if (id === except) continue;
      const state = await this.#runState(id);
      if (state === "active") return { id, confirmed: true, errored: id === errored };
      if (state === "unknown") unconfirmed ??= id;
      else {
        if (id === untracked) await this.ctx.storage.delete(UNTRACKED_KEY);
        if (id === errored) await this.ctx.storage.delete(ERRORED_KEY);
      }
    }
    return unconfirmed === null
      ? null
      : { id: unconfirmed, confirmed: false, errored: unconfirmed === errored };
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
