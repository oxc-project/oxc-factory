import { describe, expect, it } from "vite-plus/test";
import {
  claimDecision,
  dispatchDeadline,
  dueSlots,
  emptyState,
  HARD_CAP_MS,
  LEASE_MS,
  liveTokens,
  MAX_CONNECTIONS,
  nextCheck,
  pendingDecision,
  recordDecision,
  reserveDecision,
  RESERVE_TTL_MS,
  runStateOf,
  slotEnd,
  type CoordinatorState,
  type PendingRunInput,
  type Slot,
} from "./coordinator-state.ts";

const REPOSITORY = "1234";
const NOW = 1_800_000_000_000;

/** A pending record, as the dispatcher records one for `runId`. */
function run(runId: string, overrides: Partial<PendingRunInput> = {}): PendingRunInput {
  return {
    run_id: runId,
    repository_id: REPOSITORY,
    repository: "oxc-project/oxc-factory",
    repository_owner_id: "99",
    agent: { binding: "BUILD_AGENT", name: "oxc-project/oxc-factory#236/t05" },
    workflow_sha: "a".repeat(40),
    attempt: 2,
    expires_at: NOW + 60_000,
    ...overrides,
  };
}

/** A state holding `count` slots, each bound to a run `run-<n>`. */
function withSlots(count: number): CoordinatorState {
  const state = emptyState();
  for (let index = 0; index < count; index++) {
    const reservation = reserveDecision(state, count, `slot-${index}`, NOW);
    if (reservation.action === "refuse") throw new Error("the test could not take a slot");
    state.slots.push(reservation.slot);
    const recorded = recordDecision(state, REPOSITORY, `slot-${index}`, run(`run-${index}`), NOW);
    if (recorded.action === "refuse") throw new Error("the test could not record a run");
    recorded.slot.run_id = `run-${index}`;
    state.pending.push({ ...run(`run-${index}`), claimed_at: null });
  }
  return state;
}

describe("reserveDecision", () => {
  it("takes slots up to the repository's max_jobs cap, and refuses the next", () => {
    const state = emptyState();
    for (let index = 0; index < 3; index++) {
      const decision = reserveDecision(state, 3, `slot-${index}`, NOW);
      expect(decision.action).toBe("reserve");
      if (decision.action === "reserve") state.slots.push(decision.slot);
    }
    expect(reserveDecision(state, 3, "slot-3", NOW)).toEqual({
      action: "refuse",
      reason: "the repository's 3 runner slots are taken",
    });
  });

  it("gives a reserved slot with no run id yet a short TTL", () => {
    const decision = reserveDecision(emptyState(), 1, "slot", NOW);
    expect(decision).toEqual({
      action: "reserve",
      slot: {
        id: "slot",
        run_id: null,
        reserved_until: NOW + RESERVE_TTL_MS,
        lease_until: NOW + RESERVE_TTL_MS,
        taken_at: NOW,
        connected: false,
      },
    });
  });
});

describe("recordDecision", () => {
  it("binds the reservation to its run, and keeps the record the route reads", () => {
    const state = emptyState();
    const reserved = reserveDecision(state, 1, "slot", NOW);
    if (reserved.action === "refuse") throw new Error("the test could not take a slot");
    state.slots.push(reserved.slot);
    const decision = recordDecision(state, REPOSITORY, "slot", run("run-1"), NOW);
    expect(decision.action).toBe("record");
    if (decision.action !== "record") return;
    expect(decision.slot.id).toBe("slot");
    expect(decision.lease_until).toBe(NOW + LEASE_MS);
  });

  it("refuses a reservation that lapsed, and one for another repository", () => {
    const state = emptyState();
    const reserved = reserveDecision(state, 1, "slot", NOW);
    if (reserved.action === "refuse") throw new Error("the test could not take a slot");
    state.slots.push(reserved.slot);
    expect(
      recordDecision(state, REPOSITORY, "slot", run("run-1"), NOW + RESERVE_TTL_MS + 1),
    ).toEqual({ action: "refuse", reason: "the reservation lapsed" });
    expect(
      recordDecision(state, "5678", "slot", run("run-1", { repository_id: REPOSITORY }), NOW),
    ).toEqual({ action: "refuse", reason: "the run is another repository's" });
  });

  it("refuses a run id it already recorded", () => {
    const state = withSlots(1);
    const reserved = reserveDecision(state, 2, "slot-1", NOW);
    if (reserved.action === "refuse") throw new Error("the test could not take a slot");
    state.slots.push(reserved.slot);
    expect(recordDecision(state, REPOSITORY, "slot-1", run("run-0"), NOW)).toEqual({
      action: "refuse",
      reason: "the run is already recorded",
    });
  });
});

describe("pendingDecision", () => {
  it("finds the record a run id names, and refuses one another repository dispatched", () => {
    const state = withSlots(1);
    expect(pendingDecision(state, "run-0", REPOSITORY)).toMatchObject({
      action: "found",
      run: { run_id: "run-0", attempt: 2, workflow_sha: "a".repeat(40) },
    });
    expect(pendingDecision(state, "run-0", "5678")).toEqual({
      action: "refuse",
      reason: "the record is another repository's",
    });
    expect(pendingDecision(state, "run-9", REPOSITORY)).toEqual({
      action: "refuse",
      reason: "no pending run with that id",
    });
  });
});

describe("claimDecision", () => {
  it("claims a pending run once, and refuses the second claim", () => {
    const state = withSlots(1);
    expect(claimDecision(state, "run-0", "jti-1", REPOSITORY, NOW)).toMatchObject({
      action: "claim",
      token: { jti: "jti-1" },
      lease_until: NOW + LEASE_MS,
    });
    // The object applies the decision; the decision alone refuses nothing twice, so apply it.
    state.pending[0]!.claimed_at = NOW;
    expect(claimDecision(state, "run-0", "jti-2", REPOSITORY, NOW)).toEqual({
      action: "refuse",
      reason: "the run is already claimed",
    });
  });

  it("accepts a jti once, and refuses a token replayed before its run's deadline", () => {
    const state = withSlots(2);
    const first = claimDecision(state, "run-0", "jti-1", REPOSITORY, NOW);
    if (first.action !== "claim") throw new Error("the test could not claim a run");
    state.used.push(first.token);
    expect(claimDecision(state, "run-1", "jti-1", REPOSITORY, NOW)).toEqual({
      action: "refuse",
      reason: "the token was already used",
    });
    // Past the run's connect deadline the token can no longer pass the claim check, so it lapses.
    expect(liveTokens(state.used, NOW + 60_001)).toEqual([]);
  });

  it("refuses a claim once the connection budget is spent, and junk tokens spend none of it", () => {
    const state = withSlots(MAX_CONNECTIONS + 1);
    // A junk token names no pending run: it claims nothing, so it spends no connection.
    expect(claimDecision(state, "run-junk", "jti-junk", REPOSITORY, NOW)).toEqual({
      action: "refuse",
      reason: "no pending run with that id",
    });
    expect(state.connections).toEqual([]);
    for (let index = 0; index < MAX_CONNECTIONS; index++) {
      const decision = claimDecision(state, `run-${index}`, `jti-${index}`, REPOSITORY, NOW);
      expect(decision.action).toBe("claim");
      state.connections.push(`run-${index}`);
    }
    expect(claimDecision(state, `run-${MAX_CONNECTIONS}`, "jti-last", REPOSITORY, NOW)).toEqual({
      action: "refuse",
      reason: `the repository holds its ${MAX_CONNECTIONS} connections`,
    });
  });
});

describe("slotEnd", () => {
  const slot: Slot = {
    id: "slot",
    run_id: "run-1",
    reserved_until: 0,
    lease_until: NOW + LEASE_MS,
    taken_at: NOW,
    connected: false,
  };

  it("frees the slot of a run GitHub reports completed", () => {
    expect(slotEnd(slot, "completed", NOW + LEASE_MS + 1)).toEqual({
      action: "release",
      reason: "GitHub reports the run completed",
    });
  });

  it("keeps the slot of a job cancelled while still queued, and of one still running", () => {
    expect(slotEnd(slot, "cancelled", NOW + LEASE_MS + 1)).toEqual({
      action: "keep",
      lease_until: NOW + LEASE_MS + 1 + LEASE_MS,
    });
    expect(slotEnd(slot, "running", NOW + LEASE_MS + 1)).toMatchObject({ action: "keep" });
    expect(slotEnd(slot, "unknown", NOW + LEASE_MS + 1)).toMatchObject({ action: "keep" });
  });

  it("frees a slot past the hard cap, whatever GitHub says", () => {
    expect(slotEnd(slot, "queued", NOW + HARD_CAP_MS)).toEqual({
      action: "release",
      reason: "past the hard cap past GitHub's job limit",
    });
  });
});

describe("dueSlots and nextCheck", () => {
  it("picks a lapsed reservation and a slot whose lease ran out, and arms the next look", () => {
    const state = emptyState();
    const reserved = reserveDecision(state, 2, "slot-0", NOW);
    if (reserved.action === "refuse") throw new Error("the test could not take a slot");
    state.slots.push(reserved.slot);
    expect(dueSlots(state, NOW)).toEqual([]);
    expect(dueSlots(state, NOW + RESERVE_TTL_MS)).toEqual([reserved.slot]);
    expect(nextCheck(state, NOW)).toBe(NOW + RESERVE_TTL_MS);
    expect(nextCheck(emptyState(), NOW)).toBeNull();
  });
});

describe("runStateOf", () => {
  it("reads GitHub's status and conclusion", () => {
    expect(runStateOf("completed", "success")).toBe("completed");
    expect(runStateOf("completed", "failure")).toBe("completed");
    expect(runStateOf("completed", "cancelled")).toBe("cancelled");
    expect(runStateOf("in_progress", null)).toBe("running");
    expect(runStateOf("queued", null)).toBe("queued");
    expect(runStateOf("waiting", null)).toBe("queued");
    expect(runStateOf("", null)).toBe("unknown");
  });
});

describe("dispatchDeadline", () => {
  it("bounds only how long a run may take to connect", () => {
    expect(dispatchDeadline(60_000, NOW)).toBe(NOW + 60_000);
  });
});
