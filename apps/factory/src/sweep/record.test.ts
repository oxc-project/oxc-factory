import { describe, expect, it } from "vite-plus/test";
import { recordMainRead, type MainRead, type MainRecord } from "../filing/main.ts";
import { sweepMainRead } from "./record.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
/** The tick the sweep reports its read for, as `event.payload.tick` gives it. */
const TICK = Date.UTC(2026, 0, 5, 3, 0);
const HOUR = 3_600_000;

/** A read of the default branch's current head (`SHA`) saying `state`, for `now`. */
function read(state: MainRead["state"], overrides: Partial<MainRead> = {}): MainRead {
  return { head: SHA, sha: SHA, state, reader: "sweep", now: TICK, ...overrides };
}

/** The record after each of `reads`, oldest first, as the object stores it. */
function after(...reads: MainRead[]): MainRecord | null {
  return reads.reduce<MainRecord | null>((record, one) => recordMainRead(record, one), null);
}

describe("sweepMainRead", () => {
  it("records a tick's first read, and judges the hold by it", () => {
    expect(sweepMainRead(null, read("red"))).toEqual({
      record: true,
      held: true,
      released: false,
    });
    // Nothing is held before a red read, so a green one releases nothing.
    expect(sweepMainRead(null, read("green"))).toEqual({
      record: true,
      held: false,
      released: false,
    });
  });

  it("records nothing when the record already holds this tick's read of the same sha", () => {
    // The first run of tick TICK read the head green while the hold stood: one green sweep.
    const once = after(read("red", { now: TICK - HOUR }), read("green"));
    expect(once).toMatchObject({ at: TICK, greenSweeps: 1, held: true });

    // The step ran again (its write landed, its result was lost): the count must not move.
    expect(sweepMainRead(once, read("green"))).toEqual({
      record: false,
      held: true,
      released: false,
    });
  });

  it("keeps the release a replayed read made, instead of releasing nothing", () => {
    // Two green sweeps in a row released the hold at this tick.
    const released = after(
      read("red", { now: TICK - 2 * HOUR }),
      read("green", { now: TICK - HOUR }),
      read("green"),
    );
    expect(released).toMatchObject({ at: TICK, greenSweeps: 2, held: false });

    // A replay answers the release the first run made, so its close and advances still happen.
    expect(sweepMainRead(released, read("green"))).toEqual({
      record: false,
      held: false,
      released: true,
    });
  });

  it("does not count an earlier tick's read, or another sha's, as this tick's", () => {
    const once = after(read("red", { now: TICK - HOUR }), read("green", { now: TICK - HOUR }));
    // The earlier tick's green sweep counts, and this tick's is a second one: it releases.
    expect(sweepMainRead(once, read("green"))).toEqual({
      record: true,
      held: false,
      released: true,
    });
    // A new head is a new read, even in the same tick.
    const sameTick = after(read("red"), read("green"));
    expect(sweepMainRead(sameTick, read("green", { head: OTHER, sha: OTHER }))).toMatchObject({
      record: true,
    });
  });

  it("does not take an advance's read for the sweep's own", () => {
    const advance = after(read("red"), read("green", { reader: "advance" }));
    expect(advance).toMatchObject({ reader: "advance", at: TICK, greenSweeps: 0, held: true });
    // The sweep's own read still counts, even with an advance's read of the same tick and sha.
    expect(sweepMainRead(advance, read("green"))).toEqual({
      record: true,
      held: true,
      released: false,
    });
  });
});
