import { describe, expect, it } from "vite-plus/test";
import { isSensitivePath, isTriageForbiddenPath } from "./protected.ts";

describe("protected paths", () => {
  it("forbids CI, skills and Git hooks in triage fixes", () => {
    expect(isTriageForbiddenPath(".github/workflows/ci.yml")).toBe(true);
    expect(isTriageForbiddenPath("./.GitHub/CODEOWNERS")).toBe(true);
    expect(isTriageForbiddenPath(".agents/skills/triage/SKILL.md")).toBe(true);
    expect(isTriageForbiddenPath(".vite-hooks/pre-commit")).toBe(true);
    expect(isTriageForbiddenPath("apps/factory/src/tools.ts")).toBe(false);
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
