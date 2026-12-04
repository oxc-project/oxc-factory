import { describe, expect, it } from "vite-plus/test";
import {
  BUMP_DEPS_BRANCH,
  featureBranch,
  isFeatureBranch,
  isTriageFixBranch,
  triageFixBranch,
} from "./branches.ts";

describe("isTriageFixBranch", () => {
  it("matches triage's fix branches and nothing else", () => {
    expect(isTriageFixBranch(triageFixBranch(42))).toBe(true);
    expect(isTriageFixBranch(BUMP_DEPS_BRANCH)).toBe(false);
    expect(isTriageFixBranch("factory/triage-42-extra")).toBe(false);
    expect(isTriageFixBranch("alice/factory/triage-42")).toBe(false);
  });
});

describe("isFeatureBranch", () => {
  it("matches feature branches, which are not triage fix branches", () => {
    expect(isFeatureBranch(featureBranch(42))).toBe(true);
    expect(isTriageFixBranch(featureBranch(42))).toBe(false);
    expect(isFeatureBranch(triageFixBranch(42))).toBe(false);
    expect(isFeatureBranch("factory/feature-42/x")).toBe(false);
  });
});
