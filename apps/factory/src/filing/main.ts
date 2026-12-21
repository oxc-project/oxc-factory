/**
 * The red-main record: what the factory last saw of the default branch's own checks, and whether
 * new builds are held. A red default branch makes every build fail the same way, so the factory
 * holds new builds until the branch is green again instead of spending a retry or a fix round on
 * each one.
 *
 * Two readers report a head read: the sweep (`sweep`, an hourly run) and a run's advance
 * (`advance`, which judges a build's failed gate by the base's CI). The rules are:
 *
 * - only a read of the default branch's current head counts: a read of any other sha, or one that
 *   could not read the branch at all, leaves the record as it is;
 * - a red read, from either reader, starts the hold;
 * - a hold is released by two sweeps in a row that read the head green, and only the sweep's green
 *   reads count toward that: a green read from an advance never ends the hold;
 * - a pending or unknown read is not green: it starts the count over, and leaves the hold as it is;
 * - a red read while the hold is off starts it again.
 *
 * Pure: no Durable Object, no I/O, so it is unit-tested; `./agent.ts` stores the record, and only
 * its own `recordMain()` and `mainHeld()` read or write it.
 */
import type { CheckState } from "./report.ts";

/** Who read the default branch's head: the hourly sweep, or a run's advance. */
export type MainReader = "sweep" | "advance";

/** How many sweeps in a row must read the head green before the hold is released. */
export const RELEASE_GREEN_SWEEPS = 2;

/** One read of the default branch's head, as a caller reports it. */
export interface MainRead {
  /**
   * The default branch's head sha when the read began (`readBaseChecks()`'s `head`), or null when
   * the branch could not be read.
   */
  head: string | null;
  /** The sha whose checks were read (`readBaseChecks()`'s `sha`). */
  sha: string;
  /** What the checks said: red, green, or unknown. */
  state: CheckState;
  /** Who read it. */
  reader: MainReader;
  /** When it read it, in epoch milliseconds. */
  now: number;
}

/** What the factory knows of the default branch: its last head read, and the hold. */
export interface MainRecord {
  /** The head sha the last read was on. */
  sha: string;
  /** What that read said. */
  state: CheckState;
  /** Who read it. */
  reader: MainReader;
  /** When, in epoch milliseconds. */
  at: number;
  /** How many sweeps in a row have read the head green since the hold started. */
  greenSweeps: number;
  /** Whether new builds are held. */
  held: boolean;
}

/** Whether new builds are held: false when nothing has been recorded. */
export function mainHeld(record: MainRecord | null): boolean {
  return record?.held ?? false;
}

/**
 * The record after `read`, or `previous` as it is when the read says nothing about the hold: a
 * read of a sha that is not the default branch's current head, or one that could not read the
 * branch. A red read starts the hold; two green sweeps in a row release it; an advance's green
 * read never does; an unknown read starts the count over.
 */
export function recordMainRead(previous: MainRecord | null, read: MainRead): MainRecord | null {
  if (read.head === null || read.head !== read.sha) return previous;
  const held = previous?.held ?? false;
  switch (read.state) {
    case "red":
      return { ...recordOf(read), state: "red", greenSweeps: 0, held: true };
    case "green": {
      if (read.reader === "advance") {
        // Only the sweep's green reads count toward the release: this one keeps the count as it is.
        return { ...recordOf(read), state: "green", greenSweeps: previous?.greenSweeps ?? 0, held };
      }
      const greenSweeps = held ? (previous?.greenSweeps ?? 0) + 1 : 0;
      return {
        ...recordOf(read),
        state: "green",
        greenSweeps,
        held: held && greenSweeps < RELEASE_GREEN_SWEEPS,
      };
    }
    default:
      // Pending or unknown: not green, so the count starts over; the hold stays as it is.
      return { ...recordOf(read), state: "unknown", greenSweeps: 0, held };
  }
}

/** The parts of the record a read always sets. */
function recordOf(read: MainRead): Pick<MainRecord, "sha" | "reader" | "at"> {
  return { sha: read.sha, reader: read.reader, at: read.now };
}
