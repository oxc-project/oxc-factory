import { describe, expect, it } from "vite-plus/test";
import { GITHUB_COMMITTER, type ListedCommit } from "../changes.ts";
import {
  approvalCommitOf,
  approvedTreeProblem,
  boardHistoryProblem,
  isOwnRevision,
  planBranch,
  statusText,
} from "./branch.ts";
import type { BuildStatus } from "./status.ts";

const BOT = "oxc-captain[bot]";

function commit(
  sha: string,
  parents: string[],
  overrides: Partial<ListedCommit> = {},
): ListedCommit {
  return {
    sha,
    author: { login: BOT },
    committer: { login: GITHUB_COMMITTER },
    commit: { verification: { verified: true } },
    parents: parents.map((parent) => ({ sha: parent })),
    ...overrides,
  };
}

describe("planBranch", () => {
  it("names the issue's board branch", () => {
    expect(planBranch(42)).toBe("factory/plan-42");
  });
});

describe("boardHistoryProblem", () => {
  it("accepts a linear history of the App's commits from a root", () => {
    expect(
      boardHistoryProblem([commit("c", ["b"]), commit("b", ["a"]), commit("a", [])], BOT, true),
    ).toBeNull();
    expect(boardHistoryProblem([commit("a", [])], BOT, true)).toBeNull();
  });

  it("refuses another author, an unsigned commit or one a person committed", () => {
    expect(
      boardHistoryProblem(
        [commit("b", ["a"], { author: { login: "bob" } }), commit("a", [])],
        BOT,
        true,
      ),
    ).toContain("b is not");
    expect(
      boardHistoryProblem(
        [commit("a", [], { commit: { verification: { verified: false } } })],
        BOT,
        true,
      ),
    ).toContain("a is not");
    expect(
      boardHistoryProblem([commit("a", [], { committer: { login: "bob" } })], BOT, true),
    ).toContain("a is not");
    expect(boardHistoryProblem([commit("a", [], { author: null })], BOT, true)).toContain(
      "a is not",
    );
  });

  it("refuses merges, gaps and a root with a parent", () => {
    expect(boardHistoryProblem([commit("c", ["b", "x"]), commit("b", [])], BOT, true)).toContain(
      "only parent",
    );
    expect(boardHistoryProblem([commit("c", ["x"]), commit("b", [])], BOT, true)).toContain(
      "only parent",
    );
    // A branch off the default branch: its oldest listed commit has a parent.
    expect(boardHistoryProblem([commit("b", ["a"]), commit("a", ["main"])], BOT, true)).toContain(
      "has a parent",
    );
    expect(boardHistoryProblem([commit("b", ["a"]), commit("a", ["z"])], BOT, false)).toContain(
      "more than",
    );
    expect(boardHistoryProblem([], BOT, true)).not.toBeNull();
  });
});

describe("isOwnRevision", () => {
  const tree = "t".repeat(40);
  const parent = "p".repeat(40);

  it("takes the tip a retried step already wrote, on top of the tip it read before", () => {
    expect(isOwnRevision({ parents: [parent], tree }, { parent, tree })).toBe(true);
    expect(isOwnRevision({ parents: [], tree }, { parent: null, tree })).toBe(true);
  });

  it("refuses another tree, another parent, a merge or a root where a parent was expected", () => {
    expect(isOwnRevision({ parents: [parent], tree: "u".repeat(40) }, { parent, tree })).toBe(
      false,
    );
    expect(isOwnRevision({ parents: ["q".repeat(40)], tree }, { parent, tree })).toBe(false);
    expect(isOwnRevision({ parents: [parent, parent], tree }, { parent, tree })).toBe(false);
    expect(isOwnRevision({ parents: [], tree }, { parent, tree })).toBe(false);
    expect(isOwnRevision({ parents: [parent], tree }, { parent: null, tree })).toBe(false);
  });
});

describe("approvalCommitOf", () => {
  it("finds the approved commit's child in the history", () => {
    expect(approvalCommitOf(["d", "c", "b", "a"], "b")).toBe("c");
    expect(approvalCommitOf(["c", "b"], "b")).toBe("c");
  });

  it("finds none for the tip or a commit not in the history", () => {
    expect(approvalCommitOf(["c", "b"], "c")).toBeNull();
    expect(approvalCommitOf(["c", "b"], "x")).toBeNull();
  });
});

describe("approvedTreeProblem", () => {
  const files = (entries: Record<string, string>) => new Map(Object.entries(entries));
  const approved = files({ "board.json": "B" });
  const approval = files({ "board.json": "B", "approval.json": "A" });

  it("accepts the approval commit as the tip, and a tip with the scheduler's status", () => {
    expect(approvedTreeProblem({ approved, approval, tip: approval })).toBeNull();
    const tip = files({ "board.json": "B", "approval.json": "A", "status.json": "S" });
    expect(approvedTreeProblem({ approved, approval, tip })).toBeNull();
  });

  it("refuses a board or approval changed since the approval", () => {
    const board = files({ "board.json": "B2", "approval.json": "A", "status.json": "S" });
    expect(approvedTreeProblem({ approved, approval, tip: board })).toContain("board.json changed");
    const record = files({ "board.json": "B", "approval.json": "A2" });
    expect(approvedTreeProblem({ approved, approval, tip: record })).toContain(
      "approval.json changed",
    );
    const replanned = files({ "board.json": "B", "approval.json": "A2" });
    expect(approvedTreeProblem({ approved, approval: replanned, tip: replanned })).toBeNull();
    const moved = files({ "board.json": "B2", "approval.json": "A" });
    expect(approvedTreeProblem({ approved, approval: moved, tip: moved })).toContain(
      "the approval commit changed board.json",
    );
  });

  it("refuses trees the factory does not write", () => {
    const extra = files({ "board.json": "B", "approval.json": "A", "README.md": "R" });
    expect(approvedTreeProblem({ approved, approval, tip: extra })).toContain("README.md");
    const gone = files({ "board.json": "B", "status.json": "S" });
    expect(approvedTreeProblem({ approved, approval, tip: gone })).toContain("without");
    expect(approvedTreeProblem({ approved: approval, approval, tip: approval })).toContain(
      "the approved commit holds",
    );
    const noRecord = files({ "board.json": "B", "status.json": "S" });
    expect(approvedTreeProblem({ approved, approval: noRecord, tip: approval })).toContain(
      "the approval commit holds",
    );
    // A tree entry that is not a regular file is listed under a name the factory never writes.
    const link = files({ "board.json": "B", "approval.json": "A", "(blob status.json)": "" });
    expect(approvedTreeProblem({ approved, approval, tip: link })).toContain("never writes");
  });
});

describe("statusText", () => {
  it("writes the same text for the same status, ending in a newline", () => {
    const status: BuildStatus = {
      version: 1,
      board_sha: "a".repeat(40),
      state: "building",
      stopped: null,
      sandbox_ms: 0,
      budget_ms: 1,
      handled_resume: null,
      tasks: [],
    };
    expect(statusText(status)).toBe(statusText(structuredClone(status)));
    expect(statusText(status).endsWith("}\n")).toBe(true);
    expect(JSON.parse(statusText(status))).toEqual(status);
  });
});
