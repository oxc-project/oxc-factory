import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY, type RepoPolicy } from "../policy.ts";
import {
  bumpCheckedFiles,
  bumpKindOf,
  bumpRefusal,
  type BumpEvidence,
  type BumpFile,
} from "./bump.ts";

/** A policy whose planned-task lists are `allowed` and `denied`, and nothing else. */
function policy(allowed: readonly string[] = [], denied: readonly string[] = []): RepoPolicy {
  return {
    ...NO_POLICY,
    auto_merge: { ...NO_POLICY.auto_merge, "planned-task": [...allowed] },
    auto_merge_except: { "planned-task": [...denied] },
  };
}

/** `text` as base64, the way the contents API sends a file. */
function b64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCodePoint(byte);
  return btoa(binary);
}

/** One changed file, its content on each side as GitHub sends it. */
function file(path: string, head: string | null, base: string | null): BumpFile {
  return { path, head: head === null ? null : b64(head), base: base === null ? null : b64(base) };
}

/** A bump's evidence: the changed paths, and the content of each checked one. */
function evidence(paths: readonly string[], ...files: BumpFile[]): BumpEvidence {
  return { paths, files };
}

const ALLOWS_SOURCE = policy(["apps/factory/src/**"]);

describe("bumpKindOf", () => {
  it("names the five kinds by path alone", () => {
    expect(bumpKindOf("package.json")).toBe("package.json");
    expect(bumpKindOf("apps/factory/package.json")).toBe("package.json");
    expect(bumpKindOf("pnpm-workspace.yaml")).toBe("pnpm-workspace.yaml");
    expect(bumpKindOf("pnpm-lock.yaml")).toBe("pnpm-lock.yaml");
    expect(bumpKindOf(".github/workflows/ci.yml")).toBe("workflow");
    expect(bumpKindOf("apps/factory/src/index.ts")).toBe("source");
    expect(bumpKindOf("README.md")).toBe("source");
  });

  it("takes any other protected path as a source fix, which refuses", () => {
    for (const path of [
      ".github",
      ".github/dependabot.yml",
      ".github/workflows/ci.yaml",
      ".github/workflows/nested/ci.yml",
      ".github/package.json",
      ".agents/skills/build/SKILL.md",
      ".vite-hooks/pre-commit",
    ]) {
      expect([path, bumpKindOf(path)]).toEqual([path, "source"]);
    }
  });
});

describe("bumpCheckedFiles", () => {
  it("names the paths whose content the checks read on both sides", () => {
    expect(
      bumpCheckedFiles([
        "package.json",
        ".github/workflows/ci.yml",
        "apps/factory/src/index.ts",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        ".github/dependabot.yml",
      ]),
    ).toEqual([
      "package.json",
      ".github/workflows/ci.yml",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    expect(bumpCheckedFiles(["apps/factory/src/index.ts", "README.md"])).toEqual([]);
  });
});

const PACKAGE = `{
  "name": "root",
  "private": true,
  "packageManager": "pnpm@10.0.0",
  "engines": { "node": ">=20" },
  "devEngines": { "packageManager": { "name": "pnpm", "version": "12.29.0", "onFail": "download" } },
  "dependencies": { "zod": "^4.0.0" },
  "devDependencies": { "vite": "^7.0.0" },
  "scripts": { "build": "vp build" }
}
`;

const PACKAGE_BUMPED = `{
  "name": "root",
  "private": true,
  "packageManager": "pnpm@10.1.0",
  "engines": { "node": ">=22" },
  "devEngines": { "packageManager": { "name": "pnpm", "version": "12.29.1", "onFail": "download" } },
  "dependencies": { "zod": "^4.6.7" },
  "devDependencies": { "vite": "^7.1.0" },
  "scripts": { "build": "vp build" }
}
`;

/** The refusal a bump's content problems come back as. */
function contentRefusal(problems: string): string {
  return `a weekly upgrade's pull request may only move dependencies between registry versions, re-pin actions and fix source in a planned task's files, and this one does not: ${problems}. A person must merge it`;
}

describe("bumpRefusal: package.json", () => {
  it("merges dependency versions, engines, packageManager and devEngines", () => {
    expect(
      bumpRefusal(
        policy(),
        evidence(["package.json"], file("package.json", PACKAGE_BUMPED, PACKAGE)),
      ),
    ).toBeNull();
  });

  it("refuses what is not a version of a dependency, engines or the package manager", () => {
    const script = PACKAGE_BUMPED.replace("vp build", "vp build && rm -rf src");
    expect(
      bumpRefusal(policy(), evidence(["package.json"], file("package.json", script, PACKAGE))),
    ).toEqual({ merge: false, reason: contentRefusal("package.json: changes `scripts`") });
    const linked = PACKAGE_BUMPED.replace('"zod": "^4.6.7"', '"zod": "link:../zod"');
    expect(
      bumpRefusal(policy(), evidence(["package.json"], file("package.json", linked, PACKAGE))),
    ).toEqual({
      merge: false,
      reason: contentRefusal(
        'package.json: dependencies.zod is "link:../zod", not a registry version',
      ),
    });
    // An added or deleted package.json is not a bump of one.
    expect(
      bumpRefusal(policy(), evidence(["package.json"], file("package.json", PACKAGE, null))),
    ).toEqual({ merge: false, reason: contentRefusal("package.json is a new package.json") });
    expect(
      bumpRefusal(policy(), evidence(["package.json"], file("package.json", null, PACKAGE))),
    ).toEqual({ merge: false, reason: contentRefusal("package.json is deleted") });
  });

  it("refuses a pnpm.overrides change, as q2 records: a person merges it", () => {
    const overrides = (version: string, withPnpm = true) =>
      withPnpm
        ? PACKAGE.replace(
            '"name": "root",',
            `"name": "root",\n  "pnpm": { "overrides": { "zod": "${version}" } },`,
          )
        : PACKAGE;
    // The manifest check lets the entry move between registry versions; the bump does not.
    expect(
      bumpRefusal(
        policy(),
        evidence(["package.json"], file("package.json", overrides("4.6.7"), overrides("4.0.0"))),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal("package.json: changes `pnpm.overrides`, which only a person merges"),
    });
    // Adding the map is the same change.
    expect(
      bumpRefusal(
        policy(),
        evidence(["package.json"], file("package.json", overrides("4.6.7"), PACKAGE)),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal("package.json: changes `pnpm.overrides`, which only a person merges"),
    });
    // Unchanged, it does not stand in the way of a dependency bump.
    expect(
      bumpRefusal(
        policy(),
        evidence(["package.json"], file("package.json", overrides("4.0.0"), overrides("4.0.0"))),
      ),
    ).toBeNull();
  });
});

const WORKSPACE = `packages:
  - apps/*

catalog:
  zod: ^4.0.0

catalogs:
  tools:
    vite: ^7.0.0

overrides:
  zod: 4.0.0

minimumReleaseAge: 1440
`;

const WORKSPACE_BUMPED = WORKSPACE.replace("zod: ^4.0.0", "zod: ^4.6.7").replace(
  "vite: ^7.0.0",
  "vite: ^7.1.0",
);

describe("bumpRefusal: pnpm-workspace.yaml", () => {
  it("merges catalog and catalogs entries, each to a registry version", () => {
    expect(
      bumpRefusal(
        policy(),
        evidence(["pnpm-workspace.yaml"], file("pnpm-workspace.yaml", WORKSPACE_BUMPED, WORKSPACE)),
      ),
    ).toBeNull();
  });

  it("refuses an overrides change and every setting but the catalogs", () => {
    const overrides = WORKSPACE_BUMPED.replace("zod: 4.0.0", "zod: 4.6.7");
    expect(
      bumpRefusal(
        policy(),
        evidence(["pnpm-workspace.yaml"], file("pnpm-workspace.yaml", overrides, WORKSPACE)),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal("pnpm-workspace.yaml: changes `overrides`"),
    });
    const age = WORKSPACE_BUMPED.replace("minimumReleaseAge: 1440", "minimumReleaseAge: 60");
    expect(
      bumpRefusal(
        policy(),
        evidence(["pnpm-workspace.yaml"], file("pnpm-workspace.yaml", age, WORKSPACE)),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal("pnpm-workspace.yaml: changes `minimumReleaseAge`"),
    });
    // A new one is no bump of the workspace's settings.
    expect(
      bumpRefusal(
        policy(),
        evidence(["pnpm-workspace.yaml"], file("pnpm-workspace.yaml", WORKSPACE, null)),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal("pnpm-workspace.yaml is a new pnpm-workspace.yaml"),
    });
  });
});

const LOCKFILE = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      is-odd:
        specifier: 3.0.1
        version: 3.0.1

packages:

  is-number@6.0.0:
    resolution: {integrity: sha512-number==}

  is-odd@3.0.1:
    resolution: {integrity: sha512-odd==}

snapshots:

  is-number@6.0.0: {}

  is-odd@3.0.1:
    dependencies:
      is-number: 6.0.0
`;

const LOCKFILE_BUMPED = LOCKFILE.replaceAll("3.0.1", "3.0.2").replace(
  "sha512-odd==",
  "sha512-odd2==",
);

describe("bumpRefusal: pnpm-lock.yaml", () => {
  it("merges a lockfile that keeps pnpm's form and the registry's integrity", () => {
    expect(
      bumpRefusal(
        policy(),
        evidence(["pnpm-lock.yaml"], file("pnpm-lock.yaml", LOCKFILE_BUMPED, LOCKFILE)),
      ),
    ).toBeNull();
  });

  it("refuses a resolution outside the registry, and a new importer", () => {
    const linked = LOCKFILE_BUMPED.replace(
      "      is-odd:\n        specifier: 3.0.2\n        version: 3.0.2\n",
      "      is-odd:\n        specifier: 3.0.2\n        version: 3.0.2\n      evil:\n        specifier: link:../evil\n        version: 'link:../evil'\n",
    );
    const refusal = bumpRefusal(
      policy(),
      evidence(["pnpm-lock.yaml"], file("pnpm-lock.yaml", linked, LOCKFILE)),
    );
    expect(refusal).toMatchObject({ merge: false });
    expect(refusal?.merge === false && refusal.reason).toContain(
      'pnpm-lock.yaml: adds "specifier: link:../evil", which is not a registry version',
    );
    const importer = LOCKFILE_BUMPED.replace("packages:", "  apps/evil: {}\n\npackages:");
    expect(
      bumpRefusal(
        policy(),
        evidence(["pnpm-lock.yaml"], file("pnpm-lock.yaml", importer, LOCKFILE)),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal('pnpm-lock.yaml: adds the importer "apps/evil"'),
    });
    // A lockfile the bump adds, or deletes, is no bump of the dependencies' resolutions.
    expect(
      bumpRefusal(policy(), evidence(["pnpm-lock.yaml"], file("pnpm-lock.yaml", null, LOCKFILE))),
    ).toEqual({ merge: false, reason: contentRefusal("pnpm-lock.yaml is deleted") });
  });

  it("refuses a lockfile that is not in the form pnpm writes", () => {
    // A byte order mark stays through `decodeManifest`, so the check sees and refuses it.
    expect(
      bumpRefusal(
        policy(),
        evidence(["pnpm-lock.yaml"], file("pnpm-lock.yaml", `\uFEFF${LOCKFILE_BUMPED}`, LOCKFILE)),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal("pnpm-lock.yaml:1: has a byte order mark, which pnpm does not write"),
    });
  });
});

const CHECKOUT = "1111111111111111111111111111111111111111";
const CHECKOUT_NEW = "2222222222222222222222222222222222222222";

const WORKFLOW = `name: CI

on: push

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${CHECKOUT} # v4.1.0
      - run: vp run ready
`;

const WORKFLOW_REPINNED = WORKFLOW.replace(
  `actions/checkout@${CHECKOUT} # v4.1.0`,
  `actions/checkout@${CHECKOUT_NEW} # v4.2.0`,
);

describe("bumpRefusal: a workflow file", () => {
  it("merges a re-pinned action, with no policy entry needed", () => {
    expect(
      bumpRefusal(
        policy(),
        evidence(
          [".github/workflows/ci.yml"],
          file(".github/workflows/ci.yml", WORKFLOW_REPINNED, WORKFLOW),
        ),
      ),
    ).toBeNull();
  });

  it("refuses any other change to a workflow file, and a new one", () => {
    const changed = WORKFLOW_REPINNED.replace("vp run ready", "vp run ready && rm -rf src");
    const refusal = bumpRefusal(
      policy(),
      evidence([".github/workflows/ci.yml"], file(".github/workflows/ci.yml", changed, WORKFLOW)),
    );
    expect(refusal).toMatchObject({ merge: false });
    expect(refusal?.merge === false && refusal.reason).toContain(
      ".github/workflows/ci.yml: line 10 changes more than a pinned action version",
    );
    expect(
      bumpRefusal(
        policy(),
        evidence(
          [".github/workflows/ci.yml"],
          file(".github/workflows/ci.yml", WORKFLOW_REPINNED, null),
        ),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal(".github/workflows/ci.yml: is a new file"),
    });
  });

  it("refuses every other protected path, whatever the policy lists", () => {
    for (const path of [
      ".github/dependabot.yml",
      ".github/workflows/ci.yaml",
      ".agents/skills/build/SKILL.md",
      ".vite-hooks/pre-commit",
    ]) {
      const refusal = bumpRefusal(policy(["**"]), evidence([path]));
      expect([path, refusal]).toEqual([
        path,
        {
          merge: false,
          reason: contentRefusal(
            `\`${path}\` is under \`.github/\`, \`.agents/\` or \`.vite-hooks/\`, where a bump may only re-pin an action in a workflow file`,
          ),
        },
      ]);
    }
  });
});

describe("bumpRefusal: the sandbox relay", () => {
  const RELAY = "oxc-project/oxc-factory/.github/actions/sandbox-relay";
  const SANDBOX = `name: Factory sandbox

on:
  workflow_dispatch:

jobs:
  sandbox:
    steps:
      - uses: actions/cache/restore@${CHECKOUT} # v6.0.0
      - uses: ${RELAY}@${CHECKOUT} # sandbox-relay-v1
`;

  it("takes the relay's directory and the workflows that run it as no workflow file", () => {
    for (const path of [
      ".github/workflows/factory-sandbox.yml",
      ".github/workflows/sandbox-relay-test.yml",
      ".github/actions/sandbox-relay/relay.js",
      ".github/actions/sandbox-relay/action.yml",
      ".github/actions/sandbox-relay/factory-sandbox.yml",
    ]) {
      expect([path, bumpKindOf(path)]).toEqual([path, "source"]);
    }
    expect(
      bumpCheckedFiles([".github/workflows/factory-sandbox.yml", ".github/workflows/ci.yml"]),
    ).toEqual([".github/workflows/ci.yml"]);
  });

  it("refuses any change to them, a pure re-pin included, whatever the policy lists", () => {
    const repinned = SANDBOX.replace(
      `actions/cache/restore@${CHECKOUT} # v6.0.0`,
      `actions/cache/restore@${CHECKOUT_NEW} # v6.1.0`,
    );
    for (const path of [
      ".github/workflows/factory-sandbox.yml",
      ".github/workflows/sandbox-relay-test.yml",
      ".github/actions/sandbox-relay/relay.js",
      ".github/actions/sandbox-relay/controls/action.yml",
      ".GitHub/Actions/Sandbox-Relay/probe.js",
    ]) {
      const refusal = bumpRefusal(policy(["**"]), evidence([path], file(path, repinned, SANDBOX)));
      expect([path, refusal]).toEqual([
        path,
        {
          merge: false,
          reason: contentRefusal(
            `\`${path}\` is the sandbox relay or a workflow that runs it, which only a person changes`,
          ),
        },
      ]);
    }
  });

  it("refuses a re-pin of the relay in any other workflow file", () => {
    const before = WORKFLOW.replace(
      "      - run: vp run ready\n",
      `      - uses: ${RELAY}@${CHECKOUT} # sandbox-relay-v1\n`,
    );
    const after = before.replace(
      `${RELAY}@${CHECKOUT} # sandbox-relay-v1`,
      `${RELAY}@${CHECKOUT_NEW} # sandbox-relay-v2`,
    );
    expect(
      bumpRefusal(
        policy(),
        evidence([".github/workflows/ci.yml"], file(".github/workflows/ci.yml", after, before)),
      ),
    ).toEqual({
      merge: false,
      reason: contentRefusal(
        ".github/workflows/ci.yml: line 10 re-pins the sandbox relay, which only a person changes",
      ),
    });
  });
});

describe("bumpRefusal: a source fix", () => {
  it('merges within auto_merge["planned-task"]', () => {
    expect(bumpRefusal(ALLOWS_SOURCE, evidence(["apps/factory/src/index.ts"]))).toBeNull();
  });

  it("refuses a path the policy leaves to a person", () => {
    expect(bumpRefusal(policy(), evidence(["apps/factory/src/index.ts"]))).toEqual({
      merge: false,
      reason:
        "this weekly upgrade's pull request changes `apps/factory/src/index.ts`, which the repository's policy does not list under auto_merge[\"planned-task\"], so a person must merge this pull request",
      final: true,
    });
    expect(
      bumpRefusal(
        policy(["apps/factory/src/**"], ["apps/factory/src/review/report.ts"]),
        evidence(["apps/factory/src/review/report.ts"]),
      ),
    ).toEqual({
      merge: false,
      reason:
        "this weekly upgrade's pull request changes `apps/factory/src/review/report.ts`, which the repository's policy lists under auto_merge_except[\"planned-task\"], so a person must merge this pull request",
      final: true,
    });
  });
});

describe("bumpRefusal: evidence", () => {
  it("refuses a checked path the factory did not read, and no evidence at all", () => {
    expect(bumpRefusal(policy(), evidence(["package.json", "apps/factory/src/index.ts"]))).toEqual({
      merge: false,
      reason:
        "the factory did not read `package.json` at the reviewed head and at the base commit, so it cannot check what this weekly upgrade's pull request changes to them",
    });
    expect(bumpRefusal(policy(), null)).toEqual({
      merge: false,
      reason:
        "the factory could not read the files this weekly upgrade's pull request changes, so it cannot check them",
    });
  });

  it("merges when every kind checks out together", () => {
    expect(
      bumpRefusal(
        ALLOWS_SOURCE,
        evidence(
          [
            "package.json",
            "pnpm-lock.yaml",
            ".github/workflows/ci.yml",
            "apps/factory/src/index.ts",
          ],
          file("package.json", PACKAGE_BUMPED, PACKAGE),
          file("pnpm-lock.yaml", LOCKFILE_BUMPED, LOCKFILE),
          file(".github/workflows/ci.yml", WORKFLOW_REPINNED, WORKFLOW),
        ),
      ),
    ).toBeNull();
  });
});
