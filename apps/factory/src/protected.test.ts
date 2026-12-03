import { describe, expect, it } from "vite-plus/test";
import {
  isBumpDepsForbiddenPath,
  isProtectedPath,
  isSamePath,
  isSensitivePath,
  isTriageForbiddenPath,
} from "./protected.ts";

describe("protected paths", () => {
  it("forbids CI, skills and Git hooks in triage fixes", () => {
    expect(isTriageForbiddenPath(".github/workflows/ci.yml")).toBe(true);
    expect(isTriageForbiddenPath("./.GitHub/CODEOWNERS")).toBe(true);
    expect(isTriageForbiddenPath(".agents/skills/triage/SKILL.md")).toBe(true);
    expect(isTriageForbiddenPath(".vite-hooks/pre-commit")).toBe(true);
    expect(isTriageForbiddenPath("apps/factory/src/tools.ts")).toBe(false);
  });

  it("bars bump-deps from skills, hooks and the factory's source, not from .github/", () => {
    expect(isBumpDepsForbiddenPath(".agents/skills/bump-deps/SKILL.md")).toBe(true);
    expect(isBumpDepsForbiddenPath(".vite-hooks/pre-commit")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/protected.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("./Apps/Factory/src/changes.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/log.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/new-module.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/review/report.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/triage/context.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/fixture.test.ts.json")).toBe(true);
    // `.github/` is checked by checkActionPinChange instead.
    expect(isBumpDepsForbiddenPath(".github/workflows/ci.yml")).toBe(false);
    expect(isBumpDepsForbiddenPath("package.json")).toBe(false);
    expect(isBumpDepsForbiddenPath("apps/factory/package.json")).toBe(false);
    expect(isBumpDepsForbiddenPath("pnpm-lock.yaml")).toBe(false);
    expect(isBumpDepsForbiddenPath("apps/factory/scripts/logs.ts")).toBe(false);
    expect(isBumpDepsForbiddenPath("apps/website/src/agents.ts")).toBe(false);
  });

  it("bars bump-deps from every test file, at any depth", () => {
    expect(isBumpDepsForbiddenPath("apps/factory/src/webhook.test.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/review/report.test.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("./Apps/Factory/src/Protected.Test.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/scripts/x.test.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/src/a.spec.tsx")).toBe(true);
    expect(isBumpDepsForbiddenPath("test/b.test.mjs")).toBe(true);
    expect(isBumpDepsForbiddenPath("c.spec.cjs")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/src/testing.ts")).toBe(false);
    expect(isBumpDepsForbiddenPath("docs/test.md")).toBe(false);
  });

  it("bars bump-deps from package manager hooks and patch files", () => {
    expect(isBumpDepsForbiddenPath(".npmrc")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/.npmrc")).toBe(true);
    expect(isBumpDepsForbiddenPath(".pnpmfile.cjs")).toBe(true);
    expect(isBumpDepsForbiddenPath(".pnpmfile.mjs")).toBe(true);
    expect(isBumpDepsForbiddenPath("patches/octokit@5.0.5.patch")).toBe(true);
    expect(isBumpDepsForbiddenPath("patches/anything")).toBe(true);
    expect(isBumpDepsForbiddenPath("patches")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/fix.patch")).toBe(true);
    expect(isBumpDepsForbiddenPath("docs/patches.md")).toBe(false);
  });

  it("bars bump-deps from every Vite, Cloudflare and Wrangler config, at any depth", () => {
    expect(isBumpDepsForbiddenPath("vite.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/vite.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/vite.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("packages/a/b/vite.config.mts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/vite.config.js")).toBe(true);
    expect(isBumpDepsForbiddenPath("cloudflare.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/cloudflare.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/vite.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("wrangler.json")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/wrangler.jsonc")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/Wrangler.toml")).toBe(true);
    expect(isBumpDepsForbiddenPath("docs/wrangler.md")).toBe(false);
    expect(isBumpDepsForbiddenPath("docs/my-vite.config.ts")).toBe(false);
    expect(isBumpDepsForbiddenPath("vite.config.ts.md")).toBe(false);
  });

  it("forbids a forbidden directory's bare name and its parents, which a file would replace", () => {
    expect(isTriageForbiddenPath(".vite-hooks")).toBe(true);
    expect(isTriageForbiddenPath(".github")).toBe(true);
    expect(isTriageForbiddenPath(".githubx/a")).toBe(false);
    expect(isProtectedPath(".github")).toBe(true);
    expect(isProtectedPath(".GitHub/workflows/ci.yml")).toBe(true);
    expect(isBumpDepsForbiddenPath(".agents")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/review")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory")).toBe(true);
    expect(isBumpDepsForbiddenPath("Apps")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/protected.ts/x")).toBe(true);
    // A directory named like a test file is not a test file.
    expect(isBumpDepsForbiddenPath("apps/factory/src/a.test.ts/index.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/src/agents.ts")).toBe(false);
  });

  it("flags files that run in CI or at deploy time", () => {
    expect(isSensitivePath("package.json")).toBe(true);
    expect(isSensitivePath("apps/factory/package.json")).toBe(true);
    expect(isSensitivePath("pnpm-lock.yaml")).toBe(true);
    expect(isSensitivePath("apps/factory/cloudflare.config.ts")).toBe(true);
    expect(isSensitivePath("vite.config.ts")).toBe(true);
    expect(isSensitivePath("apps/factory/vite.config.js")).toBe(true);
    expect(isSensitivePath("vite.config.mts")).toBe(true);
    expect(isSensitivePath("apps/factory/cloudflare.config.js")).toBe(true);
    expect(isSensitivePath("apps/factory/wrangler.toml")).toBe(true);
    expect(isSensitivePath(".pnpmfile.cjs")).toBe(true);
    expect(isSensitivePath(".npmrc")).toBe(true);
    expect(isSensitivePath("apps/factory/src/tools.ts")).toBe(false);
  });

  it("compares paths the way the bars do", () => {
    expect(isSamePath("./Patches/A.diff", ["patches/a.diff"])).toBe(true);
    expect(isSamePath("patches/a.diff", ["patches/b.diff"])).toBe(false);
  });
});
