/**
 * A repository's sandbox environment: `.agents/environment.json` on its default branch. It names
 * a setup script the factory runs once on a clone of the default branch and then snapshots, so
 * later runs restore the set-up workspace instead of cloning and installing from nothing.
 */
import { z } from "zod";
import { chooseSandboxSource, type SandboxSource } from "./sandbox-start.ts";
import type { StoredSnapshot } from "./snapshots.ts";

/** Where a repository defines its environment, read from the default branch only. */
export const ENVIRONMENT_PATH = ".agents/environment.json";

/** The file's size cap, in UTF-8 bytes. */
export const MAX_ENVIRONMENT_BYTES = 16 * 1024;

/** Files the snapshot is keyed on even when the file names none: the common lockfiles. */
export const DEFAULT_CACHE_KEY_FILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "Cargo.lock",
] as const;

/**
 * After a failed build, runs go without the environment for an hour before trying it again: a
 * failure can be transient (a registry outage inside the setup, a slow snapshot).
 */
export const BUILD_RETRY_MS = 60 * 60 * 1000;
/** After the same build failed twice in a row, they wait a day. */
export const BUILD_RETRY_REPEATED_MS = 24 * 60 * 60 * 1000;

/**
 * Names the factory sets itself, or that change how every command runs: `GIT_*` carries the
 * clone token's config, `LD_*` and `BASH_ENV` would load code into every command.
 */
const RESERVED_ENV = new Set(["PATH", "HOME", "SHELL", "VP_HOME", "CI", "BASH_ENV", "ENV", "IFS"]);
const RESERVED_ENV_PREFIXES = ["GIT_", "LD_"];
/**
 * `env` is committed and logged, so a name that looks like a credential is refused: one with a
 * word (split on `_` and camelCase) like TOKEN or AUTH anywhere, or ending in KEY. Whole words
 * only, so AUTHOR, KEYBOARD and CACHE_KEY_PREFIX pass.
 */
const SECRET_WORDS = new Set([
  "TOKEN",
  "TOKENS",
  "SECRET",
  "SECRETS",
  "PASSWORD",
  "PASSWORDS",
  "PASSWD",
  "CREDENTIAL",
  "CREDENTIALS",
  "AUTH",
  "OAUTH",
  "AUTHTOKEN",
]);
const SECRET_LAST_WORDS = new Set(["KEY", "KEYS", "APIKEY"]);

function looksSecret(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .split("_")
    .filter((word) => word !== "");
  return (
    words.some((word) => SECRET_WORDS.has(word)) ||
    SECRET_LAST_WORDS.has(words[words.length - 1] ?? "")
  );
}

/** Why `name` cannot be an `env` variable, or null if it can. */
function envNameError(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return "must be a shell variable name";
  const upper = name.toUpperCase();
  if (RESERVED_ENV.has(upper)) return "is set by the factory";
  if (RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return "uses a reserved prefix (GIT_, LD_)";
  }
  if (looksSecret(name)) return "looks like a secret; env holds no credentials";
  return null;
}

const repoPath = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.endsWith("/") &&
      !/[\0\\]/.test(path) &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "must be a relative path inside the repository",
  );

const environmentSchema = z
  .object({
    /** A bash script, run with `set -e` in the workspace on the default branch's commit. */
    setup: z.string().min(1).max(8000),
    /** Non-secret variables for the setup and every later command in the sandbox. */
    env: z
      .record(z.string(), z.string().max(1000))
      .refine((env) => Object.keys(env).length <= 32, "at most 32 variables")
      .superRefine((env, ctx) => {
        for (const name of Object.keys(env)) {
          const error = envNameError(name);
          if (error) ctx.addIssue({ code: "custom", message: `${name} ${error}`, path: [name] });
        }
      })
      .optional(),
    /** Files whose contents the setup's result depends on, besides the default lockfiles. */
    cache_key_files: z.array(repoPath).max(16).optional(),
  })
  .strict();

export type Environment = z.infer<typeof environmentSchema>;

export type ParsedEnvironment =
  | { ok: true; environment: Environment }
  | { ok: false; error: string };

/** Parses and validates the file's text. */
export function parseEnvironment(text: string): ParsedEnvironment {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_ENVIRONMENT_BYTES) {
    return { ok: false, error: `${bytes} bytes, over the ${MAX_ENVIRONMENT_BYTES}-byte cap` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${String(error)}` };
  }
  const parsed = environmentSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; "),
    };
  }
  return { ok: true, environment: parsed.data };
}

/** The files the snapshot key hashes: the defaults and the file's own, sorted, once each. */
export function cacheKeyFiles(environment: Environment): string[] {
  return [...new Set([...DEFAULT_CACHE_KEY_FILES, ...(environment.cache_key_files ?? [])])].sort();
}

/** What `prepare()` needs to build or restore a repository's environment. */
export interface EnvironmentRequest {
  environment: Environment;
  /** The default branch, which the restored workspace is moved to the head of. */
  defaultBranch: string;
  /** The default branch's commit the file was read from; the setup runs on it. */
  commit: string;
  /** Each of `cacheKeyFiles()`'s blob SHA at `commit`, or null where there is no such file. */
  cacheFiles: Record<string, string | null>;
}

/**
 * The environment snapshot's key. It changes with the tools snapshot's key (image and
 * bootstrap), the repository, the setup script, `env`, and the contents of the cache key files,
 * so a lockfile change rebuilds the snapshot. It does not change with other commits.
 */
export async function environmentKey(
  toolsKey: string,
  repo: string,
  request: Pick<EnvironmentRequest, "environment" | "cacheFiles">,
): Promise<string> {
  const { setup, env = {} } = request.environment;
  const input = JSON.stringify([
    toolsKey,
    repo,
    setup,
    Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.entries(request.cacheFiles).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The registry name of a repository's environment snapshot, per agent class. */
export function environmentSnapshotName(agentSnapshotName: string, repo: string): string {
  return `${agentSnapshotName}:env:${repo}`;
}

/**
 * The last failed build of a repository's environment, of any kind (the setup, its time budget,
 * the snapshot, the restore), kept so runs do not retry it until its inputs change or its retry
 * window passes.
 */
export interface BuildFailure {
  key: string;
  at: number;
  /** Consecutive failures with this key. */
  count: number;
}

/** The failure to store after a build with `key` failed at `now`, given the stored one. */
export function recordBuildFailure(
  previous: BuildFailure | null,
  key: string,
  now: number,
): BuildFailure {
  return { key, at: now, count: previous?.key === key ? previous.count + 1 : 1 };
}

/** How long runs go without the environment after `failure`. */
export function buildRetryMs(failure: BuildFailure): number {
  return failure.count >= 2 ? BUILD_RETRY_REPEATED_MS : BUILD_RETRY_MS;
}

export type EnvironmentStart =
  | { action: "restore"; snapshot: StoredSnapshot }
  | { action: "build" }
  | { action: "skip"; reason: string };

/**
 * Restore the repository's snapshot when it matches `key` and is under the age limit
 * (`chooseSandboxSource()`, which also ages it by the tools it was built on); otherwise build it,
 * unless a build with the same key failed within its retry window (`buildRetryMs()`).
 */
export function chooseEnvironmentStart(
  stored: StoredSnapshot | null,
  failure: BuildFailure | null,
  key: string,
  now: number,
): EnvironmentStart {
  const source: SandboxSource = chooseSandboxSource(stored, key, now);
  if (source.from === "snapshot") return { action: "restore", snapshot: source.snapshot };
  if (failure?.key === key && now - failure.at < buildRetryMs(failure)) {
    return { action: "skip", reason: `the build failed ${failure.count} time(s) recently` };
  }
  return { action: "build" };
}

/** A git tree's entries by name, as the Trees API lists them (not recursively). */
export type TreeEntries = Map<string, { type: string; sha: string }>;

/**
 * Each path's blob SHA in the tree of `root` (a commit), or null where there is none, walking
 * one tree listing per directory on the way. `listTree` lists a tree by SHA. The Trees API lists
 * up to 100,000 entries per tree, where the contents API stops at 1,000, and never downloads
 * the files.
 */
export async function blobShasInTree(
  root: string,
  paths: string[],
  listTree: (sha: string) => Promise<TreeEntries>,
): Promise<Record<string, string | null>> {
  const trees = new Map<string, Promise<TreeEntries | null>>();
  const treeAt = (directory: string): Promise<TreeEntries | null> => {
    let tree = trees.get(directory);
    if (!tree) {
      const slash = directory.lastIndexOf("/");
      tree =
        directory === ""
          ? listTree(root)
          : treeAt(slash === -1 ? "" : directory.slice(0, slash)).then((parent) => {
              const entry = parent?.get(directory.slice(slash + 1));
              return entry?.type === "tree" ? listTree(entry.sha) : null;
            });
      trees.set(directory, tree);
    }
    return tree;
  };
  const shas: Record<string, string | null> = {};
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    const tree = await treeAt(slash === -1 ? "" : path.slice(0, slash));
    const entry = tree?.get(path.slice(slash + 1));
    shas[path] = entry?.type === "blob" ? entry.sha : null;
  }
  return shas;
}

/**
 * The workspace's local git config keys a build leaves: what `git init`, `git remote add` and
 * a fetch write. A restored snapshot's later git commands carry the clone token, so the build
 * removes every other key the setup wrote (a `core.hooksPath`, an `http.proxy`, an
 * `include.path`) before snapshotting.
 */
const EXPECTED_GIT_CONFIG = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "remote.origin.url",
  "remote.origin.fetch",
]);

/** The keys of `git config --local --name-only --list` output a build must remove, once each. */
export function unexpectedGitConfig(names: string): string[] {
  const keys = names
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return [...new Set(keys.filter((key) => !EXPECTED_GIT_CONFIG.has(key.toLowerCase())))];
}
