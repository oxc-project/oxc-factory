/**
 * The queue's recorded commands, the pure half: one entry per run, a clear that names one run or
 * one comment, and the rule that decides when a command has had no answer. The queues that record
 * them, and the sweep that files them, are driven in workerd
 * (`workers-test/queues/`, `workers-test/workflows/sweep-idle.test.ts`).
 */
import { describe, expect, it } from "vite-plus/test";
import {
  COMMAND_GRACE_MS,
  commandRecords,
  type CommandRecord,
  overdueCommand,
  withCommand,
  withoutCommand,
} from "./command.ts";

const REPO = "oxc-project/oxc-factory";
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 5, 3, 0);

/** A recorded command, as the review queue writes one, with the fields a test does not name. */
function record(overrides: Partial<CommandRecord> = {}): CommandRecord {
  return {
    repo: REPO,
    issue: 12,
    comment: 900,
    run: "review-12-d1",
    workflow: "WORKFLOW_REVIEW",
    agent: "review",
    at: NOW,
    limit: 2 * HOUR,
    ...overrides,
  };
}

describe("the commands a queue records", () => {
  it("keeps one entry per run, and adds a different run's beside it", () => {
    const first = record();
    const again = withCommand([first], record({ at: NOW + HOUR }));
    expect(again).toHaveLength(1);
    expect(again[0]!.at).toBe(NOW + HOUR);

    const two = withCommand(again, record({ run: "review-12-d2", comment: 901 }));
    expect(two.map((one) => one.run)).toEqual(["review-12-d1", "review-12-d2"]);
  });

  it("clears the record one run names, and leaves the other runs'", () => {
    const records = [record(), record({ run: "review-12-d2", comment: 901 })];
    expect(withoutCommand(records, { run: "review-12-d1" })).toEqual([records[1]]);
    expect(withoutCommand(records, { run: "review-12-d3" })).toEqual(records);
  });

  it("clears the record a comment gave on an issue, and no other", () => {
    const records = [
      record(),
      record({ run: "review-12-d2", comment: 901 }),
      record({ issue: 13, run: "captain-13-d3", comment: 900 }),
    ];
    expect(withoutCommand(records, { issue: 12, comment: 900 })).toEqual([records[1], records[2]]);
  });

  it("clears a /review record by its null comment, and no other null one on another issue", () => {
    const review = record({ comment: null });
    const other = record({ issue: 13, comment: null, run: "review-13-d2" });
    expect(withoutCommand([review, other], { issue: 12, comment: null })).toEqual([other]);
  });

  it("reads back only the entries that name what the sweep needs", () => {
    expect(commandRecords(null)).toEqual([]);
    expect(commandRecords({ run: "review-12-d1" })).toEqual([]);
    expect(commandRecords([{ ...record(), at: "now" }])).toEqual([]);
    expect(commandRecords([{ ...record(), issue: 0 }])).toEqual([]);
    expect(commandRecords([record()])).toEqual([record()]);
  });
});

describe("a command with no answer", () => {
  it("is overdue two hours past its run's own limits, and not before", () => {
    // Its limits are two hours, and the sweep waits two hours past them.
    expect(overdueCommand(record(), NOW + 2 * HOUR, false)).toBe(false);
    expect(overdueCommand(record(), NOW + 2 * HOUR + 1, false)).toBe(false);
    expect(overdueCommand(record(), NOW + 4 * HOUR, false)).toBe(false);
    expect(overdueCommand(record(), NOW + 4 * HOUR + 1, false)).toBe(true);
  });

  it("is never overdue when its run has ended", () => {
    expect(overdueCommand(record(), NOW + 4 * HOUR + 1, true)).toBe(false);
  });

  it("is overdue by its own agent's limits, not another's", () => {
    const captain = record({ run: "captain-12-d1", workflow: "WORKFLOW_CAPTAIN", limit: HOUR });
    expect(overdueCommand(captain, NOW + HOUR + COMMAND_GRACE_MS + 1, false)).toBe(true);
    expect(overdueCommand(record(), NOW + HOUR + COMMAND_GRACE_MS + 1, false)).toBe(false);
  });
});
