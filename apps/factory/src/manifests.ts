/**
 * bump-deps: what it may change inside package manager files. Its pull request merges without
 * review, and the deploy installs and builds from these files before it deploys, so a bump may
 * only move dependencies between registry versions. A `link:`, `file:` or `workspace:`
 * specifier, a new workspace package, a patched dependency, a changed script or a lockfile entry
 * resolved outside the registry would put code the agent wrote into the build or the Worker.
 *
 * Each check compares a file at the commit the pull request is built on (`before`, read from
 * GitHub) with the agent's version (`after`), and returns what breaks the rules. `null` means
 * the file does not exist on that side.
 */
import { parse as parseYaml } from "yaml";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/**
 * A registry version: a semver range, a dist-tag, or an `npm:` alias of one, or a pnpm catalog
 * entry (the catalogs are checked where they are defined). No `:` or `/` outside the alias, so no
 * protocol, URL, path or `owner/repo` shorthand gets through.
 */
const REGISTRY_SPECIFIER =
  /^(?:catalog:[\w.-]*|(?:npm:(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*@)?[\w.*+^~<>=| -]+)$/i;

/** The package an `npm:` alias installs, or null for a specifier that is not an alias. */
function aliasTarget(specifier: unknown): string | null {
  if (typeof specifier !== "string") return null;
  const match = /^npm:(@?[^@]+)@/i.exec(specifier);
  return match ? match[1]!.toLowerCase() : null;
}

/**
 * Whether `after` is a registry version that installs the same package `before` did. An `npm:`
 * alias installs another package under the entry's name, so `"react": "npm:other@1"` would swap
 * every import of `react`; a bump may only move an alias it already had to a new version.
 */
function isRegistryChange(before: unknown, after: unknown): boolean {
  if (typeof after !== "string" || !REGISTRY_SPECIFIER.test(after)) return false;
  const target = aliasTarget(after);
  return target === null || target === aliasTarget(before);
}

/** `packageManager`: `<name>@<exact version>`, optionally with a `+<hash>`. Never a URL. */
const PACKAGE_MANAGER = /^([a-z]+)@\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.]+)?$/i;

/** package.json fields that map package names to specifiers. */
const DEPENDENCY_FIELDS = new Set([
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
]);

/** pnpm-workspace.yaml settings a bump may change; every other setting must stay as it is. */
const WORKSPACE_SPECIFIER_FIELDS = new Set(["catalog", "overrides"]);

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).toLowerCase();
}

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash + 1);
}

/** Whether `checkManifestChange` has rules for `path`. Case-insensitive, to be safe. */
export function isManifestPath(path: string): boolean {
  return ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"].includes(basename(path));
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

/** A value for a message: quoted and cut short, since the agent wrote it. */
function show(value: unknown): string {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/**
 * Checks a name → specifier map: every entry added or changed must be a registry version of the
 * package it installed before (`isRegistryChange`). Removing entries is allowed.
 */
function checkSpecifiers(where: string, before: unknown, after: unknown): string[] {
  if (after === undefined) return [];
  if (!isObject(after)) return [`${where} is not an object`];
  const old = isObject(before) ? before : {};
  const problems: string[] = [];
  for (const [name, specifier] of Object.entries(after)) {
    if (Object.hasOwn(old, name) && deepEqual(old[name], specifier)) continue;
    if (!isRegistryChange(old[name], specifier)) {
      problems.push(
        aliasTarget(specifier) !== null && REGISTRY_SPECIFIER.test(specifier as string)
          ? `${where}.${name} is ${show(specifier)}, an alias of a package it did not alias before`
          : `${where}.${name} is ${show(specifier)}, not a registry version`,
      );
    }
  }
  return problems;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Parses YAML; `undefined` if it does not parse (duplicate keys included). Empty is `{}`. */
function parseWorkspace(text: string): unknown {
  try {
    return parseYaml(text) ?? {};
  } catch {
    return undefined;
  }
}

/**
 * package.json: only the dependency maps (`checkSpecifiers`), `pnpm.overrides`, `engines`, the
 * version in `packageManager`, and the versions in `devEngines` may change. Everything else,
 * `scripts`, `pnpm.patchedDependencies` and `workspaces` included, must stay as it is.
 */
export function checkPackageJsonChange(
  path: string,
  before: string | null,
  after: string | null,
): string[] {
  if (before === null) return [`${path} is a new package.json`];
  if (after === null) return [`${path} is deleted`];
  const old = parseJson(before);
  const next = parseJson(after);
  if (!isObject(old) || !isObject(next)) return [`${path} is not a JSON object`];
  const problems: string[] = [];
  for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (deepEqual(old[key], next[key])) continue;
    if (DEPENDENCY_FIELDS.has(key) || key === "engines") {
      problems.push(...checkSpecifiers(`${path}: ${key}`, old[key], next[key]));
    } else if (key === "packageManager") {
      const oldName = typeof old[key] === "string" ? PACKAGE_MANAGER.exec(old[key])?.[1] : null;
      const newName = typeof next[key] === "string" ? PACKAGE_MANAGER.exec(next[key])?.[1] : null;
      if (!newName || newName !== oldName) {
        problems.push(`${path}: packageManager is ${show(next[key])}, not a new version`);
      }
    } else if (key === "devEngines") {
      problems.push(...checkVersionsOnly(`${path}: devEngines`, old[key], next[key]));
    } else if (key === "pnpm" && isObject(old[key] ?? {}) && isObject(next[key] ?? {})) {
      const { overrides: oldOverrides, ...oldRest } = (old[key] ?? {}) as JsonObject;
      const { overrides: newOverrides, ...newRest } = (next[key] ?? {}) as JsonObject;
      problems.push(...checkSpecifiers(`${path}: pnpm.overrides`, oldOverrides, newOverrides));
      if (!deepEqual(oldRest, newRest)) {
        problems.push(`${path}: changes pnpm settings other than overrides`);
      }
    } else {
      problems.push(`${path}: changes \`${key}\``);
    }
  }
  return problems;
}

/**
 * Whether `after` differs from `before` only in `version` strings that are registry versions,
 * as in `devEngines: { packageManager: { name, version, onFail } }`.
 */
function checkVersionsOnly(where: string, before: Json | undefined, after: Json | undefined) {
  const problems: string[] = [];
  const walk = (at: string, a: Json | undefined, b: Json | undefined, key: string) => {
    if (deepEqual(a, b)) return;
    if (isObject(a) && isObject(b)) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
        walk(`${at}.${k}`, a[k], b[k], k);
    } else if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
      a.forEach((item, i) => walk(`${at}[${i}]`, item, b[i], key));
    } else if (
      key === "version" &&
      typeof a === "string" &&
      typeof b === "string" &&
      isRegistryChange(a, b) &&
      !b.startsWith("catalog:")
    ) {
      return;
    } else {
      problems.push(`${at} changes to ${show(b)}, where only a version may change`);
    }
  };
  walk(where, before, after, "");
  return problems;
}

/**
 * pnpm-workspace.yaml: only `catalog`, `catalogs` and `overrides` entries may change, each to a
 * registry version. `packages`, `patchedDependencies`, `allowBuilds` and every other setting must
 * stay as they are.
 */
export function checkWorkspaceChange(
  path: string,
  before: string | null,
  after: string | null,
): string[] {
  if (before === null) return [`${path} is a new pnpm-workspace.yaml`];
  if (after === null) return [`${path} is deleted`];
  const oldMap = parseWorkspace(before);
  const newMap = parseWorkspace(after);
  if (!isObject(oldMap) || !isObject(newMap)) return [`${path} is not a YAML mapping`];
  const problems: string[] = [];
  for (const key of new Set([...Object.keys(oldMap), ...Object.keys(newMap)])) {
    if (deepEqual(oldMap[key], newMap[key])) continue;
    if (WORKSPACE_SPECIFIER_FIELDS.has(key)) {
      problems.push(...checkSpecifiers(`${path}: ${key}`, oldMap[key], newMap[key]));
    } else if (key === "catalogs") {
      const oldCatalogs = isObject(oldMap[key]) ? oldMap[key] : {};
      const newCatalogs = newMap[key];
      if (newCatalogs === undefined) continue;
      if (!isObject(newCatalogs)) {
        problems.push(`${path}: catalogs is not a mapping`);
        continue;
      }
      for (const [name, catalog] of Object.entries(newCatalogs)) {
        problems.push(...checkSpecifiers(`${path}: catalogs.${name}`, oldCatalogs[name], catalog));
      }
    } else {
      problems.push(`${path}: changes \`${key}\``);
    }
  }
  return problems;
}

/**
 * A lockfile line that resolves a package outside the registry: a `link:`, `file:`,
 * `workspace:`, git or URL value or package key, or a tarball, directory or git resolution.
 */
const NON_REGISTRY_LOCK_LINE =
  /(?:^|[:@{]\s*)['"]?(?:link|file|portal|workspace|git|git\+[a-z]+|github|gitlab|bitbucket|https?):(?!\s|$)|[{,]\s*(?:tarball|directory|repo|commit):|\btype:\s*['"]?(?:git|directory)\b/i;

/**
 * A package's deprecation message, free text that may hold a URL, on one line or more: the lines
 * indented below the key belong to it.
 */
const DEPRECATED_KEY = /^(\s*)deprecated:/;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * pnpm-lock.yaml: no line the bump adds may resolve a package outside the registry. Lines that
 * were already there (an existing workspace link, say) stay allowed.
 */
export function checkLockfileChange(
  path: string,
  before: string | null,
  after: string | null,
): string[] {
  if (before === null) return [`${path} is a new lockfile`];
  if (after === null) return [`${path} is deleted`];
  const old = new Set(before.split("\n").map((line) => line.trim()));
  const problems: string[] = [];
  let freeTextIndent = -1;
  for (const line of after.split("\n")) {
    const trimmed = line.trim();
    if (freeTextIndent >= 0 && (trimmed === "" || indentOf(line) > freeTextIndent)) continue;
    freeTextIndent = -1;
    const freeText = DEPRECATED_KEY.exec(line);
    if (freeText) {
      freeTextIndent = freeText[1]!.length;
      continue;
    }
    if (old.has(trimmed)) continue;
    if (NON_REGISTRY_LOCK_LINE.test(trimmed)) {
      problems.push(`${path}: adds ${show(trimmed)}, which is not a registry version`);
    }
  }
  return problems;
}

/** Checks a change to a file `isManifestPath` accepts; see the checks above. */
export function checkManifestChange(
  path: string,
  before: string | null,
  after: string | null,
): string[] {
  switch (basename(path)) {
    case "package.json":
      return checkPackageJsonChange(path, before, after);
    case "pnpm-workspace.yaml":
      return checkWorkspaceChange(path, before, after);
    case "pnpm-lock.yaml":
      return checkLockfileChange(path, before, after);
    default:
      return [];
  }
}

/**
 * The patch files a manifest's `patchedDependencies` names (`pnpm.patchedDependencies` in a
 * package.json), relative to the repository root. pnpm applies them on install, so bump-deps may
 * not change them, whatever they are called. A file that does not parse names none.
 */
export function patchedDependencyPaths(path: string, content: string | null): string[] {
  if (content === null) return [];
  const name = basename(path);
  const parsed: unknown =
    name === "package.json"
      ? parseJson(content)
      : name === "pnpm-workspace.yaml"
        ? parseWorkspace(content)
        : undefined;
  if (!isObject(parsed)) return [];
  const patched =
    name === "package.json"
      ? isObject(parsed.pnpm)
        ? parsed.pnpm.patchedDependencies
        : undefined
      : parsed.patchedDependencies;
  if (!isObject(patched)) return [];
  const base = dirname(path);
  return Object.values(patched)
    .filter((file): file is string => typeof file === "string")
    .map((file) => `${base}${file.replace(/^(?:\.\/)+/, "")}`);
}
