/**
 * The rebase queue's pure decision: what the queue's Durable Object (one per repository) does
 * with a labeled pull request and with an entry that ends. The object holds the ordered entry
 * list, applies this decision, and makes the live checks and starts around it: the labeler's
 * write access before an entry is kept, and each entry's run, one entry at a time, so every
 * rebase lands on the default head that includes the previous entry's merge. Pure, so it is
 * unit-tested.
 */
import type { Trigger } from "./webhook.ts";

/** One pull request in the rebase queue, keyed by its number. */
export interface QueueEntry {
  /** The pull request the entry rebases; one entry per pull request, whatever re-labels arrive. */
  pr: number;
  /** The merge label's delivery id; part of the entry's run id. */
  deliveryId: string;
  /** Who added the merge label; the queue checks their write access before the entry is kept. */
  labeler?: string;
  /**
   * Set when a `/merge` comment entered the pull request rather than the label (an entry stored
   * without it is the label's): the comment's author, whose write access the queue checks
   * before the entry is kept, and its id, which the run and review read live.
   */
  command?: { commenter: string; commentId: number };
}

/** The queue's entries, oldest first: the head entry's run is active, the rest wait their turn. */
export type QueueState = readonly QueueEntry[];

/**
 * Every way an entry can end, each freeing the head of the queue for the next entry: `merged`
 * and `not-merged` are what review reports of the pull request the entry was handed to,
 * `superseded` a branch that moved under the run, `skipped` a pull request that no longer
 * qualifies, and `failed` a run that could not finish.
 */
export const ENTRY_OUTCOMES = ["merged", "not-merged", "superseded", "skipped", "failed"] as const;

export type EntryOutcome = (typeof ENTRY_OUTCOMES)[number];

/** What ended an entry, as the queue is told: which pull request, and how its run ended. */
export interface EndReport {
  pr: number;
  outcome: EntryOutcome;
}

/** At most this many entries in the queue at once; a delivery past the cap is refused. */
export const MAX_QUEUE_ENTRIES = 5;

export type Admission =
  /**
   * The pull request is already the queue's head or waiting in it: a re-label adds nothing and
   * reorders nothing.
   */
  | { action: "duplicate" }
  /** The queue is full; `reason` is what the queue reports about the delivery. */
  | { action: "refuse"; reason: string }
  /** The queue is idle: the entry becomes its head, and its run starts now. */
  | { action: "start" }
  /** The entry waits at the tail, behind the head whose run is active. */
  | { action: "wait" };

/**
 * Decides what a delivery does to the queue: a pull request already in it changes nothing,
 * however often it is labeled again; a queue at the cap refuses the entry outright; and a new
 * pull request starts when the queue is idle and waits behind the head otherwise.
 */
export function admit(state: QueueState, entry: QueueEntry): Admission {
  if (state.some((queued) => queued.pr === entry.pr)) return { action: "duplicate" };
  if (state.length >= MAX_QUEUE_ENTRIES) {
    return {
      action: "refuse",
      reason: `the rebase queue already holds ${state.length} pull requests, its maximum`,
    };
  }
  return state.length === 0 ? { action: "start" } : { action: "wait" };
}

export type EntryEnd =
  /**
   * The pull request is not the queue's head: its entry already ended, or it is still waiting
   * behind another. A waiting entry has no run, so no end can honestly report one; a late report
   * for a pull request that re-entered the queue leaves the new entry alone.
   */
  | { action: "none" }
  /**
   * The head entry ended, freeing the queue for `next`, whose run the object starts now; null
   * when the queue is empty. Whatever the outcome was, the head is freed the same way, so a
   * failed run cannot stop the queue either.
   */
  | { action: "advance"; next: QueueEntry | null };

/** Decides what an entry's end does to the queue: the head is freed for the next entry. */
export function entryEnded(state: QueueState, end: EndReport): EntryEnd {
  // The outcome is the queue's to record for its report; the list mechanics are the same for
  // each of them.
  const [head] = state;
  if (head?.pr !== end.pr) return { action: "none" };
  return { action: "advance", next: state[1] ?? null };
}

/** The queue entry a trigger keeps: the label's adder, or the `/merge` comment and its author. */
export function queueEntry(trigger: Trigger): QueueEntry {
  const entry: QueueEntry = { pr: trigger.pr, deliveryId: trigger.deliveryId };
  if (trigger.kind === "merge-command") {
    if (trigger.commenter && trigger.commentId !== undefined) {
      entry.command = { commenter: trigger.commenter, commentId: trigger.commentId };
    }
  } else if (trigger.labeler) {
    entry.labeler = trigger.labeler;
  }
  return entry;
}

/** The run's trigger for a queue entry: the inverse of `queueEntry()`. */
export function entryTrigger(entry: QueueEntry): Trigger {
  const trigger: Trigger = { pr: entry.pr, kind: "merge-label", deliveryId: entry.deliveryId };
  if (entry.command) {
    trigger.kind = "merge-command";
    trigger.commenter = entry.command.commenter;
    trigger.commentId = entry.command.commentId;
  } else if (entry.labeler) {
    trigger.labeler = entry.labeler;
  }
  return trigger;
}
