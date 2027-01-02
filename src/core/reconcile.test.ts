import { describe, expect, it } from "vite-plus/test";
import { facts, item, proven, pull, report, settings, task } from "./fixtures.ts";
import { applyReport, nextStep } from "./reconcile.ts";
import type { ItemData, State } from "./types.ts";

const at = (state: State, data: ItemData = {}, attempts = 0) => item({ state, data, attempts });
const issue = (state: State, data: ItemData = {}) =>
  item({ id: "issue-1", kind: "issue", parent: null, state, data });

describe("a task", () => {
  it("gets its checks before it is built", () => {
    expect(nextStep(at("ready"), facts())).toMatchObject({ agent: "verify", mode: "write" });
    expect(nextStep(at("ready", { checks: [] }), facts())).toMatchObject({ state: "building" });
  });
  it("waits for the tasks before it, and for a level that builds", () => {
    const open = facts({ dependencies: [at("merging")] });
    expect(nextStep(at("ready"), open).do).toBe("wait");
    expect(nextStep(at("ready"), facts({ dependencies: [at("done")] })).do).toBe("run");
    expect(nextStep(at("ready"), facts({ settings: settings({ level: 1 }) })).do).toBe("wait");
  });
  it("is judged once CI passes, then reviewed, then merged", () => {
    const now = facts({ pull: pull() });
    const open = { ...proven, verified: undefined, reviewed: undefined };
    expect(nextStep(at("verifying", open), facts({ pull: pull({ ci: "pending" }) })).do).toBe(
      "wait",
    );
    expect(nextStep(at("verifying", open), now)).toMatchObject({ agent: "verify", mode: "judge" });
    expect(nextStep(at("verifying", proven), now)).toMatchObject({ state: "reviewing" });
    expect(nextStep(at("reviewing", open), now)).toMatchObject({ agent: "review" });
    expect(nextStep(at("reviewing", proven), now)).toMatchObject({ state: "merging" });
    expect(nextStep(at("merging", proven), now)).toEqual({ do: "merge", head: "h1" });
  });
  it("is repaired twice at most", () => {
    const red = facts({ pull: pull({ ci: "failed", ciLog: "boom" }) });
    expect(nextStep(at("verifying", proven), red)).toMatchObject({
      state: "building",
      data: { round: 1, feedback: [expect.stringContaining("boom")] },
    });
    expect(nextStep(at("verifying", { ...proven, round: 2 }), red)).toMatchObject({
      state: "needs-human",
    });
  });
  it("loses its proof when someone else pushes", () => {
    const pushed = facts({ pull: pull({ head: "h2" }) });
    expect(nextStep(at("merging", proven), pushed)).toMatchObject({
      state: "verifying",
      data: { head: "h2", foreign: true },
    });
  });
  it("is rebased on a conflict", () => {
    const conflict = facts({ pull: pull({ mergeable: false }) });
    expect(nextStep(at("reviewing", proven), conflict)).toMatchObject({ agent: "rebase" });
  });
  it("is reverted when the default branch breaks, but a revert is not", () => {
    const red = facts({ pull: pull({ state: "merged" }), mainCi: "failed" });
    expect(nextStep(at("watching", proven), red)).toEqual({ do: "revert" });
    expect(nextStep(at("watching", { ...proven, reverts: "x" }), red)).toMatchObject({
      state: "needs-human",
    });
  });
  it("stays with a person after its revert, though its pull request is merged", () => {
    const merged = facts({ pull: pull({ state: "merged" }), mainCi: "failed" });
    expect(nextStep(at("needs-human", { ...proven, mergeSha: "m" }), merged).do).toBe("wait");
  });
  it("follows a person who merged it", () => {
    const merged = facts({ pull: pull({ state: "merged", mergeSha: "m" }) });
    expect(nextStep(at("needs-human", proven), merged)).toMatchObject({
      state: "watching",
      data: { mergeSha: "m" },
    });
  });
  it("is not finished when a person closes its pull request", () => {
    const closed = facts({ pull: pull({ state: "closed" }) });
    expect(nextStep(at("merging", proven), closed)).toMatchObject({ state: "needs-human" });
  });
  it("does not take its own push for someone else's while GitHub lags", () => {
    const data = { ...proven, head: "h2", previous: "h1", headAt: 900 };
    expect(nextStep(at("verifying", data), facts({ pull: pull() })).do).toBe("wait");
    const later = facts({ pull: pull(), now: 10_000_000 });
    expect(nextStep(at("verifying", data), later)).toMatchObject({ data: { foreign: true } });
  });
  it("is left alone when it targets another branch", () => {
    const moved = facts({ pull: pull({ base: "release" }) });
    expect(nextStep(at("merging", proven), moved)).toMatchObject({ do: "wait" });
  });
  it("goes back for checks it missed", () => {
    const step = nextStep(at("merging", { ...proven, verified: "h0" }), facts({ pull: pull() }));
    expect(step).toMatchObject({ state: "verifying" });
  });
  it("never builds a revert", () => {
    const red = facts({ pull: pull({ ci: "failed" }) });
    const revert = { ...proven, task: undefined, reverts: "x" };
    expect(nextStep(at("verifying", revert), red)).toMatchObject({ state: "needs-human" });
  });
  it("goes to a person when it is unclear who broke the default branch", () => {
    const unclear = facts({ pull: pull({ state: "merged" }), mainCi: "unclear" });
    expect(nextStep(at("watching", proven), unclear)).toMatchObject({ state: "needs-human" });
  });
  it("is watched after its merge, however many runs failed before", () => {
    const merged = facts({ pull: pull({ state: "merged" }), mainCi: "passed" });
    expect(nextStep(at("watching", proven, 3), merged)).toMatchObject({ state: "done" });
  });
  it("goes to a person after three failed runs", () => {
    expect(nextStep(at("building", {}, 3), facts())).toMatchObject({ state: "needs-human" });
  });
  it("gives up on a CI that never starts", () => {
    const none = facts({ pull: pull({ ci: "none" }), now: 4_000_000 });
    expect(nextStep(at("verifying", { ...proven, since: 0 }), none)).toMatchObject({
      state: "needs-human",
    });
  });
});

describe("a stranger's pull request", () => {
  const pr = (data: ItemData) =>
    item({ id: "pr-7", kind: "pr", state: "reviewing", data: { task: undefined, ...data } });
  it("is reviewed once per commit and left to a person", () => {
    expect(nextStep(pr({ head: "h1" }), facts({ pull: pull() }))).toMatchObject({
      agent: "review",
    });
    expect(
      nextStep(pr({ head: "h1", reviewed: "h1", approved: "h1" }), facts({ pull: pull() })).do,
    ).toBe("wait");
    expect(nextStep(pr({ head: "h1" }), facts({ pull: pull({ draft: true }) })).do).toBe("wait");
  });
  it("merges on /merge, only at the commit the maintainer saw", () => {
    const asked = { ...proven, mergeRequest: { by: "ann", head: "h1" } };
    expect(nextStep(pr(asked), facts({ pull: pull() }))).toEqual({ do: "merge", head: "h1" });
    const later = facts({ pull: pull({ head: "h2" }) });
    expect(nextStep(pr({ ...asked, head: "h2", reviewed: "h2", approved: "h2" }), later).do).toBe(
      "wait",
    );
  });
});

describe("an issue", () => {
  it("closes when its tasks are done, and never without any", () => {
    expect(nextStep(issue("tracking"), facts({ children: [at("done")] }))).toEqual({
      do: "close-issue",
    });
    expect(nextStep(issue("tracking"), facts({ children: [at("done"), at("merging")] })).do).toBe(
      "wait",
    );
    expect(nextStep(issue("tracking"), facts())).toMatchObject({ state: "needs-human" });
  });

  const triage = (change: object, data: ItemData = {}) =>
    applyReport(issue("new", data), { agent: "triage", report: { ...report, ...change } }, 0);
  it("starts a reproduced bug, whoever reported it", () => {
    expect(triage({})).toMatchObject({ state: "tracking", tasks: [task] });
    expect(triage({ size: "several-tasks", task: null })).toMatchObject({ state: "planning" });
  });
  it("starts a feature only from the goals or an approval", () => {
    const feature = { kind: "feature", reproduced: false };
    expect(triage(feature)).toMatchObject({ state: "waiting" });
    expect(triage({ ...feature, goal: "Keep the docs true to the code." })).toMatchObject({
      state: "tracking",
    });
    expect(triage(feature, { approvedBy: "ann" })).toMatchObject({ state: "tracking" });
  });
  it.each([{ reproduced: false }, { confidence: "low" }])("holds a bug with %o", (change) => {
    expect(triage(change)).toMatchObject({ state: "waiting" });
  });
  it("asks before it starts, and stops at a duplicate", () => {
    expect(triage({ questions: ["Which version?"] })).toMatchObject({
      state: "waiting",
      ask: ["Which version?"],
    });
    expect(triage({ duplicateOf: 9 })).toMatchObject({ state: "done" });
  });
});

describe("reports", () => {
  it("tell the builder which behavior failed, not how it is tested", () => {
    const checks = [{ id: "a", behavior: "Empty input prints nothing", script: "secret-script" }];
    const change = applyReport(
      at("verifying", { ...proven, checks }),
      {
        agent: "verify",
        mode: "judge",
        head: "h1",
        failed: ["Empty input prints nothing"],
        checks,
      },
      0,
    );
    expect(change.state).toBe("building");
    expect(JSON.stringify(change.data?.feedback)).not.toContain("secret-script");
  });
  it("end the note that the acceptance checks are being written", () => {
    const writing = { ...at("ready"), note: "Writing the acceptance checks." };
    expect(applyReport(writing, { agent: "verify", mode: "write", checks: [] }, 0)).toMatchObject({
      note: "",
    });
  });
  it("do not approve a commit the review blocks", () => {
    const finding = { severity: "critical", path: "a", line: 1, title: "t", body: "b" } as const;
    const change = applyReport(
      at("reviewing", { ...proven, approved: undefined }),
      {
        agent: "review",
        head: "h1",
        files: ["a"],
        lines: 1,
        report: { assessment: "x", findings: [finding] },
      },
      0,
    );
    expect(change.state).toBe("building");
    expect(change.data?.approved).toBeUndefined();
  });
  it("carry a /merge across a merge commit only if it was for the commit before it", () => {
    const rebased = { agent: "rebase" as const, head: "h2", files: ["a"], lines: 1 };
    const asked = (head: string) =>
      applyReport(at("reviewing", { ...proven, mergeRequest: { by: "ann", head } }), rebased, 0);
    expect(asked("h1").data?.mergeRequest).toEqual({ by: "ann", head: "h2" });
    expect(asked("h0").data).not.toHaveProperty("mergeRequest");
  });
  it("carry a bug's proof across a merge commit, but not the other gates", () => {
    const change = applyReport(
      at("reviewing", proven),
      { agent: "rebase", head: "h2", files: ["a"], lines: 1 },
      0,
    );
    expect(change).toMatchObject({ state: "verifying", data: { head: "h2", proven: "h2" } });
    expect(change.data).not.toHaveProperty("verified");
  });
});
