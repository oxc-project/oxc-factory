/**
 * The review's bump-deps check: what the weekly upgrade's pull request may change, kind by kind,
 * when the factory decides whether to merge it without a person. It is a bump task's build pull
 * request, or an open `factory/bump-deps` one from before the upgrade became a board task
 * (`mergeKind()` in `report.ts`), and the review's rules apply to it: this module adds the
 * per-file check those rules cannot see, since a bump may move dependencies between registry
 * versions, re-pin an action, and fix source inside a planned task's files, and nothing else.
 *
 * Pure: the review reads each checked file's content at the reviewed head and at the base commit
 * (base64, as GitHub sends it) and passes it in (`BumpEvidence`), so this module only classifies,
 * decodes and checks. It fails closed: a checked path without evidence, and content a check cannot
 * read, refuse the merge. It only ever adds a refusal: the person who merges the gate still
 * decides.
 *
 * The checks themselves stay where they were: `checkManifestChange` and
 * `checkBuildManifestChange` in `src/manifests.ts`, and `checkActionPinChange` with the policy's
 * planned-task lists in `src/protected.ts`.
 */
import { inlineCode } from "../markdown.ts";
import { checkBuildManifestChange, checkManifestChange, decodeManifest } from "../manifests.ts";
import type { RepoPolicy } from "../policy.ts";
import {
  autoMergeAllows,
  autoMergeExcept,
  checkActionPinChange,
  isSandboxRelayPath,
  isTriageForbiddenPath,
} from "../protected.ts";
import type { MergeDecision } from "./report.ts";

/**
 * The five kinds of file the weekly upgrade's pull request may change, and what each may change:
 * - `package.json`: dependency versions, `engines`, `packageManager` and `devEngines`, each to a
 *   registry version (`checkManifestChange`), and never `pnpm.overrides`, which can redirect any
 *   transitive package (a person merges that, as for `overrides` in pnpm-workspace.yaml);
 * - `pnpm-workspace.yaml`: `catalog` and `catalogs` entries, each to a registry version
 *   (`checkBuildManifestChange`), and never `overrides` or any other setting;
 * - `pnpm-lock.yaml`: the lockfile floor (`checkManifestChange`): registry integrity, pnpm's form,
 *   the same importers and resolutions;
 * - `workflow`: `.github/workflows/*.yml`, where only existing actions may be re-pinned
 *   (`checkActionPinChange`, which refuses a re-pin of the sandbox relay itself), and nothing else
 *   in the file may change. The sandbox workflow and the relay's self-test workflow
 *   (`SANDBOX_RELAY_PATHS`) are no workflow kind: a person changes them, so they refuse;
 * - `source`: a source fix, within `auto_merge["planned-task"]` and not under
 *   `auto_merge_except["planned-task"]`. Every path that is none of the four is this kind, and so
 *   is every `.github/`, `.agents/` or `.vite-hooks/` path that is not a workflow file, and every
 *   sandbox relay path (the relay's directory included), which refuses whatever the policy lists.
 */
export type BumpKind =
  | "package.json"
  | "pnpm-workspace.yaml"
  | "pnpm-lock.yaml"
  | "workflow"
  | "source";

/**
 * A workflow file, as GitHub runs one: `.github/workflows/<name>.yml`, at the root, with no
 * subdirectory and no other extension. `.github/workflows/<name>.yaml` counts as no workflow file
 * here, so it refuses as any other `.github/` path does: the check would rather wait for a person
 * than guess which files GitHub runs.
 */
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.yml$/;

/** The kind of a changed path, from its path alone; see `BumpKind`. */
export function bumpKindOf(path: string): BumpKind {
  // The floor first: `.github/`, `.agents/` and `.vite-hooks/` are a person's, but for a workflow
  // file, where only re-pinned actions may change. A manifest under one of them is no manifest
  // pnpm installs from, so it takes the floor too. The sandbox relay's workflows are no workflow
  // file here: nothing in them is a bump's to change.
  if (isTriageForbiddenPath(path)) {
    return WORKFLOW_FILE.test(path) && !isSandboxRelayPath(path) ? "workflow" : "source";
  }
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (name === "package.json") return "package.json";
  if (name === "pnpm-workspace.yaml") return "pnpm-workspace.yaml";
  if (name === "pnpm-lock.yaml") return "pnpm-lock.yaml";
  return "source";
}

/**
 * The paths whose content the checks read at the reviewed head and at the base commit: every kind
 * but a source fix, which its path alone decides (`bumpRefusal`). The evidence must hold each one
 * on both sides, or the merge is refused.
 */
export function bumpCheckedFiles(paths: readonly string[]): string[] {
  return paths.filter((path) => bumpKindOf(path) !== "source");
}

/**
 * A changed file as the bump checks read it: its content on each side, base64 as the contents API
 * sends it. `head` is null when the reviewed head has no such file (deleted or renamed away), or
 * when the factory could not read it; `base` is null the same way, and for an added file. Every
 * check refuses a checked kind with a missing side, so both refuse the merge.
 */
export interface BumpFile {
  path: string;
  head: string | null;
  base: string | null;
}

/**
 * What the bump checks read: every path the pull request changes, renames' old paths included,
 * and the content of each checked path (`bumpCheckedFiles`). The check is given null when the
 * factory could not gather this at all, which refuses the merge.
 */
export interface BumpEvidence {
  paths: readonly string[];
  files: readonly BumpFile[];
}

/**
 * Why the bump checks refuse to merge the weekly upgrade's pull request that changes
 * `evidence.paths`, or null when they allow it. `policy` is the base commit's policy, which the
 * merge gate has already found valid.
 *
 * It refuses a checked path without evidence (not `final`: another run may read it), a path the
 * policy leaves to a person (a source fix outside `auto_merge["planned-task"]`, or under
 * `auto_merge_except["planned-task"]`; both `final`), and a file whose content its kind's check
 * refuses, each reason naming the file.
 */
export function bumpRefusal(
  policy: RepoPolicy,
  evidence: BumpEvidence | null,
): MergeDecision | null {
  if (evidence === null) {
    return {
      merge: false,
      reason:
        "the factory could not read the files this weekly upgrade's pull request changes, so it cannot check them",
    };
  }
  const files = new Map(evidence.files.map((file) => [file.path, file] as const));
  const missing: string[] = [];
  const problems: string[] = [];
  const denied: string[] = [];
  const outside: string[] = [];
  const allows = autoMergeAllows(policy, "planned-task");
  const denies = autoMergeExcept(policy, "planned-task");
  for (const path of evidence.paths) {
    const kind = bumpKindOf(path);
    if (kind === "source") {
      if (isSandboxRelayPath(path)) {
        problems.push(
          `${inlineCode(path, { comment: true })} is the sandbox relay or a workflow that runs it, which only a person changes`,
        );
      } else if (isTriageForbiddenPath(path)) {
        problems.push(
          `${inlineCode(path, { comment: true })} is under \`.github/\`, \`.agents/\` or \`.vite-hooks/\`, where a bump may only re-pin an action in a workflow file`,
        );
      } else if (denies({ path, link: false })) {
        denied.push(path);
      } else if (!allows({ path, link: false })) {
        outside.push(path);
      }
      continue;
    }
    const file = files.get(path);
    if (file) problems.push(...bumpFileProblems(file));
    else missing.push(path);
  }
  if (missing.length > 0) {
    return {
      merge: false,
      reason: `the factory did not read ${listPaths(missing)} at the reviewed head and at the base commit, so it cannot check what this weekly upgrade's pull request changes to them`,
    };
  }
  if (denied.length > 0) {
    return {
      merge: false,
      reason: `this weekly upgrade's pull request changes ${listPaths(denied)}, which the repository's policy lists under auto_merge_except["planned-task"], so a person must merge this pull request`,
      final: true,
    };
  }
  if (outside.length > 0) {
    return {
      merge: false,
      reason: `this weekly upgrade's pull request changes ${listPaths(outside)}, which the repository's policy does not list under auto_merge["planned-task"], so a person must merge this pull request`,
      final: true,
    };
  }
  if (problems.length > 0) {
    return {
      merge: false,
      reason: `a weekly upgrade's pull request may only move dependencies between registry versions, re-pin actions and fix source in a planned task's files, and this one does not: ${problems.join("; ")}. A person must merge it`,
    };
  }
  return null;
}

/** What the kind's check refuses in `file`, each reason naming the file; see `BumpKind`. */
function bumpFileProblems(file: BumpFile): string[] {
  // The content as pnpm would read it: for pnpm-lock.yaml and pnpm-workspace.yaml a byte order
  // mark stays, so `checkCanonicalForm` sees and refuses it (`decodeManifest`).
  const before = file.base === null ? null : decodeManifest(file.path, file.base);
  const after = file.head === null ? null : decodeManifest(file.path, file.head);
  switch (bumpKindOf(file.path)) {
    case "package.json":
      return [
        ...checkManifestChange(file.path, before, after),
        ...overridesProblems(file.path, before, after),
      ];
    case "pnpm-workspace.yaml":
      return checkBuildManifestChange(file.path, before, after);
    case "pnpm-lock.yaml":
      return checkManifestChange(file.path, before, after);
    case "workflow": {
      const check = checkActionPinChange(file.path, before, after);
      return check.ok ? [] : [check.reason];
    }
    default:
      return [];
  }
}

/**
 * package.json: a change to `pnpm.overrides` is a person's, whatever it changes. An override
 * redirects every install of the packages its selector names, transitively, so the direction's
 * field list leaves it out, as it leaves `overrides` out of pnpm-workspace.yaml.
 * `checkManifestChange` allows the entries to move between registry versions, so this refuses them
 * all. A side that does not parse names no overrides, and `checkManifestChange` refuses that side.
 */
function overridesProblems(path: string, before: string | null, after: string | null): string[] {
  if (before === null || after === null) return [];
  if (sameJson(overridesOf(before), overridesOf(after))) return [];
  return [`${path}: changes \`pnpm.overrides\`, which only a person merges`];
}

/** The `pnpm.overrides` map of a package.json, or undefined when it has none. */
function overridesOf(text: string): unknown {
  const pnpm = jsonObject(text)?.pnpm;
  const settings = isJsonObject(pnpm) ? pnpm : undefined;
  return settings?.overrides;
}

/** A parsed JSON object, or null when `text` is not one. */
function jsonObject(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isJsonObject(parsed) ? parsed : null;
}

/** Whether `value` is a JSON object, rather than an array, null or a scalar. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether two parsed JSON values are the same, whatever order their keys were written in. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameJson(item, b[index]))
    );
  }
  if (!isJsonObject(a) || !isJsonObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
  );
}

/** `paths` as inline code, the first five, as `report.ts`'s `listPaths()` names a refusal's. */
function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).map((path) => inlineCode(path, { comment: true }));
  return paths.length > 5 ? `${shown.join(", ")} and ${paths.length - 5} more` : shown.join(", ");
}
