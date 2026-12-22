/**
 * The rebase queue: one Durable Object per repository the factory serves, named after it (the
 * factory's own in `FACTORY_REPO`'s spelling, `canonicalRepository()` in `src/served.ts`), which
 * orders the pull requests a writer enters with the merge label or a `/merge` comment and runs
 * one entry at a time, so each rebase lands on the default head that includes the previous
 * entry's merge. A plain Durable Object, like `SnapshotRegistry`: it holds no sandbox and no
 * conversation, only t01's ordered entry list (`src/rebase/queue-decision.ts`), and makes the
 * live checks and starts around it:
 *
 * - `add()` checks the labeler's or commenter's write access live before an entry is kept, so
 *   an untrusted label or comment holds no slot, then starts the head entry's run or appends behind it;
 * - `entryDone()` records an end and starts the next entry, idempotently;
 * - `withReview()` takes the head entry over to the review run the rebase workflow handed it
 *   to, which reports the entry's end when GitHub reports the merge's (`merged`, or out of its
 *   queue: `not-merged`);
 * - an entry whose run ended without reporting — its own, or the review run it handed to — is
 *   settled from the Workflows API status, as `run-queue.ts` settles an untracked run, on every
 *   delivery and on an alarm, so one failed run cannot stop the queue.
 */
import { DurableObject } from "cloudflare:workers";
import { filingAgent, rebaseAgent } from "../agents.ts";
import {
  appCredentials,
  createScopedToken,
  hasWriteAccess,
  Octokit,
  parseRepo,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import {
  admit,
  entryEnded,
  MAX_QUEUE_ENTRIES,
  type EndReport,
  type EntryOutcome,
  entryTrigger,
  queueEntry,
  type QueueEntry,
} from "./queue-decision.ts";
import { rebaseRunId, type Trigger } from "./webhook.ts";

/** Durable Object storage: the queue's entry list, oldest first (t01's `QueueState`). */
const ENTRIES_KEY = "entries";
/** Durable Object storage: the head entry's run (`Wait`), or none. */
const WAIT_KEY = "wait";
/** Durable Object storage: the ends the queue recorded, newest first, bounded by `MAX_ENDS`. */
const ENDS_KEY = "ends";
/** How many ends the queue keeps. */
const MAX_ENDS = 20;

/**
 * How often the queue looks at its head entry's run, so a run that ended without reporting is
 * settled within one tick however long the entry would otherwise wait. Cheap: one Workflows API
 * read while the queue holds an entry, nothing while it is empty.
 */
const TICK_MS = 15 * 60_000;

/**
 * The longest a rebase run may take before a `/merge` it answers is overdue: its steps, which
 * rebase, verify, push and hand the pull request to review.
 */
const REBASE_RUN_MS = 2 * 60 * 60_000;

/**
 * The longest a `/merge` waits behind the queue's other entries, each of which may take its own
 * run and the review it hands to.
 */
const REBASE_QUEUE_WAIT_MS = MAX_QUEUE_ENTRIES * 3 * 60 * 60_000;

/** The statuses a Workflow instance has while it may still report. */
const ACTIVE_STATUSES = ["queued", "running", "paused", "waiting", "waitingForPause"] as const;
const ACTIVE = new Set<string>(ACTIVE_STATUSES);

/** A Workflow binding, as the queue reads a run's status through it. */
interface WorkflowBinding {
  get(id: string): Promise<{ status(): Promise<{ status: string }> }>;
}

/** A report that names the run it is about: which Workflow ran it, and its instance id. */
export interface RunRef {
  workflow: "rebase" | "review";
  runId: string;
}

/** The head entry's run: which Workflow runs it, and its instance id. */
interface Wait {
  pr: number;
  workflow: "rebase" | "review";
  runId: string;
}

/** One end the queue recorded, for the log of what it did with each entry. */
interface EndRecord extends EndReport {
  /** When the queue recorded the end, in epoch milliseconds. */
  at: number;
}

/** What a delivery to `add()` did: the queue's answer to the webhook that carried the label. */
export type QueueDisposition =
  /** The entry became the queue's head, and its run started. */
  | "started"
  /** The entry waits behind the head whose run is active. */
  | "queued"
  /** The pull request is already the queue's head or waiting in it: nothing changed. */
  | "duplicate"
  /** The entry was not kept — `reason` says why (the queue is full, or the labeler). */
  | "refused";

export interface QueueAnswer {
  disposition: QueueDisposition;
  /** The entry's run id (`rebaseRunId()`), whether it started or not. */
  id: string;
  /** With `refused`: why. */
  reason?: string;
}

export class RebaseQueueAgent extends DurableObject<Env> {
  /**
   * The repository this queue serves, `owner/repo`: its Durable Object's own name, since
   * `rebaseQueueAgent()` makes one per repository (`getByName(repository)`). So two
   * repositories' queues never wait on each other, and each checks and starts on its own.
   */
  get #repository(): string {
    const name = this.ctx.id.name;
    if (name === undefined) throw new Error("The rebase queue has no repository name");
    return name;
  }

  /**
   * Enters a pull request in the queue: the labeler must be able to push, checked live before
   * the entry is kept, so an untrusted label holds no slot. A pull request already in the queue
   * changes nothing, however often it is labeled again; a queue at its cap refuses the entry;
   * an idle queue starts the entry's run at once, and a busy one appends behind its head.
   *
   * Throws when the live check fails, so a GitHub outage fails the delivery (which the App's
   * deliveries show) instead of silently dropping a maintainer's label.
   */
  async add(trigger: Trigger): Promise<QueueAnswer> {
    const id = rebaseRunId(trigger);
    const entry = queueEntry(trigger);
    // Settle what ended, then decide. A decision that keeps the entry waits for the labeler's
    // live check, which calls GitHub, so it runs outside the input gate and the state is read
    // again after it: two deliveries that check at once cannot both keep their entries.
    const first = await this.ctx.blockConcurrencyWhile(async () => {
      await this.#tick();
      return (await this.#wouldKeep(entry)) ? null : await this.#keep(entry);
    });
    if (first) return first;

    const command = trigger.kind === "merge-command";
    const requester = command ? trigger.commenter : trigger.labeler;
    if (!requester || (command && entry.command === undefined)) {
      return this.#refuse(
        id,
        command
          ? "the delivery does not name the /merge comment and its author"
          : "the delivery does not say who added the label",
      );
    }
    let canPush: boolean;
    try {
      canPush = await this.#canPush(requester, id);
    } catch (error) {
      log(
        "rebase-queue-access-check-failed",
        { queued: id, requester, ...describeError(error) },
        "error",
      );
      throw error;
    }
    if (!canPush) {
      const did = command ? "commented /merge" : "added the label";
      return this.#refuse(id, `${requester}, who ${did}, cannot push to the repository`);
    }
    const answer = await this.ctx.blockConcurrencyWhile(() => this.#keep(entry));
    if (command && (answer.disposition === "started" || answer.disposition === "queued")) {
      await this.#recordCommand(entry, answer.id, "REBASE_WORKFLOW");
    }
    return answer;
  }

  /**
   * Records the `/merge` command this entry came from in the filing object, so the sweep files one
   * whose run never answered it (`overdueCommand()`). A label's entry records nothing: the label
   * is no comment, and the sweep files only a writer's command. `workflow` is the Workflow that
   * runs `run`, which the sweep reads the run's status through: the rebase's own, or the review
   * workflow the rebase handed the entry to. Best effort: a record that cannot be written is
   * logged, and the entry still runs.
   */
  async #recordCommand(entry: QueueEntry, run: string, workflow: string): Promise<void> {
    const comment = entry.command?.commentId;
    if (comment === undefined) return;
    const repo = this.#repository;
    try {
      await filingAgent(this.env, repo).recordCommand({
        repo,
        issue: entry.pr,
        comment,
        run,
        workflow,
        agent: "rebase",
        at: Date.now(),
        limit: REBASE_RUN_MS + REBASE_QUEUE_WAIT_MS,
      });
      log("rebase-queue-command-recorded", { runId: run, pr: entry.pr, comment });
    } catch (error) {
      log("rebase-queue-command-record-failed", { runId: run, ...describeError(error) }, "warn");
    }
  }

  /** Clears the record of `entry`'s `/merge` command, whose entry has ended. Best effort. */
  async #clearCommand(entry: QueueEntry): Promise<void> {
    if (entry.command === undefined) return;
    try {
      await filingAgent(this.env, this.#repository).clearCommand({
        issue: entry.pr,
        comment: entry.command.commentId,
      });
    } catch (error) {
      log("rebase-queue-command-clear-failed", { pr: entry.pr, ...describeError(error) }, "warn");
    }
  }

  /**
   * Takes the head entry over to the review run `runId` the rebase workflow handed it to, so
   * the queue waits for that run's report of what GitHub did with the merge. Idempotent: a
   * retried hand-over names the same run.
   */
  async withReview(pr: number, runId: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const [head] = await this.#entries();
      if (head?.pr !== pr) {
        log("rebase-queue-with-review-late", { pr, runId, head: head?.pr ?? null }, "warn");
        return;
      }
      // The review run is the one that now answers the entry's `/merge`: its record moves to it,
      // under the review workflow the sweep reads its status through, so the sweep judges the run
      // that is still working, not the rebase that handed it over.
      await this.#clearCommand(head);
      await this.#recordCommand(head, runId, "REVIEW_WORKFLOW");
      await this.ctx.storage.put(WAIT_KEY, { pr, workflow: "review", runId } satisfies Wait);
      await this.#arm();
      log("rebase-queue-with-review", { pr, runId });
    });
  }

  /**
   * Records that the head entry's pull request ended `outcome`, and starts the next entry.
   * Idempotent: the head is freed once, and a report that names a run other than the one the
   * queue waits for — a late or replayed one — changes nothing.
   */
  async entryDone(pr: number, outcome: EntryOutcome, run?: RunRef): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const wait = await this.#wait();
      if (run && (wait?.pr !== pr || wait.workflow !== run.workflow || wait.runId !== run.runId)) {
        log("rebase-queue-end-late", { pr, outcome, ...run, waiting: wait ?? null }, "warn");
        return;
      }
      const end = entryEnded(await this.#entries(), { pr, outcome });
      if (end.action === "none") {
        log("rebase-queue-end-late", { pr, outcome, waiting: wait ?? null }, "warn");
        return;
      }
      await this.#recordEnd({ pr, outcome, at: Date.now() });
      await this.#pop();
      await this.#startHead();
    });
  }

  /** Looks at the head entry on the alarm: settle a run that ended without reporting, and try
   * again to start an entry whose start never took. */
  override async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(() => this.#tick());
  }

  /** Whether the queue would keep `entry`: start it, or wait behind the head. */
  async #wouldKeep(entry: QueueEntry): Promise<boolean> {
    const action = admit(await this.#entries(), entry).action;
    return action === "start" || action === "wait";
  }

  /** Applies the admission decision, keeping the entry when it says so, and answers the delivery. */
  async #keep(entry: QueueEntry): Promise<QueueAnswer> {
    const id = rebaseRunId(entry);
    const state = await this.#entries();
    const admission = admit(state, entry);
    switch (admission.action) {
      case "duplicate": {
        const queued = state.find((existing) => existing.pr === entry.pr);
        const existing = queued ? rebaseRunId(queued) : id;
        log("rebase-queue-duplicate", { queued: existing, deliveryId: entry.deliveryId });
        return { disposition: "duplicate", id: existing };
      }
      case "refuse":
        log("rebase-queue-refused", { queued: id, reason: admission.reason });
        return { disposition: "refused", id, reason: admission.reason };
      case "wait":
        await this.ctx.storage.put(ENTRIES_KEY, [...state, entry]);
        await this.#arm();
        log("rebase-queue-waiting", { queued: id, pr: entry.pr, behind: state.length });
        return { disposition: "queued", id };
      case "start":
        await this.ctx.storage.put(ENTRIES_KEY, [entry, ...state]);
        await this.#startHead();
        return { disposition: "started", id };
    }
  }

  /**
   * Settles the head entry's run when it ended without reporting — read from the Workflows API
   * status, as `run-queue.ts` settles an untracked run — and starts an entry whose start never
   * took. Runs on every delivery and on the alarm, so one failed run cannot stop the queue.
   */
  async #tick(): Promise<void> {
    const [head] = await this.#entries();
    if (!head) {
      await this.ctx.storage.delete(WAIT_KEY);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const wait = await this.#wait();
    if (!wait || wait.pr !== head.pr) {
      // A start that never recorded a wait (its call threw): the entry is kept and retried.
      log("rebase-queue-start-retry", { pr: head.pr, deliveryId: head.deliveryId });
      await this.#startHead();
      return;
    }
    const binding =
      wait.workflow === "rebase" ? this.env.REBASE_WORKFLOW : this.env.REVIEW_WORKFLOW;
    const state = await this.#runState(binding, wait.runId);
    if (state === "active" || state === "unknown") {
      await this.#arm();
      return;
    }
    log("rebase-queue-settled", {
      pr: head.pr,
      runId: wait.runId,
      workflow: wait.workflow,
      state,
    });
    await this.#recordEnd({ pr: head.pr, outcome: "failed", at: Date.now() });
    await this.#pop();
    await this.#startHead();
  }

  /**
   * Starts the head entry's run on its pull request's rebase agent, and records the queue's
   * wait for it. A run the agent dropped, or one that already ended (a redelivered label), ends
   * the entry at once as `failed`, freeing the queue for the next.
   */
  async #startHead(): Promise<void> {
    const [head] = await this.#entries();
    if (!head) {
      await this.ctx.storage.delete(WAIT_KEY);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const trigger = entryTrigger(head);
    const runId = rebaseRunId(trigger);
    let disposition: string;
    try {
      ({ disposition } = await (
        await rebaseAgent(this.env, this.#repository, head.pr)
      ).enqueue(trigger));
    } catch (error) {
      // The entry is kept: the alarm and the next delivery try to start it again.
      log("rebase-queue-start-failed", { queued: runId, ...describeError(error) }, "error");
      await this.#arm();
      return;
    }
    log("rebase-queue-run", { queued: runId, pr: head.pr, disposition });
    if (disposition === "dropped") {
      // The agent dropped the trigger; nothing will run or report for this entry.
      await this.#recordEnd({ pr: head.pr, outcome: "failed", at: Date.now() });
      await this.#pop();
      return await this.#startHead();
    }
    if (disposition === "duplicate") {
      // The run exists already: it is live and will report, or it ended without reporting (a
      // redelivery of an old label). The Workflows API tells them apart.
      const state = await this.#runState(this.env.REBASE_WORKFLOW, runId);
      if (state === "ended" || state === "gone") {
        await this.#recordEnd({ pr: head.pr, outcome: "failed", at: Date.now() });
        await this.#pop();
        return await this.#startHead();
      }
    }
    await this.ctx.storage.put(WAIT_KEY, { pr: head.pr, workflow: "rebase", runId } satisfies Wait);
    await this.#arm();
  }

  /**
   * Frees the head entry: the next one becomes the head, or the queue empties. The `/merge` the
   * entry came from is answered now, however it ended, so its record goes.
   */
  async #pop(): Promise<void> {
    const entries = await this.#entries();
    const [head] = entries;
    await this.ctx.storage.put(ENTRIES_KEY, entries.slice(1));
    await this.ctx.storage.delete(WAIT_KEY);
    if (head) await this.#clearCommand(head);
  }

  /** Records `end`, newest first, bounded by `MAX_ENDS`. */
  async #recordEnd(end: EndRecord): Promise<void> {
    log("rebase-queue-ended", { ...end });
    const ends = await this.ctx.storage.get<EndRecord[]>(ENDS_KEY);
    await this.ctx.storage.put(ENDS_KEY, [end, ...(ends ?? [])].slice(0, MAX_ENDS));
  }

  async #entries(): Promise<readonly QueueEntry[]> {
    return (await this.ctx.storage.get<QueueEntry[]>(ENTRIES_KEY)) ?? [];
  }

  async #wait(): Promise<Wait | null> {
    return (await this.ctx.storage.get<Wait>(WAIT_KEY)) ?? null;
  }

  /** Arms the alarm that settles the head entry's run, so the queue never waits past a tick. */
  async #arm(): Promise<void> {
    try {
      await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
    } catch (error) {
      // Logged, not thrown: the next delivery or report arms it again.
      log("rebase-queue-alarm-failed", { ...describeError(error) }, "error");
    }
  }

  #refuse(id: string, reason: string): QueueAnswer {
    log("rebase-queue-refused", { queued: id, reason });
    return { disposition: "refused", id, reason };
  }

  /**
   * Whether `login` can push to the repository, checked live with a token this object holds
   * for this one call and revokes at once. It can only read metadata, which is enough to read a
   * collaborator's permission, and never reaches a sandbox, a Workflow step result, or storage.
   * Throws when the check fails, so a GitHub outage fails the delivery instead of dropping the
   * label.
   */
  async #canPush(login: string, id: string): Promise<boolean> {
    const ref = parseRepo(this.#repository);
    const token = await createScopedToken(appCredentials(this.env), ref, { metadata: "read" });
    try {
      return await hasWriteAccess(new Octokit({ auth: token.token }), ref, login);
    } finally {
      await token.revoke().catch((error: unknown) => {
        log("rebase-queue-token-revoke-failed", { queued: id, ...describeError(error) }, "warn");
      });
    }
  }

  /**
   * A run's state from the Workflows API: `active` while it may still report, `ended` when it
   * finished, `gone` when no instance exists, and `unknown` when the status could not be read
   * and the run might be live. A `gone` run is treated as ended: only a run that never started
   * is gone while the queue waits for it, and that is the queue's to settle.
   */
  async #runState(
    binding: WorkflowBinding,
    runId: string,
  ): Promise<"active" | "ended" | "gone" | "unknown"> {
    try {
      const { status } = await (await binding.get(runId)).status();
      return ACTIVE.has(status) ? "active" : "ended";
    } catch (error) {
      // Past retention, the instance is gone. Any other failure might hide a live run, and the
      // queue must not settle a run it cannot see: the next tick looks again.
      const gone = error instanceof Error && /not.?found/i.test(error.message);
      log("rebase-queue-status-failed", { runId, gone, ...describeError(error) }, "warn");
      return gone ? "gone" : "unknown";
    }
  }
}
