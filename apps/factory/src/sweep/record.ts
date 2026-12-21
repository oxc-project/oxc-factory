/**
 * What one sweep read does to the red-main record, keyed to its tick so a step that runs again
 * writes nothing. A Workflow re-runs a step whose result was not kept, and the first run's write
 * may already have landed (a lost Durable Object answer, an isolate restart before the step's
 * result was stored). The sweep reports its read with the tick as `now` (`event.payload.tick`), so
 * the record itself says whether this tick's read is already in it: a replay then writes nothing,
 * and answers the hold and the release the first run did. Without that, one tick's green read
 * could count twice and end the hold a sweep early.
 *
 * Pure: no Durable Object, no I/O, so it is unit-tested beside this file.
 */
import {
  mainHeld,
  recordMainRead,
  RELEASE_GREEN_SWEEPS,
  type MainRead,
  type MainRecord,
} from "../filing/main.ts";

/** What one sweep read does: whether to record it, and the hold and the release it leaves. */
export interface SweepMainRead {
  /** Whether the step records the read: false when the record already holds this tick's read. */
  record: boolean;
  /** Whether new builds are held after the read, as this tick's first run found it. */
  held: boolean;
  /** Whether this tick's read released the hold. */
  released: boolean;
}

/**
 * `read`'s effect on the hold, given the record as it is (`read.now` is the tick). A record that
 * already holds this tick's sweep read of the same sha is the first run of this tick's step, whose
 * write landed: the read is recorded nothing, and `held` and `released` come out as they did then.
 * Any other read goes to `recordMainRead()`, and a release is the hold turning off.
 */
export function sweepMainRead(previous: MainRecord | null, read: MainRead): SweepMainRead {
  if (isReplay(previous, read)) {
    return {
      record: false,
      held: previous.held,
      released: releasedRead(previous),
    };
  }
  const held = mainHeld(recordMainRead(previous, read));
  return { record: true, held, released: mainHeld(previous) && !held };
}

/**
 * Whether `previous` already holds `read`, this tick's sweep read of the same sha: the step ran
 * before, and its write landed before its result was kept.
 */
function isReplay(previous: MainRecord | null, read: MainRead): previous is MainRecord {
  return (
    previous !== null &&
    previous.reader === "sweep" &&
    previous.at === read.now &&
    previous.sha === read.sha
  );
}

/**
 * Whether the record is the one a release left: green, not held, and counting the release's last
 * green sweep (`RELEASE_GREEN_SWEEPS`). A green sweep while the hold is already off resets the
 * count (`recordMainRead()`), so only the read that released the hold answers true here.
 */
function releasedRead(record: MainRecord): boolean {
  return !record.held && record.greenSweeps >= RELEASE_GREEN_SWEEPS;
}
