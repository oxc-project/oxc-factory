/**
 * The factory's hard rules for what it commits, independent of the prompt and the skill.
 *
 * bump-deps: `.github/` workflows run with deploy secrets once a pull request auto-merges, so
 * the only change the factory commits there is a GitHub Action's pinned version:
 *
 *   uses: owner/repo[/path]@<40-hex SHA> # <tag>
 *
 * on a line that already existed, with the same prefix and the same action. The workflow then
 * checks that `<tag>` is a tag of `owner/repo` pointing at exactly that SHA (see `ActionPin`).
 * Everywhere else, bump-deps is barred from `BUMP_DEPS_FORBIDDEN_PREFIXES`, apart from test
 * files in the factory's source, and from every Vite and Cloudflare config
 * (`isBumpDepsForbiddenPath`).
 */

export const PROTECTED_PATH_PREFIXES = [".github/"] as const;

/**
 * Triage: a fix written from an issue (untrusted text) never touches these. Workflows pushed
 * to a branch in the repository run with its secrets before anyone reviews the pull request,
 * skills steer the agents, and Git hooks run on maintainers' machines.
 */
export const TRIAGE_FORBIDDEN_PREFIXES = [".github/", ".agents/", ".vite-hooks/"] as const;

/**
 * The factory Worker's source, in this repository. Every module bundled into the Worker runs in
 * the same isolate as the merge gate, so any of them can change what the gate sees (by wrapping
 * `fetch` or patching built-ins at load time), and a list of "safety files" always misses one.
 */
export const FACTORY_SOURCE_PREFIX = "apps/factory/src/";

/** Unit tests in the factory's source: nothing the Worker bundles imports them. */
const TEST_FILE = /\.test\.ts$/;

/**
 * Every Vite and Cloudflare config, at any depth: they decide what is built, bundled and
 * deployed. Every extension the tools look up counts, since `vite.config.js` would take
 * precedence over `vite.config.ts`.
 */
const BUILD_CONFIG = /(?:^|\/)(?:vite|cloudflare)\.config\.[cm]?[jt]s$/;

/**
 * bump-deps: its pull request merges without review, so it never changes what a triage fix
 * may not, except `.github/`, where it may only re-pin actions (`checkActionPinChange`), nor
 * the factory's source. A bump that needs one fails and waits for a human.
 */
export const BUMP_DEPS_FORBIDDEN_PREFIXES = [
  ...TRIAGE_FORBIDDEN_PREFIXES.filter((prefix) => prefix !== ".github/"),
  FACTORY_SOURCE_PREFIX,
] as const;

/**
 * Files a reviewer should look at twice in a triage fix: they run in CI or at deploy time,
 * where the deploy credentials are.
 */
const SENSITIVE_FILE =
  /(?:^|\/)(?:package\.json|pnpm-[^/]*|cloudflare\.config\.ts|vite\.config\.ts)$/;

function normalizePath(path: string): string {
  return path
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .toLowerCase();
}

/**
 * Whether a change at `path` (normalized) can change what is at `prefix`: `path` is the prefix
 * itself (with or without its trailing slash), inside it, or one of its parent directories. A
 * file or symbolic link written at `.github`, or at `apps`, replaces everything below it.
 */
function touches(path: string, prefix: string): boolean {
  const name = prefix.replace(/\/+$/, "");
  return path === name || path.startsWith(`${name}/`) || name.startsWith(`${path}/`);
}

/** Whether `path` is under a protected prefix. Case-insensitive, to be safe. */
export function isProtectedPath(path: string): boolean {
  const normalized = normalizePath(path);
  return PROTECTED_PATH_PREFIXES.some((prefix) => touches(normalized, prefix));
}

/** Whether a triage fix may not change `path`. Case-insensitive, to be safe. */
export function isTriageForbiddenPath(path: string): boolean {
  const normalized = normalizePath(path);
  return TRIAGE_FORBIDDEN_PREFIXES.some((prefix) => touches(normalized, prefix));
}

/**
 * Whether bump-deps may not change `path`: under `BUMP_DEPS_FORBIDDEN_PREFIXES` (a `*.test.ts`
 * file inside the factory's source excepted), or a Vite or Cloudflare config. Case-insensitive,
 * to be safe.
 */
export function isBumpDepsForbiddenPath(path: string): boolean {
  const normalized = normalizePath(path);
  const isFactoryTest = normalized.startsWith(FACTORY_SOURCE_PREFIX) && TEST_FILE.test(normalized);
  return (
    BUMP_DEPS_FORBIDDEN_PREFIXES.some(
      (prefix) =>
        touches(normalized, prefix) && !(prefix === FACTORY_SOURCE_PREFIX && isFactoryTest),
    ) || BUILD_CONFIG.test(normalized)
  );
}

/** Whether `path` runs in CI or at deploy time; see `SENSITIVE_FILE`. */
export function isSensitivePath(path: string): boolean {
  return SENSITIVE_FILE.test(normalizePath(path));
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
