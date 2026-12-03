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

/** After a failed setup, run without the environment for a day before trying it again. */
export const SETUP_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * Names the factory sets itself, or that change how every command runs: `GIT_*` carries the
 * clone token's config, `LD_*` and `BASH_ENV` would load code into every command.
 */
const RESERVED_ENV = new Set(["PATH", "HOME", "SHELL", "VP_HOME", "CI", "BASH_ENV", "ENV", "IFS"]);
const RESERVED_ENV_PREFIXES = ["GIT_", "LD_"];
/** `env` is committed and logged, so a name that looks like a credential is refused. */
const SECRET_LIKE = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|KEY/i;

/** Why `name` cannot be an `env` variable, or null if it can. */
function envNameError(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return "must be a shell variable name";
  const upper = name.toUpperCase();
  if (RESERVED_ENV.has(upper)) return "is set by the factory";
  if (RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return "uses a reserved prefix (GIT_, LD_)";
  }
  if (SECRET_LIKE.test(name)) return "looks like a secret; env holds no credentials";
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

/** A setup that failed, kept so runs do not retry it until its inputs change or a day passes. */
export interface SetupFailure {
  key: string;
  at: number;
}

export type EnvironmentStart =
  | { action: "restore"; snapshot: StoredSnapshot }
  | { action: "build" }
  | { action: "skip"; reason: string };

/**
 * Restore the repository's snapshot when it matches `key` and is under the age limit
 * (`chooseSandboxSource()`, which also ages it by the tools it was built on); otherwise build it,
 * unless a setup with the same key failed within `SETUP_RETRY_MS`.
 */
export function chooseEnvironmentStart(
  stored: StoredSnapshot | null,
  failure: SetupFailure | null,
  key: string,
  now: number,
): EnvironmentStart {
  const source: SandboxSource = chooseSandboxSource(stored, key, now);
  if (source.from === "snapshot") return { action: "restore", snapshot: source.snapshot };
  if (failure?.key === key && now - failure.at < SETUP_RETRY_MS) {
    return { action: "skip", reason: "the setup failed recently" };
  }
  return { action: "build" };
}
