import { describe, expect, it } from "vite-plus/test";
import { BUG_HAND_OFF, BUMP_HAND_OFF } from "../plan/implement.ts";
import type { BoardTip } from "../plan/merged.ts";
import { BOARD_BATCH, boardCounts, countOpenBoards } from "./boards.ts";

/** `approval.json` as the factory writes it, approved by `by`. */
function approval(by: string): string {
  return JSON.stringify({
    approved_sha: "a".repeat(40),
    by,
    event_id: 1,
    at: "2026-01-01T00:00:00Z",
  });
}

/** `status.json`'s text with `state`; the cap reads nothing else of it. */
function status(state: string): string {
  return JSON.stringify({ version: 1, board_sha: "a".repeat(40), state, tasks: [] });
}

/** A board the bug hand-off approved, whose build runs and whose issue is open: it counts. */
const OPEN = {
  approval: approval(BUG_HAND_OFF),
  status: status("building"),
  issueOpen: true,
};

describe("boardCounts", () => {
  it("counts a board the bug hand-off approved, unfinished, whose issue is open", () => {
    expect(boardCounts(OPEN)).toBe(true);
    expect(boardCounts({ ...OPEN, status: status("ready") })).toBe(true);
    expect(boardCounts({ ...OPEN, status: status("fixing") })).toBe(true);
  });

  it("counts a board with no status.json, as an unfinished one", () => {
    expect(boardCounts({ ...OPEN, status: null })).toBe(true);
  });

  it("counts a board stopped on a person", () => {
    // Its build waits for someone, but the board is not finished: the cap is about unfinished
    // boards, not busy ones.
    expect(boardCounts({ ...OPEN, status: status("needs-person") })).toBe(true);
  });

  it("never counts a finished board", () => {
    expect(boardCounts({ ...OPEN, status: status("done") })).toBe(false);
  });

  it("never counts a board whose issue closed", () => {
    expect(boardCounts({ ...OPEN, issueOpen: false })).toBe(false);
    expect(boardCounts({ ...OPEN, issueOpen: false, status: null })).toBe(false);
  });

  it("never counts a board a person approved", () => {
    // A writer's approval names them, and a bump board's names the weekly upgrade: only the bug
    // hand-off's own boards are the fast path's.
    expect(boardCounts({ ...OPEN, approval: approval("maintainer") })).toBe(false);
    expect(boardCounts({ ...OPEN, approval: approval(BUMP_HAND_OFF) })).toBe(false);
  });

  it("never counts a board with no approval.json, or one the factory did not write", () => {
    expect(boardCounts({ ...OPEN, approval: null })).toBe(false);
    expect(boardCounts({ ...OPEN, approval: "" })).toBe(false);
    expect(boardCounts({ ...OPEN, approval: "[]" })).toBe(false);
    expect(boardCounts({ ...OPEN, approval: JSON.stringify({ by: BUG_HAND_OFF }) })).toBe(false);
  });
});

/** `count` board tips, as `boardTips()` lists them. */
function tips(count: number): BoardTip[] {
  return Array.from({ length: count }, (_, index) => ({
    issue: index + 1,
    tip: `tip-${index + 1}`,
  }));
}

describe("countOpenBoards", () => {
  it("reads every board and counts the ones that do, below the cap", async () => {
    const read: string[] = [];
    const open = await countOpenBoards(tips(4), 10, async (tip) => {
      read.push(tip.tip);
      return tip.issue !== 2;
    });
    expect(open).toBe(3);
    expect(read).toEqual(["tip-1", "tip-2", "tip-3", "tip-4"]);
  });

  it("stops after the batch that reaches the cap", async () => {
    // One batch is five boards, three of them counting: a cap of two is reached in the first
    // batch, so the ten boards after it cost nothing.
    const read: string[] = [];
    const open = await countOpenBoards(tips(BOARD_BATCH + 10), 2, async (tip) => {
      read.push(tip.tip);
      return tip.issue <= 3;
    });
    expect(open).toBe(3);
    expect(read).toHaveLength(BOARD_BATCH);
  });

  it("counts nothing when the repository has no boards", async () => {
    expect(await countOpenBoards([], 5, async () => true)).toBe(0);
  });
});
