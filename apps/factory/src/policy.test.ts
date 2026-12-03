import { describe, expect, it } from "vite-plus/test";
import {
  MAX_POLICY_BYTES,
  NO_POLICY,
  parsePolicy,
  policyFromEntry,
  touchesPattern,
} from "./policy.ts";

describe("parsePolicy", () => {
  it("fills in what the file leaves out", () => {
    expect(parsePolicy("{}")).toEqual({ ok: true, policy: NO_POLICY });
    expect(
      parsePolicy(
        JSON.stringify({
          bump_deps_forbidden: ["src/"],
          tests_and_build_configs_run_at_deploy: true,
        }),
      ),
    ).toEqual({
      ok: true,
      policy: {
        bump_deps_forbidden: ["src/"],
        triage_forbidden: [],
        tests_and_build_configs_run_at_deploy: true,
      },
    });
  });

  it("refuses what it does not understand", () => {
    expect(parsePolicy("{")).toMatchObject({ ok: false, error: expect.stringMatching(/not JSON/) });
    expect(parsePolicy("[]")).toMatchObject({ ok: false });
    expect(parsePolicy('{"bump_deps_forbiden": []}')).toMatchObject({ ok: false });
    expect(parsePolicy('{"tests_and_build_configs_run_at_deploy": "yes"}')).toMatchObject({
      ok: false,
    });
    for (const pattern of [
      "",
      "/src",
      "../src",
      "src/../x",
      "src//x",
      "./src",
      "src\\x",
      "src/{a,b}",
      "src/[ab]",
      "!src",
      "src/a**",
      "**/**/**/**/**/x",
    ]) {
      expect([pattern, parsePolicy(JSON.stringify({ triage_forbidden: [pattern] })).ok]).toEqual([
        pattern,
        false,
      ]);
    }
    expect(
      parsePolicy(JSON.stringify({ triage_forbidden: Array.from({ length: 101 }, () => "a") })),
    ).toMatchObject({ ok: false });
  });

  it("caps the file's size", () => {
    const text = JSON.stringify({ triage_forbidden: ["a"] }).padEnd(MAX_POLICY_BYTES + 1, " ");
    expect(parsePolicy(text)).toMatchObject({ ok: false, error: expect.stringMatching(/cap/) });
  });
});

describe("policyFromEntry", () => {
  it("gives no policy only when nothing is there", () => {
    expect(policyFromEntry({ kind: "missing" })).toBeNull();
  });

  it("parses a file", () => {
    expect(policyFromEntry({ kind: "file", text: "{}" })).toEqual({ ok: true, policy: NO_POLICY });
    expect(policyFromEntry({ kind: "file", text: "[" })).toMatchObject({ ok: false });
  });

  it("fails closed on anything but a file", () => {
    for (const type of ["dir", "submodule", "symlink"]) {
      expect(policyFromEntry({ kind: "other", type })).toEqual({
        ok: false,
        error: `a ${type}, not a file`,
      });
    }
  });
});

describe("touchesPattern", () => {
  it("treats a literal pattern as a path prefix", () => {
    expect(touchesPattern("src/a.ts", "src/")).toBe(true);
    expect(touchesPattern("src/a.ts", "src")).toBe(true);
    expect(touchesPattern("src", "src/")).toBe(true);
    expect(touchesPattern("./SRC/A.ts", "src/")).toBe(true);
    expect(touchesPattern("srcx/a.ts", "src/")).toBe(false);
    expect(touchesPattern("deploy.sh", "deploy.sh")).toBe(true);
    expect(touchesPattern("deploy.sh.bak", "deploy.sh")).toBe(false);
    // A file written at a parent directory replaces what the pattern names.
    expect(touchesPattern("apps", "apps/factory/src/")).toBe(true);
    expect(touchesPattern("apps/website", "apps/factory/src/")).toBe(false);
  });

  it("matches globs within segments, and across them with **", () => {
    expect(touchesPattern("crates/oxc/src/lib.rs", "crates/*/src/")).toBe(true);
    expect(touchesPattern("crates/oxc/tests/a.rs", "crates/*/src/")).toBe(false);
    expect(touchesPattern("a/b/c/x.snap", "**/*.snap")).toBe(true);
    expect(touchesPattern("x.snap", "**/*.snap")).toBe(true);
    expect(touchesPattern("x.snapshot", "**/*.snap")).toBe(false);
    expect(touchesPattern("src/a/fixtures/b/c.js", "src/**/fixtures/")).toBe(true);
    expect(touchesPattern("src/fixtures/c.js", "src/**/fixtures/")).toBe(true);
    expect(touchesPattern("src/a/b.js", "src/**/fixtures/")).toBe(false);
    expect(touchesPattern("v1.json", "v?.json")).toBe(true);
    expect(touchesPattern("v12.json", "v?.json")).toBe(false);
    expect(touchesPattern("a+b.json", "a+b.json")).toBe(true);
    expect(touchesPattern("aab.json", "a+b.json")).toBe(false);
    // Parents up to the first `**`: `src` could replace a match, `lib` could not.
    expect(touchesPattern("src", "src/**/fixtures/")).toBe(true);
    expect(touchesPattern("lib", "src/**/fixtures/")).toBe(false);
    expect(touchesPattern("package.json", "**/*.snap")).toBe(false);
  });

  it("matches a parent of any possible match before the first **", () => {
    // A file written at `crates/oxc` replaces `crates/oxc/src/`, which `crates/*/src/` names.
    expect(touchesPattern("crates/oxc", "crates/*/src/")).toBe(true);
    expect(touchesPattern("crates", "crates/*/src/")).toBe(true);
    expect(touchesPattern("Crates/OXC/", "crates/*/src/")).toBe(true);
    expect(touchesPattern("crates/oxc", "crates/ox?/src/")).toBe(true);
    expect(touchesPattern("crates/oxcx", "crates/ox?/src/")).toBe(false);
    expect(touchesPattern("tasks/oxc", "crates/*/src/")).toBe(false);
    expect(touchesPattern("crates/oxc/tests", "crates/*/src/")).toBe(false);
    expect(touchesPattern("apps/web", "apps/*/src/**/fixtures/")).toBe(true);
    expect(touchesPattern("apps/web/src", "apps/*/src/**/fixtures/")).toBe(true);
    // Past a `**` every path could be a parent; deletions of the replaced files match instead.
    expect(touchesPattern("apps/web/src/a.ts", "apps/*/src/**/fixtures/")).toBe(false);
    expect(touchesPattern("apps/web/src/fixtures/a.ts", "apps/*/src/**/fixtures/")).toBe(true);
  });
});
