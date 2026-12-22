import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Octokit } from "./github.ts";
import { MAX_GUIDE_BYTES } from "./guides.ts";
import { readGuides } from "./guides-read.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

let info: Record<string, unknown>[];
let warn: Record<string, unknown>[];

beforeEach(() => {
  info = [];
  warn = [];
  vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
    info.push(entry as Record<string, unknown>);
  });
  vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
    warn.push(entry as Record<string, unknown>);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A stub GitHub over one commit's files, by path: their text, or a size with no text. */
function stubGithub(files: Readonly<Record<string, string | number>>, truncated = false) {
  const reads: string[] = [];
  const fake = {
    rest: {
      git: {
        getTree: async ({ tree_sha, recursive }: { tree_sha: string; recursive?: string }) => {
          reads.push(`tree ${tree_sha}${recursive === "1" ? " recursive" : ""}`);
          const tree = Object.entries(files).map(([path, value]) => ({
            path,
            mode: "100644",
            type: "blob",
            sha: `blob-${path}`,
            size: typeof value === "number" ? value : value.length,
          }));
          return { data: { truncated, tree } };
        },
        getBlob: async ({ file_sha }: { file_sha: string }) => {
          reads.push(`blob ${file_sha}`);
          return { data: { content: btoa(String(files[file_sha.slice("blob-".length)])) } };
        },
      },
    },
  };
  return { github: fake as unknown as Octokit, reads };
}

function read(github: Octokit) {
  return readGuides({
    github,
    ref: { owner: "oxc-project", repo: "oxc" },
    sha: SHA,
    runId: "run-1",
  });
}

describe("readGuides", () => {
  it("reads every guide at the commit, and logs the paths without a text", async () => {
    const { github, reads } = stubGithub({
      "AGENTS.md": "Root.",
      "crates/oxc_linter/AGENTS.md": "Linter.",
      "crates/oxc_linter/src/lib.rs": "code",
    });
    expect(await read(github)).toEqual([
      { path: "AGENTS.md", bytes: 5, text: "Root." },
      { path: "crates/oxc_linter/AGENTS.md", bytes: 7, text: "Linter." },
    ]);
    expect(reads).toEqual([
      `tree ${SHA} recursive`,
      "blob blob-AGENTS.md",
      "blob blob-crates/oxc_linter/AGENTS.md",
    ]);
    expect(info).toHaveLength(1);
    expect(info[0]).toMatchObject({
      event: "guides-read",
      at: SHA,
      paths: ["AGENTS.md", "crates/oxc_linter/AGENTS.md"],
      sizes: [5, 7],
    });
    expect(JSON.stringify(info)).not.toContain("Linter.");
    expect(warn).toEqual([]);
  });

  it("never downloads a guide over the limit, and warns with why", async () => {
    const { github, reads } = stubGithub({ "AGENTS.md": MAX_GUIDE_BYTES + 1 });
    expect(await read(github)).toEqual([
      {
        path: "AGENTS.md",
        bytes: MAX_GUIDE_BYTES + 1,
        text: null,
        problem: "over the 32 KB guide limit",
      },
    ]);
    expect(reads).toEqual([`tree ${SHA} recursive`]);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatchObject({
      event: "guide-left-out",
      path: "AGENTS.md",
      reason: "over the 32 KB guide limit",
    });
  });

  it("goes on with what a cut listing holds, and warns", async () => {
    const { github } = stubGithub({ "AGENTS.md": "Root." }, true);
    expect((await read(github)).map((guide) => guide.path)).toEqual(["AGENTS.md"]);
    expect(warn[0]).toMatchObject({
      event: "guide-left-out",
      reason: "the tree is too large to list whole",
    });
  });
});
