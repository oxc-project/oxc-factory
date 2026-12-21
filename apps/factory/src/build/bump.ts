/**
 * A bump task's checks: the weekly dependency upgrade (`Board["source"]: "bump"`) is built by the
 * build agent under bump-deps' own rules, and the factory checks the change itself before it
 * commits anything. The rules are the ones the old bump-deps workflow ran (removed in #208), moved
 * here, where the build runs them, and made pure: the workflow reads each checked file's content
 * on both sides and resolves each re-pinned tag through GitHub, and passes both in.
 *
 * A bump task may change:
 * - dependency versions in `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`, each to a
 *   version from the registry (`checkManifestChange`), and nothing else in them;
 * - an existing GitHub Action's pin in a file under `.github/`, to the commit its `# <tag>` comment
 *   names in the action's own repository (`checkActionPinChange`, then `resolveTagCommit`);
 * - source code, within the floor.
 * It may not change a path `bumpDepsForbidden(policy)` bars (the skills, the policy, the hooks,
 * `.npmrc`, `.pnpmfile.*`, patch files, and whatever the repository's policy forbids), nor a path
 * the root manifests' `patchedDependencies` names, whatever it is called.
 *
 * Checking the tag matters: GitHub resolves a fork's commit SHA through the upstream repository's
 * name, so a well-formed SHA alone proves nothing. The module fails closed: a checked path whose
 * content the caller did not read refuses the change.
 */
import { decodeBase64Utf8 } from "../github.ts";
import { checkManifestChange, decodeManifest, isManifestPath } from "../manifests.ts";
import type { RepoPolicy } from "../policy.ts";
import {
  bumpDepsForbidden,
  checkActionPinChange,
  isProtectedPath,
  isSamePath,
  type ActionPin,
} from "../protected.ts";

/** The root manifests whose `patchedDependencies` the checks read (`patchedDependencyPaths()`). */
export const PATCHED_SOURCE_MANIFESTS = ["package.json", "pnpm-workspace.yaml"] as const;

/**
 * Whether the bump checks read `path`'s content: a manifest's, which only registry versions may
 * move, or a protected file's (`.github/`), where only an action's pin may change.
 */
export function bumpReadsContent(path: string): boolean {
  return isManifestPath(path) || isProtectedPath(path);
}

/** The paths among `paths` whose content the checks read (`bumpReadsContent()`), in their order. */
export function bumpCheckedPaths(paths: readonly string[]): string[] {
  return paths.filter(bumpReadsContent);
}

/**
 * The text of a changed file's new content, as the bump checks read it: a manifest as pnpm reads
 * it (`decodeManifest()` keeps a byte order mark, so the canonical form check sees it), every
 * other file as UTF-8.
 */
export function bumpHeadText(path: string, contentBase64: string): string {
  return isManifestPath(path)
    ? decodeManifest(path, contentBase64)
    : decodeBase64Utf8(contentBase64);
}

/** A changed file as the bump checks read it. */
export interface BumpFile {
  path: string;
  /** The Git mode the change gives the file; a file that is not a regular file is refused. */
  mode: string;
  /** The content at the base commit, as text, or null when the file is new. */
  base: string | null;
  /** The content in the change, as text, or null when the file is deleted. */
  head: string | null;
}

/** The commit `tag` points at in the action's own repository, or null when it has no such tag. */
export type TagResolver = (
  action: { owner: string; repo: string },
  tag: string,
) => Promise<string | null>;

/** Which rule refused a bump task's change; see `bumpChangeRefusal()`. */
export type BumpRule =
  /** The floor: a path `bumpDepsForbidden(policy)` bars. */
  | "floor"
  /** A path the root manifests' `patchedDependencies` names. */
  | "patched"
  /** A package manager file that changes something other than a version to a registry version. */
  | "manifest"
  /** An action pin that is not the commit its tag names, or another change under `.github/`. */
  | "pin"
  /** A checked path whose content the caller did not read, so no check could pass it. */
  | "unread";

/** A bump task's change that breaks its rules: which rule, the paths, and each check's reasons. */
export interface BumpRefusal {
  rule: BumpRule;
  paths: string[];
  problems: string[];
}

/**
 * Why a bump task may not commit the change `paths`, or null when it may. `policy` is the
 * repository's policy at the commit the change is made on, `files` holds the content of every
 * checked path (`bumpReadsContent()`) on both sides, `patched` the paths the root manifests'
 * `patchedDependencies` name (`patchedDependencyPaths()`), and `resolveTag` the GitHub lookup each
 * re-pinned tag needs. The first rule that fails decides the refusal, in the order the old
 * bump-deps run checked them: the floor, a patch file, the manifests, then the pins.
 */
export async function bumpChangeRefusal(input: {
  policy: RepoPolicy;
  /** Every changed path, in the change's order. */
  paths: readonly string[];
  /** The checked files' content, each of `bumpCheckedPaths(paths)`. */
  files: readonly BumpFile[];
  patched: readonly string[];
  resolveTag: TagResolver;
}): Promise<BumpRefusal | null> {
  const { paths } = input;
  // A symbolic link never gets here: the area check refuses it first, as for any task.
  const forbidden = bumpDepsForbidden(input.policy);
  const barred = paths.filter((path) => forbidden({ path, link: false }));
  if (barred.length > 0) return { rule: "floor", paths: barred, problems: [] };
  const patched = paths.filter((path) => isSamePath(path, input.patched));
  if (patched.length > 0) return { rule: "patched", paths: patched, problems: [] };

  const byPath = new Map(input.files.map((file) => [file.path, file] as const));
  const unread = paths.filter((path) => bumpReadsContent(path) && !byPath.has(path));
  if (unread.length > 0) {
    return {
      rule: "unread",
      paths: unread,
      problems: unread.map((path) => `${path}: its content was not read, so it is not checked`),
    };
  }

  const manifestProblems: string[] = [];
  const manifestPaths: string[] = [];
  for (const file of byPath.values()) {
    if (!isManifestPath(file.path)) continue;
    const found = manifestProblemsOf(file);
    if (found.length === 0) continue;
    manifestPaths.push(file.path);
    manifestProblems.push(...found);
  }
  if (manifestProblems.length > 0) {
    return { rule: "manifest", paths: manifestPaths, problems: manifestProblems };
  }

  const pinProblems: string[] = [];
  const pinPaths: string[] = [];
  const pins: ActionPin[] = [];
  for (const file of byPath.values()) {
    if (!isProtectedPath(file.path)) continue;
    const mode = modeProblem(file);
    if (mode !== null) {
      pinProblems.push(mode);
      pinPaths.push(file.path);
      continue;
    }
    const check = checkActionPinChange(file.path, file.base, file.head);
    if (!check.ok) {
      pinProblems.push(check.reason);
      pinPaths.push(file.path);
      continue;
    }
    pins.push(...check.pins);
  }
  for (const pin of pins) {
    const commit = await input.resolveTag({ owner: pin.owner, repo: pin.repo }, pin.tag);
    if (commit === pin.sha) continue;
    pinProblems.push(
      `${pin.path}:${pin.line}: ${pin.action}@${pin.sha} is not tag ${pin.tag} of ${pin.owner}/${pin.repo}` +
        (commit ? ` (the tag points at ${commit})` : " (no such tag)"),
    );
    pinPaths.push(pin.path);
  }
  if (pinProblems.length > 0) {
    return { rule: "pin", paths: [...new Set(pinPaths)], problems: pinProblems };
  }
  return null;
}

/** Why a manifest file's change breaks its rules, each reason naming the file. */
function manifestProblemsOf(file: BumpFile): string[] {
  const mode = modeProblem(file);
  if (mode !== null) return [mode];
  return checkManifestChange(file.path, file.base, file.head);
}

/**
 * Why a changed file that is not a regular file is refused, or null: the factory commits only a
 * regular file's content, as the old bump-deps run checked. A deleted file keeps the mode it had,
 * and its own check refuses it where that matters.
 */
function modeProblem(file: BumpFile): string | null {
  return file.head !== null && file.mode !== "100644"
    ? `${file.path}: becomes mode ${file.mode}, not a regular file`
    : null;
}
