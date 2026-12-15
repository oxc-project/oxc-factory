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
 * - `maintainer`: a request only someone with `maintain` or `admin`, or a member of the
 *   repository's organization, may give (the captain's mention); `login` gave it. The queue
 *   checks it live like a `writer` command; the agent's own check is `mayAskCaptain()`;
 * - `unverified`: it rests on state only the run checks, such as the author's reply to a
 *   `needs info` question.
 */
export type Authority =
  | { kind: "event" }
  | { kind: "writer"; login: string }
  | { kind: "maintainer"; login: string }
  | { kind: "unverified" };

/**
 * Whether the queue must check live that `authority`'s login may give the trigger before it
 * trusts it: the two command kinds. The agent's own check says which permission it asks for,
 * so `writer` and `maintainer` differ only there.
 */
export function needsLiveCheck(authority: Authority["kind"]): boolean {
  return authority === "writer" || authority === "maintainer";
}

export interface QueueState {
  /** The running run's id. */
  active: string | null;
  /** The queued trigger's run id. */
  pending: string | null;
  /**
   * Whether the pending trigger is a trusted one that arrived after this one, while this
   * one's live check ran. The newest trusted trigger wins, whichever check ends first.
   */
  pendingNewer?: boolean;
}

export type QueueDecision =
  /** The trigger is the active or the pending run already. */
  | { action: "duplicate" }
  /** The pending slot is at stake: check live that the trigger's author may give it, then decide again. */
  | { action: "check" }
  /** Start the trigger; once it has started, drop the pending one if `dropPending`. */
  | { action: "start"; dropPending: boolean }
  /**
   * Start the pending trigger, whose start failed before. Then, if `queueAfter`, queue this one
   * in its place (or start it, if the pending run already existed); otherwise drop it.
   */
  | { action: "start-pending"; queueAfter: boolean }
  /** Queue the trigger behind the active run, replacing the pending one if there is one. */
  | { action: "queue"; replaces: string | null }
  /** Drop the trigger: it may not take the pending slot, or displace the trigger in it. */
  | { action: "keep-pending" };

/**
 * Decides what a new trigger does to the queue: one active run and at most one pending.
 *
 * The newest trigger waits its turn, replacing the pending one, but only when it is trusted:
 * an `event`, or a `writer` command or a `maintainer` request whose author `canPush` (checked
 * live). An `unverified` trigger takes the pending slot only while it is empty, so it never
 * displaces a maintainer's. A command whose author cannot push is dropped even from an empty
 * slot: its run would be rejected, and while it waited it would keep out an `unverified`
 * trigger that deserves a run. Every run loads the issue or pull request as it is then, so the
 * run that stays pending still sees what the dropped trigger was about.
 *
 * With nothing active or pending, any trigger starts: its run checks it, and it holds no slot
 * another trigger needs. A pending trigger with nothing active is one whose start failed; it
 * starts before any untrusted trigger does. Once it has started, only an `unverified` trigger
 * takes the slot it left: a command whose author cannot push is dropped as above, and an older
 * trusted trigger would only rerun what the newer pending one already covers.
 *
 * @param canPush The live check's answer for a `writer` or `maintainer` trigger, once `check`
 * asked for it.
 */
export function decide(
  state: QueueState,
  id: string,
  authority: Authority["kind"],
  canPush?: boolean,
): QueueDecision {
  if (id === state.active || id === state.pending) return { action: "duplicate" };
  if (state.pending === null && state.active === null)
    return { action: "start", dropPending: false };
  if (needsLiveCheck(authority) && canPush === undefined) return { action: "check" };
  const trusted = authority === "event" || (needsLiveCheck(authority) && canPush === true);
  if (state.pending === null) {
    return trusted || authority === "unverified"
      ? { action: "queue", replaces: null }
      : { action: "keep-pending" };
  }
  const displaces = trusted && !state.pendingNewer;
  if (state.active) {
    return displaces ? { action: "queue", replaces: state.pending } : { action: "keep-pending" };
  }
  return displaces
    ? { action: "start", dropPending: true }
    : { action: "start-pending", queueAfter: authority === "unverified" };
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
