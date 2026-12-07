import { describe, expect, it } from "vite-plus/test";
import { GITHUB_COMMITTER, type ListedCommit } from "../changes.ts";
import { boardHistoryProblem, isOwnRevision, planBranch } from "./branch.ts";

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
