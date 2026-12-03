/**
 * A repository's own protected paths: `.agents/policy.json` on its default branch. The factory
 * reads it through the GitHub API at the commit a run is built on, never from a sandbox or a
 * pull request, and adds what it declares to the floor in `src/protected.ts`. A policy can only
 * add to that floor, never remove from it.
 */
import { z } from "zod";
import type { RepoEntry } from "./github.ts";

/** Where a repository declares its policy, read from the default branch only. */
export const POLICY_PATH = ".agents/policy.json";

/** The file's size cap, in UTF-8 bytes. */
export const MAX_POLICY_BYTES = 16 * 1024;

/** Most patterns in each list. */
const MAX_PATTERNS = 100;

/** Most `**` segments in a pattern, which bound the matcher's backtracking. */
const MAX_GLOBSTARS = 4;

/**
 * Lower-cased and without a leading `./` or `/`, so `./Apps/x` and `apps/x` compare equal: the
 * bars are case-insensitive, to be safe on case-insensitive file systems.
 */
export function normalizePath(path: string): string {
  return path
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .toLowerCase();
}

/** Why `pattern` is not a valid path pattern, or null if it is. */
function patternError(pattern: string): string | null {
  if (pattern.startsWith("/")) return "must be relative to the repository root";
  if (/[\0\\]/.test(pattern)) return "may not contain NUL or backslashes";
  if (/[[\]{}!]/.test(pattern)) return "supports only `*`, `**` and `?` (no `[]`, `{}` or `!`)";
  const parts = pattern.replace(/\/$/, "").split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return "must be a path inside the repository, without empty, `.` or `..` segments";
  }
  if (parts.some((part) => part.includes("**") && part !== "**")) {
    return "may use `**` only as a whole segment";
  }
  if (parts.filter((part) => part === "**").length > MAX_GLOBSTARS) {
    return `may use \`**\` at most ${MAX_GLOBSTARS} times`;
  }
  return null;
}

const pattern = z
  .string()
  .min(1)
  .max(200)
  .superRefine((value, ctx) => {
    const error = patternError(value);
    if (error) ctx.addIssue({ code: "custom", message: error });
  });

const patterns = z.array(pattern).max(MAX_PATTERNS);

const policySchema = z
  .object({
    /** Paths bump-deps may not change, on top of the floor and `triage_forbidden`. */
    bump_deps_forbidden: patterns.default([]),
    /** Paths a triage fix may not change, on top of the floor. bump-deps is barred too. */
    triage_forbidden: patterns.default([]),
    /**
     * The repository runs its tests and build configs where its deploy credentials are (CI that
     * deploys after the tests, a deploy that builds with the configs). bump-deps then may not
     * change any test file or Vite, Cloudflare or Wrangler config.
     */
    tests_and_build_configs_run_at_deploy: z.boolean().default(false),
  })
  .strict();

/** A repository's validated policy. Plain JSON, so a Workflow step can return it. */
export type RepoPolicy = z.infer<typeof policySchema>;

/** The policy of a repository with no policy file: the floor alone. */
export const NO_POLICY: RepoPolicy = {
  bump_deps_forbidden: [],
  triage_forbidden: [],
  tests_and_build_configs_run_at_deploy: false,
};

export type ParsedPolicy = { ok: true; policy: RepoPolicy } | { ok: false; error: string };

/** Parses and validates the file's text. */
export function parsePolicy(text: string): ParsedPolicy {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_POLICY_BYTES) {
    return { ok: false, error: `${bytes} bytes, over the ${MAX_POLICY_BYTES}-byte cap` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${String(error)}` };
  }
  const parsed = policySchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; "),
    };
  }
  return { ok: true, policy: parsed.data };
}

/**
 * The policy that the entry at `POLICY_PATH` gives: null when there is none, so the floor alone
 * applies. Anything there but a file (a directory, a submodule, a symbolic link GitHub does not
 * resolve to a file) is invalid, never "no policy", so a mistake cannot drop what the repository
 * asked for.
 */
export function policyFromEntry(entry: RepoEntry): ParsedPolicy | null {
  switch (entry.kind) {
    case "missing":
      return null;
    case "file":
      return parsePolicy(entry.text);
    case "other":
      return { ok: false, error: `a ${entry.type}, not a file` };
  }
}

function segmentRegex(glob: string): RegExp {
  const source = glob
    .split("")
    .map((char) =>
      char === "*" ? "[^/]*" : char === "?" ? "[^/]" : char.replace(/[.+^$()|]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`);
}

/** Whether `path` (all of it) matches `glob`, both split into segments. */
function matchesWhole(path: readonly string[], glob: readonly string[]): boolean {
  if (glob.length === 0) return path.length === 0;
  const [first, ...rest] = glob as [string, ...string[]];
  if (first === "**") {
    return matchesWhole(path, rest) || (path.length > 0 && matchesWhole(path.slice(1), glob));
  }
  return path.length > 0 && segmentRegex(first).test(path[0]!) && matchesWhole(path.slice(1), rest);
}

/**
 * Whether a change at `path` can change what `pattern` names. `pattern` is a path prefix (a file
 * or a directory, with or without a trailing `/`) or a glob, where `*` and `?` match within one
 * segment and a `**` segment matches any number of segments. Both are case-insensitive.
 *
 * It does when `path` matches the pattern, is inside a directory that matches it, or is a parent
 * directory of a possible match: a file or symbolic link written at `apps` replaces everything
 * below it, `apps/factory/src/` included, and one at `crates/oxc` replaces `crates/oxc/src/`, a
 * match when the pattern's second segment is `*`. Parents are matched segment by segment, wildcards included, up to the pattern's
 * first `**`. Past a `**` any path could be a parent of a match, so counting those would bar
 * every path the `**` can reach; there the changed-file list covers it instead, since replacing a
 * tracked directory also deletes the files in it, and those deletions match.
 */
export function touchesPattern(path: string, pattern: string): boolean {
  const parts = normalizePath(path).replace(/\/+$/, "").split("/");
  const glob = normalizePath(pattern).replace(/\/+$/, "").split("/");
  for (let length = 1; length <= parts.length; length++) {
    if (matchesWhole(parts.slice(0, length), glob)) return true;
  }
  const globstar = glob.indexOf("**");
  const fixed = globstar === -1 ? glob : glob.slice(0, globstar);
  return (
    parts.length <= fixed.length &&
    parts.every((part, index) => segmentRegex(fixed[index]!).test(part))
  );
}
