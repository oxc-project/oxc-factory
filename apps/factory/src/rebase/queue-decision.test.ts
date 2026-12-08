import { describe, expect, it } from "vite-plus/test";
import {
  admit,
  ENTRY_OUTCOMES,
  entryEnded,
  entryTrigger,
  MAX_QUEUE_ENTRIES,
  queueEntry,
  type QueueEntry,
} from "./queue-decision.ts";

function entry(pr: number): QueueEntry {
  return { pr, deliveryId: `delivery-${pr}`, labeler: "alice" };
}

describe("admit", () => {
  it("starts an entry on an idle queue, and queues one behind the running head", () => {
    expect(admit([], entry(15))).toEqual({ action: "start" });
    expect(admit([entry(15)], entry(16))).toEqual({ action: "wait" });
    expect(admit([entry(15), entry(16)], entry(17))).toEqual({ action: "wait" });
  });

  it("adds nothing for a pull request already active or queued, however often it is labeled", () => {
    const state = [entry(15), entry(16)];
    // Even a fresh delivery, which a re-label brings: the order never changes.
    const relabeled = { ...entry(15), deliveryId: "another-delivery" };
    expect(admit(state, relabeled)).toEqual({ action: "duplicate" });
    expect(admit(state, entry(16))).toEqual({ action: "duplicate" });
  });

  it("refuses a delivery past the cap, with a reason to report", () => {
    const state = Array.from({ length: MAX_QUEUE_ENTRIES }, (_, index) => entry(100 + index));
    expect(admit(state, entry(200))).toEqual({
      action: "refuse",
      reason: `the rebase queue already holds ${MAX_QUEUE_ENTRIES} pull requests, its maximum`,
    });
    // The pull requests already in the queue are duplicates still, cap or no cap.
    expect(admit(state, entry(100))).toEqual({ action: "duplicate" });
  });
});

describe("entryEnded", () => {
  it("frees the head of the queue for the next entry on every end state", () => {
    for (const outcome of ENTRY_OUTCOMES) {
      const state = [entry(15), entry(16), entry(17)];
      expect(entryEnded(state, { pr: 15, outcome })).toEqual({
        action: "advance",
        next: entry(16),
      });
    }
  });

  it("empties the queue when its only entry ends", () => {
    for (const outcome of ENTRY_OUTCOMES) {
      expect(entryEnded([entry(15)], { pr: 15, outcome })).toEqual({
        action: "advance",
        next: null,
      });
    }
  });

  it("changes nothing for a pull request the queue no longer holds at its head", () => {
    expect(entryEnded([], { pr: 15, outcome: "merged" })).toEqual({ action: "none" });
    // A late report, retried after the entry it was about already ended.
    expect(entryEnded([entry(16)], { pr: 15, outcome: "merged" })).toEqual({ action: "none" });
    // A waiting entry has no run to report an end; one that re-entered stays queued.
    expect(entryEnded([entry(16), entry(15)], { pr: 15, outcome: "merged" })).toEqual({
      action: "none",
    });
  });
});

describe("queueEntry and entryTrigger", () => {
  it("keep a label entry's adder and a /merge entry's comment, and give the trigger back", () => {
    const label = { pr: 15, kind: "merge-label" as const, deliveryId: "d1", labeler: "alice" };
    expect(queueEntry(label)).toEqual({ pr: 15, deliveryId: "d1", labeler: "alice" });
    expect(entryTrigger(queueEntry(label))).toEqual(label);
    const command = {
      pr: 16,
      kind: "merge-command" as const,
      deliveryId: "d2",
      commenter: "bob",
      commentId: 901,
    };
    expect(queueEntry(command)).toEqual({
      pr: 16,
      deliveryId: "d2",
      command: { commenter: "bob", commentId: 901 },
    });
    expect(entryTrigger(queueEntry(command))).toEqual(command);
  });

  it("reads an entry stored before the command as the label's", () => {
    expect(entryTrigger({ pr: 15, deliveryId: "d1", labeler: "alice" }).kind).toBe("merge-label");
  });
});
