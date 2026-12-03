import { describe, expect, it } from "vite-plus/test";
import { isBumpDepsForbiddenPath, isSensitivePath, isTriageForbiddenPath } from "./protected.ts";

describe("protected paths", () => {
  it("forbids CI, skills and Git hooks in triage fixes", () => {
    expect(isTriageForbiddenPath(".github/workflows/ci.yml")).toBe(true);
    expect(isTriageForbiddenPath("./.GitHub/CODEOWNERS")).toBe(true);
    expect(isTriageForbiddenPath(".agents/skills/triage/SKILL.md")).toBe(true);
    expect(isTriageForbiddenPath(".vite-hooks/pre-commit")).toBe(true);
    expect(isTriageForbiddenPath("apps/factory/src/tools.ts")).toBe(false);
  });

  it("bars bump-deps from skills, hooks and the factory's safety files, not from .github/", () => {
    expect(isBumpDepsForbiddenPath(".agents/skills/bump-deps/SKILL.md")).toBe(true);
    expect(isBumpDepsForbiddenPath(".vite-hooks/pre-commit")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/protected.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("./Apps/Factory/src/changes.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/bump-deps/workflow.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/review/report.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/cloudflare.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("cloudflare.config.ts")).toBe(true);
    // `.github/` is checked by checkActionPinChange instead.
    expect(isBumpDepsForbiddenPath(".github/workflows/ci.yml")).toBe(false);
    expect(isBumpDepsForbiddenPath("package.json")).toBe(false);
    expect(isBumpDepsForbiddenPath("pnpm-lock.yaml")).toBe(false);
    expect(isBumpDepsForbiddenPath("apps/factory/src/tools.ts")).toBe(false);
  });

  it("flags files that run in CI or at deploy time", () => {
    expect(isSensitivePath("package.json")).toBe(true);
    expect(isSensitivePath("apps/factory/package.json")).toBe(true);
    expect(isSensitivePath("pnpm-lock.yaml")).toBe(true);
    expect(isSensitivePath("apps/factory/cloudflare.config.ts")).toBe(true);
    expect(isSensitivePath("vite.config.ts")).toBe(true);
    expect(isSensitivePath("apps/factory/src/tools.ts")).toBe(false);
  });
});
