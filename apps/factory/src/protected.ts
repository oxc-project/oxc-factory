import {
  normalizePath,
  touchesPattern,
  withinPattern,
  type AutoMergeKind,
  type RepoPolicy,
} from "./policy.ts";
import { RELAY_ACTION_PATH, SANDBOX_WORKFLOW_PATH } from "./runner/template.ts";

/**
 * The factory's hard rules for what it commits, independent of the prompt and the skill. They are
 * the floor for every repository: a repository's `.agents/policy.json` (`src/policy.ts`) can add
 * paths to them, never remove any.
 *
 * bump-deps: `.github/` workflows run with deploy secrets once a pull request auto-merges, so
 * the only change the factory commits there is a GitHub Action's pinned version:
 *
 *   uses: owner/repo[/path]@<40-hex SHA> # <tag>
 *
 * on a line that already existed, with the same prefix and the same action. The workflow then
 * checks that `<tag>` is a tag of `owner/repo` pointing at exactly that SHA (see `ActionPin`).
 * Everywhere else, bump-deps is barred from `BUMP_DEPS_FORBIDDEN_PREFIXES`, from package manager
 * hooks, patch files and YAML or JSON5 project manifests (`PACKAGE_SOURCE`), from what the repository's policy names
 * (`bumpDepsForbidden`), and from any change to package manager files but registry versions
 * (`src/manifests.ts`).
 */

export const PROTECTED_PATH_PREFIXES = [".github/"] as const;

/**
 * Triage: a fix written from an issue (untrusted text) never touches these. Workflows pushed
 * to a branch in the repository run with its secrets before anyone reviews the pull request,
 * skills and the policy steer the agents, and Git hooks run on maintainers' machines.
 */
export const TRIAGE_FORBIDDEN_PREFIXES = [".github/", ".agents/", ".vite-hooks/"] as const;

/**
 * Every Vite, Vitest, Cloudflare, Wrangler, Void, PostCSS and Tailwind config, at any depth: they decide
 * what is built, tested, bundled and deployed. Every extension the tools look up counts, since
 * `vite.config.js` would take precedence over `vite.config.ts`, Vitest prefers `vitest.config.*` to
 * the Vite config (a `globalSetup` there runs before the deploy builds), and `cf` also reads
 * `wrangler.json`, `wrangler.jsonc` and `wrangler.toml`. Void's plugin and `void deploy` run
 * `void.config.*` and read `void.lock.json`, the resource IDs and Durable Object migrations the
 * deploy applies. Vite loads the nearest PostCSS config
 * (`postcss.config.*`, `.postcssrc`, `.postcssrc.*`) when it builds CSS, and runs it and the plugins
 * it names, such as Tailwind, which loads `tailwind.config.*`.
 */
const BUILD_CONFIG =
  /(?:^|\/)(?:(?:vite|vitest|cloudflare|void|postcss|tailwind)\.config\.[cm]?[jt]s|vitest\.workspace\.(?:[cm]?[jt]s|json)|void\.lock\.json|wrangler\.(?:json|jsonc|toml)|\.postcssrc(?:\.(?:json|ya?ml|[cm]?[jt]s))?)$/;

/**
 * The build configs `BUILD_CONFIG` matches, as names for the agent's prompt. `protected.test.ts`
 * checks that each one matches `BUILD_CONFIG`, so a name added there must be added here.
 */
export const BUILD_CONFIG_NAMES = [
  "vite.config.*",
  "vitest.config.*",
  "vitest.workspace.*",
  "cloudflare.config.*",
  "wrangler.*",
  "void.config.*",
  "void.lock.json",
  "postcss.config.*",
  ".postcssrc",
  ".postcssrc.*",
  "tailwind.config.*",
] as const;

/**
 * Every file Vitest would run as a test, at any depth: where a repository's deploy runs the tests
 * before it builds, in the same checkout, a test could rewrite the source that ships.
 */
const TEST_FILE = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * Files that decide what gets installed, at any depth, in every repository:
 * - pnpm's install hooks (`.pnpmfile.cjs`, `.pnpmfile.mjs`) and `.npmrc`, which can redirect
 *   where packages come from;
 * - patch files, which pnpm applies to installed packages (`.patch`, or anything in a `patches/`
 *   directory; the workflow also bars the files `patchedDependencies` names);
 * - project manifests pnpm reads in place of package.json (`package.yaml`, `package.json5`, and
 *   `package.yml` to be safe), which `src/manifests.ts` does not check: a new one is a new
 *   workspace project whose lifecycle scripts a frozen install runs.
 */
const PACKAGE_SOURCE =
  /(?:^|\/)(?:\.pnpmfile\.[cm]?js|\.npmrc|[^/]+\.patch|package\.(?:ya?ml|json5))$|(?:^|\/)patches(?:\/|$)/;

/**
 * bump-deps: its pull request merges without review, so it never changes what a triage fix
 * may not, except `.github/`, where it may only re-pin actions (`checkActionPinChange`). A bump
 * that needs one fails and waits for a human.
 */
export const BUMP_DEPS_FORBIDDEN_PREFIXES = TRIAGE_FORBIDDEN_PREFIXES.filter(
  (prefix) => prefix !== ".github/",
);

/**
 * The runner sandbox's relay and the workflows that run it, on every repository: the relay's
 * directory (`RELAY_ACTION_PATH`: the composite action, its scripts and the workflow template),
 * the sandbox workflow (`SANDBOX_WORKFLOW_PATH`), and the relay's self-test workflow. They decide
 * how untrusted code is kept from the runner's tokens, so only a person changes them: they are
 * under the triage floor's `.github/` already, and `bumpDepsForbidden` and `draftForbidden` bar
 * them too, though both let other `.github/` paths through. A relay security release is applied
 * by a person, never re-pinned by bump-deps (`checkActionPinChange`, `bumpRefusal()`).
 */
export const SANDBOX_RELAY_PATHS = [
  `${RELAY_ACTION_PATH}/`,
  SANDBOX_WORKFLOW_PATH,
  ".github/workflows/sandbox-relay-test.yml",
] as const;

/**
 * Whether a change at `path` can change one of `SANDBOX_RELAY_PATHS`: the path itself, anything
 * inside the relay's directory, or a parent a file or link would replace (`touchesPattern`).
 * Case-insensitive, to be safe.
 */
export function isSandboxRelayPath(path: string): boolean {
  return SANDBOX_RELAY_PATHS.some((relay) => touchesPattern(path, relay, true));
}

/**
 * Whether `action`, as a `uses:` line names it before its `@`, is the sandbox relay: this
 * repository's (`./.github/actions/sandbox-relay`) or any repository's copy. Case-insensitive.
 */
export function isSandboxRelayAction(action: string): boolean {
  const normalized = normalizePath(action).replace(/\/+$/, "");
  const relay = RELAY_ACTION_PATH.toLowerCase();
  return normalized === relay || normalized.endsWith(`/${relay}`);
}

/**
 * Files a reviewer should look at twice in a triage fix: they run in CI or at deploy time,
 * where the deploy credentials are. Build configs (`BUILD_CONFIG`) count too.
 */
const SENSITIVE_FILE = /(?:^|\/)(?:package\.json|pnpm-[^/]*|\.pnpmfile\.[cm]?js|\.npmrc)$/;

/** Whether `path` is under a protected prefix. Case-insensitive, to be safe. */
export function isProtectedPath(path: string): boolean {
  return PROTECTED_PATH_PREFIXES.some((prefix) => touchesPattern(path, prefix, true));
}

/** Whether a triage fix may not change `path`, on any repository: the floor. */
export function isTriageForbiddenPath(path: string): boolean {
  return TRIAGE_FORBIDDEN_PREFIXES.some((prefix) => touchesPattern(path, prefix, true));
}

/**
 * Whether a change with these Git modes (old and new, or the one `FileChange` keeps) writes or
 * removes a symbolic link, which matters to the policy's globs (`touchesPattern`).
 */
export function isLinkChange(...modes: (string | null)[]): boolean {
  return modes.includes("120000");
}

/** A changed path, and whether the change writes or removes a symbolic link (`isLinkChange`). */
export interface PathChange {
  path: string;
  link: boolean;
}

/**
 * Where a planned task's build may write under `.agents/`: the skills, which steer the agents only
 * once a person merges them (the review agent refuses every `.agents/` change, `mergeDecision()`),
 * since every agent reads its skill from the default branch or the base commit, never from a
 * pull request. A person's own coding agent may load the skills of a build branch they check out,
 * as it may its `AGENTS.md`, which planned tasks could already change: that is accepted, as for
 * any code on the branch. Case-sensitive, so `.Agents/skills/` stays barred.
 */
export const PLANNED_SKILLS_PREFIX = ".agents/skills/";

/**
 * Where a draft task's change lies (`build: "draft"` on a plan board): the factory builds it in the
 * sandbox but never commits or pushes it, since a workflow on a pushed branch runs with the
 * repository's secrets; it posts the diff on the issue for a person to apply.
 */
export const DRAFT_PREFIX = ".github/";

/**
 * Whether a draft task may not change `path` in the sandbox: anything not inside `DRAFT_PREFIX` as
 * written (with no empty, `.` or `..` segment), the sandbox relay and its workflows
 * (`isSandboxRelayPath`), which the factory never builds, or anything the policy's
 * `triage_forbidden` names. Nothing of a draft is committed; this keeps the posted diff to what
 * the task names.
 */
export function draftForbidden(policy: RepoPolicy): (change: PathChange) => boolean {
  return ({ path, link }) => {
    const trimmed = path.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
    const rest = trimmed.startsWith(DRAFT_PREFIX) ? trimmed.slice(DRAFT_PREFIX.length) : null;
    return (
      rest === null ||
      rest.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
      isSandboxRelayPath(path) ||
      policy.triage_forbidden.some((pattern) => touchesPattern(path, pattern, link))
    );
  };
}

/**
 * Whether `path` is inside `PLANNED_SKILLS_PREFIX`, as written: never the directory's own path,
 * where a file would replace every skill, and no empty, `.` or `..` segment.
 */
export function isPlannedSkillPath(path: string): boolean {
  const trimmed = path.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (!trimmed.startsWith(PLANNED_SKILLS_PREFIX)) return false;
  const rest = trimmed.slice(PLANNED_SKILLS_PREFIX.length).split("/");
  return rest.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * The package manager's own settings files, at any depth: `.npmrc`, which pnpm reads its settings
 * from (registries, scripts, `minimum-release-age`…), pnpm's install hooks (`.pnpmfile.cjs`,
 * `.pnpmfile.mjs`), and the project manifests pnpm reads in place of package.json
 * (`package.yaml`, `package.json5`, and `package.yml` to be safe), whose settings
 * `checkBuildManifestChange()` does not read. A planned build never changes how dependencies are
 * installed.
 */
const PACKAGE_MANAGER_CONFIG = /(?:^|\/)(?:\.pnpmfile\.[cm]?js|\.npmrc|package\.(?:ya?ml|json5))$/;

/**
 * Whether a planned task's build (not an `implement: run` board's, which keeps the triage floor)
 * may not change `path`, on any repository: the triage floor, except the skills under
 * `PLANNED_SKILLS_PREFIX`, and the package manager's settings files (`PACKAGE_MANAGER_CONFIG`).
 * `.agents/policy.json`, `.agents/environment.json` and everything else under `.agents/` stay
 * barred, as do `.github/` and `.vite-hooks/`. Case-insensitive, but for the skills' own prefix.
 */
export function isPlannedForbiddenPath(path: string): boolean {
  return (
    PACKAGE_MANAGER_CONFIG.test(normalizePath(path)) ||
    TRIAGE_FORBIDDEN_PREFIXES.some(
      (prefix) =>
        touchesPattern(path, prefix, true) && !(prefix === ".agents/" && isPlannedSkillPath(path)),
    )
  );
}

/**
 * Whether a planned task's build may not make `change`, on the repository with `policy`: the
 * floor (`isPlannedForbiddenPath`) and the policy's `triage_forbidden`, which can bar the skills
 * too. Case-insensitive, to be safe.
 */
export function plannedForbidden(policy: RepoPolicy): (change: PathChange) => boolean {
  return ({ path, link }) =>
    isPlannedForbiddenPath(path) ||
    policy.triage_forbidden.some((pattern) => touchesPattern(path, pattern, link));
}

/**
 * Whether a triage fix may not make `change`, on the repository with `policy`: the floor
 * (`isTriageForbiddenPath`) and the policy's `triage_forbidden`. Case-insensitive, to be safe.
 */
export function triageForbidden(policy: RepoPolicy): (change: PathChange) => boolean {
  return ({ path, link }) =>
    isTriageForbiddenPath(path) ||
    policy.triage_forbidden.some((pattern) => touchesPattern(path, pattern, link));
}

/**
 * Whether the policy's own `triage_forbidden` names `change`, without the floor every repository
 * has (`triageForbidden`). bump-deps reads this list alone: its floor lets a workflow file through
 * where only actions are re-pinned (`bumpRefusal` in `src/review/bump.ts`), while the paths the
 * repository names still bar it. Case-insensitive, to be safe.
 */
export function policyTriageForbidden(policy: RepoPolicy): (change: PathChange) => boolean {
  return ({ path, link }) =>
    policy.triage_forbidden.some((pattern) => touchesPattern(path, pattern, link));
}

/**
 * Whether a pull request of `kind` that makes `change` may still merge without a person, on the
 * repository with `policy`: the path is within a pattern the policy's `auto_merge` lists for that
 * kind (`withinPattern`), and the change neither writes nor removes a symbolic link, which can
 * stand in for paths outside the list. An empty list allows nothing. This only allows; every bar
 * and the review agent's other merge rules still apply.
 */
export function autoMergeAllows(
  policy: RepoPolicy,
  kind: AutoMergeKind,
): (change: PathChange) => boolean {
  return ({ path, link }) =>
    !link && policy.auto_merge[kind].some((pattern) => withinPattern(path, pattern));
}

/**
 * The kinds the policy's `auto_merge_except` has a list for: a planned task's and bump-deps'. The
 * triage fix's old list is not one (`policy.ts`).
 */
export type ExceptKind = "planned-task" | "bump-deps";

/**
 * Whether a pull request of `kind` may not make `change` even when `autoMergeAllows` allows it, on
 * the repository with `policy`: the path matches one of the policy's `auto_merge_except[kind]`
 * patterns, or, for a symbolic link, is a parent of a possible match (`touchesPattern`, as the
 * bars match). A planned task's list is what its review leaves to a person; bump-deps' is what its
 * run may not change. `kind` defaults to `planned-task`, the only list the import check reads
 * (`importsDenied()`); every other caller names its kind. It only narrows: an empty list, or one
 * the policy leaves out, denies nothing.
 */
export function autoMergeExcept(
  policy: RepoPolicy,
  kind: ExceptKind = "planned-task",
): (change: PathChange) => boolean {
  const patterns = policy.auto_merge_except[kind] ?? [];
  return ({ path, link }) => patterns.some((pattern) => touchesPattern(path, pattern, link));
}

/**
 * Whether bump-deps may not make `change`, on the repository with `policy`:
 * - the floor: `BUMP_DEPS_FORBIDDEN_PREFIXES`, the sandbox relay and its workflows
 *   (`SANDBOX_RELAY_PATHS`, though the rest of `.github/` is left to the pin check), and the
 *   package manager files in `PACKAGE_SOURCE`;
 * - the policy's `bump_deps_forbidden` and `triage_forbidden`;
 * - with `tests_and_build_configs_run_at_deploy`, every build config (`BUILD_CONFIG`) and test
 *   file (`TEST_FILE`).
 * Case-insensitive, to be safe.
 */
export function bumpDepsForbidden(policy: RepoPolicy): (change: PathChange) => boolean {
  return ({ path, link }) => {
    const normalized = normalizePath(path);
    return (
      BUMP_DEPS_FORBIDDEN_PREFIXES.some((prefix) => touchesPattern(normalized, prefix, true)) ||
      isSandboxRelayPath(normalized) ||
      PACKAGE_SOURCE.test(normalized) ||
      (policy.tests_and_build_configs_run_at_deploy &&
        (BUILD_CONFIG.test(normalized) || TEST_FILE.test(normalized))) ||
      [...policy.bump_deps_forbidden, ...policy.triage_forbidden].some((pattern) =>
        touchesPattern(normalized, pattern, link),
      )
    );
  };
}

/** Whether `path` is one of `paths`, compared the way the bars compare paths. */
export function isSamePath(path: string, paths: readonly string[]): boolean {
  const normalized = normalizePath(path);
  return paths.some((other) => normalizePath(other) === normalized);
}

/** Whether `path` runs in CI or at deploy time; see `SENSITIVE_FILE` and `BUILD_CONFIG`. */
export function isSensitivePath(path: string): boolean {
  const normalized = normalizePath(path);
  return SENSITIVE_FILE.test(normalized) || BUILD_CONFIG.test(normalized);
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
 * Checks that the change from `before` to `after` only re-pins existing `uses:` lines, none of
 * them the sandbox relay's (`isSandboxRelayAction`): its pin is a person's, in every repository.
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
    if (isSandboxRelayAction(action)) {
      return fail(`line ${i + 1} re-pins the sandbox relay, which only a person changes`);
    }
    const [owner, repo] = action.split("/") as [string, string];
    pins.push({ path, line: i + 1, action, owner, repo, sha: next[3]!, tag: next[4]! });
  }
  if (pins.length === 0) return fail("changes no action version (mode or encoding change?)");
  return { ok: true, pins };
}
