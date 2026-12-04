import { describe, expect, it } from "vite-plus/test";
import {
  COMPARE_FILE_CAP,
  comparedFiles,
  mergeReadiness,
  stopReason,
  waitedReason,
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
  it("merges once the required checks pass, whatever optional checks say", () => {
    for (const s of ["clean", "unstable", "has_hooks"]) {
      expect(mergeReadiness(s)).toEqual({ state: "ready" });
    }
  });

  it("waits while a required check or rule is pending, or GitHub is still computing", () => {
    for (const s of ["blocked", "unknown", "draft"]) {
      expect(mergeReadiness(s)).toEqual({ state: "wait" });
    }
  });

  it("gives up on what waiting cannot fix", () => {
    expect(mergeReadiness("dirty")).toEqual({ state: "refused", reason: "it has merge conflicts" });
    expect(mergeReadiness("behind")).toMatchObject({ state: "refused" });
  });
});

describe("waitedReason", () => {
  it("says what GitHub last reported", () => {
    expect(waitedReason("blocked", 30)).toMatch(/blocked the merge after 30 minutes/);
    expect(waitedReason(null, 30)).toMatch(/had not worked out/);
    expect(waitedReason("weird", 30)).toContain("`weird`");
  });
});
