import { describe, expect, it } from "vite-plus/test";
import {
  BUILD_RETRY_MS,
  BUILD_RETRY_REPEATED_MS,
  MAX_ENVIRONMENT_BYTES,
  blobShasInTree,
  cacheKeyFiles,
  chooseEnvironmentStart,
  environmentKey,
  parseEnvironment,
  recordBuildFailure,
  unexpectedGitConfig,
  type TreeEntries,
} from "./environment.ts";
import { SNAPSHOT_MAX_AGE_MS } from "./sandbox-start.ts";
import type { StoredSnapshot } from "./snapshots.ts";

function errorOf(value: unknown): string {
  const parsed = parseEnvironment(JSON.stringify(value));
  if (parsed.ok) throw new Error("expected an error");
  return parsed.error;
}

describe("parseEnvironment", () => {
  it("accepts a setup with env and cache key files", () => {
    const value = {
      setup: "vp install --frozen-lockfile",
      env: { NODE_OPTIONS: "--max-old-space-size=4096" },
      cache_key_files: ["pnpm-workspace.yaml", "apps/web/package.json"],
    };
    expect(parseEnvironment(JSON.stringify(value))).toEqual({ ok: true, environment: value });
  });

  it("requires a setup and refuses unknown fields", () => {
    expect(errorOf({})).toMatch(/setup/);
    expect(errorOf({ setup: "" })).toMatch(/setup/);
    expect(errorOf({ setup: "x", secrets: {} })).toMatch(/secrets/);
  });

  it("refuses invalid JSON and oversized files", () => {
    expect(parseEnvironment("{").ok).toBe(false);
    const big = JSON.stringify({ setup: "x".repeat(MAX_ENVIRONMENT_BYTES) });
    expect(parseEnvironment(big)).toMatchObject({ ok: false, error: /cap/ });
  });

  it("refuses env names the factory sets, reserved prefixes and secret-looking names", () => {
    for (const name of ["PATH", "ci", "BASH_ENV", "GIT_CONFIG_COUNT", "LD_PRELOAD"]) {
      expect(errorOf({ setup: "x", env: { [name]: "1" } })).toMatch(/factory|reserved/);
    }
    for (const name of [
      "GITHUB_TOKEN",
      "NPM_AUTH",
      "API_KEY",
      "DB_PASSWORD",
      "npm_config__auth",
      "authToken",
      "SENTRY_APIKEY",
      "AWS_SECRET_ACCESS_KEY_ID",
    ]) {
      expect(errorOf({ setup: "x", env: { [name]: "1" } })).toMatch(/secret/);
    }
  });

  it("accepts names that only contain a secret-like word inside another", () => {
    for (const name of ["AUTHOR_NAME", "KEYBOARD_LAYOUT", "CACHE_KEY_PREFIX", "MONKEY"]) {
      const env = { [name]: "1" };
      expect(parseEnvironment(JSON.stringify({ setup: "x", env })).ok).toBe(true);
    }
    expect(errorOf({ setup: "x", env: { "A-B": "1" } })).toMatch(/variable name/);
  });

  it("refuses cache key files outside the repository", () => {
    for (const path of ["/etc/passwd", "../x", "a/../../x", "a//b", "dir/", "./a"]) {
      expect(errorOf({ setup: "x", cache_key_files: [path] })).toMatch(/relative path/);
    }
  });
});

describe("cacheKeyFiles", () => {
  it("adds the file's own to the default lockfiles, sorted and deduplicated", () => {
    expect(cacheKeyFiles({ setup: "x", cache_key_files: ["yarn.lock", "a.json"] })).toEqual([
      "Cargo.lock",
      "a.json",
      "bun.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ]);
  });
});

describe("environmentKey", () => {
  const request = {
    environment: { setup: "vp install", env: { A: "1", B: "2" } },
    cacheFiles: { "pnpm-lock.yaml": "abc", "yarn.lock": null },
  };

  it("is stable under key order", async () => {
    const reordered = {
      environment: { setup: "vp install", env: { B: "2", A: "1" } },
      cacheFiles: { "yarn.lock": null, "pnpm-lock.yaml": "abc" },
    };
    expect(await environmentKey("t", "o/r", reordered)).toBe(
      await environmentKey("t", "o/r", request),
    );
  });

  it("changes with the tools, the repository, the setup, env and the lockfile", async () => {
    const base = await environmentKey("t", "o/r", request);
    const changed = [
      await environmentKey("t2", "o/r", request),
      await environmentKey("t", "o/r2", request),
      await environmentKey("t", "o/r", { ...request, environment: { setup: "vp i" } }),
      await environmentKey("t", "o/r", {
        ...request,
        environment: { ...request.environment, env: { A: "1", B: "3" } },
      }),
      await environmentKey("t", "o/r", {
        ...request,
        cacheFiles: { ...request.cacheFiles, "pnpm-lock.yaml": "def" },
      }),
    ];
    for (const key of changed) expect(key).not.toBe(base);
  });
});

describe("chooseEnvironmentStart", () => {
  const NOW = 1_800_000_000_000;
  const stored: StoredSnapshot = { id: "s", key: "k", createdAt: NOW - 1000, size: 1 };

  it("restores a matching snapshot under the age limit", () => {
    expect(chooseEnvironmentStart(stored, null, "k", NOW)).toEqual({
      action: "restore",
      snapshot: stored,
    });
  });

  it("builds when there is no matching or recent snapshot", () => {
    expect(chooseEnvironmentStart(null, null, "k", NOW)).toEqual({ action: "build" });
    expect(chooseEnvironmentStart(stored, null, "k2", NOW)).toEqual({ action: "build" });
    const old = { ...stored, toolsCreatedAt: NOW - SNAPSHOT_MAX_AGE_MS - 1 };
    expect(chooseEnvironmentStart(old, null, "k", NOW)).toEqual({ action: "build" });
  });

  it("skips a build that failed recently with the same key", () => {
    const once = { key: "k", at: NOW - 1000, count: 1 };
    expect(chooseEnvironmentStart(null, once, "k", NOW).action).toBe("skip");
    expect(chooseEnvironmentStart(null, { ...once, key: "other" }, "k", NOW).action).toBe("build");
    const stale = { ...once, at: NOW - BUILD_RETRY_MS };
    expect(chooseEnvironmentStart(null, stale, "k", NOW).action).toBe("build");
  });

  it("waits a day after the same build failed twice", () => {
    const twice = { key: "k", at: NOW - BUILD_RETRY_MS, count: 2 };
    expect(chooseEnvironmentStart(null, twice, "k", NOW).action).toBe("skip");
    const stale = { ...twice, at: NOW - BUILD_RETRY_REPEATED_MS };
    expect(chooseEnvironmentStart(null, stale, "k", NOW).action).toBe("build");
  });
});

describe("recordBuildFailure", () => {
  it("counts consecutive failures of one key and restarts for another", () => {
    const first = recordBuildFailure(null, "k", 1);
    expect(first).toEqual({ key: "k", at: 1, count: 1 });
    expect(recordBuildFailure(first, "k", 2)).toEqual({ key: "k", at: 2, count: 2 });
    expect(recordBuildFailure(first, "k2", 3)).toEqual({ key: "k2", at: 3, count: 1 });
  });
});

describe("blobShasInTree", () => {
  const trees: Record<string, TreeEntries> = {
    commit: new Map([
      ["pnpm-lock.yaml", { type: "blob", sha: "lock" }],
      ["apps", { type: "tree", sha: "apps" }],
      ["vendor", { type: "commit", sha: "sub" }],
    ]),
    apps: new Map([
      ["web", { type: "tree", sha: "web" }],
      ["package.json", { type: "tree", sha: "notafile" }],
    ]),
    web: new Map([["package.json", { type: "blob", sha: "webpkg" }]]),
  };

  it("walks one listing per directory and reports missing paths as null", async () => {
    const listed: string[] = [];
    const listTree = async (sha: string) => {
      listed.push(sha);
      const tree = trees[sha];
      if (!tree) throw new Error(`no tree ${sha}`);
      return tree;
    };
    const paths = [
      "pnpm-lock.yaml",
      "yarn.lock",
      "apps/web/package.json",
      "apps/web/x.json",
      "apps/package.json",
      "vendor/Cargo.lock",
      "missing/dir/file",
    ];
    expect(await blobShasInTree("commit", paths, listTree)).toEqual({
      "pnpm-lock.yaml": "lock",
      "yarn.lock": null,
      "apps/web/package.json": "webpkg",
      "apps/web/x.json": null,
      "apps/package.json": null,
      "vendor/Cargo.lock": null,
      "missing/dir/file": null,
    });
    expect(listed.sort()).toEqual(["apps", "commit", "web"]);
  });
});

describe("unexpectedGitConfig", () => {
  it("lists every key but the ones the build writes, once each", () => {
    const names = [
      "core.repositoryformatversion",
      "core.filemode",
      "core.bare",
      "core.logallrefupdates",
      "remote.origin.url",
      "remote.origin.fetch",
      "core.hooksPath",
      "http.proxy",
      "include.path",
      "include.path",
      "",
    ].join("\n");
    expect(unexpectedGitConfig(names)).toEqual(["core.hooksPath", "http.proxy", "include.path"]);
  });
});
