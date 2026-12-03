import { describe, expect, it } from "vite-plus/test";
import {
  COMPARE_FILE_CAP,
  comparedFiles,
  checkRunResult,
  commitStatusResults,
  hasRequiredChecks,
  mergeReadiness,
  stopReason,
  waitedReason,
  type CheckResult,
  type MergeState,
} from "./merge.ts";

const SHA = "8c79f1f232351812ea917f1f38fd8b9508dba0af";
const REVIEWED = { headSha: SHA, baseRef: "main" };

function state(overrides: Partial<MergeState> = {}): MergeState {
  return { open: true, headSha: SHA, baseRef: "main", draft: false, labels: [], ...overrides };
}

function file(filename: string) {
  return { filename, status: "modified", additions: 1, deletions: 0 };
}

describe("comparedFiles", () => {
  it("is complete below the compare API's cap", () => {
    const listed = comparedFiles([file("a.ts"), file("b.ts")]);
    expect(listed.complete).toBe(true);
    expect(listed.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("is incomplete at the cap, or when GitHub omits the files", () => {
    const capped = Array.from({ length: COMPARE_FILE_CAP }, (_, i) => file(`f${i}.ts`));
    expect(comparedFiles(capped).complete).toBe(false);
    expect(comparedFiles(undefined)).toEqual({ files: [], complete: false });
  });
});

describe("stopReason", () => {
  it("lets the reviewed, open, ready head merge", () => {
    expect(stopReason(state(), REVIEWED)).toBeNull();
  });

  it("stops on a close, a push, a draft or review: skip", () => {
    const stopped = (reason: string) => ({ status: "stopped", reason });
    expect(stopReason(state({ open: false }), REVIEWED)).toEqual(stopped("it was closed"));
    expect(stopReason(state({ headSha: "0".repeat(40) }), REVIEWED)).toEqual(
      stopped("someone pushed to it"),
    );
    expect(stopReason(state({ draft: true }), REVIEWED)).toEqual(stopped("it became a draft"));
    expect(stopReason(state({ labels: ["Review: Skip"] }), REVIEWED)).toEqual(
      stopped("it was labeled review: skip"),
    );
  });

  it("does not merge a retargeted pull request, and says why, since no run starts for it", () => {
    expect(stopReason(state({ baseRef: "next" }), REVIEWED)).toEqual({
      status: "not-merged",
      reason: "its base branch changed to `next` after the review read the old one",
    });
  });
});

describe("mergeReadiness", () => {
  const required = { required: true } as const;
  const none = (...checks: CheckResult[]) => ({ required: false, checks }) as const;
  const passed = (name: string): CheckResult => ({ name, completed: true, passed: true });
  const pending = (name: string): CheckResult => ({ name, completed: false, passed: false });
  const failed = (name: string): CheckResult => ({ name, completed: true, passed: false });

  it("merges once the required checks pass, whatever other checks say", () => {
    for (const s of ["clean", "unstable", "has_hooks"]) {
      expect(mergeReadiness(s, required)).toEqual({ state: "ready" });
    }
  });

  it("without required checks, waits for every check on the commit", () => {
    for (const s of ["clean", "unstable", "has_hooks"]) {
      expect(mergeReadiness(s, none(passed("ci"), pending("lint")))).toEqual({
        state: "wait",
        pending: "lint",
      });
      expect(mergeReadiness(s, none(passed("ci"), passed("lint")))).toEqual({ state: "ready" });
      expect(mergeReadiness(s, none())).toEqual({ state: "ready" });
    }
  });

  it("without required checks, refuses a failed check, or checks it cannot read", () => {
    expect(mergeReadiness("unstable", none(pending("ci"), failed("lint`\n@x")))).toEqual({
      state: "refused",
      reason: "the check ``lint` @x`` failed",
    });
    expect(mergeReadiness("unstable", { required: false, checks: null })).toMatchObject({
      state: "refused",
    });
  });

  it("waits while GitHub blocks the merge or is still computing", () => {
    for (const s of ["blocked", "unknown", "draft"]) {
      expect(mergeReadiness(s, required)).toEqual({ state: "wait" });
      expect(mergeReadiness(s, none(failed("ci")))).toEqual({ state: "wait" });
    }
  });

  it("refuses what waiting cannot fix", () => {
    expect(mergeReadiness("dirty", required)).toEqual({
      state: "refused",
      reason: "it has merge conflicts",
    });
    expect(mergeReadiness("behind", none())).toMatchObject({ state: "refused" });
  });
});

describe("check results", () => {
  it("counts success, neutral and skipped check runs as passed", () => {
    expect(checkRunResult({ name: "a", status: "completed", conclusion: "skipped" })).toEqual({
      name: "a",
      completed: true,
      passed: true,
    });
    expect(checkRunResult({ name: "a", status: "completed", conclusion: "failure" }).passed).toBe(
      false,
    );
    expect(checkRunResult({ name: "a", status: "in_progress", conclusion: null })).toEqual({
      name: "a",
      completed: false,
      passed: false,
    });
  });

  it("keeps the newest status of each context", () => {
    expect(
      commitStatusResults([
        { context: "ci", state: "success" },
        { context: "ci", state: "failure" },
        { context: "deploy", state: "pending" },
        { context: "lint", state: "error" },
      ]),
    ).toEqual([
      { name: "ci", completed: true, passed: true },
      { name: "deploy", completed: false, passed: false },
      { name: "lint", completed: true, passed: false },
    ]);
  });
});

describe("hasRequiredChecks", () => {
  it("reads classic branch protection", () => {
    const protection = (contexts: string[], enforcement_level = "everyone") => ({
      required_status_checks: { enforcement_level, contexts, checks: [] },
    });
    expect(hasRequiredChecks(protection(["ci"]), [])).toBe(true);
    expect(hasRequiredChecks(protection([]), [])).toBe(false);
    expect(hasRequiredChecks(protection(["ci"], "off"), [])).toBe(false);
    expect(hasRequiredChecks(null, [])).toBe(false);
    expect(hasRequiredChecks({}, [])).toBe(false);
  });

  it("reads rulesets", () => {
    const rule = (checks: { context: string }[]) => ({
      type: "required_status_checks",
      parameters: { required_status_checks: checks, strict_required_status_checks_policy: false },
    });
    expect(hasRequiredChecks(undefined, [{ type: "deletion" }, rule([{ context: "ci" }])])).toBe(
      true,
    );
    expect(hasRequiredChecks(undefined, [rule([])])).toBe(false);
    expect(hasRequiredChecks(undefined, [{ type: "pull_request", parameters: {} }])).toBe(false);
  });
});

describe("waitedReason", () => {
  it("says what GitHub last reported", () => {
    expect(waitedReason("blocked", 30)).toMatch(/blocked the merge after 30 minutes/);
    expect(waitedReason(null, 30)).toMatch(/had not worked out/);
    expect(waitedReason("weird", 30)).toContain("`weird`");
    expect(waitedReason("unstable", 30, "ci")).toMatch(/check `ci` had not completed after 30/);
  });
});
