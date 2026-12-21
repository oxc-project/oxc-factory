import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY, type RepoPolicy } from "../policy.ts";
import {
  bumpChangeRefusal,
  bumpCheckedPaths,
  bumpHeadText,
  bumpReadsContent,
  type BumpFile,
  type TagResolver,
} from "./bump.ts";

/** `text` as base64, the way the contents API and the sandbox send a file. */
function b64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCodePoint(byte);
  return btoa(binary);
}

/** A changed file as the bump checks read it, both sides as text. */
function file(path: string, base: string | null, head: string | null, mode = "100644"): BumpFile {
  return { path, mode, base, head };
}

/** A tag resolver that answers `tags` by `owner/repo@tag`, and finds no other tag. */
function tags(tags: Readonly<Record<string, string>> = {}): TagResolver {
  return async (action, tag) => tags[`${action.owner}/${action.repo}@${tag}`] ?? null;
}

/** A policy that forbids `paths` for a bump, on top of the floor. */
function policy(paths: readonly string[] = []): RepoPolicy {
  return { ...NO_POLICY, bump_deps_forbidden: [...paths] };
}

const WORKSPACE = `packages:
  - apps/*
  - packages/*

catalog:
  octokit: ^5.0.5
  vite: 8.3.8001
`;

/** A catalog bump: the versions move, and nothing else does. */
const WORKSPACE_BUMPED = WORKSPACE.replace("^5.0.5", "^5.1.0").replace("8.3.8001", "8.4.0");

/** A settings change beside the versions, which a bump may not make. */
const WORKSPACE_SETTING = WORKSPACE.replace("packages:", "minimumReleaseAge: 1440\n\npackages:");

const CHECKOUT = "1".repeat(40);
const CHECKOUT_NEW = "2".repeat(40);

const WORKFLOW = `name: CI

on: push

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${CHECKOUT} # v4.1.0
      - run: vp run ready
`;

/** A re-pin: the same action, at a newer commit and the tag that commit carries. */
const WORKFLOW_REPINNED = WORKFLOW.replace(
  `actions/checkout@${CHECKOUT} # v4.1.0`,
  `actions/checkout@${CHECKOUT_NEW} # v4.2.0`,
);

const WORKFLOW_PATH = ".github/workflows/ci.yml";

describe("bumpReadsContent", () => {
  it("reads the manifests and the protected files, and no other path", () => {
    for (const path of [
      "package.json",
      "apps/factory/package.json",
      "pnpm-workspace.yaml",
      "pnpm-lock.yaml",
    ]) {
      expect([path, bumpReadsContent(path)]).toEqual([path, true]);
    }
    expect(bumpReadsContent(WORKFLOW_PATH)).toBe(true);
    expect(bumpReadsContent(".github/dependabot.yml")).toBe(true);
    for (const path of ["apps/factory/src/index.ts", "patches/octokit.patch", "README.md"]) {
      expect([path, bumpReadsContent(path)]).toEqual([path, false]);
    }
    expect(bumpCheckedPaths([WORKFLOW_PATH, "README.md", "package.json"])).toEqual([
      WORKFLOW_PATH,
      "package.json",
    ]);
  });
});

describe("bumpHeadText", () => {
  it("reads a manifest as pnpm does, keeping a byte order mark for the canonical check", () => {
    expect(bumpHeadText("pnpm-workspace.yaml", b64(WORKSPACE))).toBe(WORKSPACE);
    expect(bumpHeadText("pnpm-workspace.yaml", b64(`\uFEFF${WORKSPACE}`))).toBe(
      `\uFEFF${WORKSPACE}`,
    );
    // A package.json loses it, since `JSON.parse` refuses one.
    expect(bumpHeadText("package.json", b64(`\uFEFF{"name":"a"}`))).toBe('{"name":"a"}');
  });

  it("reads every other file as UTF-8", () => {
    expect(bumpHeadText(WORKFLOW_PATH, b64(WORKFLOW))).toBe(WORKFLOW);
  });
});

describe("bumpChangeRefusal", () => {
  it("passes a catalog bump", async () => {
    expect(
      await bumpChangeRefusal({
        policy: policy(),
        paths: ["pnpm-workspace.yaml"],
        files: [file("pnpm-workspace.yaml", WORKSPACE, WORKSPACE_BUMPED)],
        patched: [],
        resolveTag: tags(),
      }),
    ).toBeNull();
  });

  it("passes a verified re-pin, whose tag points at exactly that commit", async () => {
    expect(
      await bumpChangeRefusal({
        policy: policy(),
        paths: [WORKFLOW_PATH],
        files: [file(WORKFLOW_PATH, WORKFLOW, WORKFLOW_REPINNED)],
        patched: [],
        resolveTag: tags({ "actions/checkout@v4.2.0": CHECKOUT_NEW }),
      }),
    ).toBeNull();
    // A source change needs no content read: only the floor and the patch paths look at it.
    expect(
      await bumpChangeRefusal({
        policy: policy(),
        paths: ["apps/factory/src/index.ts"],
        files: [],
        patched: [],
        resolveTag: tags(),
      }),
    ).toBeNull();
  });

  it("refuses a re-pin whose tag points at another commit, or at no commit", async () => {
    const wrong = await bumpChangeRefusal({
      policy: policy(),
      paths: [WORKFLOW_PATH],
      files: [file(WORKFLOW_PATH, WORKFLOW, WORKFLOW_REPINNED)],
      patched: [],
      resolveTag: tags({ "actions/checkout@v4.2.0": CHECKOUT }),
    });
    expect(wrong).toMatchObject({ rule: "pin", paths: [WORKFLOW_PATH] });
    expect(wrong?.problems[0]).toContain(
      `${WORKFLOW_PATH}:9: actions/checkout@${CHECKOUT_NEW} is not tag v4.2.0 of actions/checkout (the tag points at ${CHECKOUT})`,
    );
    const missing = await bumpChangeRefusal({
      policy: policy(),
      paths: [WORKFLOW_PATH],
      files: [file(WORKFLOW_PATH, WORKFLOW, WORKFLOW_REPINNED)],
      patched: [],
      resolveTag: tags(),
    });
    expect(missing?.problems[0]).toContain("(no such tag)");
  });

  it("refuses a settings change beside the versions", async () => {
    const refusal = await bumpChangeRefusal({
      policy: policy(),
      paths: ["pnpm-workspace.yaml"],
      files: [file("pnpm-workspace.yaml", WORKSPACE, WORKSPACE_SETTING)],
      patched: [],
      resolveTag: tags(),
    });
    expect(refusal).toMatchObject({ rule: "manifest", paths: ["pnpm-workspace.yaml"] });
    expect(refusal?.problems).toEqual(["pnpm-workspace.yaml: changes `minimumReleaseAge`"]);
  });

  it("refuses a new patch file, at any depth", async () => {
    for (const path of ["patches/octokit.patch", "apps/factory/fix.patch", "patches/zod"]) {
      expect(
        await bumpChangeRefusal({
          policy: policy(),
          paths: [path],
          files: [],
          patched: [],
          resolveTag: tags(),
        }),
      ).toMatchObject({ rule: "floor", paths: [path] });
    }
  });

  it("refuses a path the root manifests' patchedDependencies name, whatever it is called", async () => {
    const refusal = await bumpChangeRefusal({
      policy: policy(),
      paths: ["vendor/zod-fix.txt"],
      files: [],
      patched: ["vendor/zod-fix.txt"],
      resolveTag: tags(),
    });
    expect(refusal).toMatchObject({ rule: "patched", paths: ["vendor/zod-fix.txt"] });
  });

  it("refuses an unrelated edit under .github/, and a new or deleted file there", async () => {
    const edited = WORKFLOW_REPINNED.replace("vp run ready", "vp run ready && rm -rf src");
    const refusal = await bumpChangeRefusal({
      policy: policy(),
      paths: [WORKFLOW_PATH],
      files: [file(WORKFLOW_PATH, WORKFLOW, edited)],
      patched: [],
      resolveTag: tags({ "actions/checkout@v4.2.0": CHECKOUT_NEW }),
    });
    expect(refusal).toMatchObject({ rule: "pin", paths: [WORKFLOW_PATH] });
    expect(refusal?.problems).toEqual([
      `${WORKFLOW_PATH}: line 10 changes more than a pinned action version`,
    ]);
    for (const [base, head] of [
      [null, WORKFLOW],
      [WORKFLOW, null],
    ] as const) {
      expect(
        await bumpChangeRefusal({
          policy: policy(),
          paths: [WORKFLOW_PATH],
          files: [file(WORKFLOW_PATH, base, head)],
          patched: [],
          resolveTag: tags(),
        }),
      ).toMatchObject({ rule: "pin", paths: [WORKFLOW_PATH] });
    }
  });

  it("refuses a checked file the caller did not read", async () => {
    const refusal = await bumpChangeRefusal({
      policy: policy(),
      paths: ["package.json", WORKFLOW_PATH],
      files: [],
      patched: [],
      resolveTag: tags(),
    });
    expect(refusal).toMatchObject({ rule: "unread", paths: ["package.json", WORKFLOW_PATH] });
  });

  it("refuses a checked file that is not a regular file", async () => {
    expect(
      await bumpChangeRefusal({
        policy: policy(),
        paths: ["package.json"],
        files: [file("package.json", '{"name":"a"}', '{"name":"a"}', "120000")],
        patched: [],
        resolveTag: tags(),
      }),
    ).toMatchObject({ rule: "manifest", paths: ["package.json"] });
  });

  it("refuses a path the repository's policy forbids a bump", async () => {
    expect(
      await bumpChangeRefusal({
        policy: policy(["apps/factory/src/**"]),
        paths: ["apps/factory/src/index.ts"],
        files: [],
        patched: [],
        resolveTag: tags(),
      }),
    ).toMatchObject({ rule: "floor", paths: ["apps/factory/src/index.ts"] });
  });
});
