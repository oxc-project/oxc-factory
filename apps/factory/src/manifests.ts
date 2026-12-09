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
import {
  isAlias,
  isNode,
  isPair,
  isScalar,
  parse as parseYaml,
  parseAllDocuments,
  visit,
} from "yaml";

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
 * The package a name → specifier entry is for: the name itself, or for an override selector
 * such as `foo@1>bar@^2`, its last package without the version range.
 */
function entryPackage(key: string): string {
  const last = key.slice(key.lastIndexOf(">") + 1);
  const at = last.indexOf("@", 1);
  return (at === -1 ? last : last.slice(0, at)).toLowerCase();
}

/**
 * The package a specifier installs under the entry `key`: an `npm:` alias's target, else the
 * entry's own package. `key` undefined (a bare `version` field) leaves non-aliases as null.
 */
function installedPackage(key: string | undefined, specifier: unknown): string | null {
  return aliasTarget(specifier) ?? (key === undefined ? null : entryPackage(key));
}

/**
 * Whether `after` is a registry version that installs the same package `before` did. An `npm:`
 * alias installs another package under the entry's name, so `"react": "npm:other@1"` would swap
 * every import of `react`, and dropping an alias swaps the package back to the entry's name. A
 * plain specifier installs the entry's own package, so `"zod": "npm:zod@4"` is the same package,
 * and a new entry may only install its own name.
 */
function isRegistryChange(key: string | undefined, before: unknown, after: unknown): boolean {
  if (typeof after !== "string" || !REGISTRY_SPECIFIER.test(after)) return false;
  return installedPackage(key, after) === installedPackage(key, before);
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
 * package it installed before, or of its own name if it is new (`isRegistryChange`). Removing
 * entries is allowed.
 */
function checkSpecifiers(where: string, before: unknown, after: unknown): string[] {
  if (after === undefined) return [];
  if (!isObject(after)) return [`${where} is not an object`];
  const old = isObject(before) ? before : {};
  const problems: string[] = [];
  for (const [name, specifier] of Object.entries(after)) {
    if (Object.hasOwn(old, name) && deepEqual(old[name], specifier)) continue;
    if (!isRegistryChange(name, old[name], specifier)) {
      problems.push(
        typeof specifier === "string" && REGISTRY_SPECIFIER.test(specifier)
          ? `${where}.${name} is ${show(specifier)}, which installs a different package than before`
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

/** The files held to the canonical form (`checkCanonicalForm`). */
const CANONICAL_FILES = new Set(["pnpm-workspace.yaml", "pnpm-lock.yaml"]);

/**
 * Decodes a manifest at `path` the agent wrote; bytes that are not UTF-8 become U+FFFD. For the
 * files held to the canonical form it keeps a byte order mark, unlike `decodeBase64Utf8`, so
 * `checkCanonicalForm` sees and refuses it. A package.json loses it, as the old content read
 * with `decodeBase64Utf8` does, since `JSON.parse` refuses one.
 */
export function decodeManifest(path: string, base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const ignoreBOM = CANONICAL_FILES.has(basename(path));
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM }).decode(bytes);
}

/**
 * What the canonical form of pnpm-lock.yaml and pnpm-workspace.yaml may not hold, and why. pnpm
 * 12 reads them with saphyr, a YAML 1.2 parser that differs from the `yaml` package here on line
 * breaks: saphyr ends a line at a lone `\r`, where `yaml` runs a `#` comment on to the next `\n`,
 * so a lone `\r` can hide a key from these checks that pnpm reads. pnpm writes UTF-8 with `\n`
 * line breaks, no BOM, no tabs or other control characters, and no directives.
 */
const NON_CANONICAL: [RegExp, string][] = [
  [/\r(?!\n)/, "a carriage return that does not end a line"],
  [/\uFEFF/, "a byte order mark"],
  [/\uFFFD|[\uD800-\uDFFF]/u, "bytes that are not UTF-8"],
  [/\t/, "a tab"],
  [/[\u0085\u2028\u2029]/, "a Unicode line or paragraph separator"],
  // oxlint-disable-next-line no-control-regex -- control characters are what it refuses.
  [/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u0084\u0086-\u009F]/, "a control character"],
  [/^%/m, "a YAML directive (%)"],
];

/**
 * pnpm-lock.yaml and pnpm-workspace.yaml: anything but the canonical form above is refused
 * before it is parsed, since pnpm and the checks here could read it differently.
 */
function checkCanonicalForm(path: string, text: string): string[] {
  const problems: string[] = [];
  for (const [pattern, what] of NON_CANONICAL) {
    const match = pattern.exec(text);
    if (match) {
      const line = text.slice(0, match.index).split("\n").length;
      problems.push(`${path}:${line}: has ${what}, which pnpm does not write`);
    }
  }
  return problems;
}

/** A `<<` key, plain or quoted, or the `Symbol(<<)` that YAML 1.1 resolves it to. */
function isMergeKey(value: unknown): boolean {
  return value === "<<" || (typeof value === "symbol" && value.description === "<<");
}

/**
 * Parses YAML that bump-deps changed, in its canonical form only: `checkCanonicalForm` first,
 * then the YAML syntax pnpm never writes and could read differently from the checks here. pnpm
 * applies merge keys (`<<:`), which the YAML 1.2 parse here keeps as a plain `<<` key, so a merge
 * could swap a dependency or hide a whole section from the checks. So no directive, merge key,
 * anchor, alias, tag or non-scalar key. Only then does it build the documents' values.
 */
function readYaml(path: string, text: string): { documents: unknown[] } | { problems: string[] } {
  const form = checkCanonicalForm(path, text);
  if (form.length > 0) return { problems: form };
  const documents = parseAllDocuments(text);
  if (!Array.isArray(documents) || documents.some((doc) => doc.errors.length > 0)) {
    return { problems: [`${path} does not parse as YAML`] };
  }
  const problems = new Set<string>();
  for (const document of documents) {
    const { yaml, tags } = document.directives ?? { yaml: { explicit: false, version: "1.2" } };
    if (
      yaml.explicit ||
      yaml.version !== "1.2" ||
      Object.keys(tags ?? {}).some((t) => t !== "!!")
    ) {
      problems.add(`${path}: has a YAML directive`);
    }
    visit(document, (_key, node) => {
      if (isAlias(node)) problems.add(`${path}: uses a YAML alias (*${node.source})`);
      else if (isPair(node)) {
        if (!isScalar(node.key)) problems.add(`${path}: has a mapping key that is not a scalar`);
        else if (isMergeKey(node.key.value)) problems.add(`${path}: uses a YAML merge key (<<)`);
      } else if (isNode(node) && node.anchor) {
        problems.add(`${path}: uses a YAML anchor (&${node.anchor})`);
      }
      if (isNode(node) && !isAlias(node) && node.tag) {
        problems.add(`${path}: uses a YAML tag (${node.tag})`);
      }
    });
  }
  if (problems.size > 0) return { problems: [...problems] };
  try {
    return { documents: documents.map((doc) => doc.toJS() as unknown) };
  } catch {
    return { problems: [`${path} does not parse as YAML`] };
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
      isRegistryChange(undefined, a, b) &&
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
 * stay as they are. The new file must be in the canonical form `readYaml` accepts.
 */
export function checkWorkspaceChange(
  path: string,
  before: string | null,
  after: string | null,
): string[] {
  return workspaceProblems(path, before, after, WORKSPACE_SPECIFIER_FIELDS);
}

/**
 * `checkWorkspaceChange()`, with `fields` as the maps whose entries may change, each to a
 * registry version; `catalogs` entries may always change the same way.
 */
function workspaceProblems(
  path: string,
  before: string | null,
  after: string | null,
  fields: ReadonlySet<string>,
): string[] {
  if (before === null) return [`${path} is a new pnpm-workspace.yaml`];
  if (after === null) return [`${path} is deleted`];
  const read = readYaml(path, after);
  if ("problems" in read) return read.problems;
  const oldMap = parseWorkspace(before);
  const newMap = read.documents.length === 0 ? {} : read.documents[0];
  if (read.documents.length > 1 || !isObject(oldMap) || !isObject(newMap)) {
    return [`${path} is not a YAML mapping`];
  }
  const problems: string[] = [];
  for (const key of new Set([...Object.keys(oldMap), ...Object.keys(newMap)])) {
    if (deepEqual(oldMap[key], newMap[key])) continue;
    if (fields.has(key)) {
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
 * pnpm-lock.yaml: the new lockfile must be in the canonical form `readYaml` accepts, with only the
 * top-level keys pnpm writes (`checkLockfileKeys`). No line the bump adds may resolve a package
 * outside the registry; lines that were already there (an existing workspace link, say) stay
 * allowed. Then the parsed lockfile is checked: `checkImporterSet`, `checkImporterPackages`,
 * `checkDependencyAliases` and `checkResolutions`.
 */
export function checkLockfileChange(
  path: string,
  before: string | null,
  after: string | null,
): string[] {
  if (before === null) return [`${path} is a new lockfile`];
  if (after === null) return [`${path} is deleted`];
  const read = readYaml(path, after);
  if ("problems" in read) return read.problems;
  if (!read.documents.every(isObject)) return [`${path} does not parse as YAML`];
  const newDocs = read.documents;
  const oldDocs = parseLockfile(before);
  const keys = checkLockfileKeys(path, oldDocs, newDocs);
  if (keys.length > 0) return keys;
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
  problems.push(...checkImporterSet(path, oldDocs, newDocs));
  problems.push(...checkImporterPackages(path, oldDocs, newDocs));
  problems.push(...checkDependencyAliases(path, oldDocs, newDocs));
  problems.push(...checkResolutions(path, oldDocs, newDocs));
  return problems;
}

/**
 * Every YAML document in the old lockfile (pnpm 12 writes two), or none if one does not parse.
 * It comes from the commit the pull request is built on, so it is not held to `readYaml`.
 */
function parseLockfile(text: string): JsonObject[] {
  try {
    const documents = parseAllDocuments(text);
    if (!Array.isArray(documents) || documents.some((doc) => doc.errors.length > 0)) return [];
    const parsed = documents.map((doc) => doc.toJS() as unknown);
    return parsed.every(isObject) ? parsed : [];
  } catch {
    return [];
  }
}

/** The top-level keys of a pnpm 9.0 lockfile document. */
const LOCKFILE_KEYS = new Set([
  "lockfileVersion",
  "settings",
  "catalogs",
  "overrides",
  "packageExtensionsChecksum",
  "ignoredOptionalDependencies",
  "pnpmfileChecksum",
  "patchedDependencies",
  "importers",
  "packages",
  "snapshots",
  "time",
]);

/**
 * pnpm-lock.yaml: no top-level key pnpm does not write, unless a document of the old lockfile
 * already had it (pnpm 10 writes one document, pnpm 12 two, so documents are not matched up).
 */
function checkLockfileKeys(path: string, oldDocs: JsonObject[], newDocs: JsonObject[]): string[] {
  const oldKeys = new Set(oldDocs.flatMap((doc) => Object.keys(doc)));
  const problems = new Set<string>();
  for (const doc of newDocs) {
    for (const key of Object.keys(doc)) {
      if (LOCKFILE_KEYS.has(key) || oldKeys.has(key)) continue;
      problems.add(`${path}: has the top-level key ${show(key)}, which pnpm does not write`);
    }
  }
  return [...problems];
}

/**
 * The package a lockfile dependency `version` resolves for the dependency `name`: `name` itself
 * for a plain version (`1.2.3(...)`), or the package an alias names (`other@1.2.3(...)`, with a
 * leading `/` in older lockfiles). Null for anything else, such as `link:`.
 */
function resolvedPackage(name: string, version: Json | undefined): string | null {
  if (typeof version !== "string") return null;
  if (/^\d/.test(version)) return name.toLowerCase();
  const match = /^\/?(@[^@/()]+\/[^@/()]+|[^@/()]+)@\d/.exec(version);
  return match ? match[1]!.toLowerCase() : null;
}

/**
 * The package a lockfile importer entry is meant to install, from its `specifier`: an `npm:`
 * alias's target, a catalog entry's alias target, an override that aliases the name, or the
 * name itself. Null if a catalog it names is missing.
 */
function expectedPackage(doc: JsonObject, key: string, specifier: Json | undefined): string | null {
  const name = key.toLowerCase();
  if (typeof specifier !== "string") return null;
  let target = aliasTarget(specifier);
  if (target === null && specifier.startsWith("catalog:")) {
    const catalogs = isObject(doc.catalogs) ? doc.catalogs : {};
    const catalog = catalogs[specifier.slice("catalog:".length) || "default"];
    const entry = isObject(catalog) ? catalog[key] : undefined;
    if (!isObject(entry)) return null;
    target = aliasTarget(entry.specifier);
  }
  if (target === null && isObject(doc.overrides)) {
    for (const [selector, value] of Object.entries(doc.overrides)) {
      if (!selector.includes(">") && entryPackage(selector) === name) {
        target = aliasTarget(value) ?? target;
      }
    }
  }
  return target ?? name;
}

/** Each importer's dependency entries in a lockfile: `[id, key, entry]`. */
function* importerEntries(docs: JsonObject[]): Generator<[string, string, Json, JsonObject]> {
  for (const [index, doc] of docs.entries()) {
    if (!isObject(doc.importers)) continue;
    for (const [importer, fields] of Object.entries(doc.importers)) {
      if (!isObject(fields)) continue;
      for (const [field, deps] of Object.entries(fields)) {
        if (!isObject(deps)) continue;
        for (const [key, entry] of Object.entries(deps)) {
          yield [JSON.stringify([index, importer, field, key]), key, entry, doc];
        }
      }
    }
  }
}

/**
 * pnpm-lock.yaml: each document lists the same importers (workspace projects) as the old one at
 * its index. A new importer is a new workspace project, whose own lifecycle scripts a frozen
 * install runs, and an importer needs no entries, so `checkImporterPackages` alone would not see
 * one (`apps/evil: {}`). A gone one is a project the bump dropped.
 */
function checkImporterSet(path: string, oldDocs: JsonObject[], newDocs: JsonObject[]): string[] {
  const importers = (doc: JsonObject | undefined) =>
    doc && isObject(doc.importers) ? Object.keys(doc.importers) : [];
  const problems: string[] = [];
  for (let index = 0; index < Math.max(oldDocs.length, newDocs.length); index++) {
    const before = new Set(importers(oldDocs[index]));
    const after = new Set(importers(newDocs[index]));
    for (const importer of after) {
      if (!before.has(importer)) problems.push(`${path}: adds the importer ${show(importer)}`);
    }
    for (const importer of before) {
      if (!after.has(importer)) problems.push(`${path}: removes the importer ${show(importer)}`);
    }
  }
  return problems;
}

/**
 * pnpm-lock.yaml: every importer entry the bump adds or changes must resolve the package its
 * specifier names (`expectedPackage`), and that package must be the one the entry installed
 * before, or its own name if it is new. Otherwise a lockfile-only edit could resolve an importer
 * to another package (`version: evil@1.0.0`) under a name the manifest still lists. A lockfile or
 * entry the check cannot read is refused.
 */
function checkImporterPackages(path: string, oldDocs: JsonObject[], newDocs: JsonObject[]) {
  const oldEntries = new Map<string, [string | null, Json]>();
  for (const [id, key, entry, doc] of importerEntries(oldDocs)) {
    const specifier = isObject(entry) ? entry.specifier : undefined;
    oldEntries.set(id, [expectedPackage(doc, key, specifier), entry]);
  }
  const problems: string[] = [];
  for (const [id, key, entry, doc] of importerEntries(newDocs)) {
    const old = oldEntries.get(id);
    if (old && deepEqual(old[1], entry)) continue;
    const [, importer, field] = JSON.parse(id) as [number, string, string];
    const where = `${path}: ${importer} ${field}.${key}`;
    if (!isObject(entry)) {
      problems.push(`${where} is not an entry with a specifier and a version`);
      continue;
    }
    const expected = expectedPackage(doc, key, entry.specifier);
    const resolved = resolvedPackage(key, entry.version);
    if (expected === null || resolved === null) {
      problems.push(`${where} resolves ${show(entry.version)}, and which package is unclear`);
    } else if (resolved !== expected || expected !== (old ? old[0] : key.toLowerCase())) {
      problems.push(`${where} resolves ${show(entry.version)}, a different package than before`);
    }
  }
  return problems;
}

/** The fields of a lockfile package or snapshot entry that name the packages it depends on. */
const PACKAGE_DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies"];

/**
 * The dependencies of every `snapshots:` entry (and of every `packages:` entry, where older
 * lockfiles keep them): `[where, name, version]`, or `[where, null, value]` for a section, entry
 * or field that is not a mapping.
 */
function* packageDependencies(docs: JsonObject[]): Generator<[string, string | null, Json]> {
  for (const doc of docs) {
    for (const section of ["packages", "snapshots"]) {
      const entries = doc[section];
      if (entries === undefined || entries === null) continue;
      if (!isObject(entries)) {
        yield [section, null, entries];
        continue;
      }
      for (const [key, entry] of Object.entries(entries)) {
        // `{}` and an empty entry are both written for a package with no dependencies.
        if (entry === null) continue;
        if (!isObject(entry)) {
          yield [`${section}.${key}`, null, entry];
          continue;
        }
        for (const field of PACKAGE_DEPENDENCY_FIELDS) {
          const deps = entry[field];
          if (deps === undefined) continue;
          if (!isObject(deps)) {
            yield [`${section}.${key}.${field}`, null, deps];
            continue;
          }
          for (const [name, version] of Object.entries(deps)) {
            yield [`${section}.${key}.${field}.${name}`, name, version];
          }
        }
      }
    }
  }
}

/**
 * pnpm-lock.yaml: a dependency of an installed package resolves to the package it names, unless
 * the lockfile aliased that name to that package before (`string-width-cjs: string-width@4.2.3`,
 * say). Otherwise a lockfile-only edit could swap a transitive dependency (`is-number:
 * is-even@1.0.0`) where no manifest shows it, directly or through a changed peer suffix that picks
 * another snapshot. An entry the check cannot read is refused unless it was already there.
 */
function checkDependencyAliases(path: string, oldDocs: JsonObject[], newDocs: JsonObject[]) {
  const oldValues = new Set<string>();
  for (const [, name, version] of packageDependencies(oldDocs)) {
    if (name === null) continue;
    oldValues.add(JSON.stringify([name, version]));
    const target = resolvedPackage(name, version);
    if (target !== null) oldValues.add(JSON.stringify([name, target]));
  }
  const problems: string[] = [];
  for (const [where, name, version] of packageDependencies(newDocs)) {
    if (name === null) {
      problems.push(`${path}: ${where} is not a mapping`);
      continue;
    }
    if (oldValues.has(JSON.stringify([name, version]))) continue;
    const target = resolvedPackage(name, version);
    if (target === null) {
      problems.push(`${path}: ${where} resolves ${show(version)}, and which package is unclear`);
    } else if (target !== name.toLowerCase() && !oldValues.has(JSON.stringify([name, target]))) {
      problems.push(
        `${path}: ${where} resolves ${show(version)}, a different package than ${name}`,
      );
    }
  }
  return problems;
}

/**
 * pnpm-lock.yaml: every package entry the bump adds, or whose resolution it changes, resolves
 * from the registry by its integrity alone, with no tarball, git or directory. This does not rely
 * on pnpm refusing a tarball URL that does not match the registry's.
 */
function checkResolutions(path: string, oldDocs: JsonObject[], newDocs: JsonObject[]) {
  const problems: string[] = [];
  for (const [index, doc] of newDocs.entries()) {
    const entries = doc.packages;
    if (entries === undefined || entries === null) continue;
    if (!isObject(entries)) {
      problems.push(`${path}: packages is not a mapping`);
      continue;
    }
    const oldDoc = oldDocs[index];
    const oldEntries = oldDoc && isObject(oldDoc.packages) ? oldDoc.packages : {};
    for (const [key, entry] of Object.entries(entries)) {
      const resolution = isObject(entry) ? entry.resolution : entry;
      const oldEntry = oldEntries[key];
      if (isObject(oldEntry) && deepEqual(oldEntry.resolution, resolution)) continue;
      const keys = isObject(resolution) ? Object.keys(resolution) : [];
      if (
        !isObject(resolution) ||
        keys.length !== 1 ||
        keys[0] !== "integrity" ||
        typeof resolution.integrity !== "string"
      ) {
        problems.push(
          `${path}: packages.${key} resolves ${show(JSON.stringify(resolution ?? null))}, which is not a registry integrity`,
        );
      }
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

/**
 * package.json keys that configure the package manager rather than list a package's
 * dependencies: pnpm's settings (`pnpm`: overrides, patchedDependencies, onlyBuiltDependencies…),
 * which package manager runs and how (`packageManager`, `devEngines`), npm's and Yarn's overrides
 * (`overrides`, `resolutions`, which pnpm also reads), how pnpm links or builds a dependency
 * (`dependenciesMeta`) and the workspace's packages (`workspaces`).
 */
const PACKAGE_MANAGER_KEYS = [
  "pnpm",
  "packageManager",
  "devEngines",
  "overrides",
  "resolutions",
  "dependenciesMeta",
  "workspaces",
];

/** pnpm-workspace.yaml maps a planned build may change: the catalogs' entries. */
const BUILD_WORKSPACE_FIELDS = new Set(["catalog"]);

/** Whether `checkBuildManifestChange` has rules for `path`. Case-insensitive, to be safe. */
export function isBuildManifestPath(path: string): boolean {
  return ["package.json", "pnpm-workspace.yaml"].includes(basename(path));
}

/**
 * A planned task's build: whatever it does to the dependencies, it never changes how the package
 * manager installs them. In pnpm-workspace.yaml only `catalog` and `catalogs` entries may
 * change, each to a registry version, in the canonical form (`checkWorkspaceChange()` without
 * `overrides`): `minimumReleaseAge*`, `allowBuilds`, `onlyBuiltDependencies`, `overrides`,
 * `patchedDependencies`, `packages` and every other setting stay as they are, and the file is
 * neither added nor deleted. In a package.json, at any depth, none of `PACKAGE_MANAGER_KEYS`
 * changes; scripts and the dependency maps are the task's like any other code. A new or deleted
 * package.json counts as `{}` on its missing side, so it may hold none of them.
 */
export function checkBuildManifestChange(
  path: string,
  before: string | null,
  after: string | null,
): string[] {
  const name = basename(path);
  if (name === "pnpm-workspace.yaml") {
    return workspaceProblems(path, before, after, BUILD_WORKSPACE_FIELDS);
  }
  if (name !== "package.json") return [];
  const old = before === null ? {} : parseJson(before);
  const next = after === null ? {} : parseJson(after);
  if (!isObject(old) || !isObject(next)) return [`${path} is not a JSON object`];
  return PACKAGE_MANAGER_KEYS.filter((key) => !deepEqual(old[key], next[key])).map(
    (key) => `${path}: changes \`${key}\``,
  );
}
