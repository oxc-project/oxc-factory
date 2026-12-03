import { describe, expect, it } from "vite-plus/test";
import { MAX_POLICY_BYTES, NO_POLICY, parsePolicy, touchesPattern } from "./policy.ts";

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
    // Parents of the literal part only: `src` could replace a match, `lib` could not.
    expect(touchesPattern("src", "src/**/fixtures/")).toBe(true);
    expect(touchesPattern("lib", "src/**/fixtures/")).toBe(false);
    expect(touchesPattern("package.json", "**/*.snap")).toBe(false);
  });
});
