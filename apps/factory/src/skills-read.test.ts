import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Octokit, RepoRef } from "./github.ts";
import { MAX_SKILL_BYTES, type SkillFile } from "./skills.ts";
import {
  coreSkillFailure,
  readCoreSkill,
  readSkills,
  type CoreSkillRead,
  type SkillsRead,
  type SkillsReadInput,
} from "./skills-read.ts";

const REF: RepoRef = { owner: "oxc-project", repo: "oxc-factory" };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const RUN_ID = "run-262-t03";
const CORE = ".agents/skills/build/SKILL.md";

/** A skill file's text, with the front matter the format asks for. */
function skillText(name: string, description = `Use when ${name} is the work.`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nDo ${name}.\n`;
}

/** The factory's bundle, as `FACTORY_SKILL_FILES` holds it: a default core skill and two extras. */
const BUNDLE: readonly SkillFile[] = [
  { path: CORE, text: skillText("build", "Build one task."), source: "factory" },
  { path: ".agents/skills/build/lint/SKILL.md", text: skillText("lint"), source: "factory" },
  { path: ".agents/skills/shared/notes/SKILL.md", text: skillText("notes"), source: "factory" },
];

/** The core file's answer, as the stub GitHub gives it. */
type CoreAnswer =
  | { kind: "file"; text: string }
  | { kind: "missing" }
  | { kind: "dir" }
  | { kind: "symlink" }
  | { kind: "no-encoding" }
  | { kind: "error"; error: unknown };

/** What a stub GitHub holds: the core file's answer, and the repository's extras. */
interface StubSeed {
  /** The core file's answer; a skill file with `build`'s front matter when left out. */
  core?: CoreAnswer;
  /** The files below `.agents/skills/`, by their path there: their text, or a size with no text. */
  extras?: Record<string, string | number>;
  /** The repository has no `.agents/skills/` subtree. */
  noSkillsDir?: boolean;
  /** The recursive listing of `.agents/skills` comes back truncated. */
  truncated?: boolean;
}

/**
 * A stub GitHub: one commit's tree (the commit, `.agents`, `skills`), its blobs, and the core
 * file's answer, with every request recorded in `reads`, oldest first.
 */
function stubGithub(seed: StubSeed = {}) {
  const reads: string[] = [];
  const blobs = new Map<string, { content: string; size: number }>();
  const listing: { path: string; type: string; sha: string; size: number }[] = [];
  for (const [path, value] of Object.entries(seed.extras ?? {})) {
    const sha = `blob-${path}`;
    const size = typeof value === "number" ? value : new TextEncoder().encode(value).length;
    blobs.set(sha, { content: typeof value === "string" ? btoa(value) : "", size });
    listing.push({ path, type: "blob", sha, size });
  }
  const root = seed.noSkillsDir ? [] : [{ path: ".agents", type: "tree", sha: "tree-agents" }];
  const agents = seed.noSkillsDir ? [] : [{ path: "skills", type: "tree", sha: "tree-skills" }];

  const fake = {
    rest: {
      repos: {
        getContent: async ({ path }: { path: string }) => {
          reads.push(`content ${path}`);
          const answer = seed.core ?? { kind: "file", text: skillText("build") };
          switch (answer.kind) {
            case "file":
              return { data: { type: "file", encoding: "base64", content: btoa(answer.text) } };
            case "missing":
              throw Object.assign(new Error("Not Found"), { status: 404 });
            case "dir":
              return { data: [{ type: "file", path }] };
            case "symlink":
              return { data: { type: "symlink", target: "elsewhere" } };
            case "no-encoding":
              return { data: { type: "file", encoding: "none", content: "" } };
            case "error":
              throw answer.error;
          }
        },
      },
      git: {
        getTree: async ({ tree_sha, recursive }: { tree_sha: string; recursive?: string }) => {
          reads.push(`tree ${tree_sha}${recursive === "1" ? " recursive" : ""}`);
          if (tree_sha === SHA) return { data: { truncated: false, tree: root } };
          if (tree_sha === "tree-agents") return { data: { truncated: false, tree: agents } };
          if (tree_sha === "tree-skills") {
            return { data: { truncated: seed.truncated === true, tree: listing } };
          }
          throw Object.assign(new Error("Not Found"), { status: 404 });
        },
        getBlob: async ({ file_sha }: { file_sha: string }) => {
          reads.push(`blob ${file_sha}`);
          const blob = blobs.get(file_sha);
          if (blob === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
          return { data: { sha: file_sha, content: blob.content, encoding: "base64" } };
        },
      },
    },
  };
  return { github: fake as unknown as Octokit, reads };
}

/** The entries `console.log` and `console.warn` got, as the factory logs them. */
function captureLogs() {
  const info: Record<string, unknown>[] = [];
  const warn: Record<string, unknown>[] = [];
  vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
    info.push(entry as Record<string, unknown>);
  });
  vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
    warn.push(entry as Record<string, unknown>);
  });
  return { info, warn };
}

let logs: ReturnType<typeof captureLogs>;

beforeEach(() => {
  logs = captureLogs();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** `readSkills()` over `github`, with the fields every test shares. */
function readOver(github: Octokit, overrides: Partial<SkillsReadInput> = {}): Promise<SkillsRead> {
  return readSkills({
    github,
    ref: REF,
    sha: SHA,
    runId: RUN_ID,
    agent: "build",
    corePath: CORE,
    factory: [],
    ...overrides,
  });
}

/** The events `name` in a captured log. */
function events(name: string, captured: Record<string, unknown>[]) {
  return captured.filter((entry) => entry.event === name);
}

describe("readSkills", () => {
  it("reads the core skill and the extras the folder rule gives the agent", async () => {
    const { github, reads } = stubGithub({
      core: { kind: "file", text: skillText("build", "This repository's build skill.") },
      extras: {
        "build/SKILL.md": skillText("build"),
        "build/lint/SKILL.md": skillText("lint"),
        "shared/notes/SKILL.md": skillText("notes"),
        "review/deep/SKILL.md": skillText("deep"),
      },
    });

    const read = await readOver(github);

    expect(read.core).toEqual({
      kind: "file",
      text: skillText("build", "This repository's build skill."),
      source: "repo",
    });
    expect(read.index.map((entry) => entry.name)).toEqual(["lint", "notes"]);
    for (const entry of read.index) expect(entry.source).toBe("repo");
    expect(Object.keys(read.skills).sort()).toEqual(["lint", "notes"]);
    expect(read.skills.lint?.body).toBe("# lint\n\nDo lint.");
    expect(read.leftOut).toEqual([]);

    // One read of the core, the walk to `.agents/skills`, one recursive listing, and a blob per
    // extra the folder rule gives `build`: the core path's own blob, and `review/deep`, never.
    expect(reads).toEqual([
      `content ${CORE}`,
      `tree ${SHA}`,
      "tree tree-agents",
      "tree tree-skills recursive",
      "blob blob-build/lint/SKILL.md",
      "blob blob-shared/notes/SKILL.md",
    ]);
  });

  it("logs the index with its names, sizes, sources and hashes, never a body", async () => {
    const { github } = stubGithub({
      extras: {
        "build/lint/SKILL.md": skillText("lint"),
        "shared/notes/SKILL.md": skillText("notes"),
      },
    });

    const read = await readOver(github);

    const indexed = events("skills-indexed", logs.info);
    expect(indexed).toHaveLength(1);
    expect(indexed[0]).toMatchObject({
      runId: RUN_ID,
      agent: "build",
      set: "build",
      names: ["lint", "notes"],
      sources: ["repo", "repo"],
    });
    expect(indexed[0]?.sizes).toEqual(read.index.map((entry) => entry.characters));
    expect(indexed[0]?.hashes).toEqual(read.index.map((entry) => entry.hash));
    expect(JSON.stringify(indexed[0])).not.toContain("# lint");
    expect(logs.warn).toEqual([]);
  });

  it("keeps the core skill out of the index, from the bundle as from the repository", async () => {
    const { github } = stubGithub({ extras: { "build/SKILL.md": skillText("build") } });

    const read = await readOver(github, { factory: BUNDLE });

    expect(read.index.map((entry) => entry.name)).toEqual(["lint", "notes"]);
    for (const entry of read.index) expect(entry.source).toBe("factory");
    expect(read.skills.build).toBeUndefined();
  });

  it("drops a skill with invalid front matter, with its reason, and logs it at warn", async () => {
    const { github } = stubGithub({ extras: { "build/broken/SKILL.md": "no front matter here" } });

    const read = await readOver(github);

    expect(read.index).toEqual([]);
    expect(read.leftOut).toEqual([
      {
        path: ".agents/skills/build/broken/SKILL.md",
        name: "broken",
        source: "repo",
        reason: "bad front matter",
      },
    ]);
    expect(events("extra-skill-invalid", logs.warn)).toEqual([
      {
        event: "extra-skill-invalid",
        runId: RUN_ID,
        agent: "build",
        path: ".agents/skills/build/broken/SKILL.md",
        reason: "bad front matter",
      },
    ]);
  });

  it("gives an empty index when the repository has no .agents/skills/", async () => {
    const { github, reads } = stubGithub({ noSkillsDir: true });

    const read = await readOver(github);

    expect(read.index).toEqual([]);
    expect(read.skills).toEqual({});
    expect(read.leftOut).toEqual([]);
    expect(reads).toEqual([`content ${CORE}`, `tree ${SHA}`]);
  });

  it("leaves out a repository skill whose name clashes with the factory's", async () => {
    const { github } = stubGithub({
      extras: { "shared/lint/SKILL.md": skillText("lint", "The repository's lint skill.") },
    });

    const read = await readOver(github, { factory: BUNDLE });

    expect(read.index.map((entry) => entry.name)).toEqual(["lint", "notes"]);
    const lint = read.index.find((entry) => entry.name === "lint");
    expect(lint?.source).toBe("factory");
    expect(read.skills.lint?.body).toBe("# lint\n\nDo lint.");
    expect(read.leftOut).toEqual([
      {
        path: ".agents/skills/shared/lint/SKILL.md",
        name: "lint",
        source: "repo",
        reason: "name clash",
      },
    ]);
    expect(events("extra-skill-invalid", logs.warn)).toMatchObject([
      { runId: RUN_ID, agent: "build", reason: "name clash" },
    ]);
  });

  it("skips a blob over 32 KB without fetching it", async () => {
    const { github, reads } = stubGithub({
      extras: {
        "build/big/SKILL.md": MAX_SKILL_BYTES + 1,
        "build/lint/SKILL.md": skillText("lint"),
      },
    });

    const read = await readOver(github);

    expect(read.index.map((entry) => entry.name)).toEqual(["lint"]);
    expect(read.leftOut).toEqual([
      {
        path: ".agents/skills/build/big/SKILL.md",
        name: "big",
        source: "repo",
        reason: "over the 32 KB body limit",
      },
    ]);
    expect(reads).not.toContain("blob blob-build/big/SKILL.md");
  });

  it("empties the extras when the tree is truncated, and goes on with the factory's", async () => {
    const { github } = stubGithub({
      truncated: true,
      extras: { "build/lint/SKILL.md": skillText("lint", "The repository's lint skill.") },
    });

    const read = await readOver(github, { factory: BUNDLE });

    expect(read.core.kind).toBe("file");
    expect(read.index.map((entry) => entry.name)).toEqual(["lint", "notes"]);
    for (const entry of read.index) expect(entry.source).toBe("factory");
    expect(read.leftOut).toEqual([]);
    expect(events("extra-skill-invalid", logs.warn)).toEqual([
      {
        event: "extra-skill-invalid",
        runId: RUN_ID,
        agent: "build",
        path: ".agents/skills",
        reason: "the tree is too large to list",
      },
    ]);
  });
});

describe("the core skill read", () => {
  it("answers a missing core skill with the bundle's default, and logs it at info", async () => {
    const { github } = stubGithub({ core: { kind: "missing" } });

    const read = await readOver(github, { factory: BUNDLE });

    expect(read.core).toEqual({ kind: "file", text: BUNDLE[0]?.text, source: "factory" });
    expect(events("core-skill-default", logs.info)).toEqual([
      { event: "core-skill-default", runId: RUN_ID, agent: "build", path: CORE },
    ]);
  });

  it("keeps a missing core skill missing when the bundle has no default for it", async () => {
    const { github } = stubGithub({ core: { kind: "missing" } });

    const read = await readOver(github);

    expect(read.core).toEqual({ kind: "missing" });
    expect(events("core-skill-default", logs.info)).toEqual([]);
    expect(coreSkillFailure(CORE, { kind: "missing" })).toBe(
      `${CORE} not found in the repository. Commit a skill there that tells the agent what to do.`,
    );
  });

  it("types an empty core skill, and the default never answers it", async () => {
    const { github } = stubGithub({ core: { kind: "file", text: "  \n" } });

    const read = await readOver(github, { factory: BUNDLE });

    expect(read.core).toEqual({ kind: "empty" });
    expect(events("core-skill-default", logs.info)).toEqual([]);
  });

  it("types a core entry that is not a regular file", async () => {
    expect((await readOver(stubGithub({ core: { kind: "dir" } }).github)).core).toEqual({
      kind: "other",
      type: "dir",
    });
    expect((await readOver(stubGithub({ core: { kind: "symlink" } }).github)).core).toEqual({
      kind: "other",
      type: "symlink",
    });
  });

  it("types every too-large answer: a non-base64 encoding and a 403 with too_large", async () => {
    expect((await readOver(stubGithub({ core: { kind: "no-encoding" } }).github)).core).toEqual({
      kind: "too-large",
    });
    const tooLarge = Object.assign(new Error("Forbidden"), {
      status: 403,
      response: { data: { message: "This API returns blobs up to 1 MB", errors: "too_large" } },
    });
    expect(
      (await readOver(stubGithub({ core: { kind: "error", error: tooLarge } }).github)).core,
    ).toEqual({ kind: "too-large" });
  });

  it("rethrows a request error, so the step's retry spends an attempt on it", async () => {
    const failed = Object.assign(new Error("Server Error"), { status: 500 });
    await expect(
      readOver(stubGithub({ core: { kind: "error", error: failed } }).github),
    ).rejects.toBe(failed);
    const forbidden = Object.assign(new Error("Forbidden"), { status: 403 });
    await expect(
      readOver(stubGithub({ core: { kind: "error", error: forbidden } }).github),
    ).rejects.toBe(forbidden);
  });
});

describe("readCoreSkill", () => {
  const BUMP = ".agents/skills/bump-deps/SKILL.md";

  it("reads one file at the commit, with no tree listing and no index", async () => {
    const { github, reads } = stubGithub({ core: { kind: "file", text: "Move every version." } });

    const core = await readCoreSkill({
      github,
      ref: REF,
      sha: SHA,
      runId: RUN_ID,
      agent: "build",
      corePath: BUMP,
      factory: BUNDLE,
    });

    expect(core).toEqual({ kind: "file", text: "Move every version.", source: "repo" });
    expect(reads).toEqual([`content ${BUMP}`]);
    expect(events("skills-indexed", logs.info)).toEqual([]);
  });

  it("keeps a skill the factory ships no default for missing", async () => {
    const { github } = stubGithub({ core: { kind: "missing" } });

    const core = await readCoreSkill({
      github,
      ref: REF,
      sha: SHA,
      runId: RUN_ID,
      agent: "build",
      corePath: BUMP,
      factory: BUNDLE,
    });

    expect(core).toEqual({ kind: "missing" });
    expect(events("core-skill-default", logs.info)).toEqual([]);
  });

  it("answers a missing core skill with the bundle's default, as readSkills() does", async () => {
    const { github } = stubGithub({ core: { kind: "missing" } });

    const core = await readCoreSkill({
      github,
      ref: REF,
      sha: SHA,
      runId: RUN_ID,
      agent: "build",
      corePath: CORE,
      factory: BUNDLE,
    });

    expect(core).toEqual({ kind: "file", text: BUNDLE[0]?.text, source: "factory" });
    expect(events("core-skill-default", logs.info)).toHaveLength(1);
  });
});

describe("readSkills over oxc's own layout", () => {
  /** The files under `.agents/skills/` on oxc's main, with the shadow pack's triage skill. */
  const OXC = {
    "factory-triage/SKILL.md": skillText("factory-triage"),
    "insta-snapshots/SKILL.md": skillText("insta-snapshots"),
    "migrate-oxfmt/SKILL.md": skillText("migrate-oxfmt"),
    "migrate-oxlint/SKILL.md": skillText("migrate-oxlint"),
    "migrate-oxlint/references/react-compiler.md": "# React Compiler\n",
    "oxc-playground-url/SKILL.md": skillText("oxc-playground-url"),
    "oxc-playground-url/scripts/decode.mjs": "export {};\n",
    "oxc-playground-url/scripts/encode.mjs": "export {};\n",
    "performance-lint-rules/SKILL.md": skillText("performance-lint-rules"),
    "pr-writer/SKILL.md": skillText("pr-writer"),
    "triage-bot-pr-writer/SKILL.md": skillText("triage-bot-pr-writer"),
    "triage/SKILL.md": skillText("triage"),
    "triage/reproduce.md": "# Reproduce\n",
  };
  const CONFIG = {
    corePaths: [".agents/skills/factory-triage/SKILL.md"],
    factory: [],
  };
  const OFFERED = [
    "insta-snapshots",
    "migrate-oxfmt",
    "migrate-oxlint",
    "oxc-playground-url",
    "performance-lint-rules",
    "pr-writer",
    "triage-bot-pr-writer",
  ];

  it("offers every agent the flat skills, and neither triage skill", async () => {
    const paths = {
      build: CORE,
      review: ".agents/skills/review/SKILL.md",
      triage: ".agents/skills/factory-triage/SKILL.md",
    } as const;
    for (const agent of ["build", "review", "triage"] as const) {
      const { github, reads } = stubGithub({ extras: OXC });
      const read = await readOver(github, { ...CONFIG, agent, corePath: paths[agent] });
      expect(read.index.map((entry) => entry.name)).toEqual(OFFERED);
      expect(read.leftOut).toEqual([]);
      expect(reads.filter((one) => one.startsWith("blob ")).sort()).toEqual(
        OFFERED.map((name) => `blob blob-${name}/SKILL.md`),
      );
    }
    expect(logs.warn).toEqual([]);
  });

  it("knows which skills have files of their own", async () => {
    const read = await readOver(stubGithub({ extras: OXC }).github, CONFIG);
    const folders = Object.values(read.skills).flatMap((skill) => skill.folder ?? []);
    expect(folders.sort()).toEqual([
      ".agents/skills/migrate-oxlint",
      ".agents/skills/oxc-playground-url",
    ]);
  });
});

describe("readSkills with a core skill in a folder of its own", () => {
  const OWN = ".agents/skills/factory-triage/SKILL.md";
  const TRIAGE_BUNDLE: readonly SkillFile[] = [
    { path: ".agents/skills/triage/SKILL.md", text: skillText("triage"), source: "factory" },
  ];

  it("reads that file as the core, and never the default folder's SKILL.md as an extra", async () => {
    const { github, reads } = stubGithub({
      core: { kind: "file", text: skillText("factory-triage", "The factory's own triage.") },
      extras: {
        "triage/SKILL.md": skillText("triage", "Another bot's skill."),
        "factory-triage/SKILL.md": skillText("factory-triage", "The factory's own triage."),
        "triage/lint/SKILL.md": skillText("lint"),
      },
    });

    const read = await readOver(github, { agent: "triage", corePath: OWN });

    expect(reads[0]).toBe(`content ${OWN}`);
    expect(read.core).toEqual({
      kind: "file",
      text: skillText("factory-triage", "The factory's own triage."),
      source: "repo",
    });
    expect(read.index.map((entry) => entry.name)).toEqual(["lint"]);
  });

  it("does not fall back to the default skill when the named folder has no SKILL.md", async () => {
    const { github } = stubGithub({ core: { kind: "missing" } });

    const read = await readOver(github, {
      agent: "triage",
      corePath: OWN,
      factory: TRIAGE_BUNDLE,
    });

    expect(read.core).toEqual({ kind: "missing" });
    expect(events("core-skill-default", logs.info)).toEqual([]);
  });
});

describe("coreSkillFailure", () => {
  /** The message a run failed with before this module: the words must not change. */
  function message(core: Exclude<CoreSkillRead, { kind: "file" }>): string {
    return coreSkillFailure(CORE, core);
  }

  it("names each failure as the run always has", () => {
    expect(message({ kind: "missing" })).toBe(
      `${CORE} not found in the repository. Commit a skill there that tells the agent what to do.`,
    );
    expect(message({ kind: "empty" })).toBe(
      `${CORE} is empty. Commit a skill there that tells the agent what to do.`,
    );
    expect(message({ kind: "other", type: "dir" })).toBe(
      `${CORE} is a directory, not a file. Commit the skill as a regular file.`,
    );
    expect(message({ kind: "other", type: "symlink" })).toBe(
      `${CORE} is a symlink, not a file. Commit the skill as a regular file.`,
    );
    expect(message({ kind: "too-large" })).toBe(
      `${CORE} is over 1 MB, too large for the GitHub contents API.`,
    );
  });
});
