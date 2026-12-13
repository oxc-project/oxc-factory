import { describe, expect, it } from "vite-plus/test";
import { decide, MAX_START_FAILURES, needsLiveCheck, retryDelay } from "./run-queue-decision.ts";

const idle = { active: null, pending: null };
const running = { active: "run-a", pending: null };
const waiting = { active: "run-a", pending: "run-b" };
const stuck = { active: null, pending: "run-b" };

describe("decide", () => {
  it("recognizes the active and the pending run", () => {
    expect(decide(waiting, "run-a", "event")).toEqual({ action: "duplicate" });
    expect(decide(waiting, "run-b", "unverified")).toEqual({ action: "duplicate" });
  });

  it("starts any trigger when nothing runs or waits", () => {
    for (const kind of ["event", "writer", "maintainer", "unverified"] as const) {
      expect(decide(idle, "run-c", kind)).toEqual({ action: "start", dropPending: false });
    }
  });

  it("queues an event or an unverified trigger in an empty pending slot, without a check", () => {
    for (const kind of ["event", "unverified"] as const) {
      expect(decide(running, "run-c", kind)).toEqual({ action: "queue", replaces: null });
    }
  });

  it("checks a command's author before it may take an empty pending slot", () => {
    expect(decide(running, "run-c", "writer")).toEqual({ action: "check" });
    expect(decide(running, "run-c", "writer", true)).toEqual({ action: "queue", replaces: null });
    expect(decide(running, "run-c", "writer", false)).toEqual({ action: "keep-pending" });
  });

  it("keeps the slot free for an author's reply after an outsider's command", () => {
    // The outsider's /triage is dropped, so the reply that follows still gets the slot.
    expect(decide(running, "run-outsider", "writer", false)).toEqual({ action: "keep-pending" });
    expect(decide(running, "run-reply", "unverified")).toEqual({ action: "queue", replaces: null });
  });

  it("never lets an older trusted trigger replace a newer one", () => {
    const newer = { ...waiting, pendingNewer: true };
    expect(decide(newer, "run-c", "writer", true)).toEqual({ action: "keep-pending" });
    expect(decide(newer, "run-c", "event")).toEqual({ action: "keep-pending" });
    // The stuck newer trigger starts, and the older one is dropped rather than rerun after it.
    expect(decide({ ...stuck, pendingNewer: true }, "run-c", "writer", true)).toEqual({
      action: "start-pending",
      queueAfter: false,
    });
    expect(decide({ ...stuck, pendingNewer: true }, "run-c", "event")).toEqual({
      action: "start-pending",
      queueAfter: false,
    });
  });

  it("lets an event replace the pending trigger", () => {
    expect(decide(waiting, "run-c", "event")).toEqual({ action: "queue", replaces: "run-b" });
  });

  it("checks a command's author before it may replace the pending trigger", () => {
    expect(decide(waiting, "run-c", "writer")).toEqual({ action: "check" });
    expect(decide(waiting, "run-c", "writer", true)).toEqual({
      action: "queue",
      replaces: "run-b",
    });
    expect(decide(waiting, "run-c", "writer", false)).toEqual({ action: "keep-pending" });
  });

  it("never lets an unverified trigger displace the pending one", () => {
    expect(decide(waiting, "run-c", "unverified")).toEqual({ action: "keep-pending" });
    expect(decide(stuck, "run-c", "unverified")).toEqual({
      action: "start-pending",
      queueAfter: true,
    });
  });

  it("starts a pending trigger that failed to start before an untrusted one", () => {
    expect(decide(stuck, "run-c", "event")).toEqual({ action: "start", dropPending: true });
    expect(decide(stuck, "run-c", "writer")).toEqual({ action: "check" });
    expect(decide(stuck, "run-c", "writer", true)).toEqual({ action: "start", dropPending: true });
    expect(decide(stuck, "run-c", "writer", false)).toEqual({
      action: "start-pending",
      queueAfter: false,
    });
  });

  it("checks a maintainer's request live before it may take or replace the pending slot", () => {
    // The captain's mention: only `maintain` or `admin` may give it, and the agent's own check
    // asks for that stricter permission; the queue treats it as any other live-checked command.
    expect(decide(running, "run-c", "maintainer")).toEqual({ action: "check" });
    expect(decide(running, "run-c", "maintainer", true)).toEqual({
      action: "queue",
      replaces: null,
    });
    expect(decide(running, "run-c", "maintainer", false)).toEqual({ action: "keep-pending" });
    expect(decide(waiting, "run-c", "maintainer")).toEqual({ action: "check" });
    expect(decide(waiting, "run-c", "maintainer", true)).toEqual({
      action: "queue",
      replaces: "run-b",
    });
    expect(decide(waiting, "run-c", "maintainer", false)).toEqual({ action: "keep-pending" });
    // Like a writer's command, a newer pending trigger stays, and a stuck one starts first.
    expect(decide({ ...waiting, pendingNewer: true }, "run-c", "maintainer", true)).toEqual({
      action: "keep-pending",
    });
    expect(decide(stuck, "run-c", "maintainer", true)).toEqual({
      action: "start",
      dropPending: true,
    });
    expect(decide(stuck, "run-c", "maintainer", false)).toEqual({
      action: "start-pending",
      queueAfter: false,
    });
  });

  it("drops an outsider's command once the stuck pending trigger has started", () => {
    // The outsider's /triage must not take the slot the stuck run leaves, so the author's
    // reply that follows still gets it.
    expect(decide(stuck, "run-outsider", "writer", false)).toEqual({
      action: "start-pending",
      queueAfter: false,
    });
    expect(decide(running, "run-reply", "unverified")).toEqual({ action: "queue", replaces: null });
  });
});

describe("needsLiveCheck", () => {
  it("asks for the live check only for a command's or a maintainer's trigger", () => {
    expect(needsLiveCheck("writer")).toBe(true);
    expect(needsLiveCheck("maintainer")).toBe(true);
    expect(needsLiveCheck("event")).toBe(false);
    expect(needsLiveCheck("unverified")).toBe(false);
  });
});

describe("retryDelay", () => {
  it("backs off from a minute to an hour, then stops", () => {
    expect(retryDelay(1)).toBe(60);
    expect(retryDelay(2)).toBe(120);
    expect(retryDelay(7)).toBe(3600);
    expect(retryDelay(MAX_START_FAILURES)).toBeNull();
  });
});
