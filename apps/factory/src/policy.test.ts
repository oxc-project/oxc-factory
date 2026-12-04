import { describe, expect, it } from "vite-plus/test";
import policyText from "../../../.agents/policy.json?raw";
import {
  duplicateKey,
  MAX_POLICY_BYTES,
  NO_POLICY,
  parsePolicy,
  policyFromDirectory,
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
        triage_human_merge: [],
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
    expect(parsePolicy(JSON.stringify({ triage_human_merge: ["../src"] }))).toMatchObject({
      ok: false,
      error: expect.stringContaining("triage_human_merge"),
    });
    expect(
      parsePolicy(JSON.stringify({ triage_forbidden: Array.from({ length: 101 }, () => "a") })),
    ).toMatchObject({ ok: false });
  });

  it("refuses a duplicate key, which JSON.parse would let override the first", () => {
    const text = '{"triage_human_merge": ["apps/factory/src/"], "triage_human_merge": []}';
    expect(parsePolicy(text)).toEqual({
      ok: false,
      error: 'duplicate key "triage_human_merge"',
    });
    // Escapes are decoded first, and keys inside strings or other objects do not count.
    expect(duplicateKey('{"a": 1, "\\u0061": 2}')).toBe("a");
    expect(duplicateKey('{"a": ["a", "\\"a"], "b": {"a": 1}, "c": [{"a": 1}, {"a": 2}]}')).toBe(
      null,
    );
    expect(duplicateKey('{"b": {"a": 1, "a": 2}}')).toBe("a");
    expect(parsePolicy(policyText)).toMatchObject({ ok: true });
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

describe("policyFromDirectory", () => {
  it("gives no policy when the directory is a directory or missing", () => {
    expect(policyFromDirectory({ kind: "missing" })).toBeNull();
    expect(policyFromDirectory({ kind: "other", type: "dir" })).toBeNull();
  });

  it("fails closed when .agents is a link, a submodule or a file", () => {
    for (const type of ["symlink", "submodule"]) {
      expect(policyFromDirectory({ kind: "other", type })).toEqual({
        ok: false,
        error: `.agents is a ${type}, not a directory`,
      });
    }
    expect(policyFromDirectory({ kind: "file", text: "" })).toEqual({
      ok: false,
      error: ".agents is a file, not a directory",
    });
  });
});

describe("touchesPattern", () => {
  it("treats a literal pattern as a path prefix", () => {
    expect(touchesPattern("src/a.ts", "src/", false)).toBe(true);
    expect(touchesPattern("src/a.ts", "src", false)).toBe(true);
    expect(touchesPattern("src", "src/", false)).toBe(true);
    expect(touchesPattern("./SRC/A.ts", "src/", false)).toBe(true);
    expect(touchesPattern("srcx/a.ts", "src/", false)).toBe(false);
    expect(touchesPattern("deploy.sh", "deploy.sh", false)).toBe(true);
    expect(touchesPattern("deploy.sh.bak", "deploy.sh", false)).toBe(false);
    // A file written at a parent directory replaces what the pattern names.
    expect(touchesPattern("apps", "apps/factory/src/", false)).toBe(true);
    expect(touchesPattern("apps/website", "apps/factory/src/", false)).toBe(false);
  });

  it("matches globs within segments, and across them with **", () => {
    expect(touchesPattern("crates/oxc/src/lib.rs", "crates/*/src/", false)).toBe(true);
    expect(touchesPattern("crates/oxc/tests/a.rs", "crates/*/src/", false)).toBe(false);
    expect(touchesPattern("a/b/c/x.snap", "**/*.snap", false)).toBe(true);
    expect(touchesPattern("x.snap", "**/*.snap", false)).toBe(true);
    expect(touchesPattern("x.snapshot", "**/*.snap", false)).toBe(false);
    expect(touchesPattern("src/a/fixtures/b/c.js", "src/**/fixtures/", false)).toBe(true);
    expect(touchesPattern("src/fixtures/c.js", "src/**/fixtures/", false)).toBe(true);
    expect(touchesPattern("src/a/b.js", "src/**/fixtures/", false)).toBe(false);
    expect(touchesPattern("v1.json", "v?.json", false)).toBe(true);
    expect(touchesPattern("v12.json", "v?.json", false)).toBe(false);
    expect(touchesPattern("a+b.json", "a+b.json", false)).toBe(true);
    expect(touchesPattern("aab.json", "a+b.json", false)).toBe(false);
    // Parents up to the first `**`: `src` could replace a match, `lib` could not.
    expect(touchesPattern("src", "src/**/fixtures/", false)).toBe(true);
    expect(touchesPattern("lib", "src/**/fixtures/", false)).toBe(false);
    expect(touchesPattern("package.json", "**/*.snap", false)).toBe(false);
  });

  it("matches a symbolic link at a parent of any possible match before the first **", () => {
    // A link written at `crates/oxc` makes `crates/oxc/src/` a match of `crates/*/src/`.
    const link = (path: string, pattern: string) => touchesPattern(path, pattern, true);
    expect(link("crates/oxc", "crates/*/src/")).toBe(true);
    expect(link("crates", "crates/*/src/")).toBe(true);
    expect(link("Crates/OXC/", "crates/*/src/")).toBe(true);
    expect(link("crates/oxc", "crates/ox?/src/")).toBe(true);
    expect(link("crates/oxcx", "crates/ox?/src/")).toBe(false);
    expect(link("tasks/oxc", "crates/*/src/")).toBe(false);
    expect(link("crates/oxc/tests", "crates/*/src/")).toBe(false);
    expect(link("apps/web", "apps/*/src/**/fixtures/")).toBe(true);
    expect(link("apps/web/src", "apps/*/src/**/fixtures/")).toBe(true);
    expect(link("lib", "*/src/")).toBe(true);
    // Past a `**` every path could be a parent; deletions of the replaced files match instead.
    expect(link("apps/web/src/a.ts", "apps/*/src/**/fixtures/")).toBe(false);
    expect(link("apps/web/src/fixtures/a.ts", "apps/*/src/**/fixtures/")).toBe(true);
  });

  it("matches a regular file only at a parent of the pattern's literal part", () => {
    // A file cannot be a parent of anything, and one that replaces a tracked directory also
    // deletes the files in it, which match themselves.
    const file = (path: string, pattern: string) => touchesPattern(path, pattern, false);
    expect(file("package.json", "*/src/")).toBe(false);
    expect(file("pnpm-lock.yaml", "*/src/")).toBe(false);
    expect(file("package.json", "*/tests/**")).toBe(false);
    expect(file("packages/README.md", "packages/*/src/")).toBe(false);
    expect(file("crates/oxc", "crates/*/src/")).toBe(false);
    expect(file("apps/web", "apps/*/src/**/fixtures/")).toBe(false);
    // The literal part's parents still count: a file at `crates` replaces every match.
    expect(file("crates", "crates/*/src/")).toBe(true);
    expect(file("Apps", "apps/*/src/**/fixtures/")).toBe(true);
    // A change inside a match counts whatever it writes.
    expect(file("crates/oxc/src/lib.rs", "crates/*/src/")).toBe(true);
    expect(file("crates/oxc/src", "crates/*/src/")).toBe(true);
  });
});
