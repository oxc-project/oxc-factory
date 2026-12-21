import { describe, expect, it } from "vite-plus/test";
import {
  RELEASE_GREEN_SWEEPS,
  mainHeld,
  recordMainRead,
  type MainRead,
  type MainRecord,
} from "./main.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

/** A read of the default branch's current head (`SHA`) saying `state`. */
function read(
  state: MainRead["state"],
  reader: MainRead["reader"] = "sweep",
  overrides: Partial<MainRead> = {},
): MainRead {
  return { head: SHA, sha: SHA, state, reader, now: NOW, ...overrides };
}

/** The record after each of `reads`, oldest first. */
function after(...reads: MainRead[]): MainRecord | null {
  return reads.reduce<MainRecord | null>((record, one) => recordMainRead(record, one), null);
}

describe("recordMainRead", () => {
  it("records a head read as red, green or unknown, and who read it", () => {
    expect(after(read("red", "sweep"))).toEqual({
      sha: SHA,
      state: "red",
      reader: "sweep",
      at: NOW,
      greenSweeps: 0,
      held: true,
    });
    expect(after(read("green", "advance"))).toMatchObject({ state: "green", reader: "advance" });
    expect(after(read("unknown", "advance"))).toMatchObject({
      state: "unknown",
      reader: "advance",
    });
  });

  it("is not held before anything is recorded", () => {
    expect(mainHeld(null)).toBe(false);
    expect(after(read("green"))?.held).toBe(false);
  });

  it("ignores a read that is not of the default branch's current head", () => {
    const red = after(read("red"));
    // A run's advance read the commit its build was based on, not the head: it says nothing.
    expect(recordMainRead(red, read("green", "advance", { sha: OTHER }))).toBe(red);
    // A read that could not read the branch at all says nothing either.
    expect(recordMainRead(red, read("green", "sweep", { head: null }))).toBe(red);
    expect(recordMainRead(null, read("red", "sweep", { head: null }))).toBeNull();
  });

  it("starts the hold on a red read, and releases it only after two green sweeps", () => {
    const held = after(read("red"));
    expect(mainHeld(held)).toBe(true);
    const once = recordMainRead(held, read("green"));
    expect(once).toMatchObject({ greenSweeps: 1, held: true });
    const twice = recordMainRead(once, read("green"));
    expect(twice).toMatchObject({ greenSweeps: RELEASE_GREEN_SWEEPS, held: false });
    // Released: the count starts over, and a later green sweep does not count up.
    const later = recordMainRead(twice, read("green"));
    expect(later).toMatchObject({ greenSweeps: 0, held: false });
  });

  it("never lets a green read from an advance release the hold", () => {
    const once = recordMainRead(after(read("red")), read("green"));
    const advance = recordMainRead(once, read("green", "advance"));
    // The advance's green keeps the sweep's count, and does not end the hold itself.
    expect(advance).toMatchObject({ greenSweeps: 1, held: true });
    expect(recordMainRead(advance, read("green", "advance"))).toMatchObject({
      greenSweeps: 1,
      held: true,
    });
    // The second sweep in a row still releases it.
    expect(recordMainRead(advance, read("green"))).toMatchObject({ held: false });
  });

  it("starts the count over on a pending or unknown read, and keeps the hold", () => {
    const once = recordMainRead(after(read("red")), read("green"));
    const unknown = recordMainRead(once, read("unknown", "advance"));
    expect(unknown).toMatchObject({ greenSweeps: 0, held: true });
    const again = recordMainRead(unknown, read("green"));
    expect(again).toMatchObject({ greenSweeps: 1, held: true });
  });

  it("starts the hold again on a red read while it is released", () => {
    const released = after(read("red"), read("green"), read("green"));
    expect(mainHeld(released)).toBe(false);
    const red = recordMainRead(released, read("red"));
    expect(red).toMatchObject({ state: "red", greenSweeps: 0, held: true });
    expect(mainHeld(red)).toBe(true);
  });

  it("keeps the hold off through a green read while it is off, whatever the reader", () => {
    const green = after(read("green", "advance"));
    expect(green).toMatchObject({ greenSweeps: 0, held: false });
    expect(recordMainRead(green, read("green", "sweep"))).toMatchObject({ held: false });
  });
});
