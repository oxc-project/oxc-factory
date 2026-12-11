import { describe, expect, it } from "vite-plus/test";
import { GITHUB_COMMITTER, type ListedCommit } from "../changes.ts";
import type { Octokit } from "../github.ts";
import { NO_POLICY } from "../policy.ts";
import { recommendedAnswers } from "./answers.ts";
import { validatePlan } from "./board.ts";
import {
  MAX_REVISIONS,
  approvalCommitOf,
  approvedTreeProblem,
  boardHistoryProblem,
  isOwnRevision,
  planBranch,
  readHistory,
  statusText,
  writeStatus,
  type ApprovedBranch,
} from "./branch.ts";
import { initialStatus, type BuildStatus } from "./status.ts";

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

  it("writes the same text whatever order the keys were built in", () => {
    const task = {
      id: "t01",
      state: "waiting",
      attempt: 0,
      failures: 0,
      fix_rounds: 0,
      conflict_rounds: 0,
      fix_cause: null,
      pr: null,
      head: null,
      reason: null,
    } as const;
    const status: BuildStatus = {
      version: 1,
      board_sha: "a".repeat(40),
      state: "building",
      stopped: null,
      sandbox_ms: 0,
      budget_ms: 1,
      handled_resume: null,
      tasks: [task],
    };
    const reversed = (value: object) =>
      Object.fromEntries(Object.entries(value).reverse()) as Record<string, unknown>;
    const rebuilt = { ...reversed(status), tasks: [reversed(task)] } as unknown as BuildStatus;
    expect(Object.keys(rebuilt)).not.toEqual(Object.keys(status));
    expect(statusText(rebuilt)).toBe(statusText(status));
  });
});

/** A GitHub client whose `listCommits` serves `total` commits, a linear history, in pages. */
function historyClient(total: number): { github: Octokit; tip: string; pages: number[] } {
  const sha = (index: number) => index.toString(16).padStart(40, "0");
  const pages: number[] = [];
  const github = {
    rest: {
      repos: {
        listCommits: async ({ page, per_page }: { page: number; per_page: number }) => {
          pages.push(page);
          const start = (page - 1) * per_page;
          const data = [];
          for (let index = start; index < Math.min(total, start + per_page); index++) {
            data.push(commit(sha(index), index + 1 < total ? [sha(index + 1)] : []));
          }
          return { data };
        },
      },
    },
  } as unknown as Octokit;
  return { github, tip: sha(0), pages };
}

describe("readHistory", () => {
  const ref = { owner: "o", repo: "r" };

  it("reads a history of exactly MAX_REVISIONS commits as complete", async () => {
    const { github, tip } = historyClient(MAX_REVISIONS);
    const { commits, complete } = await readHistory(github, ref, 42, tip);
    expect(complete).toBe(true);
    expect(commits).toHaveLength(MAX_REVISIONS);
    expect(boardHistoryProblem(commits, BOT, complete)).toBeNull();
  });

  it("refuses a history one commit longer than MAX_REVISIONS", async () => {
    const { github, tip } = historyClient(MAX_REVISIONS + 1);
    const { commits, complete } = await readHistory(github, ref, 42, tip);
    expect(complete).toBe(false);
    expect(commits).toHaveLength(MAX_REVISIONS);
    expect(boardHistoryProblem(commits, BOT, complete)).toContain("more than");
  });

  it("stops at the first short page", async () => {
    const { github, tip, pages } = historyClient(3);
    expect(await readHistory(github, ref, 42, tip)).toMatchObject({ complete: true });
    expect(pages).toEqual([1]);
  });
});

describe("writeStatus", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };
  const approvedSha = "c".repeat(40);

  function boardText(issue: number, ids: string[]): string {
    const result = validatePlan(
      {
        summary: "A plan.",
        tasks: ids.map((id) => ({
          id,
          title: `Task ${id}`,
          depends_on: [],
          files: [`docs/${id}/`],
          brief: "Do it.",
          done: ["it works"],
          size: "S",
        })),
        questions: [],
        out_of_scope: [],
      },
      NO_POLICY,
    );
    if (!result.ok) throw new Error(result.errors.join("; "));
    return JSON.stringify({
      version: 1,
      repo: "oxc-project/oxc-factory",
      issue,
      direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
      base_sha: "b".repeat(40),
      plan_run: "plan-42-x",
      planned_at: "2026-12-04T00:00:00Z",
      ...result.plan,
      answers: recommendedAnswers(result.plan.questions, "2026-12-04T00:00:00Z"),
      replan: false,
      answers_read_through: 0,
    });
  }

  function read(board: string): ApprovedBranch {
    return {
      tip: "d".repeat(40),
      approvedSha,
      approvalCommit: "e".repeat(40),
      board,
      approval: JSON.stringify({
        approved_sha: approvedSha,
        by: "alice",
        event_id: 7,
        at: "2026-12-04T01:00:00Z",
      }),
      status: null,
      boardBlob: "1".repeat(40),
      approvalBlob: "2".repeat(40),
    };
  }

  // Any write would go through createTree first.
  const github = {
    rest: {
      git: {
        createTree: () => {
          throw new Error("wrote");
        },
      },
    },
  } as unknown as Octokit;

  function write(board: string, status: BuildStatus) {
    return writeStatus(github, ref, {
      repositoryId: "R_1",
      issue: 42,
      read: read(board),
      parent: "d".repeat(40),
      policy: NO_POLICY,
      status,
      message: "Update status",
    });
  }

  it("checks the status against the board.json it is committed beside", async () => {
    const committed = boardText(42, ["t01", "t02"]);
    const other = JSON.parse(boardText(42, ["t01"]));
    const status = initialStatus(other, approvedSha, 1000);
    // A status that fits another board, but not the committed one, is refused before any write.
    await expect(write(committed, status)).rejects.toThrow(/Refusing to write status\.json/);
    // One that fits the committed board gets as far as writing.
    const fits = initialStatus(JSON.parse(committed), approvedSha, 1000);
    await expect(write(committed, fits)).rejects.toThrow("wrote");
  });

  it("refuses when the committed board.json is not this issue's", async () => {
    const committed = boardText(7, ["t01"]);
    const status = initialStatus(JSON.parse(committed), approvedSha, 1000);
    await expect(write(committed, status)).rejects.toThrow(/is for oxc-project\/oxc-factory#7/);
  });
});
