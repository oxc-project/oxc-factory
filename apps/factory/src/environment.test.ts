import { describe, expect, it } from "vite-plus/test";
import {
  MAX_ENVIRONMENT_BYTES,
  SETUP_RETRY_MS,
  cacheKeyFiles,
  chooseEnvironmentStart,
  environmentKey,
  parseEnvironment,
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
    for (const name of ["GITHUB_TOKEN", "NPM_AUTH", "API_KEY", "DB_PASSWORD"]) {
      expect(errorOf({ setup: "x", env: { [name]: "1" } })).toMatch(/secret/);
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

  it("skips a setup that failed recently with the same key", () => {
    expect(chooseEnvironmentStart(null, { key: "k", at: NOW - 1000 }, "k", NOW).action).toBe(
      "skip",
    );
    expect(chooseEnvironmentStart(null, { key: "other", at: NOW }, "k", NOW).action).toBe("build");
    const stale = { key: "k", at: NOW - SETUP_RETRY_MS };
    expect(chooseEnvironmentStart(null, stale, "k", NOW).action).toBe("build");
  });
});
