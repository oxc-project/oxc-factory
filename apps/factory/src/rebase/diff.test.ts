/// <reference types="vite/client" />
import { describe, expect, it } from "vite-plus/test";
import policyText from "../../../../.agents/policy.json?raw";
import { NO_POLICY, parsePolicy } from "../policy.ts";
import { forbiddenResolution, resolutionChanged, subsetViolation } from "./diff.ts";

/** The pull request's own diff, whole. */
const ORIGINAL = {
  paths: ["src/a.ts", "src/b.ts", "src/old.ts", "src/new.ts"],
  complete: true,
};

describe("subsetViolation", () => {
  it("passes a rebase that changes only the pull request's paths", () => {
    expect(subsetViolation(ORIGINAL, ["src/a.ts", "src/b.ts"])).toBeNull();
    // A rename's old path is one of the pull request's paths too.
    expect(subsetViolation(ORIGINAL, ["src/old.ts", "src/new.ts"])).toBeNull();
    expect(subsetViolation(ORIGINAL, [])).toBeNull();
  });

  it("fails naming a path outside the pull request's diff", () => {
    expect(subsetViolation(ORIGINAL, ["src/a.ts", "src/evil.ts"])).toBe(
      "the rebase changed `src/evil.ts`, which the pull request's diff does not touch",
    );
  });

  it("names up to five outside paths, then counts the rest", () => {
    const rebased = ["a", "b", "c", "d", "e", "f"].map((name) => `src/${name}.ts`);
    expect(subsetViolation({ paths: [], complete: true }, rebased)).toBe(
      "the rebase changed `src/a.ts`, `src/b.ts`, `src/c.ts`, `src/d.ts`, `src/e.ts` and 1 more, which the pull request's diff does not touch",
    );
  });

  it("refuses an original list GitHub may have cut short", () => {
    // A compare at its file cap, and a comparison whose files GitHub omitted: neither list is
    // whole, so neither is checked against its part.
    for (const paths of [[], ["src/a.ts"]]) {
      expect(subsetViolation({ paths, complete: false }, paths)).toBe(
        "GitHub may not have listed every path this pull request's diff touches, so the factory cannot check the rebased branch against them",
      );
    }
  });
});

describe("resolutionChanged", () => {
  it("names exactly the paths whose rebased content differs from the original head's", () => {
    const original = new Map([
      ["src/a.ts", "the original head's content"],
      ["src/b.ts", "the pull request's own change"],
      ["src/c.ts", null],
      ["src/d.ts", "untouched"],
    ]);
    const rebased = new Map([
      // The resolution rewrote this file's conflict.
      ["src/a.ts", "both sides' changes"],
      // The pull request's own change, replayed unchanged.
      ["src/b.ts", "the pull request's own change"],
      // The original head had no file here; the resolution wrote one.
      ["src/c.ts", "resolved from nothing"],
      // A conflict git merged by itself, to the same content either way.
      ["src/d.ts", "untouched"],
      // A file the resolution added.
      ["src/e.ts", "added"],
    ]);
    expect(resolutionChanged(original, rebased)).toEqual(["src/a.ts", "src/c.ts", "src/e.ts"]);
  });

  it("names a path the original head held that the rebased side does not", () => {
    expect(resolutionChanged(new Map([["src/f.ts", "gone"]]), new Map())).toEqual(["src/f.ts"]);
    expect(resolutionChanged(new Map([["src/f.ts", null]]), new Map([["src/f.ts", null]]))).toEqual(
      [],
    );
  });
});

describe("forbiddenResolution", () => {
  it("names what the resolution changed under the floors and the policy", () => {
    const policy = { ...NO_POLICY, triage_forbidden: ["infra/"] };
    const changed = [
      ".github/workflows/deploy.yml",
      ".agents/skills/review/SKILL.md",
      ".vite-hooks/check.sh",
      "src/a.ts",
      "infra/deploy.sh",
    ];
    expect(forbiddenResolution(policy, changed)).toEqual([
      ".github/workflows/deploy.yml",
      ".agents/skills/review/SKILL.md",
      ".vite-hooks/check.sh",
      "infra/deploy.sh",
    ]);
  });

  it("leaves a change the pull request itself made, and catches the resolution's write", () => {
    // The pull request's own change to a forbidden path replays with the content its head
    // already had, so the resolution did not change it; the resolution's own write did.
    const original = new Map([
      [".github/workflows/ci.yml", "the pull request's own change"],
      ["src/a.ts", "the original head's content"],
    ]);
    const rebased = new Map([
      [".github/workflows/ci.yml", "the pull request's own change"],
      ["src/a.ts", "both sides' changes"],
      [".agents/skills/new/SKILL.md", "written by the resolution"],
    ]);
    const changed = resolutionChanged(original, rebased);
    expect(changed).toEqual([".agents/skills/new/SKILL.md", "src/a.ts"]);
    expect(forbiddenResolution(NO_POLICY, changed)).toEqual([".agents/skills/new/SKILL.md"]);
  });

  it("applies the repository's own policy", () => {
    const parsed = parsePolicy(policyText);
    expect(parsed.ok).toBe(true);
    const forbidden = parsed.ok
      ? forbiddenResolution(parsed.policy, [
          "apps/factory/src/rebase/diff.ts",
          ".github/workflows/deploy.yml",
        ])
      : [];
    expect(forbidden).toEqual([".github/workflows/deploy.yml"]);
  });
});
