import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { botLogin, closed, fixture, trigger } from "../fixtures/implement-workflow.ts";
import { upsertMarkedComment } from "../github.ts";
import { RUN_LABEL, STATES } from "./labels.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("standalone implementation workflow", () => {
  it("consumes the request, checks the real diff and verification, and reports an open PR", async () => {
    const f = fixture();
    expect(await f.run()).toEqual({
      status: "implemented",
      pr: "https://github.com/owner/repo/pull/32",
    });
    expect(f.ask).toHaveBeenCalledWith(
      "implement",
      expect.objectContaining({ prompt: expect.stringContaining(f.issue.body) }),
    );
    expect(f.agent.verify).toHaveBeenCalledBefore(f.publication);
    expect(f.labels).toEqual(new Set(["enhancement", STATES.ready.name]));
    expect(f.agent.destroySandbox).toHaveBeenCalledBefore(f.step.reportComplete);
    // The label event may be delivered again, including under a different delivery ID.
    expect(await f.run({ ...trigger, deliveryId: "duplicate" })).toHaveProperty(
      "status",
      "skipped",
    );
    expect(f.publication).toHaveBeenCalledTimes(1);
  });

  it.each(["not assigned", "no write access", "different labeler", "plan issue"])(
    "does not execute or mutate labels for %s",
    async (problem) => {
      const f = fixture();
      if (problem === "not assigned") f.issue.assignees = [];
      if (problem === "no write access")
        f.permission.mockResolvedValue({ data: { permission: "read" } });
      if (problem === "different labeler") f.events[0]!.actor.login = "other";
      if (problem === "plan issue") f.labels.add("plan: approved");
      const initial = new Set(f.labels);
      expect(await f.run()).toHaveProperty("status", "skipped");
      expect(f.labels).toEqual(initial);
      expect(f.github.rest.issues.addLabels).not.toHaveBeenCalled();
      expect(f.ask).not.toHaveBeenCalled();
      expect(f.publication).not.toHaveBeenCalled();
    },
  );

  it.each(["forbidden path", "verification fails", "changed base"])(
    "does not publish when %s",
    async (problem) => {
      const f = fixture();
      if (problem === "forbidden path")
        f.agent.changedPaths.mockResolvedValue([
          { path: ".github/workflows/ci.yml", oldMode: "100644", newMode: "100644", blob: "a" },
        ]);
      if (problem === "verification fails")
        f.agent.verify.mockResolvedValue({ ok: false, log: "check failed" });
      if (problem === "changed base") f.agent.headDescendsFrom.mockResolvedValue(false);
      expect(await f.run()).toHaveProperty("status", "not-implemented");
      expect(f.publication).not.toHaveBeenCalled();
      expect(f.labels).toEqual(new Set(["enhancement", STATES.attention.name]));
    },
  );

  it("rechecks assignment before publication", async () => {
    const f = fixture();
    f.agent.verify.mockImplementation(async () => {
      f.issue.assignees = [];
      return { ok: true, log: "" };
    });
    expect(await f.run()).toHaveProperty("status", "not-implemented");
    expect(f.labels.has(STATES.attention.name)).toBe(true);
  });

  it.each([true, false])(
    "clears ready on merge or reports attention on closure (merged = %s)",
    async (merged) => {
      const f = fixture();
      f.labels.add(STATES.ready.name);
      f.pull.state = "closed";
      f.pull.merged = merged;
      expect(await f.run(closed)).toEqual({ status: merged ? "merged" : "closed" });
      expect(f.labels.has(STATES.ready.name)).toBe(false);
      expect(f.labels.has(STATES.attention.name)).toBe(!merged);
      expect(f.labels.has(RUN_LABEL)).toBe(true);
      expect(f.ask).not.toHaveBeenCalled();
      if (!merged)
        expect(upsertMarkedComment).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          12,
          botLogin,
          expect.any(String),
          expect.stringContaining("closed without merging"),
        );
    },
  );

  it("leaves current status alone when an older feature PR's close arrives", async () => {
    const f = fixture();
    f.labels.add(STATES.ready.name);
    f.pull.state = "closed";
    f.list.mockResolvedValue({ data: [{ ...f.pull, number: 33, state: "open" }] });
    expect(await f.run(closed)).toHaveProperty("status", "skipped");
    expect(f.labels.has(STATES.ready.name)).toBe(true);
  });
});
