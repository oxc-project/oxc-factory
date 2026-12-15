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

/** The directory `POLICY_PATH` is in, next to the skills. */
export const POLICY_DIR = ".agents";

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
export function patternError(pattern: string): string | null {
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

/**
 * The kinds of the App's own pull requests that can merge without a person: a bump-deps pull
 * request, and a planned task the build agent opened from an approved plan board. `triage-fix` is
 * the triage agent's old fix pull request, which the factory no longer opens: nothing reads its
 * list, and it stays a kind so that a policy that still lists one parses, on every repository.
 */
export const AUTO_MERGE_KINDS = ["triage-fix", "bump-deps", "planned-task"] as const;

export type AutoMergeKind = (typeof AUTO_MERGE_KINDS)[number];

const autoMerge = z
  .object({
    "triage-fix": patterns.default([]),
    "bump-deps": patterns.default([]),
    "planned-task": patterns.default([]),
  })
  .strict();

/**
 * Paths that `auto_merge` may not merge even when it lists them: a person merges a pull request
 * that changes one. A planned task lists the paths its review leaves to a person, and bump-deps the
 * paths its run may not change; a triage fix merges without a review to narrow.
 */
const autoMergeExcept = z
  .object({
    "bump-deps": patterns.default([]),
    "planned-task": patterns.default([]),
  })
  .strict();

/**
 * `auto_merge_except` once parsed: each kind's deny list, `[]` when the file leaves it out.
 * bump-deps' list is optional in the type, so a policy built by hand (a test's fixture) need not
 * name it; `parsePolicy` and `NO_POLICY` always fill it in, and a missing list denies nothing.
 */
export type AutoMergeExcept = { "planned-task": string[]; "bump-deps"?: string[] };

const policySchema = z
  .object({
    /** Paths bump-deps may not change, on top of the floor and `triage_forbidden`. */
    bump_deps_forbidden: patterns.default([]),
    /** Paths a triage fix may not change, on top of the floor. bump-deps is barred too. */
    triage_forbidden: patterns.default([]),
    /**
     * The paths each kind of the App's own pull requests may change and still merge without a
     * person (`withinPattern`). A missing kind, or a missing field, lists none: a person merges
     * every such pull request.
     */
    auto_merge: autoMerge.default({ "triage-fix": [], "bump-deps": [], "planned-task": [] }),
    /**
     * Paths each kind may not change even when `auto_merge` lists them (`touchesPattern`, as the
     * bars match). It only narrows: an empty list, or no field, denies nothing.
     */
    auto_merge_except: autoMergeExcept.default({ "bump-deps": [], "planned-task": [] }),
    /**
     * The repository runs its tests and build configs where its deploy credentials are (CI that
     * deploys after the tests, a deploy that builds with the configs). bump-deps then may not
     * change any test file or Vite, Cloudflare or Wrangler config.
     */
    tests_and_build_configs_run_at_deploy: z.boolean().default(false),
  })
  .strict();

/**
 * A repository's validated policy. Plain JSON, so a Workflow step can return it. Every field is the
 * schema's but `auto_merge_except`, whose type `AutoMergeExcept` explains.
 */
export type RepoPolicy = Omit<z.infer<typeof policySchema>, "auto_merge_except"> & {
  auto_merge_except: AutoMergeExcept;
};

/** The policy of a repository with no policy file: the floor alone. */
export const NO_POLICY: RepoPolicy = {
  bump_deps_forbidden: [],
  triage_forbidden: [],
  auto_merge: { "triage-fix": [], "bump-deps": [], "planned-task": [] },
  auto_merge_except: { "bump-deps": [], "planned-task": [] },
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
  const duplicate = duplicateKey(text);
  if (duplicate !== null) return { ok: false, error: `duplicate key ${JSON.stringify(duplicate)}` };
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
 * The first key that an object in `text`, which must be valid JSON, repeats, or null. JSON.parse
 * keeps the last one, so `{"a": ["x"], "a": []}` would silently drop the first list.
 */
export function duplicateKey(text: string): string | null {
  const stack: { keys: Set<string> | null; expectKey: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const top = stack.at(-1);
    if (char === "{") stack.push({ keys: new Set(), expectKey: true });
    else if (char === "[") stack.push({ keys: null, expectKey: false });
    else if (char === "}" || char === "]") stack.pop();
    else if (char === "," && top?.keys) top.expectKey = true;
    else if (char === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (top?.keys && top.expectKey) {
        // Decoded, so `"a"` and `"\u0061"` are the same key.
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (top.keys.has(key)) return key;
        top.keys.add(key);
        top.expectKey = false;
      }
      i = end;
    }
  }
  return null;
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

/**
 * The policy when `POLICY_PATH` is missing, from the entry at `POLICY_DIR`: null (no policy) when
 * that is a directory or missing. Anything else is invalid: GitHub's contents API does not follow
 * a symbolic link or a submodule there, so `POLICY_PATH` reads as missing while the sandbox's
 * checkout follows the link to the skills, and a policy, the agents use.
 */
export function policyFromDirectory(entry: RepoEntry): ParsedPolicy | null {
  switch (entry.kind) {
    case "missing":
      return null;
    case "file":
      return { ok: false, error: `${POLICY_DIR} is a file, not a directory` };
    case "other":
      return entry.type === "dir"
        ? null
        : { ok: false, error: `${POLICY_DIR} is a ${entry.type}, not a directory` };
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
 * segment and a `**` segment matches any number of segments. Both are case-insensitive. `link`
 * says whether the change writes or removes a symbolic link.
 *
 * It does when `path` matches the pattern, is inside a directory that matches it, or is a parent
 * directory of a possible match:
 * - of the pattern's literal part, for any change: a file or symbolic link written at `apps`
 *   replaces everything below it, `apps/factory/src/` included;
 * - matched segment by segment, wildcards included, up to the pattern's first `**`, for a
 *   symbolic link only: one at `crates/oxc` makes `crates/oxc/src/` a match where none was,
 *   when the pattern's second segment is `*`. A regular file cannot be a parent of anything, and
 *   one that replaces a tracked directory also deletes the files in it, which match themselves.
 *   So a root `package.json` touches no pattern that starts with a `*` segment and goes deeper.
 *
 * Past a `**` any path could be a parent of a match, so counting those would bar every path the
 * `**` can reach; there, too, the deletions of a replaced directory's files cover it.
 */
export function touchesPattern(path: string, pattern: string, link: boolean): boolean {
  const parts = normalizePath(path).replace(/\/+$/, "").split("/");
  const glob = normalizePath(pattern).replace(/\/+$/, "").split("/");
  for (let length = 1; length <= parts.length; length++) {
    if (matchesWhole(parts.slice(0, length), glob)) return true;
  }
  const wildcard = glob.findIndex((segment) => /[*?]/.test(segment));
  const literal = wildcard === -1 ? glob : glob.slice(0, wildcard);
  if (parts.length <= literal.length && parts.every((part, index) => part === literal[index])) {
    return true;
  }
  if (!link) return false;
  const globstar = glob.indexOf("**");
  const fixed = globstar === -1 ? glob : glob.slice(0, globstar);
  return (
    parts.length <= fixed.length &&
    parts.every((part, index) => segmentRegex(fixed[index]!).test(part))
  );
}

/**
 * Whether `path` is inside what `pattern` names, for a list of what is allowed (`auto_merge`):
 * `path` matches the pattern whole, or the pattern ends in `/` and `path` is inside a directory it
 * matches. Only a trailing `/` names a directory, so `README.md` allows that file but not
 * `README.md/a.test.ts`, and a glob for every `.md` file allows `docs/a.md` but not
 * `x.md/a.test.ts`. Unlike `touchesPattern`, a parent of a match never counts. Case-sensitive,
 * unlike the bars, since an allowlist must not reach a path its author did not write.
 */
export function withinPattern(path: string, pattern: string): boolean {
  const trim = (value: string) => value.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  const parts = trim(path).replace(/\/+$/, "").split("/");
  const normalized = trim(pattern);
  const glob = normalized.replace(/\/+$/, "").split("/");
  if (matchesWhole(parts, glob)) return true;
  if (!normalized.endsWith("/")) return false;
  for (let length = 1; length < parts.length; length++) {
    if (matchesWhole(parts.slice(0, length), glob)) return true;
  }
  return false;
}
