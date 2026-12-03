import { describe, expect, it } from "vite-plus/test";
import {
  choosePullRequest,
  describeChanges,
  fileMode,
  isUnsupportedModeError,
  policyViolations,
  treeEntries,
} from "./changes.ts";
import type { FileChange } from "./github.ts";
import { isBumpDepsForbiddenPath } from "./protected.ts";

const files: FileChange[] = [
  { path: "package.json", contentBase64: "e30K", mode: "100644" },
  { path: "scripts/run.sh", contentBase64: "ZWNobwo=", mode: "100755" },
  { path: "link", contentBase64: "dGFyZ2V0", mode: "120000" },
  { path: ".agents/skills/bump-deps/SKILL.md", contentBase64: null, mode: "100644" },
  { path: "old.sh", contentBase64: null, mode: "100755" },
];

describe("change pipeline", () => {
  it("keeps files, executables and symbolic links, and refuses submodules", () => {
    const entry = { path: "x", oldMode: null, blob: "a".repeat(40) };
    expect(fileMode({ ...entry, newMode: "100755" })).toBe("100755");
    expect(fileMode({ ...entry, newMode: "120000" })).toBe("120000");
    expect(() => fileMode({ ...entry, newMode: "160000" })).toThrow(/mode 160000/);
  });

  it("gives a deleted path the mode it had, and refuses deleting or replacing a submodule", () => {
    const deleted = { path: "x", newMode: null, blob: null };
    expect(fileMode({ ...deleted, oldMode: "100644" })).toBe("100644");
    expect(fileMode({ ...deleted, oldMode: "120000" })).toBe("120000");
    expect(() => fileMode({ ...deleted, oldMode: "160000" })).toThrow(/mode 160000/);
    expect(() =>
      fileMode({ path: "x", oldMode: "160000", newMode: "100644", blob: "a".repeat(40) }),
    ).toThrow(/mode 160000/);
  });

  it("tells its refusal from other errors, after a trip over RPC", () => {
    let refusal: unknown;
    try {
      fileMode({ path: "x", oldMode: null, newMode: "160000", blob: "a".repeat(40) });
    } catch (error) {
      refusal = error;
    }
    expect(isUnsupportedModeError(refusal)).toBe(true);
    expect(isUnsupportedModeError(new Error((refusal as Error).message))).toBe(true);
    expect(isUnsupportedModeError(new Error("Sandbox is not running"))).toBe(false);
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
      { path: "old.sh", mode: "100755", type: "blob", sha: null },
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
      "D old.sh",
    ]);
  });
});

describe("choosePullRequest", () => {
  const bot = "oxc-factory[bot]";
  const pull = (number: number, login: string | null) => ({
    number,
    user: login === null ? null : { login },
  });

  it("picks the App's own open pull request", () => {
    expect(choosePullRequest([pull(1, bot)], bot)).toEqual({ kind: "ours", pull: pull(1, bot) });
  });

  it("finds none when nothing is open", () => {
    expect(choosePullRequest([], bot)).toEqual({ kind: "none" });
  });

  it("refuses someone else's pull request", () => {
    expect(choosePullRequest([pull(2, "octocat")], bot)).toEqual({
      kind: "theirs",
      pull: pull(2, "octocat"),
    });
  });

  it("refuses when someone else's is open beside the App's, in either order", () => {
    // pulls.list sorts newest first, so a person's pull request can come before the App's.
    for (const open of [
      [pull(3, "octocat"), pull(1, bot)],
      [pull(1, bot), pull(3, "octocat")],
    ]) {
      expect(choosePullRequest(open, bot)).toEqual({ kind: "theirs", pull: pull(3, "octocat") });
    }
  });

  it("counts a pull request from a deleted account as someone else's", () => {
    expect(choosePullRequest([pull(4, null)], bot).kind).toBe("theirs");
  });

  it("does not match the App's login by prefix or case", () => {
    expect(choosePullRequest([pull(5, "oxc-factory")], bot).kind).toBe("theirs");
    expect(choosePullRequest([pull(6, "OXC-factory[bot]")], bot).kind).toBe("theirs");
  });
});
