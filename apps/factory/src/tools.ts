// Pure helpers for the sandbox and the agent's tools, kept separate so they are unit-testable.

export const WORKSPACE = "/workspace";
export const MAX_OUTPUT_CHARS = 10_000;
export const MAX_FETCH_CHARS = 50_000;

const FETCH_ALLOWED_HOSTS = new Set([
  "github.com",
  "raw.githubusercontent.com",
  "api.github.com",
  "registry.npmjs.org",
]);

/** Keeps the tail of long output, which is where errors usually are. */
export function truncateTail(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  return `[... ${text.length - max} earlier characters truncated ...]\n${text.slice(-max)}`;
}

/** Rejects if `promise` does not settle within `ms`. It is not cancelled. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took over ${ms / 1000} seconds`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Truncates from the end, for documents read top-down. */
export function truncateHead(text: string, max = MAX_FETCH_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... ${text.length - max} more characters truncated ...]`;
}

/**
 * Resolves a path the model gave us to an absolute path inside the workspace.
 * Throws if it escapes the workspace.
 */
export function resolveWorkspacePath(input: string): string {
  const absolute = input.startsWith("/") ? input : `${WORKSPACE}/${input}`;
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  const resolved = `/${parts.join("/")}`;
  if (resolved === WORKSPACE || !resolved.startsWith(`${WORKSPACE}/`)) {
    throw new Error(`Path "${input}" is outside ${WORKSPACE}`);
  }
  return resolved;
}

/** Only allow unauthenticated reads of release notes and package metadata. */
export function assertFetchAllowed(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new Error(`Only https URLs are allowed, got ${parsed.protocol}`);
  }
  if (!FETCH_ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Host ${parsed.hostname} is not allowed; use one of ${[...FETCH_ALLOWED_HOSTS].join(", ")}`,
    );
  }
  return parsed;
}

/** A Git file mode the factory commits: a regular file, an executable, or a symbolic link. */
export type FileMode = "100644" | "100755" | "120000";

/** One path that differs between two Git trees, as `git diff --raw` reports it. */
export interface RawDiffEntry {
  path: string;
  /** The mode on the old side, or null when the path is new. */
  oldMode: string | null;
  /** The mode on the new side, or null when the path is deleted. */
  newMode: string | null;
  /** The blob on the new side, or null when the path is deleted. */
  blob: string | null;
}

/** A draft task's change as one staged tree shows it (`SandboxAgent.draftDiff()`). */
export interface DraftDiff {
  entries: RawDiffEntry[];
  /** Paths git shows as binary, deleted ones included: a diff in a comment cannot carry them. */
  binary: string[];
  /** The unified patch, as `git apply` reads it. */
  patch: string;
}

/**
 * The paths `git diff --numstat -z` (without renames) shows as binary: `-` for both counts.
 * Throws on output it does not expect, so nothing is taken as text by mistake.
 */
export function parseNumstatBinary(output: string): string[] {
  const binary: string[] = [];
  for (const record of output.split("\0")) {
    if (record === "") continue;
    const match = /^(-|\d+)\t(-|\d+)\t([^]+)$/.exec(record);
    if (!match) throw new Error(`Unexpected git diff --numstat output: ${JSON.stringify(record)}`);
    if (match[1] === "-" || match[2] === "-") binary.push(match[3]!);
  }
  return binary;
}

const RAW_HEADER = /^:(\d{6}) (\d{6}) [0-9a-f]{40,64} ([0-9a-f]{40,64}) ([ADMT])$/;
const NO_MODE = "000000";

/**
 * Parses `git diff --raw -z --no-renames --no-abbrev` output. Each entry is a header
 * (`:<old mode> <new mode> <old blob> <new blob> <status>`) and a path, NUL-terminated.
 * Throws on anything else, so an unexpected status (a rename, say) is never misread.
 */
export function parseRawDiffZ(output: string): RawDiffEntry[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const header = RAW_HEADER.exec(fields[i]!);
    const path = fields[i + 1];
    if (!header || !path)
      throw new Error(`Unexpected git diff output: ${JSON.stringify(fields[i])}`);
    const [, oldMode, newMode, blob, status] = header as unknown as [
      string,
      string,
      string,
      string,
      string,
    ];
    const deleted = status === "D";
    entries.push({
      path,
      oldMode: oldMode === NO_MODE ? null : oldMode,
      newMode: deleted ? null : newMode,
      blob: deleted ? null : blob,
    });
  }
  return entries;
}
