import { describe, expect, it } from "vite-plus/test";
import { commitPlan, recreateCommits, type HistoryCommit, type HistoryFile } from "./commits.ts";
import { parseRebaseTrailer } from "./marker.ts";
import type { Octokit, RepoRef } from "../github.ts";

const BASE = "d".repeat(40);
const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
const BLOB = "e".repeat(40);
const SECOND_BLOB = "f".repeat(40);
const RUN = "rebase-43-7d2f0a";
const AUTHOR = { name: "An Author", email: "author@example.com", date: "2026-01-02T03:04:05Z" };

function commit(
  sha: string,
  parent: string,
  files: readonly HistoryFile[] = [],
  message = "A commit",
): HistoryCommit {
  return { sha, parents: [parent], author: AUTHOR, message, files };
}

const firstFiles: readonly HistoryFile[] = [
  { path: "src/a.ts", oldMode: null, newMode: "100644", blob: BLOB, contentBase64: "YWE=" },
  { path: "run.sh", oldMode: null, newMode: "100755", blob: BLOB, contentBase64: "ZWNobwo=" },
  { path: "link", oldMode: null, newMode: "120000", blob: BLOB, contentBase64: "dGFyZ2V0" },
];
const secondFiles: readonly HistoryFile[] = [
  {
    path: "src/a.ts",
    oldMode: "100644",
    newMode: "100644",
    blob: SECOND_BLOB,
    contentBase64: "YWIK",
  },
  // A symbolic link replaced by a file.
  {
    path: "link",
    oldMode: "120000",
    newMode: "100644",
    blob: SECOND_BLOB,
    contentBase64: "eA==",
  },
  { path: "old.ts", oldMode: "100644", newMode: null, blob: null, contentBase64: null },
];
const history = [
  commit(FIRST, BASE, firstFiles, "First\n\nIts body."),
  commit(SECOND, FIRST, secondFiles, "Second"),
];

describe("commit plan", () => {
  it("runs from the base, in order, keeping each commit's author, date and message", () => {
    const plan = commitPlan(history, { base: BASE, runId: RUN });
    expect(plan.base).toBe(BASE);
    expect(plan.commits.map((entry) => entry.message)).toEqual([
      "First\n\nIts body.",
      `Second\n\nFactory-Rebase: ${RUN}\n`,
    ]);
    expect(plan.commits.map((entry) => entry.author)).toEqual([AUTHOR, AUTHOR]);
  });

  it("names the rebase run on the head commit only", () => {
    const plan = commitPlan(history, { base: BASE, runId: RUN });
    expect(parseRebaseTrailer(plan.commits[0].message)).toBeNull();
    expect(parseRebaseTrailer(plan.commits[1].message)).toBe(RUN);
  });

  it("writes each commit's files as the Git Data API takes them", () => {
    const plan = commitPlan(history, { base: BASE, runId: RUN });
    expect(plan.commits[0].files).toEqual([
      { path: "src/a.ts", contentBase64: "YWE=", mode: "100644" },
      { path: "run.sh", contentBase64: "ZWNobwo=", mode: "100755" },
      { path: "link", contentBase64: "dGFyZ2V0", mode: "120000" },
    ]);
    expect(plan.commits[1].files).toEqual([
      { path: "src/a.ts", contentBase64: "YWIK", mode: "100644" },
      { path: "link", contentBase64: "eA==", mode: "100644", wasLink: true },
      { path: "old.ts", contentBase64: null, mode: "100644" },
    ]);
  });

  it("refuses a merge commit", () => {
    const merge = { ...commit(SECOND, FIRST), parents: [FIRST, BASE] };
    expect(() => commitPlan([commit(FIRST, BASE), merge], { base: BASE, runId: RUN })).toThrow(
      /2 parents/,
    );
  });

  it("refuses a history that does not run from the base, parent by parent", () => {
    // The first commit does not sit on the base.
    expect(() => commitPlan([commit(FIRST, SECOND)], { base: BASE, runId: RUN })).toThrow(
      /sits on/,
    );
    // The second skips the first.
    expect(() =>
      commitPlan([commit(FIRST, BASE), commit(SECOND, BASE)], { base: BASE, runId: RUN }),
    ).toThrow(/sits on/);
    // A root commit has no parent to recreate on.
    expect(() =>
      commitPlan([{ ...commit(FIRST, BASE), parents: [] }], { base: BASE, runId: RUN }),
    ).toThrow(/0 parents/);
  });

  it("refuses a change the factory does not commit, a submodule among them", () => {
    const submodule: HistoryFile = {
      path: "vendor/lib",
      oldMode: null,
      newMode: "160000",
      blob: "c".repeat(40),
      contentBase64: null,
    };
    expect(() =>
      commitPlan([commit(FIRST, BASE, [submodule])], { base: BASE, runId: RUN }),
    ).toThrow(/160000/);
  });
});

describe("recreateCommits", () => {
  const ref: RepoRef = { owner: "oxc-project", repo: "oxc-factory" };
  const plan = commitPlan(history, { base: BASE, runId: RUN });

  /** An Octokit that records what the pipeline calls, returning deterministic shas. */
  function mockGithub() {
    const blobs: string[] = [];
    const trees: { baseTree: string; entries: unknown }[] = [];
    const commits: Record<string, unknown>[] = [];
    let readBase: string | undefined;
    const github = {
      rest: {
        git: {
          createBlob: async ({ content }: { content: string }) => {
            blobs.push(content);
            return { data: { sha: `blob-${blobs.length}` } };
          },
          getCommit: async ({ commit_sha }: { commit_sha: string }) => {
            readBase = commit_sha;
            return { data: { tree: { sha: "base-tree" } } };
          },
          createTree: async ({ base_tree, tree }: { base_tree: string; tree: unknown }) => {
            trees.push({ baseTree: base_tree, entries: tree });
            return { data: { sha: `tree-${trees.length}` } };
          },
          createCommit: async (args: Record<string, unknown>) => {
            commits.push(args);
            return {
              data: { sha: `commit-${commits.length}`, tree: { sha: `tree-${trees.length}` } },
            };
          },
        },
      },
    } as unknown as Octokit;
    return { github, blobs, trees, commits, base: () => readBase };
  }

  it("recreates each commit on the previous one, the first on the base, in order", async () => {
    const mock = mockGithub();
    expect(await recreateCommits(mock.github, ref, plan)).toEqual(["commit-1", "commit-2"]);
    expect(mock.base()).toBe(BASE);
    // A tree per commit, over the previous commit's tree: the base's for the first.
    expect(mock.trees.map((tree) => tree.baseTree)).toEqual(["base-tree", "tree-1"]);
    expect(mock.commits.map((args) => args.parents)).toEqual([[BASE], ["commit-1"]]);
    expect(mock.commits.map((args) => args.message)).toEqual([
      "First\n\nIts body.",
      `Second\n\nFactory-Rebase: ${RUN}\n`,
    ]);
    // The author and the author date are kept, and no committer is sent: GitHub is the committer.
    expect(mock.commits.map((args) => args.author)).toEqual([AUTHOR, AUTHOR]);
    expect(mock.commits.every((args) => !("committer" in args))).toBe(true);
  });

  it("uploads each changed file's blob, and writes modes and deletions", async () => {
    const mock = mockGithub();
    await recreateCommits(mock.github, ref, plan);
    expect(mock.blobs).toEqual(["YWE=", "ZWNobwo=", "dGFyZ2V0", "YWIK", "eA=="]);
    expect(mock.trees[0].entries).toEqual([
      { path: "src/a.ts", mode: "100644", type: "blob", sha: "blob-1" },
      { path: "run.sh", mode: "100755", type: "blob", sha: "blob-2" },
      { path: "link", mode: "120000", type: "blob", sha: "blob-3" },
    ]);
    expect(mock.trees[1].entries).toEqual([
      { path: "src/a.ts", mode: "100644", type: "blob", sha: "blob-4" },
      { path: "link", mode: "100644", type: "blob", sha: "blob-5" },
      { path: "old.ts", mode: "100644", type: "blob", sha: null },
    ]);
  });

  it("creates nothing for an empty plan", async () => {
    const mock = mockGithub();
    expect(await recreateCommits(mock.github, ref, { base: BASE, commits: [] })).toEqual([]);
    expect(mock.blobs).toEqual([]);
    expect(mock.trees).toEqual([]);
    expect(mock.commits).toEqual([]);
  });
});
