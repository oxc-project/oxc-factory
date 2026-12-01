/**
 * The factory's hard rule for `.github/`, independent of the prompt and the skill. Those
 * workflows run with deploy secrets once a pull request auto-merges, so the only change the
 * factory commits there is a GitHub Action's pinned version:
 *
 *   uses: owner/repo[/path]@<40-hex SHA> # <tag>
 *
 * on a line that already existed, with the same prefix and the same action. The workflow then
 * checks that `<tag>` is a tag of `owner/repo` pointing at exactly that SHA (see `ActionPin`).
 */

export const PROTECTED_PATH_PREFIXES = [".github/"] as const;

/** Whether `path` is under a protected prefix. Case-insensitive, to be safe. */
export function isProtectedPath(path: string): boolean {
  const normalized = path
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .toLowerCase();
  return PROTECTED_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** A pinned action reference: `owner/repo[/path]@sha # tag`. Quoted values are not accepted. */
const USES_LINE =
  /^(\s*(?:-\s+)?uses:\s*)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s@#]+)?)@([0-9a-f]{40})\s+#\s*(\S+)\s*$/;

/** An action version the agent set, to be checked against the action's repository. */
export interface ActionPin {
  path: string;
  line: number;
  /** As written after `uses:`, before `@`. */
  action: string;
  owner: string;
  repo: string;
  sha: string;
  /** The tag named in the trailing comment, e.g. `v7.0.1`. */
  tag: string;
}

export type PinCheck = { ok: true; pins: ActionPin[] } | { ok: false; reason: string };

/**
 * Checks that the change from `before` to `after` only re-pins existing `uses:` lines.
 * `null` means the file does not exist on that side (an added or deleted file is rejected).
 */
export function checkActionPinChange(
  path: string,
  before: string | null,
  after: string | null,
): PinCheck {
  const fail = (reason: string): PinCheck => ({ ok: false, reason: `${path}: ${reason}` });
  if (before === null) return fail("is a new file");
  if (after === null) return fail("is deleted or renamed");
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  if (oldLines.length !== newLines.length) return fail("adds or removes lines");
  const pins: ActionPin[] = [];
  for (let i = 0; i < oldLines.length; i++) {
    if (oldLines[i] === newLines[i]) continue;
    const old = USES_LINE.exec(oldLines[i]!);
    const next = USES_LINE.exec(newLines[i]!);
    if (!old || !next || old[1] !== next[1] || old[2] !== next[2]) {
      return fail(`line ${i + 1} changes more than a pinned action version`);
    }
    const action = next[2]!;
    const [owner, repo] = action.split("/") as [string, string];
    pins.push({ path, line: i + 1, action, owner, repo, sha: next[3]!, tag: next[4]! });
  }
  if (pins.length === 0) return fail("changes no action version (mode or encoding change?)");
  return { ok: true, pins };
}

/** Decodes base64 (as the sandbox sends file contents) to UTF-8 text. */
export function decodeBase64Utf8(base64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
}
