/**
 * What the repository's runner coordinator holds, and what it decides, as plain data and pure
 * functions: the repository's runner slots, the pending runs recorded at dispatch, the tokens a
 * connection spent, and the connection budget. `coordinator.ts` imports `cloudflare:workers` (the
 * Durable Object, its storage and its alarm), so it cannot run in the Node test group; everything
 * here can, as `rebase/queue-decision.ts` sits beside `rebase/queue.ts`.
 *
 * Two clocks bound a run, and they are separate. `expires_at`, from the repository's
 * `start_timeout_ms`, bounds only how long a run may take to connect: a run that connects later is
 * refused, but its slot stays. The slot's lease bounds only when the coordinator asks GitHub about
 * the run again; it is renewed while the run's relay stays connected, and it frees nothing by
 * itself. A slot is released when GitHub reports the run completed, or past the hard cap.
 */

/** How many verified relay connections one repository holds at once. A connection is spent only
 * by a verified token that claims a run, so junk tokens spend none of it. */
export const MAX_CONNECTIONS = 4;

/**
 * How long a reserved slot with no run id yet is held. A dispatch that crashed between taking the
 * slot and recording the run cannot keep one.
 */
export const RESERVE_TTL_MS = 2 * 60_000;

/** How long a slot's lease lasts: past it, the alarm asks GitHub about the run again. */
export const LEASE_MS = 5 * 60_000;

/**
 * The hard cap on a slot's life, past GitHub's 6-hour job limit: after it the slot is freed
 * whatever GitHub says, so a run whose status can never be read cannot hold one forever.
 */
export const HARD_CAP_MS = 7 * 60 * 60_000;

/** The Agent Durable Object a run belongs to, so that the relay's protocol can reach it. */
export interface AgentRef {
  /** The Agent's Durable Object binding, e.g. "BUILD_AGENT". */
  binding: string;
  /** The Agent instance's name, e.g. `oxc-project/oxc-factory#236/t05`. */
  name: string;
}

/**
 * A run the coordinator dispatched and has not released, as the dispatcher records it: the values
 * t04's claim check compares the token against, the head SHA t03's check recorded, and the prepare
 * attempt the run belongs to.
 */
export interface PendingRunInput {
  /** GitHub Actions' run id, as the token's `run_id` names it. */
  run_id: string;
  /** The repository's numeric id, as a string: the coordinator's own name. */
  repository_id: string;
  /**
   * The repository's full name, `owner/repo`, as the token's `repository` claim names it: the
   * repository whose installation client is asked about this run's status and its cancel. The
   * object is keyed by the numeric id, which names no owner, and one deployment serves several
   * repositories, so each record carries the name its GitHub calls go to.
   */
  repository: string;
  /** The repository owner's numeric id, as a string. */
  repository_owner_id: string;
  /** The Agent Durable Object that owns the run. */
  agent: AgentRef;
  /** The head SHA t03's check recorded for the sandbox workflow. */
  workflow_sha: string;
  /** The prepare attempt the run belongs to. */
  attempt: number;
  /** When the run may no longer connect: ms since the epoch, from `start_timeout_ms`. */
  expires_at: number;
}

/** A pending run as the coordinator keeps it: the dispatcher's record, and when it was claimed. */
export interface PendingRun extends PendingRunInput {
  /** When a verified connection claimed it; null until one does. */
  claimed_at: number | null;
}

/** One of the repository's runner slots: reserved before a dispatch, then bound to its run. */
export interface Slot {
  /** The reservation's id, which the dispatcher holds until it records the run or releases it. */
  id: string;
  /** The run the slot was dispatched for; null while the slot is only reserved. */
  run_id: string | null;
  /** For a reserved slot with no run id yet: when the reservation lapses. Zero once bound. */
  reserved_until: number;
  /** When the coordinator asks GitHub about the run again. */
  lease_until: number;
  /** When the slot was taken, for the hard cap. */
  taken_at: number;
  /** Whether the run's relay is connected now. */
  connected: boolean;
}

/** A `jti` a connection spent: a token that claimed a run is refused a second time. */
export interface UsedToken {
  jti: string;
  /** When the run it claimed may no longer connect, so the token can no longer matter. */
  expires_at: number;
}

/** Everything one repository's coordinator keeps. */
export interface CoordinatorState {
  /** The slots the repository holds, reserved or taken, oldest first. */
  slots: Slot[];
  /** The runs dispatched and not released, oldest first. */
  pending: PendingRun[];
  /** The `jti`s connections spent, oldest first. */
  used: UsedToken[];
  /** The run ids of the verified connections open now, which spend the connection budget. */
  connections: string[];
  /** The App bot's numeric id, once fetched; null until then. */
  actor_id: string | null;
}

/** What GitHub says about a run: only `completed` frees its slot. */
export type RunState = "queued" | "running" | "completed" | "cancelled" | "unknown";

/** A fresh coordinator's state: no slots, no runs, no connections. */
export function emptyState(): CoordinatorState {
  return { slots: [], pending: [], used: [], connections: [], actor_id: null };
}

/** What taking a slot decides. */
export type ReserveDecision =
  | { action: "reserve"; slot: Slot }
  | { action: "refuse"; reason: string };

/**
 * Takes a slot before anything is dispatched, under the repository's hard `max_jobs` cap for all
 * agents together. A reserved slot carries a short TTL, so a dispatch that crashes before it
 * records its run cannot hold one.
 */
export function reserveDecision(
  state: CoordinatorState,
  maxJobs: number,
  id: string,
  now: number,
): ReserveDecision {
  if (state.slots.length >= maxJobs) {
    return { action: "refuse", reason: `the repository's ${maxJobs} runner slots are taken` };
  }
  const until = now + RESERVE_TTL_MS;
  return {
    action: "reserve",
    slot: {
      id,
      run_id: null,
      reserved_until: until,
      lease_until: until,
      taken_at: now,
      connected: false,
    },
  };
}

/** What recording a dispatched run decides. */
export type RecordDecision =
  | { action: "record"; slot: Slot; lease_until: number }
  | { action: "refuse"; reason: string };

/**
 * Binds a reserved slot to the run the dispatch started and keeps the run's pending record. A
 * reservation that lapsed, or one for another repository, records nothing.
 */
export function recordDecision(
  state: CoordinatorState,
  repositoryId: string,
  slotId: string,
  run: PendingRunInput,
  now: number,
): RecordDecision {
  if (run.repository_id !== repositoryId) {
    return { action: "refuse", reason: "the run is another repository's" };
  }
  const slot = state.slots.find((held) => held.id === slotId);
  if (!slot) return { action: "refuse", reason: "no such reservation" };
  if (slot.run_id !== null) return { action: "refuse", reason: "the slot already holds a run" };
  if (slot.reserved_until <= now) return { action: "refuse", reason: "the reservation lapsed" };
  if (state.pending.some((pending) => pending.run_id === run.run_id)) {
    return { action: "refuse", reason: "the run is already recorded" };
  }
  return { action: "record", slot, lease_until: now + LEASE_MS };
}

/** What reading a pending record decides. */
export type PendingDecision =
  | { action: "found"; run: PendingRun }
  | { action: "refuse"; reason: string };

/**
 * The pending record for a run id, which the route reads between t04's two passes from the
 * coordinator the verified `repository_id` names. A record another repository dispatched is
 * refused, so a verified token can never reach a run of a repository it does not belong to.
 */
export function pendingDecision(
  state: CoordinatorState,
  runId: string,
  repositoryId: string,
): PendingDecision {
  const run = state.pending.find((pending) => pending.run_id === runId);
  if (!run) return { action: "refuse", reason: "no pending run with that id" };
  if (run.repository_id !== repositoryId) {
    return { action: "refuse", reason: "the record is another repository's" };
  }
  return { action: "found", run };
}

/** What one atomic post-verification call decides. */
export type ClaimDecision =
  | { action: "claim"; run: PendingRun; token: UsedToken; lease_until: number }
  | { action: "refuse"; reason: string };

/**
 * The one call a verified token makes: it records the token's `jti` once and claims the run once,
 * so the first valid connection wins. A run id that is not pending, a run already claimed, a `jti`
 * already spent, or a spent connection budget claims nothing, and spends nothing.
 */
export function claimDecision(
  state: CoordinatorState,
  runId: string,
  jti: string,
  repositoryId: string,
  now: number,
): ClaimDecision {
  const pending = pendingDecision(state, runId, repositoryId);
  if (pending.action === "refuse") return pending;
  const run = pending.run;
  if (run.claimed_at !== null) return { action: "refuse", reason: "the run is already claimed" };
  if (state.used.some((token) => token.jti === jti && token.expires_at > now)) {
    return { action: "refuse", reason: "the token was already used" };
  }
  if (state.connections.length >= MAX_CONNECTIONS) {
    return { action: "refuse", reason: `the repository holds its ${MAX_CONNECTIONS} connections` };
  }
  return {
    action: "claim",
    run,
    token: { jti, expires_at: run.expires_at },
    lease_until: now + LEASE_MS,
  };
}

/** What a due slot's check decides: free it, or keep it and set its next check. */
export type SlotEnd =
  | { action: "release"; reason: string }
  | { action: "keep"; lease_until: number };

/**
 * Settles a due slot from what GitHub says about its run. Only a run GitHub reports `completed`
 * frees the slot; one cancelled while still queued keeps it, as does one still running, since a
 * cancelled queued job may still hold the runner. Past the hard cap the slot is freed whatever
 * GitHub says.
 */
export function slotEnd(slot: Slot, run: RunState, now: number): SlotEnd {
  if (run === "completed") return { action: "release", reason: "GitHub reports the run completed" };
  if (now >= slot.taken_at + HARD_CAP_MS) {
    return { action: "release", reason: "past the hard cap past GitHub's job limit" };
  }
  return { action: "keep", lease_until: now + LEASE_MS };
}

/**
 * The slots the alarm settles now: a reservation with no run id yet that lapsed, and a slot whose
 * lease ran out.
 */
export function dueSlots(state: CoordinatorState, now: number): Slot[] {
  return state.slots.filter((slot) =>
    slot.run_id === null ? slot.reserved_until <= now : slot.lease_until <= now,
  );
}

/** When the alarm looks at the slots next, or null when the repository holds none. */
export function nextCheck(state: CoordinatorState, now: number): number | null {
  const times = state.slots.map((slot) =>
    slot.run_id === null ? slot.reserved_until : slot.lease_until,
  );
  if (times.length === 0) return null;
  // Never in the past: a slot already due is looked at now, not at a time that has gone.
  return Math.max(Math.min(...times), now);
}

/** The spent tokens still worth refusing: those whose run may still connect. */
export function liveTokens(used: readonly UsedToken[], now: number): UsedToken[] {
  return used.filter((token) => token.expires_at > now);
}

/** When a run dispatched now may no longer connect, from the repository's `start_timeout_ms`. */
export function dispatchDeadline(startTimeoutMs: number, now: number): number {
  return now + startTimeoutMs;
}

/**
 * What GitHub's run status and conclusion mean for the slot: `completed` only when the run ended
 * without being cancelled, and `cancelled` for the one case that keeps a slot of its own.
 */
export function runStateOf(status: string, conclusion: string | null): RunState {
  if (status === "completed") {
    return conclusion === "cancelled" ? "cancelled" : "completed";
  }
  if (status === "in_progress") return "running";
  if (
    status === "queued" ||
    status === "pending" ||
    status === "requested" ||
    status === "waiting"
  ) {
    return "queued";
  }
  return "unknown";
}
