/**
 * What `QueuedSandboxAgent` does with a new trigger. Pure, so it is unit-tested; the agent
 * reads the state, applies the decision, and makes the live checks it asks for.
 */

/**
 * How far the queue can trust a trigger before its run checks it live:
 *
 * - `event`: the event is its own authority (an issue opened, a push, a manual run, the
 *   factory's own hand-over);
 * - `writer`: a command only someone who can push may give; `login` gave it;
 * - `unverified`: it rests on state only the run checks, such as the author's reply to a
 *   `needs info` question.
 */
export type Authority =
  | { kind: "event" }
  | { kind: "writer"; login: string }
  | { kind: "unverified" };

export interface QueueState {
  /** The running run's id. */
  active: string | null;
  /** The queued trigger's run id. */
  pending: string | null;
}

export type QueueDecision =
  /** The trigger is the active or the pending run already. */
  | { action: "duplicate" }
  /** A pending trigger is at stake: check live that the trigger's author can push, then decide again. */
  | { action: "check" }
  /** Start the trigger; once it has started, drop the pending one if `dropPending`. */
  | { action: "start"; dropPending: boolean }
  /** Start the pending trigger, whose start failed before, then queue this one in its place. */
  | { action: "start-pending" }
  /** Queue the trigger behind the active run, replacing the pending one if there is one. */
  | { action: "queue"; replaces: string | null }
  /** Drop the trigger: it may not displace the pending one. */
  | { action: "keep-pending" };

/**
 * Decides what a new trigger does to the queue: one active run and at most one pending.
 *
 * The newest trigger waits its turn, replacing the pending one, but only when it is trusted:
 * an `event`, or a `writer` command whose author `canPush` (checked live). Anything else takes
 * the pending slot only while it is empty, so an outsider's command never displaces a
 * maintainer's. Every run loads the issue or pull request as it is then, so the run that
 * stays pending still sees what the dropped trigger was about.
 *
 * A pending trigger with nothing active is one whose start failed; it starts before any
 * untrusted trigger does.
 *
 * @param canPush The live check's answer for a `writer` trigger, once `check` asked for it.
 *   A failed check is `false`.
 */
export function decide(
  state: QueueState,
  id: string,
  authority: Authority["kind"],
  canPush?: boolean,
): QueueDecision {
  if (id === state.active || id === state.pending) return { action: "duplicate" };
  if (state.pending === null) {
    return state.active
      ? { action: "queue", replaces: null }
      : { action: "start", dropPending: false };
  }
  if (authority === "writer" && canPush === undefined) return { action: "check" };
  const trusted = authority === "event" || (authority === "writer" && canPush === true);
  if (state.active) {
    return trusted ? { action: "queue", replaces: state.pending } : { action: "keep-pending" };
  }
  return trusted ? { action: "start", dropPending: true } : { action: "start-pending" };
}

/** Seconds until the next try at starting a pending run whose start failed `failures` times. */
export function retryDelay(failures: number): number | null {
  if (failures >= MAX_START_FAILURES) return null;
  return Math.min(60 * 2 ** (failures - 1), 3600);
}

/**
 * After this many failed starts, the pending run is no longer retried on a timer; it is still
 * tried when a run finishes or a trigger arrives.
 */
export const MAX_START_FAILURES = 8;
