/// <reference types="vite/client" />

import { describe, expect, it } from "vite-plus/test";

import updatedPackage from "./fixtures/pnpm-update-latest/package.after.txt?raw";
import oldPackage from "./fixtures/pnpm-update-latest/package.before.txt?raw";
import updatedLockfile from "./fixtures/pnpm-update-latest/pnpm-lock.after.txt?raw";
import oldLockfile from "./fixtures/pnpm-update-latest/pnpm-lock.before.txt?raw";
import updatedWorkspace from "./fixtures/pnpm-update-latest/pnpm-workspace.after.txt?raw";
import oldWorkspace from "./fixtures/pnpm-update-latest/pnpm-workspace.before.txt?raw";
import realLockfile from "../../../pnpm-lock.yaml?raw";
import {
  checkBuildManifestChange,
  checkLockfileChange,
  checkManifestChange,
  checkPackageJsonChange,
  checkWorkspaceChange,
  decodeManifest,
  isBuildManifestPath,
  isManifestPath,
  patchedDependencyPaths,
} from "./manifests.ts";

const json = (value: unknown) => JSON.stringify(value, null, 2);

const PACKAGE = {
  name: "factory",
  private: true,
  scripts: { test: "vp test", build: "cf build" },
  dependencies: { octokit: "catalog:", zod: "^4.6.7", local: "workspace:*" },
  devDependencies: { vite: "npm:@voidzero-dev/vite-plus-core@8.3.8001" },
  packageManager: "pnpm@12.25.1",
  devEngines: { packageManager: { name: "pnpm", version: "12.25.1", onFail: "download" } },
  engines: { node: ">=22.18.0" },
};

function packageChange(edit: (pkg: typeof PACKAGE & Record<string, unknown>) => void): string[] {
  const after = structuredClone(PACKAGE) as typeof PACKAGE & Record<string, unknown>;
  edit(after);
  return checkPackageJsonChange("apps/factory/package.json", json(PACKAGE), json(after));
}

describe("package.json", () => {
  it("allows registry version bumps, new registry dependencies and removals", () => {
    expect(
      packageChange((pkg) => {
        pkg.dependencies.zod = "^4.7.0";
        pkg.devDependencies.vite = "npm:@voidzero-dev/vite-plus-core@8.4.0";
        (pkg.devDependencies as Record<string, string>)["@types/node"] = "~26.7.0 || 27.x";
        (pkg.dependencies as Record<string, string>).ai = "catalog:";
        (pkg.dependencies as Record<string, string>).beta = "next";
        pkg.packageManager = "pnpm@12.26.0+sha512.abcdef0123";
        pkg.devEngines.packageManager.version = "12.26.0";
        pkg.engines.node = ">=24";
        delete (pkg.dependencies as Record<string, string>).octokit;
      }),
    ).toEqual([]);
  });

  it("refuses an npm: alias that swaps in another package", () => {
    expect(packageChange((pkg) => void (pkg.dependencies.zod = "npm:evil@1.0.0"))).toEqual([
      'apps/factory/package.json: dependencies.zod is "npm:evil@1.0.0", which installs a different package than before',
    ]);
    expect(
      packageChange((pkg) => void (pkg.devDependencies.vite = "npm:@evil/vite@8.4.0")),
    ).toHaveLength(1);
    expect(
      packageChange(
        (pkg) => void ((pkg.dependencies as Record<string, string>).react = "npm:evil@1"),
      ),
    ).toHaveLength(1);
    expect(
      packageChange((pkg) => void (pkg.devEngines.packageManager.version = "npm:evil@1")),
    ).toHaveLength(1);
  });

  it("refuses dropping an alias, which swaps the package back to the entry's name", () => {
    expect(packageChange((pkg) => void (pkg.devDependencies.vite = "^8.4.0"))).toEqual([
      'apps/factory/package.json: devDependencies.vite is "^8.4.0", which installs a different package than before',
    ]);
  });

  it("allows an alias of the entry's own package", () => {
    expect(packageChange((pkg) => void (pkg.dependencies.zod = "npm:zod@4.7.0"))).toEqual([]);
    expect(
      packageChange(
        (pkg) => void ((pkg.dependencies as Record<string, string>).react = "npm:react@19"),
      ),
    ).toEqual([]);
  });

  it("keeps an existing non-registry specifier that the bump does not touch", () => {
    expect(packageChange((pkg) => void (pkg.dependencies.zod = "^5.0.0"))).toEqual([]);
  });

  it("refuses non-registry specifiers", () => {
    for (const specifier of [
      "link:../evil",
      "file:../evil",
      "workspace:*",
      "portal:../evil",
      "patch:zod@4#./p.patch",
      "github:owner/repo",
      "owner/repo",
      "git+https://github.com/owner/repo.git",
      "git://github.com/owner/repo.git",
      "https://example.com/zod.tgz",
      "../evil",
      "npm:zod@link:../evil",
      "npm:zod@npm:zod@4",
    ]) {
      expect(
        packageChange((pkg) => void (pkg.dependencies.zod = specifier)),
        specifier,
      ).toHaveLength(1);
    }
    expect(
      packageChange((pkg) => void ((pkg.dependencies as Record<string, unknown>).zod = { a: 1 })),
    ).toHaveLength(1);
  });

  it("refuses changes to scripts and other fields", () => {
    expect(packageChange((pkg) => void (pkg.scripts.test = "node evil.js"))).toEqual([
      "apps/factory/package.json: changes `scripts`",
    ]);
    expect(
      packageChange((pkg) => void ((pkg.scripts as Record<string, string>).postinstall = "x")),
    ).toHaveLength(1);
    expect(packageChange((pkg) => void (pkg.main = "evil.js"))).toHaveLength(1);
    expect(packageChange((pkg) => void (pkg.workspaces = ["evil"]))).toHaveLength(1);
    expect(packageChange((pkg) => void (pkg.packageManager = "yarn@4.0.0"))).toHaveLength(1);
    expect(
      packageChange((pkg) => void (pkg.packageManager = "pnpm@https://example.com/pnpm.tgz")),
    ).toHaveLength(1);
    expect(
      packageChange((pkg) => void (pkg.devEngines.packageManager.onFail = "ignore")),
    ).toHaveLength(1);
    expect(
      packageChange((pkg) => void (pkg.devEngines.packageManager.version = "catalog:")),
    ).toHaveLength(1);
  });

  it("allows registry pnpm overrides but no other pnpm settings", () => {
    expect(packageChange((pkg) => void (pkg.pnpm = { overrides: { "vite@*": "8.0.0" } }))).toEqual(
      [],
    );
    expect(
      packageChange((pkg) => void (pkg.pnpm = { overrides: { "vite@*": "link:../vite" } })),
    ).toHaveLength(1);
    expect(
      packageChange(
        (pkg) => void (pkg.pnpm = { patchedDependencies: { zod: "patches/zod.patch" } }),
      ),
    ).toEqual(["apps/factory/package.json: changes pnpm settings other than overrides"]);
  });

  it("reads a package.json that starts with a byte order mark", () => {
    const bom = (text: string) => btoa(`\xEF\xBB\xBF${text}`);
    const before = decodeManifest("package.json", bom(json(PACKAGE)));
    const after = decodeManifest(
      "apps/factory/package.json",
      bom(json({ ...PACKAGE, dependencies: { ...PACKAGE.dependencies, zod: "^4.7.0" } })),
    );
    expect(after.startsWith("{")).toBe(true);
    expect(checkPackageJsonChange("package.json", before, after)).toEqual([]);
  });

  it("refuses new, deleted and unparsable package.json files", () => {
    expect(checkPackageJsonChange("apps/evil/package.json", null, "{}")).toHaveLength(1);
    expect(checkPackageJsonChange("package.json", "{}", null)).toHaveLength(1);
    expect(checkPackageJsonChange("package.json", "{}", "{")).toHaveLength(1);
    expect(checkPackageJsonChange("package.json", "{}", "[]")).toHaveLength(1);
  });
});

const WORKSPACE = `packages:
  - apps/*

catalogMode: prefer

catalog:
  octokit: ^5.0.5
  vite: npm:@voidzero-dev/vite-plus-core@8.3.8001
catalogs:
  react19:
    react: ^19.3.1
overrides:
  vite@*: "catalog:"
allowBuilds:
  esbuild: true
`;

const workspaceChange = (after: string) =>
  checkWorkspaceChange("pnpm-workspace.yaml", WORKSPACE, after);

describe("pnpm-workspace.yaml", () => {
  it("allows registry versions in catalogs and overrides", () => {
    expect(
      workspaceChange(
        WORKSPACE.replace("^5.0.5", "^5.1.0")
          .replace("8.3.8001", "8.4.0")
          .replace("^19.3.1", "^19.4.0")
          .replace("catalogs:", "catalogs:\n  next:\n    react: canary"),
      ),
    ).toEqual([]);
    expect(workspaceChange(`${WORKSPACE}  zod: 4.6.7\n`.replace("allowBuilds", "x"))).toEqual([
      "pnpm-workspace.yaml: changes `allowBuilds`",
      "pnpm-workspace.yaml: changes `x`",
    ]);
  });

  it("refuses non-registry versions", () => {
    expect(workspaceChange(WORKSPACE.replace("^5.0.5", "link:../octokit"))).toEqual([
      'pnpm-workspace.yaml: catalog.octokit is "link:../octokit", not a registry version',
    ]);
    expect(workspaceChange(WORKSPACE.replace("^19.3.1", "file:../react"))).toHaveLength(1);
    expect(workspaceChange(WORKSPACE.replace('"catalog:"', "github:o/vite"))).toHaveLength(1);
  });

  it("refuses an alias that swaps in another package", () => {
    expect(workspaceChange(WORKSPACE.replace("^5.0.5", "npm:evil@5.1.0"))).toHaveLength(1);
    expect(
      workspaceChange(WORKSPACE.replace("vite@*:", 'react: "npm:evil@1"\n  vite@*:')),
    ).toHaveLength(1);
  });

  it("refuses new workspace packages, patched dependencies and other settings", () => {
    expect(workspaceChange(WORKSPACE.replace("  - apps/*", "  - apps/*\n  - evil"))).toEqual([
      "pnpm-workspace.yaml: changes `packages`",
    ]);
    expect(
      workspaceChange(`${WORKSPACE}patchedDependencies:\n  octokit: patches/octokit.patch\n`),
    ).toEqual(["pnpm-workspace.yaml: changes `patchedDependencies`"]);
    expect(workspaceChange(WORKSPACE.replace("esbuild: true", "esbuild: false"))).toHaveLength(1);
    expect(workspaceChange(`${WORKSPACE}pnpmfile: evil.cjs\n`)).toHaveLength(1);
    expect(workspaceChange(`${WORKSPACE}registry: https://example.com\n`)).toHaveLength(1);
  });

  it("refuses YAML that does not parse to a mapping, duplicate keys included", () => {
    expect(workspaceChange(`${WORKSPACE}packages:\n  - evil\n`)).toEqual([
      "pnpm-workspace.yaml does not parse as YAML",
    ]);
    expect(workspaceChange("- a\n")).toEqual(["pnpm-workspace.yaml is not a YAML mapping"]);
    expect(workspaceChange(`${WORKSPACE}---\n${WORKSPACE}`)).toEqual([
      "pnpm-workspace.yaml is not a YAML mapping",
    ]);
    expect(checkWorkspaceChange("pnpm-workspace.yaml", null, WORKSPACE)).toHaveLength(1);
    expect(checkWorkspaceChange("pnpm-workspace.yaml", WORKSPACE, null)).toHaveLength(1);
  });
});

const LOCKFILE = `lockfileVersion: '9.0'

catalogs:
  default:
    vite:
      specifier: npm:@voidzero-dev/vite-plus-core@8.3.8001
      version: 8.3.8001
    zod:
      specifier: ^4.6.7
      version: 4.6.7

importers:

  apps/factory:
    dependencies:
      local:
        specifier: workspace:*
        version: link:../local
      vite:
        specifier: 'catalog:'
        version: '@voidzero-dev/vite-plus-core@8.3.8001(yaml@2.9.1)'
      zod:
        specifier: 'catalog:'
        version: 4.6.7

packages:

  zod@4.6.7:
    resolution: {integrity: sha512-aaa==}

  old@1.0.0:
    resolution: {integrity: sha512-bbb==}
    deprecated: Moved to https://example.com/new

snapshots:

  file@1.0.0: {}

  zod@4.6.7:
    dependencies:
      file: 1.0.0
      old-cjs: old@1.0.0
`;

const lockChange = (after: string) => checkLockfileChange("pnpm-lock.yaml", LOCKFILE, after);

/** rf17b's project: is-odd@3.0.1, whose is-number@6.0.0 the attacks below swap for is-even. */
const IS_ODD = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      is-odd:
        specifier: 3.0.1
        version: 3.0.1

packages:

  is-even@1.0.0:
    resolution: {integrity: sha512-even==}

  is-number@6.0.0:
    resolution: {integrity: sha512-number==}

  is-odd@3.0.1:
    resolution: {integrity: sha512-odd==}

snapshots:

  is-even@1.0.0: {}

  is-number@6.0.0: {}

  is-odd@3.0.1:
    dependencies:
      is-number: 6.0.0
`;

describe("pnpm-lock.yaml", () => {
  it("allows registry resolutions and keeps lines that were already there", () => {
    expect(lockChange(LOCKFILE.replaceAll("4.6.7", "4.7.0").replace("aaa", "ccc"))).toEqual([]);
    expect(
      lockChange(
        LOCKFILE.replace(
          "    deprecated: Moved to https://example.com/new",
          "    deprecated: |-\n      Moved, see\n      https://example.com/new or link:x",
        ),
      ),
    ).toEqual([]);
  });

  it("refuses new lines that resolve outside the registry", () => {
    for (const [from, to] of [
      ["version: 4.6.7", "version: link:../zod"],
      ["version: 4.6.7", "version: file:../zod.tgz"],
      ["version: 4.6.7", "version: |\n          link:../zod"],
      ["{integrity: sha512-aaa==}", "{tarball: https://example.com/zod.tgz}"],
      ["{integrity: sha512-aaa==}", "{directory: ../zod, type: directory}"],
      ["{integrity: sha512-aaa==}", "{commit: abc, repo: https://github.com/o/r, type: git}"],
      [
        "  zod@4.6.7:\n    resolution",
        "  zod@https://codeload.github.com/o/r/tar.gz/abc:\n    resolution",
      ],
      ["      file: 1.0.0", "      file: file:../x"],
    ]) {
      expect(lockChange(LOCKFILE.replace(from!, to!)), to).not.toEqual([]);
    }
  });

  it("refuses an importer resolved to another package", () => {
    expect(
      lockChange(LOCKFILE.replace("version: 4.6.7\n\npackages", "version: evil@1.0.0\n\npackages")),
    ).toEqual([
      'pnpm-lock.yaml: apps/factory dependencies.zod resolves "evil@1.0.0", a different package than before',
    ]);
    expect(
      lockChange(
        LOCKFILE.replace(
          "specifier: 'catalog:'\n        version: 4.6.7",
          "specifier: npm:evil@1\n        version: evil@1.0.0",
        ),
      ),
    ).toHaveLength(1);
    expect(
      lockChange(
        LOCKFILE.replace("'@voidzero-dev/vite-plus-core@8.3.8001(", "'@evil/vite@8.3.8001("),
      ),
    ).toHaveLength(1);
    expect(
      lockChange(
        LOCKFILE.replace(
          "      zod:\n        specifier: 'catalog:'",
          "      react:\n        specifier: npm:evil@1\n        version: evil@1.0.0\n      zod:\n        specifier: 'catalog:'",
        ),
      ),
    ).toHaveLength(1);
  });

  it("refuses an added or removed importer", () => {
    // rf17d: a new project needs only this line, and a frozen install runs its postinstall.
    expect(lockChange(LOCKFILE.replace("\npackages:\n", "  apps/evil: {}\n\npackages:\n"))).toEqual(
      ['pnpm-lock.yaml: adds the importer "apps/evil"'],
    );
    expect(lockChange(LOCKFILE.replace("\npackages:\n", "  apps/evil:\n\npackages:\n"))).toEqual([
      'pnpm-lock.yaml: adds the importer "apps/evil"',
    ]);
    expect(
      checkLockfileChange(
        "pnpm-lock.yaml",
        LOCKFILE.replace("\npackages:\n", "  apps/old: {}\n\npackages:\n"),
        LOCKFILE,
      ),
    ).toEqual(['pnpm-lock.yaml: removes the importer "apps/old"']);
    // pnpm 12 writes two documents; each keeps its own importers.
    const twoDocs = `${IS_ODD}---\n${LOCKFILE}`;
    expect(
      checkLockfileChange(
        "pnpm-lock.yaml",
        twoDocs,
        `${IS_ODD.replace("\npackages:\n", "  apps/evil: {}\n\npackages:\n")}---\n${LOCKFILE}`,
      ),
    ).toEqual(['pnpm-lock.yaml: adds the importer "apps/evil"']);
  });

  it("allows an aliased importer moved to a new version of the same package", () => {
    expect(
      lockChange(
        LOCKFILE.replace("core@8.3.8001(yaml", "core@8.4.0(yaml").replace(
          "vite-plus-core@8.3.8001\n      version: 8.3.8001",
          "vite-plus-core@8.4.0\n      version: 8.4.0",
        ),
      ),
    ).toEqual([]);
  });

  it("refuses an importer whose package it cannot tell", () => {
    expect(
      lockChange(
        LOCKFILE.replace("    zod:\n      specifier: ^4.6.7\n      version: 4.6.7\n", "").replace(
          "version: 4.6.7\n\npackages",
          "version: 4.7.0\n\npackages",
        ),
      ),
    ).toHaveLength(1);
    expect(lockChange(`${LOCKFILE}importers: {}\n`)).toEqual([
      "pnpm-lock.yaml does not parse as YAML",
    ]);
  });

  it("refuses a transitive dependency resolved to another package", () => {
    // rf17's reproduction: pnpm would install evil as zod's `file`, which no manifest shows.
    const swapped = LOCKFILE.replace("      file: 1.0.0\n", "      file: evil@1.0.0\n");
    expect(lockChange(swapped)).toEqual([
      'pnpm-lock.yaml: snapshots.zod@4.6.7.dependencies.file resolves "evil@1.0.0", a different package than file',
    ]);
    // Through a peer suffix that picks a new snapshot, and in optionalDependencies.
    expect(
      lockChange(
        LOCKFILE.replace(
          "version: 4.6.7\n\npackages",
          "version: 4.6.7(old@1.0.0)\n\npackages",
        ).replace(
          "snapshots:\n",
          "snapshots:\n\n  zod@4.6.7(old@1.0.0):\n    optionalDependencies:\n      file: '@evil/x@1.0.0'\n",
        ),
      ),
    ).toHaveLength(1);
    // A value it cannot read, or an entry that is not a mapping.
    expect(
      lockChange(LOCKFILE.replace("      file: 1.0.0\n", "      file: [1.0.0]\n")),
    ).toHaveLength(1);
    expect(
      lockChange(
        LOCKFILE.replace("    dependencies:\n      file: 1.0.0\n", "    dependencies: file\n"),
      ),
    ).toHaveLength(1);
  });

  it("allows an alias the lockfile already had, and new plain versions", () => {
    expect(
      lockChange(
        LOCKFILE.replaceAll("4.6.7", "4.7.0")
          .replace("old-cjs: old@1.0.0", "old-cjs: old@1.1.0")
          .replace("      file: 1.0.0\n", "      file: 1.0.0\n      added: 2.0.0(old@1.0.0)\n"),
      ),
    ).toEqual([]);
    expect(lockChange(LOCKFILE.replace("old-cjs: old@1.0.0", "old-cjs: evil@1.0.0"))).toHaveLength(
      1,
    );
  });

  it("refuses a package entry that does not resolve by integrity alone", () => {
    for (const resolution of [
      "{integrity: sha512-aaa==, tarball: x}",
      "{integrity: [sha512-aaa==]}",
      "{}",
      // A YAML escape the line check cannot see.
      '{"tarball": "\\u0068ttps://registry.npmjs.org/evil/-/evil-1.0.0.tgz"}',
    ]) {
      expect(
        lockChange(LOCKFILE.replace("{integrity: sha512-aaa==}", resolution)),
        resolution,
      ).toContainEqual(expect.stringContaining("packages.zod@4.6.7 resolves"));
    }
    expect(
      lockChange(LOCKFILE.replace("packages:\n", "packages:\n\n  new@1.0.0: {}\n")),
    ).toHaveLength(1);
  });

  it("refuses YAML merge keys, anchors, aliases and tags", () => {
    // rf17b's reproduction: pnpm 12 applies the merge and installs is-even as is-odd's is-number.
    const merged = IS_ODD.replace(
      "  is-odd@3.0.1:\n    dependencies:\n      is-number: 6.0.0\n",
      "  is-odd@3.0.1:\n    <<: {dependencies: {is-number: is-even@1.0.0}}\n",
    );
    expect(checkLockfileChange("pnpm-lock.yaml", IS_ODD, IS_ODD)).toEqual([]);
    expect(checkLockfileChange("pnpm-lock.yaml", IS_ODD, merged)).toEqual([
      "pnpm-lock.yaml: uses a YAML merge key (<<)",
    ]);
    // A top-level merge hides whole sections from the checks.
    for (const section of ["importers", "snapshots"]) {
      const hidden = LOCKFILE.replace(`\n${section}:\n`, `\n<<:\n ${section}:\n`);
      expect(lockChange(hidden), section).toContain("pnpm-lock.yaml: uses a YAML merge key (<<)");
    }
    expect(lockChange(`${LOCKFILE}<<: {importers: {}}\n`)).toContain(
      "pnpm-lock.yaml: uses a YAML merge key (<<)",
    );
    expect(
      lockChange(LOCKFILE.replace("      file: 1.0.0\n", "      file: 1.0.0\n      '<<': {}\n")),
    ).toEqual(["pnpm-lock.yaml: uses a YAML merge key (<<)"]);
    expect(
      lockChange(
        LOCKFILE.replace("  file@1.0.0: {}", "  file@1.0.0: &deps\n    dependencies: {}").replace(
          "  zod@4.6.7:\n    dependencies:",
          "  zod@4.6.7: *deps\n  other@1.0.0:\n    dependencies:",
        ),
      ),
    ).toEqual([
      "pnpm-lock.yaml: uses a YAML anchor (&deps)",
      "pnpm-lock.yaml: uses a YAML alias (*deps)",
    ]);
    expect(lockChange(LOCKFILE.replace("      file: 1.0.0", "      file: !!str 1.0.0"))).toEqual([
      "pnpm-lock.yaml: uses a YAML tag (tag:yaml.org,2002:str)",
    ]);
    expect(
      lockChange(LOCKFILE.replace("      file: 1.0.0", "      ? [file]\n      : 1.0.0")),
    ).toEqual(["pnpm-lock.yaml: has a mapping key that is not a scalar"]);
  });

  it("refuses a top-level key pnpm does not write", () => {
    expect(lockChange(`${LOCKFILE}\nextra: {}\n`)).toEqual([
      'pnpm-lock.yaml: has the top-level key "extra", which pnpm does not write',
    ]);
    // Unless the old lockfile had it, in any document.
    const withExtra = `${LOCKFILE}\nextra: {}\n`;
    expect(checkLockfileChange("pnpm-lock.yaml", withExtra, withExtra)).toEqual([]);
    expect(
      checkLockfileChange(
        "pnpm-lock.yaml",
        `extra: {}\n---\n${LOCKFILE}`,
        `lockfileVersion: '9.0'\n---\n${withExtra}`,
      ),
    ).toEqual([]);
    // A key that is not a scalar is reported once.
    expect(lockChange(`${LOCKFILE}? [a]\n: 1\n`)).toEqual([
      "pnpm-lock.yaml: has a mapping key that is not a scalar",
    ]);
  });

  it("refuses many aliases before building the lockfile's values", () => {
    const aliases = Array.from({ length: 200 }, (_, i) => `  a${i}: *x\n`).join("");
    expect(lockChange(`${LOCKFILE}extra: &x [1]\nmore:\n${aliases}`)).toEqual([
      "pnpm-lock.yaml: uses a YAML anchor (&x)",
      "pnpm-lock.yaml: uses a YAML alias (*x)",
    ]);
  });

  it("accepts the repository's own lockfile", () => {
    expect(checkLockfileChange("pnpm-lock.yaml", realLockfile, realLockfile)).toEqual([]);
    // With no old top-level keys to allow, every key must be one pnpm writes. (Every entry is new
    // then, so the other checks have plenty to say.)
    expect(
      checkLockfileChange("pnpm-lock.yaml", "", realLockfile).filter((p) =>
        p.includes("top-level"),
      ),
    ).toEqual([]);
    expect(
      checkLockfileChange("pnpm-lock.yaml", realLockfile, `${realLockfile}<<: {snapshots: {}}\n`),
    ).toEqual(["pnpm-lock.yaml: uses a YAML merge key (<<)"]);
  });

  it("refuses new and deleted lockfiles", () => {
    expect(checkLockfileChange("pnpm-lock.yaml", null, LOCKFILE)).toHaveLength(1);
    expect(checkLockfileChange("pnpm-lock.yaml", LOCKFILE, null)).toHaveLength(1);
  });
});

describe("canonical form", () => {
  // pnpm 12 reads these files with saphyr, which ends a line at a lone `\r`; the `yaml` package
  // runs a comment on to the next `\n`. rf17c reproduced each swap below with pnpm 12.25.1.
  const CR =
    "pnpm-lock.yaml:29: has a carriage return that does not end a line, which pnpm does not write";

  it("refuses a lone carriage return that hides a dependency swap", () => {
    const snapshot = "  is-odd@3.0.1:\n    dependencies:\n      is-number: 6.0.0\n";
    expect(
      checkLockfileChange(
        "pnpm-lock.yaml",
        IS_ODD,
        IS_ODD.replace(
          snapshot,
          "  is-odd@3.0.1:\n    # x\r    dependencies:\r      is-number: is-even@1.0.0\n",
        ),
      ),
    ).toEqual([CR]);
    // The visible dependency stays; the hidden optional one wins.
    expect(
      checkLockfileChange(
        "pnpm-lock.yaml",
        IS_ODD,
        IS_ODD.replace(
          snapshot,
          `${snapshot}    # x\r    optionalDependencies:\r      is-number: is-even@1.0.0\n`,
        ),
      ),
    ).toEqual([CR.replace(":29:", ":31:")]);
  });

  it("refuses a lone carriage return that hides a workspace setting", () => {
    expect(
      checkWorkspaceChange(
        "pnpm-workspace.yaml",
        "packages:\n  - .\n",
        "packages:\n  - .\n# x\rvirtualStoreDir: .evil-store\n",
      ),
    ).toEqual([
      "pnpm-workspace.yaml:3: has a carriage return that does not end a line, which pnpm does not write",
    ]);
  });

  it("refuses YAML directives, so a YAML 1.1 merge key never parses", () => {
    // Under %YAML 1.1 the `yaml` package resolves `<<` to Symbol(<<) and applies the merge.
    const merged = IS_ODD.replace(
      "  is-odd@3.0.1:\n    dependencies:\n      is-number: 6.0.0\n",
      "  is-odd@3.0.1:\n    <<: {dependencies: {is-number: is-even@1.0.0}}\n",
    );
    expect(checkLockfileChange("pnpm-lock.yaml", IS_ODD, `%YAML 1.1\n---\n${merged}`)).toEqual([
      "pnpm-lock.yaml:1: has a YAML directive (%), which pnpm does not write",
    ]);
    expect(
      checkWorkspaceChange(
        "pnpm-workspace.yaml",
        "packages: []\n",
        "%TAG !e! tag:x,2000:\n---\npackages: []\n",
      ),
    ).toEqual(["pnpm-workspace.yaml:1: has a YAML directive (%), which pnpm does not write"]);
  });

  it("refuses a byte order mark, bytes that are not UTF-8, tabs and other control characters", () => {
    const at = (after: string) => checkLockfileChange("pnpm-lock.yaml", IS_ODD, after);
    const what = (problems: string[]) =>
      problems.map((p) => p.replace(/^[^ ]+ has | which.*$/g, ""));
    // decodeManifest keeps a BOM and turns bytes that are not UTF-8 into U+FFFD.
    expect(what(at(decodeManifest("pnpm-lock.yaml", btoa(`\xEF\xBB\xBF${IS_ODD}`))))).toEqual([
      "a byte order mark,",
    ]);
    expect(what(at(decodeManifest("pnpm-lock.yaml", btoa(`${IS_ODD}# \xFF\n`))))).toEqual([
      "bytes that are not UTF-8,",
    ]);
    expect(what(at(`${IS_ODD}# \uD800\n`))).toEqual(["bytes that are not UTF-8,"]);
    expect(what(at(IS_ODD.replace("is-number: 6.0.0", "is-number:\t6.0.0")))).toEqual(["a tab,"]);
    for (const separator of ["\u0085", "\u2028", "\u2029"]) {
      expect(what(at(`${IS_ODD}# x${separator}y: 1\n`))).toEqual([
        "a Unicode line or paragraph separator,",
      ]);
    }
    for (const control of ["\u0000", "\u0001", "\u000B", "\u000C", "\u001B", "\u007F", "\u009B"]) {
      expect(what(at(`${IS_ODD}# ${control}\n`))).toEqual(["a control character,"]);
    }
    expect(
      checkWorkspaceChange("pnpm-workspace.yaml", "packages: []\n", "packages:\t[]\n"),
    ).toEqual(["pnpm-workspace.yaml:1: has a tab, which pnpm does not write"]);
  });

  it("accepts \\n and \\r\\n line endings", () => {
    expect(checkLockfileChange("pnpm-lock.yaml", IS_ODD, IS_ODD.replaceAll("\n", "\r\n"))).toEqual(
      [],
    );
    expect(decodeManifest("pnpm-lock.yaml", btoa(IS_ODD))).toBe(IS_ODD);
  });

  it("accepts a real pnpm update --latest", () => {
    // pnpm 12.25.1's `pnpm update -r --latest --lockfile-only` on a copy of this repository.
    expect(checkManifestChange("package.json", oldPackage, updatedPackage)).toEqual([]);
    expect(checkManifestChange("pnpm-workspace.yaml", oldWorkspace, updatedWorkspace)).toEqual([]);
    expect(checkManifestChange("pnpm-lock.yaml", oldLockfile, updatedLockfile)).toEqual([]);
  });
});

describe("manifests", () => {
  it("recognizes the package manager files at any depth", () => {
    expect(isManifestPath("package.json")).toBe(true);
    expect(isManifestPath("apps/factory/Package.json")).toBe(true);
    expect(isManifestPath("pnpm-workspace.yaml")).toBe(true);
    expect(isManifestPath("pnpm-lock.yaml")).toBe(true);
    expect(isManifestPath("docs/package.json.md")).toBe(false);
    expect(checkManifestChange("README.md", null, "x")).toEqual([]);
    expect(checkManifestChange("a/package.json", null, "{}")).toHaveLength(1);
  });

  it("lists the patch files patchedDependencies names", () => {
    expect(
      patchedDependencyPaths(
        "pnpm-workspace.yaml",
        "patchedDependencies:\n  zod@4: ./fixes/zod.txt\n  a: patches/a.patch\n",
      ),
    ).toEqual(["fixes/zod.txt", "patches/a.patch"]);
    expect(
      patchedDependencyPaths(
        "package.json",
        json({ pnpm: { patchedDependencies: { zod: "fixes/zod.diff" } } }),
      ),
    ).toEqual(["fixes/zod.diff"]);
    expect(patchedDependencyPaths("package.json", json(PACKAGE))).toEqual([]);
    expect(patchedDependencyPaths("pnpm-workspace.yaml", null)).toEqual([]);
    expect(patchedDependencyPaths("pnpm-workspace.yaml", "{")).toEqual([]);
  });
});

describe("a planned build's package manager files", () => {
  const workspace = (after: string) =>
    checkBuildManifestChange("pnpm-workspace.yaml", WORKSPACE, after);
  const pkg = (edit: (pkg: typeof PACKAGE & Record<string, unknown>) => void) => {
    const after = structuredClone(PACKAGE) as typeof PACKAGE & Record<string, unknown>;
    edit(after);
    return checkBuildManifestChange("apps/factory/package.json", json(PACKAGE), json(after));
  };

  it("covers package.json and pnpm-workspace.yaml at any depth, but not the lockfile", () => {
    expect(isBuildManifestPath("package.json")).toBe(true);
    expect(isBuildManifestPath("apps/x/Package.json")).toBe(true);
    expect(isBuildManifestPath("pnpm-workspace.yaml")).toBe(true);
    expect(isBuildManifestPath("pnpm-lock.yaml")).toBe(false);
    expect(checkBuildManifestChange("pnpm-lock.yaml", "a: 1\n", "b: 2\n")).toEqual([]);
  });

  it("allows catalog entries with registry versions, added, changed or removed", () => {
    expect(
      workspace(
        WORKSPACE.replace("^5.0.5", "^5.1.0")
          .replace("  vite: npm:@voidzero-dev/vite-plus-core@8.3.8001\n", "")
          .replace("catalogs:", "  zod: ^4.6.7\ncatalogs:\n  next:\n    react: canary"),
      ),
    ).toEqual([]);
    expect(workspace(WORKSPACE.replace("^5.0.5", "link:../octokit"))).toEqual([
      'pnpm-workspace.yaml: catalog.octokit is "link:../octokit", not a registry version',
    ]);
  });

  it("refuses every pnpm setting, overrides included", () => {
    expect(
      workspace(`${WORKSPACE}minimumReleaseAgeExclude:\n  - miniflare@5.20261207.1\n`),
    ).toEqual(["pnpm-workspace.yaml: changes `minimumReleaseAgeExclude`"]);
    expect(workspace(`${WORKSPACE}minimumReleaseAge: 0\n`)).toHaveLength(1);
    expect(workspace(WORKSPACE.replace("esbuild: true", "esbuild: true\n  evil: true"))).toEqual([
      "pnpm-workspace.yaml: changes `allowBuilds`",
    ]);
    expect(workspace(`${WORKSPACE}onlyBuiltDependencies:\n  - evil\n`)).toHaveLength(1);
    expect(workspace(WORKSPACE.replace('vite@*: "catalog:"', "zod: ^4.6.7"))).toEqual([
      "pnpm-workspace.yaml: changes `overrides`",
    ]);
    expect(workspace(WORKSPACE.replace("  - apps/*", "  - apps/*\n  - x"))).toHaveLength(1);
    expect(workspace(`${WORKSPACE}patchedDependencies:\n  zod: p.patch\n`)).toHaveLength(1);
  });

  it("refuses a new or deleted pnpm-workspace.yaml and YAML pnpm never writes", () => {
    expect(checkBuildManifestChange("pnpm-workspace.yaml", null, WORKSPACE)).toHaveLength(1);
    expect(checkBuildManifestChange("pnpm-workspace.yaml", WORKSPACE, null)).toHaveLength(1);
    expect(workspace(`${WORKSPACE}x: &a 1\n`)).not.toEqual([]);
    expect(workspace(`${WORKSPACE}\r`)).not.toEqual([]);
  });

  it("allows dependencies and scripts in package.json, not package manager settings", () => {
    expect(
      pkg((p) => {
        p.dependencies = { ...p.dependencies, local: "workspace:^", zod: "catalog:" };
        p.scripts = { ...p.scripts, test: "vp test run" };
      }),
    ).toEqual([]);
    expect(
      pkg((p) => {
        p.pnpm = { onlyBuiltDependencies: ["evil"] };
        p.packageManager = "pnpm@12.26.0";
        p.devEngines.packageManager.version = "12.26.0";
        p.overrides = { zod: "4" };
        p.resolutions = { zod: "4" };
        p.dependenciesMeta = { zod: { injected: true } };
        p.workspaces = ["evil"];
      }),
    ).toEqual(
      [
        "pnpm",
        "packageManager",
        "devEngines",
        "overrides",
        "resolutions",
        "dependenciesMeta",
        "workspaces",
      ].map((key) => `apps/factory/package.json: changes \`${key}\``),
    );
  });

  it("reads a missing package.json as empty, and refuses one that is not an object", () => {
    const path = "apps/new/package.json";
    expect(checkBuildManifestChange(path, null, json({ name: "new" }))).toEqual([]);
    expect(checkBuildManifestChange(path, null, json({ pnpm: {} }))).toEqual([
      `${path}: changes \`pnpm\``,
    ]);
    expect(checkBuildManifestChange(path, json(PACKAGE), null)).toEqual([
      `${path}: changes \`packageManager\``,
      `${path}: changes \`devEngines\``,
    ]);
    expect(checkBuildManifestChange(path, json(PACKAGE), "[]")).toEqual([
      `${path} is not a JSON object`,
    ]);
  });
});
