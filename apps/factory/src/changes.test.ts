import { describe, expect, it } from "vite-plus/test";
import {
  branchState,
  describeChanges,
  fileMode,
  foreignCommits,
  policyViolations,
  treeEntries,
} from "./changes.ts";
import type { FileChange, Octokit } from "./github.ts";
import { isBumpDepsForbiddenPath } from "./protected.ts";

const files: FileChange[] = [
  { path: "package.json", contentBase64: "e30K", mode: "100644" },
  { path: "scripts/run.sh", contentBase64: "ZWNobwo=", mode: "100755" },
  { path: "link", contentBase64: "dGFyZ2V0", mode: "120000" },
  { path: ".agents/skills/bump-deps/SKILL.md", contentBase64: null, mode: null },
];

describe("change pipeline", () => {
  it("keeps files, executables and symbolic links, and refuses submodules", () => {
    const entry = { path: "x", oldMode: null, blob: "a".repeat(40) };
    expect(fileMode({ ...entry, newMode: "100755" })).toBe("100755");
    expect(fileMode({ ...entry, newMode: "120000" })).toBe("120000");
    expect(fileMode({ ...entry, newMode: null, blob: null })).toBe(null);
    expect(() => fileMode({ ...entry, newMode: "160000" })).toThrow(/mode 160000/);
  });

  it("writes each file's mode and deletes with a null sha", () => {
    const blobs = new Map([
      ["package.json", "1"],
      ["scripts/run.sh", "2"],
      ["link", "3"],
    ]);
    expect(treeEntries(files, blobs)).toEqual([
      { path: "package.json", mode: "100644", type: "blob", sha: "1" },
      { path: "scripts/run.sh", mode: "100755", type: "blob", sha: "2" },
      { path: "link", mode: "120000", type: "blob", sha: "3" },
      { path: ".agents/skills/bump-deps/SKILL.md", mode: "100644", type: "blob", sha: null },
    ]);
    expect(() => treeEntries(files, new Map())).toThrow(/No blob/);
  });

  it("lists the paths a policy rejects, deletions included", () => {
    expect(policyViolations(files, isBumpDepsForbiddenPath)).toEqual([
      "D .agents/skills/bump-deps/SKILL.md",
    ]);
    expect(policyViolations(files.slice(0, 3), isBumpDepsForbiddenPath)).toEqual([]);
  });

  it("describes changes for the log", () => {
    expect(describeChanges(files)).toEqual([
      "package.json",
      "scripts/run.sh (100755)",
      "link (120000)",
      "D .agents/skills/bump-deps/SKILL.md",
    ]);
  });

  it("finds the commits on a branch that the App did not make", () => {
    const bot = "factory[bot]";
    const signed = { verification: { verified: true } };
    const mine = {
      sha: "a",
      author: { login: bot },
      committer: { login: "web-flow" },
      commit: signed,
    };
    expect(foreignCommits([mine], 1, bot)).toEqual([]);
    expect(
      foreignCommits(
        [
          mine,
          { ...mine, sha: "b", author: { login: "someone" } },
          { ...mine, sha: "c", author: null },
          // Amended or rebased by someone else, who kept the App as the author.
          { ...mine, sha: "d", committer: { login: "someone" } },
          { ...mine, sha: "e", commit: { verification: { verified: false } } },
          { ...mine, sha: "f", commit: {} },
        ],
        6,
        bot,
      ),
    ).toEqual(["b", "c", "d", "e", "f"]);
    // Commits GitHub did not list are never assumed to be the App's.
    expect(foreignCommits([mine], 300, bot)).toEqual(["299 commits not listed"]);
  });

  describe("branchState", () => {
    const repo = { owner: "o", repo: "r" };
    const options = { branch: "factory/triage-1", base: "main", botLogin: "factory[bot]" };
    const notFound = () => Promise.reject(Object.assign(new Error("Not Found"), { status: 404 }));
    // Only the two calls branchState makes; anything else fails the test.
    const github = (getRef: () => Promise<unknown>, compare: () => Promise<unknown>) =>
      ({
        rest: { git: { getRef }, repos: { compareCommitsWithBasehead: compare } },
      }) as unknown as Octokit;

    it("finds no commits on a branch that does not exist", async () => {
      const compare = () => Promise.reject(new Error("compare called"));
      expect(await branchState(github(notFound, compare), repo, options)).toEqual({
        tip: null,
        foreign: [],
      });
    });

    it("counts a branch with no history in common with the base as foreign", async () => {
      const tip = "c".repeat(40);
      const getRef = () => Promise.resolve({ data: { object: { sha: tip } } });
      expect(await branchState(github(getRef, notFound), repo, options)).toEqual({
        tip,
        foreign: [`${tip} (no history in common with main)`],
      });
    });
  });
});
