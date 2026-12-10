import { describe, expect, it } from "vite-plus/test";
import { BUMP_DEPS_BRANCH, featureBranch, isFeatureBranch } from "./branches.ts";

describe("isFeatureBranch", () => {
  it("matches feature branches and nothing else", () => {
    expect(isFeatureBranch(featureBranch(42))).toBe(true);
    expect(isFeatureBranch(BUMP_DEPS_BRANCH)).toBe(false);
    expect(isFeatureBranch("factory/triage-42")).toBe(false);
    expect(isFeatureBranch("factory/feature-42/x")).toBe(false);
  });
});
