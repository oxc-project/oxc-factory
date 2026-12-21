/// <reference types="vite/client" />
import { describe, expect, it } from "vite-plus/test";
import policyText from "../../../.agents/policy.json?raw";
import { NO_POLICY, parsePolicy, type RepoPolicy } from "./policy.ts";
import {
  autoMergeAllows,
  autoMergeExcept,
  BUILD_CONFIG_NAMES,
  bumpDepsForbidden,
  checkActionPinChange,
  draftForbidden,
  isProtectedPath,
  isSandboxRelayAction,
  isSandboxRelayPath,
  isSamePath,
  isSensitivePath,
  isPlannedForbiddenPath,
  isTriageForbiddenPath,
  plannedForbidden,
  policyTriageForbidden,
  SANDBOX_RELAY_PATHS,
  triageForbidden,
  type PathChange,
} from "./protected.ts";

/** This repository's own policy, as `.agents/policy.json` declares it. */
function ownPolicy(): RepoPolicy {
  const parsed = parsePolicy(policyText);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.policy;
}

/** A bar on changed paths, applied to a regular file at `path`, or with `link` a symbolic link. */
function byPath(
  forbidden: (change: PathChange) => boolean,
  link = false,
): (path: string) => boolean {
  return (path) => forbidden({ path, link });
}

/** bump-deps' bar on this repository, which the tests below pin to the old hard-coded one. */
const isBumpDepsForbiddenPath = byPath(bumpDepsForbidden(ownPolicy()));

describe("a draft task's bar", () => {
  it("allows only paths inside .github/ as written, less the policy's triage_forbidden", () => {
    const bar = byPath(draftForbidden(NO_POLICY));
    expect(bar(".github/workflows/ci.yml")).toBe(false);
    expect(bar("./.github/CODEOWNERS")).toBe(false);
    for (const path of [
      ".github",
      ".github/",
      ".GitHub/workflows/ci.yml",
      ".github//x",
      ".github/../src/a.ts",
      "src/a.ts",
      ".agents/skills/x/SKILL.md",
    ]) {
      expect(bar(path), path).toBe(true);
    }
    const policy = { ...NO_POLICY, triage_forbidden: [".github/workflows/deploy.yml"] };
    expect(byPath(draftForbidden(policy))(".github/workflows/deploy.yml")).toBe(true);
  });

  it("never drafts the sandbox relay or the workflows that run it", () => {
    const bar = byPath(draftForbidden(NO_POLICY));
    for (const path of [
      ".github/actions/sandbox-relay/relay.js",
      ".github/actions/sandbox-relay/factory-sandbox.yml",
      ".github/actions/sandbox-relay/controls/action.yml",
      ".github/actions/sandbox-relay",
      ".github/actions",
      ".github/workflows/factory-sandbox.yml",
      ".github/workflows/sandbox-relay-test.yml",
      ".GitHub/Workflows/Factory-Sandbox.yml",
    ]) {
      expect([path, bar(path)]).toEqual([path, true]);
    }
    expect(bar(".github/actions/other/action.yml")).toBe(false);
    expect(bar(".github/workflows/factory-sandbox-other.yml")).toBe(false);
  });
});

describe("the sandbox relay's floor", () => {
  it("names the relay's directory, the sandbox workflow and the relay's self-test", () => {
    expect(SANDBOX_RELAY_PATHS).toEqual([
      ".github/actions/sandbox-relay/",
      ".github/workflows/factory-sandbox.yml",
      ".github/workflows/sandbox-relay-test.yml",
    ]);
    expect(isSandboxRelayPath(".github/actions/sandbox-relay/action.yml")).toBe(true);
    expect(isSandboxRelayPath("./.GITHUB/actions/Sandbox-Relay/relay.js")).toBe(true);
    // A file written at a parent would replace the relay.
    expect(isSandboxRelayPath(".github/workflows")).toBe(true);
    expect(isSandboxRelayPath(".github")).toBe(true);
    expect(isSandboxRelayPath(".github/actions/sandbox-relay-other/action.yml")).toBe(false);
    expect(isSandboxRelayPath(".github/workflows/ci.yml")).toBe(false);
    expect(isSandboxRelayPath("apps/factory/src/runner/template.ts")).toBe(false);
  });

  it("bars bump-deps from the relay and its workflows on every repository, not the rest of .github/", () => {
    for (const policy of [NO_POLICY, ownPolicy()]) {
      const bump = byPath(bumpDepsForbidden(policy));
      for (const link of [false, true]) {
        const bumpLink = byPath(bumpDepsForbidden(policy), link);
        for (const path of [
          ".github/actions/sandbox-relay/relay.js",
          ".github/actions/sandbox-relay/probe.js",
          ".github/actions/sandbox-relay/action.yml",
          ".github/actions/sandbox-relay/controls/action.yml",
          ".github/actions/sandbox-relay/factory-sandbox.yml",
          ".github/actions/sandbox-relay",
          ".github/workflows/factory-sandbox.yml",
          ".github/workflows/sandbox-relay-test.yml",
          "./.GitHub/Workflows/Factory-Sandbox.yml",
        ]) {
          expect([path, link, bumpLink(path)]).toEqual([path, link, true]);
        }
      }
      // The pin rule, not this bar, still decides every other workflow.
      expect(bump(".github/workflows/ci.yml")).toBe(false);
      expect(bump(".github/workflows/factory-sandbox-other.yml")).toBe(false);
      expect(bump(".github/actions/other/action.yml")).toBe(false);
    }
  });

  it("refuses a re-pin of the relay in any workflow, and keeps every other re-pin", () => {
    const old = "1111111111111111111111111111111111111111";
    const next = "2222222222222222222222222222222222222222";
    for (const action of [
      "oxc-project/oxc-factory/.github/actions/sandbox-relay",
      "someone/fork/.github/actions/sandbox-relay",
      "Oxc-Project/Oxc-Factory/.GitHub/Actions/Sandbox-Relay",
    ]) {
      expect(isSandboxRelayAction(action)).toBe(true);
      const before = `steps:\n  - uses: ${action}@${old} # sandbox-relay-v1\n`;
      const after = `steps:\n  - uses: ${action}@${next} # sandbox-relay-v2\n`;
      expect(checkActionPinChange(".github/workflows/ci.yml", before, after)).toEqual({
        ok: false,
        reason:
          ".github/workflows/ci.yml: line 2 re-pins the sandbox relay, which only a person changes",
      });
    }
    expect(isSandboxRelayAction("actions/cache/restore")).toBe(false);
    expect(isSandboxRelayAction("someone/sandbox-relay")).toBe(false);
    const before = `steps:\n  - uses: actions/cache/restore@${old} # v6.0.0\n`;
    const after = `steps:\n  - uses: actions/cache/restore@${next} # v6.1.0\n`;
    expect(checkActionPinChange(".github/workflows/ci.yml", before, after)).toEqual({
      ok: true,
      pins: [
        {
          path: ".github/workflows/ci.yml",
          line: 2,
          action: "actions/cache/restore",
          owner: "actions",
          repo: "cache",
          sha: next,
          tag: "v6.1.0",
        },
      ],
    });
  });
});

describe("a planned task's floor", () => {
  it("allows the skills and keeps the rest of the triage floor", () => {
    expect(isPlannedForbiddenPath(".agents/skills/build/SKILL.md")).toBe(false);
    expect(isPlannedForbiddenPath("./.agents/skills/new/SKILL.md")).toBe(false);
    for (const path of [
      ".agents/policy.json",
      ".agents/environment.json",
      ".agents/other.md",
      ".agents",
      ".agents/skills",
      ".agents/skills/",
      ".agents/skills//x.md",
      ".agents/skills/../policy.json",
      ".Agents/skills/build/SKILL.md",
      ".agents/Skills/build/SKILL.md",
      ".github/workflows/ci.yml",
      ".vite-hooks/pre-commit",
    ]) {
      expect(isPlannedForbiddenPath(path), path).toBe(true);
    }
    expect(isPlannedForbiddenPath("apps/factory/src/tools.ts")).toBe(false);
  });

  it("bars the package manager's settings files at any depth", () => {
    for (const path of [
      ".npmrc",
      "apps/x/.npmrc",
      ".NPMRC",
      ".pnpmfile.cjs",
      "a/.pnpmfile.mjs",
      "package.yaml",
      "apps/x/package.json5",
    ]) {
      expect(isPlannedForbiddenPath(path), path).toBe(true);
    }
    expect(isPlannedForbiddenPath("docs/npmrc.md")).toBe(false);
    expect(isPlannedForbiddenPath("pnpm-workspace.yaml")).toBe(false);
  });

  it("adds the policy's triage_forbidden, which can bar the skills", () => {
    const forbid = byPath(
      plannedForbidden({ ...NO_POLICY, triage_forbidden: [".agents/skills/"] }),
    );
    expect(forbid(".agents/skills/build/SKILL.md")).toBe(true);
    expect(byPath(plannedForbidden(NO_POLICY))(".agents/skills/build/SKILL.md")).toBe(false);
    expect(byPath(plannedForbidden(NO_POLICY))(".agents/policy.json")).toBe(true);
    // The triage floor itself is unchanged.
    expect(byPath(triageForbidden(NO_POLICY))(".agents/skills/build/SKILL.md")).toBe(true);
  });
});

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

  it("bars bump-deps from every Vite, Cloudflare, Wrangler and Void config, at any depth", () => {
    expect(isBumpDepsForbiddenPath("vite.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/vite.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/vite.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("packages/a/b/vite.config.mts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/vite.config.js")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/vitest.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("vitest.config.mjs")).toBe(true);
    expect(isBumpDepsForbiddenPath("vitest.workspace.json")).toBe(true);
    expect(isBumpDepsForbiddenPath("cloudflare.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/cloudflare.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/src/vite.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("wrangler.json")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/factory/wrangler.jsonc")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/Wrangler.toml")).toBe(true);
    expect(isBumpDepsForbiddenPath("void.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/void.config.ts")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/void.config.mjs")).toBe(true);
    expect(isBumpDepsForbiddenPath("apps/website/void.lock.json")).toBe(true);
    expect(isBumpDepsForbiddenPath("docs/void.config.md")).toBe(false);
    expect(isBumpDepsForbiddenPath("docs/wrangler.md")).toBe(false);
    expect(isBumpDepsForbiddenPath("docs/my-vite.config.ts")).toBe(false);
    expect(isBumpDepsForbiddenPath("vite.config.ts.md")).toBe(false);
  });

  it("counts every PostCSS and Tailwind config as a build config, at any depth", () => {
    const configs = [
      "postcss.config.js",
      "apps/website/postcss.config.mjs",
      "postcss.config.cjs",
      "a/b/postcss.config.ts",
      "postcss.config.mts",
      "postcss.config.cts",
      ".postcssrc",
      "apps/website/.postcssrc",
      ".postcssrc.json",
      ".postcssrc.yaml",
      ".postcssrc.yml",
      ".postcssrc.js",
      ".postcssrc.cjs",
      ".postcssrc.mjs",
      ".postcssrc.ts",
      ".postcssrc.cts",
      ".postcssrc.mts",
      "tailwind.config.js",
      "apps/website/tailwind.config.ts",
      "tailwind.config.cjs",
      "tailwind.config.mjs",
      "tailwind.config.mts",
      "tailwind.config.cts",
      "./Apps/Website/PostCSS.Config.MJS",
      "Tailwind.Config.TS",
      ".PostCSSrc.YML",
    ];
    for (const path of configs) {
      expect([path, isSensitivePath(path)]).toEqual([path, true]);
      expect([path, isBumpDepsForbiddenPath(path)]).toEqual([path, true]);
    }
    // Without the flag, only the floor applies.
    const floor = byPath(bumpDepsForbidden(NO_POLICY));
    expect(floor("apps/website/postcss.config.mjs")).toBe(false);
    for (const path of [
      "docs/postcss.md",
      "my-postcss.config.js",
      "postcss.config.js.md",
      ".postcssrc.md",
      ".postcssrcx",
      "tailwind.config.json",
      "src/tailwind.css",
    ]) {
      expect([path, isSensitivePath(path)]).toEqual([path, false]);
    }
  });

  it("names in BUILD_CONFIG_NAMES only build configs BUILD_CONFIG matches", () => {
    for (const name of BUILD_CONFIG_NAMES) {
      const matches = ["ts", "json"].some((ext) => isSensitivePath(name.replace("*", ext)));
      expect([name, matches]).toEqual([name, true]);
    }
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
    expect(isSensitivePath("apps/factory/vitest.config.ts")).toBe(true);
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

/**
 * bump-deps' bar as `src/protected.ts` hard-coded it before `.agents/policy.json` (5a42b7b), with
 * the one floor added since: the sandbox relay and the workflows that run it (#236 t09), which only
 * adds to it.
 */
function legacyBumpDepsForbidden(path: string): boolean {
  const normalized = path
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .toLowerCase();
  const touches = (prefix: string) => {
    const name = prefix.replace(/\/+$/, "");
    return (
      normalized === name || normalized.startsWith(`${name}/`) || name.startsWith(`${normalized}/`)
    );
  };
  return (
    [
      ".agents/",
      ".vite-hooks/",
      "apps/factory/src/",
      ".github/actions/sandbox-relay/",
      ".github/workflows/factory-sandbox.yml",
      ".github/workflows/sandbox-relay-test.yml",
    ].some(touches) ||
    /(?:^|\/)(?:(?:vite|cloudflare)\.config\.[cm]?[jt]s|wrangler\.(?:json|jsonc|toml))$/.test(
      normalized,
    ) ||
    /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|\.pnpmfile\.[cm]?js|\.npmrc|[^/]+\.patch)$|(?:^|\/)patches(?:\/|$)/.test(
      normalized,
    )
  );
}

/**
 * Changed paths as git reports them. A path with a trailing slash, which git never reports, is
 * left out: the old bar let `apps/` through, the new one refuses it.
 */
const CORPUS = [
  ".agents",
  ".agents/policy.json",
  ".agents/skills/bump-deps/SKILL.md",
  ".github",
  ".github/actions",
  ".github/actions/sandbox-relay",
  ".github/actions/sandbox-relay/relay.js",
  ".github/actions/sandbox-relay-other/action.yml",
  ".github/workflows",
  ".github/workflows/ci.yml",
  ".github/workflows/factory-sandbox.yml",
  ".GitHub/Workflows/Sandbox-Relay-Test.yml",
  ".GitHub/CODEOWNERS",
  ".npmrc",
  ".pnpmfile.cjs",
  ".vite-hooks/pre-commit",
  "./Apps/Factory/src/changes.ts",
  "/apps/factory/src/x.ts",
  "Apps",
  "apps",
  "apps/factory",
  "apps/factory/cloudflare.config.ts",
  "apps/factory/fix.patch",
  "apps/factory/package.json",
  "apps/factory/scripts/logs.ts",
  "apps/factory/scripts/x.test.ts",
  "apps/factory/src",
  "apps/factory/src/",
  "apps/factory/src/a.test.ts/index.ts",
  "apps/factory/src/review/report.ts",
  "apps/factory/srcx/a.ts",
  "apps/factory/vite.config.js",
  "apps/factory/wrangler.jsonc",
  "apps/website/.npmrc",
  "apps/website/src/a.spec.tsx",
  "apps/website/src/agents.ts",
  "apps/website/src/testing.ts",
  "apps/website/vite.config.ts",
  "apps/website/Wrangler.toml",
  "c.spec.cjs",
  "docs/patches.md",
  "docs/test.md",
  "docs/wrangler.md",
  "package.json",
  "patches",
  "patches/octokit@5.0.5.patch",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "README.md",
  "vite.config.ts",
  "vite.config.ts.md",
];

describe("repository policy", () => {
  it("keeps this repository's protection exactly what it was before the policy file", () => {
    for (const link of [false, true]) {
      const bump = byPath(bumpDepsForbidden(ownPolicy()), link);
      const triage = byPath(triageForbidden(ownPolicy()), link);
      for (const path of CORPUS) {
        expect([path, link, bump(path)]).toEqual([path, link, legacyBumpDepsForbidden(path)]);
        expect([path, link, triage(path)]).toEqual([path, link, isTriageForbiddenPath(path)]);
      }
    }
  });

  it("holds every other repository to the floor only", () => {
    const floor = byPath(bumpDepsForbidden(NO_POLICY));
    expect(floor(".agents/skills/bump-deps/SKILL.md")).toBe(true);
    expect(floor(".vite-hooks/pre-commit")).toBe(true);
    expect(floor(".npmrc")).toBe(true);
    expect(floor("packages/a/.pnpmfile.cjs")).toBe(true);
    expect(floor("patches/a.patch")).toBe(true);
    // rf17d: pnpm reads these as project manifests, and runs a new project's postinstall.
    for (const path of ["apps/evil/package.yaml", "package.json5", "a/b/Package.YML"]) {
      expect([path, floor(path)]).toEqual([path, true]);
    }
    expect(floor("apps/factory/package.json")).toBe(false);
    // The pin rule, not this bar, decides `.github/`.
    expect(floor(".github/workflows/ci.yml")).toBe(false);
    expect(floor("apps/factory/src/protected.ts")).toBe(false);
    expect(floor("vite.config.ts")).toBe(false);
    expect(floor("packages/x/src/a.test.ts")).toBe(false);
    expect(floor("crates/oxc/src/lib.rs")).toBe(false);
    expect(byPath(triageForbidden(NO_POLICY))(".agents/policy.json")).toBe(true);
    expect(byPath(triageForbidden(NO_POLICY))("apps/factory/src/x.ts")).toBe(false);
  });

  it("adds a repository's paths to the floor, never removes any", () => {
    const policy: RepoPolicy = {
      bump_deps_forbidden: ["crates/*/src/**/*.rs"],
      triage_forbidden: ["deploy/", ".github/workflows/release.yml"],
      auto_merge: { "triage-fix": [], "bump-deps": [], "planned-task": [] },
      auto_merge_except: { "planned-task": [] },
      tests_and_build_configs_run_at_deploy: false,
    };
    const bump = byPath(bumpDepsForbidden(policy));
    const triage = byPath(triageForbidden(policy));
    expect(bump("crates/oxc/src/lib.rs")).toBe(true);
    expect(bump("crates/oxc/Cargo.toml")).toBe(false);
    // bump-deps is barred from what a triage fix may not change, too.
    expect(bump("deploy/run.sh")).toBe(true);
    expect(bump(".github/workflows/release.yml")).toBe(true);
    expect(bump(".github/workflows/ci.yml")).toBe(false);
    expect(bump(".agents/policy.json")).toBe(true);
    expect(triage("deploy/run.sh")).toBe(true);
    expect(triage("crates/oxc/src/lib.rs")).toBe(false);
    expect(triage(".github/workflows/ci.yml")).toBe(true);
  });

  it("reads a repository's triage_forbidden alone, without the floor", () => {
    const policy: RepoPolicy = {
      ...NO_POLICY,
      triage_forbidden: ["deploy/", ".github/workflows/release.yml"],
    };
    const named = byPath(policyTriageForbidden(policy));
    expect(named("deploy/run.sh")).toBe(true);
    expect(named(".github/workflows/release.yml")).toBe(true);
    // A parent of a possible match counts, as the bars match.
    expect(named(".github/workflows")).toBe(true);
    // The floor is not this bar's: bump-deps' own check reads `.github/` for a workflow file, and
    // `bumpRefusal()` reads the floor itself.
    expect(named(".github/workflows/ci.yml")).toBe(false);
    expect(named(".github/CODEOWNERS")).toBe(false);
    expect(named(".agents/policy.json")).toBe(false);
    expect(named(".vite-hooks/pre-commit")).toBe(false);
    expect(named("apps/factory/src/index.ts")).toBe(false);
    // A policy that names nothing bars nothing, whatever the floor says.
    expect(byPath(policyTriageForbidden(NO_POLICY))(".github/workflows/ci.yml")).toBe(false);
    expect(byPath(policyTriageForbidden(NO_POLICY))(".agents/policy.json")).toBe(false);
  });

  it("bars root files from a wildcard pattern only when they are symbolic links", () => {
    const policy: RepoPolicy = { ...NO_POLICY, triage_forbidden: ["*/src/", "*/tests/**"] };
    for (const path of ["package.json", "pnpm-lock.yaml", "README.md"]) {
      expect([path, byPath(bumpDepsForbidden(policy))(path)]).toEqual([path, false]);
      expect([path, byPath(triageForbidden(policy))(path)]).toEqual([path, false]);
      expect([path, byPath(bumpDepsForbidden(policy), true)(path)]).toEqual([path, true]);
      expect([path, byPath(triageForbidden(policy), true)(path)]).toEqual([path, true]);
    }
    expect(byPath(bumpDepsForbidden(policy))("web/src/index.ts")).toBe(true);
  });

  it("allows auto-merge only within a kind's own list, and never for a symbolic link", () => {
    const policy: RepoPolicy = {
      ...NO_POLICY,
      auto_merge: { "triage-fix": ["docs/"], "bump-deps": ["pnpm-lock.yaml"], "planned-task": [] },
      auto_merge_except: { "planned-task": [] },
    };
    const fix = byPath(autoMergeAllows(policy, "triage-fix"));
    const bump = byPath(autoMergeAllows(policy, "bump-deps"));
    expect(fix("docs/a.md")).toBe(true);
    expect(fix("pnpm-lock.yaml")).toBe(false);
    expect(bump("pnpm-lock.yaml")).toBe(true);
    expect(bump("docs/a.md")).toBe(false);
    expect(byPath(autoMergeAllows(policy, "triage-fix"), true)("docs/a.md")).toBe(false);
    expect(byPath(autoMergeAllows(NO_POLICY, "triage-fix"))("docs/a.md")).toBe(false);
    // It only allows: the bars do not read it.
    expect(byPath(triageForbidden(policy))("docs/a.md")).toBe(false);
    expect(byPath(bumpDepsForbidden(policy))("docs/a.md")).toBe(false);
  });

  it("auto-merges a triage fix on this repository only for its listed Markdown files", () => {
    const fix = byPath(autoMergeAllows(ownPolicy(), "triage-fix"));
    expect(fix("README.md")).toBe(true);
    expect(fix("docs/design/a.md")).toBe(true);
    for (const path of ["README.md/a.test.ts", "docs/a.md/b.test.ts", "readme.md", "docs/a.ts"]) {
      expect([path, fix(path)]).toEqual([path, false]);
    }
  });

  it("auto-merges only #218's bump-deps paths on this repository", () => {
    const bump = byPath(autoMergeAllows(ownPolicy(), "bump-deps"));
    for (const path of [
      "package.json",
      "apps/factory/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".github/workflows/ci.yml",
      "README.md",
      "docs/agents/bump-deps.md",
      "apps/factory/src/protected.test.ts",
      "apps/website/src/index.ts",
    ]) {
      expect([path, bump(path)]).toEqual([path, true]);
    }
    for (const path of [
      "tsconfig.json",
      "apps/factory/tsconfig.json",
      "apps/factory/src/protected.ts",
      "apps/factory/cloudflare.config.ts",
      ".agents/policy.json",
      ".github/CODEOWNERS",
    ]) {
      expect([path, bump(path)]).toEqual([path, false]);
    }
  });

  it("denies a planned task's paths under auto_merge_except, as the bars match", () => {
    const policy: RepoPolicy = {
      ...NO_POLICY,
      auto_merge: { "triage-fix": [], "bump-deps": [], "planned-task": ["apps/"] },
      auto_merge_except: { "planned-task": ["apps/factory/src/review/"] },
    };
    const denies = byPath(autoMergeExcept(policy, "planned-task"));
    // The path itself, the directory it names, and anything inside it.
    expect(denies("apps/factory/src/review/report.ts")).toBe(true);
    expect(denies("apps/factory/src/review/")).toBe(true);
    expect(denies("apps/factory/src/review/deeper/a.ts")).toBe(true);
    expect(denies("Apps/Factory/SRC/Review/report.ts")).toBe(true);
    // A file written at a parent of a denied path replaces what is below it.
    expect(denies("apps/factory/src")).toBe(true);
    expect(denies("apps")).toBe(true);
    // A sibling, or another app, is not denied.
    expect(denies("apps/factory/src/protected.ts")).toBe(false);
    expect(denies("apps/website/src/index.ts")).toBe(false);
    // A symbolic link at a parent of a possible match is denied where a file there is not.
    const globbed: RepoPolicy = {
      ...NO_POLICY,
      auto_merge_except: { "planned-task": ["apps/*/src/"] },
    };
    expect(byPath(autoMergeExcept(globbed, "planned-task"), true)("apps/web")).toBe(true);
    expect(byPath(autoMergeExcept(globbed, "planned-task"))("apps/web")).toBe(false);
    expect(byPath(autoMergeExcept(globbed, "planned-task"))("apps/web/src/a.ts")).toBe(true);
    // Empty by default: it denies nothing, and it only narrows the allow list.
    expect(
      byPath(autoMergeExcept(NO_POLICY, "planned-task"))("apps/factory/src/review/report.ts"),
    ).toBe(false);
    // This repository's list denies the merge gate and the website's server code and routes (its
    // pages are public), not its components.
    const own = byPath(autoMergeExcept(ownPolicy(), "planned-task"));
    expect(own("apps/factory/src/review/report.ts")).toBe(true);
    expect(own("apps/website/src/server/runs.ts")).toBe(true);
    expect(own("apps/website/src/routes/index.tsx")).toBe(true);
    expect(own("apps/website/src/components/runs-table.tsx")).toBe(false);
    // The runner sandbox's code (#236): its isolation, its token checks and its fixed facts.
    expect(own("apps/factory/src/runner/sandbox.ts")).toBe(true);
    expect(own("apps/factory/src/runner/template.test.ts")).toBe(true);
    const allows = byPath(autoMergeAllows(policy, "planned-task"));
    expect(allows("apps/factory/src/review/report.ts")).toBe(true);
    expect(allows("apps/factory/src/other.ts")).toBe(true);
  });

  it("denies each kind's paths under its own auto_merge_except list", () => {
    const policy: RepoPolicy = {
      ...NO_POLICY,
      auto_merge: { "triage-fix": [], "bump-deps": ["**"], "planned-task": ["**"] },
      auto_merge_except: {
        "planned-task": ["apps/factory/src/review/"],
        "bump-deps": ["pnpm-lock.yaml", ".github/workflows/"],
      },
    };
    const planned = byPath(autoMergeExcept(policy, "planned-task"));
    const bump = byPath(autoMergeExcept(policy, "bump-deps"));
    // Each list narrows its own kind only.
    expect(bump("pnpm-lock.yaml")).toBe(true);
    expect(bump(".github/workflows/ci.yml")).toBe(true);
    expect(bump("apps/factory/src/review/report.ts")).toBe(false);
    expect(planned("apps/factory/src/review/report.ts")).toBe(true);
    expect(planned("pnpm-lock.yaml")).toBe(false);
    expect(planned(".github/workflows/ci.yml")).toBe(false);
    // A symbolic link at a parent of a possible match is denied where a file there is not.
    const globbed: RepoPolicy = {
      ...NO_POLICY,
      auto_merge_except: { "planned-task": [], "bump-deps": ["apps/*/src/"] },
    };
    expect(byPath(autoMergeExcept(globbed, "bump-deps"), true)("apps/web")).toBe(true);
    expect(byPath(autoMergeExcept(globbed, "bump-deps"))("apps/web")).toBe(false);
    expect(byPath(autoMergeExcept(globbed, "bump-deps"))("apps/web/src/a.ts")).toBe(true);
    // A policy that leaves bump-deps' list out denies nothing there; planned-task's is its own.
    expect(byPath(autoMergeExcept(NO_POLICY, "bump-deps"))("pnpm-lock.yaml")).toBe(false);
    expect(byPath(autoMergeExcept(NO_POLICY))("apps/factory/src/review/report.ts")).toBe(false);
    // This repository's policy names no bump-deps path yet, and its planned-task list stands.
    expect(byPath(autoMergeExcept(ownPolicy(), "bump-deps"))("pnpm-lock.yaml")).toBe(false);
    expect(byPath(autoMergeExcept(ownPolicy()))("apps/factory/src/review/report.ts")).toBe(true);
  });
});
