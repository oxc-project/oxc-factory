import { describe, expect, it } from "vite-plus/test";
import { MAX_CAPTAIN_HISTORY_COMMITS, captainHistoryDepth } from "./limits.ts";

describe("captainHistoryDepth", () => {
  it("fetches the commits the turn asked for", () => {
    expect(captainHistoryDepth(1)).toBe(1);
    expect(captainHistoryDepth(200)).toBe(200);
    expect(captainHistoryDepth(MAX_CAPTAIN_HISTORY_COMMITS)).toBe(MAX_CAPTAIN_HISTORY_COMMITS);
  });

  it("bounds a turn that asks for more history than the factory allows", () => {
    expect(captainHistoryDepth(MAX_CAPTAIN_HISTORY_COMMITS + 1)).toBe(MAX_CAPTAIN_HISTORY_COMMITS);
    expect(captainHistoryDepth(1_000_000)).toBe(MAX_CAPTAIN_HISTORY_COMMITS);
    expect(captainHistoryDepth(Number.POSITIVE_INFINITY)).toBe(MAX_CAPTAIN_HISTORY_COMMITS);
    expect(captainHistoryDepth(Number.NaN)).toBe(MAX_CAPTAIN_HISTORY_COMMITS);
  });

  it("asks git for at least one commit, so a bad count fetches rather than fails", () => {
    expect(captainHistoryDepth(0)).toBe(1);
    expect(captainHistoryDepth(-20)).toBe(1);
    expect(captainHistoryDepth(2.7)).toBe(2);
  });
});
