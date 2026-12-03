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

/** Parses `git status --porcelain=v1 -z` output into changed and deleted paths. */
export function parsePorcelainZ(output: string): { path: string; deleted: boolean }[] {
  const entries = output.split("\0").filter(Boolean);
  const result: { path: string; deleted: boolean }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (status.startsWith("R") || status.startsWith("C")) {
      // Renames are followed by the original path; treat as delete + add.
      const original = entries[++i];
      if (original) result.push({ path: original, deleted: true });
      result.push({ path, deleted: false });
      continue;
    }
    result.push({ path, deleted: status.includes("D") });
  }
  return result;
}
