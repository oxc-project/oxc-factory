import { describe, expect, it } from "vite-plus/test";
import { GITHUB_COMMITTER, type ListedCommit } from "../changes.ts";
import type { Octokit } from "../github.ts";
import { NO_POLICY } from "../policy.ts";
import { recommendedAnswers } from "./answers.ts";
import { validatePlan, type AmendEntry, type Board } from "./board.ts";
import {
  MAX_REVISIONS,
  approvalCommitOf,
  approvedTreeProblem,
  boardHistoryProblem,
  isOwnRevision,
  planBranch,
  readApprovedBoard,
  readBoardBranch,
  readHistory,
  statusText,
  writeAmend,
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
      boardHistoryProblem([commit("c", ["b"]), commit("b", ["a"]), commit("a", [])], [BOT], true),
    ).toBeNull();
    expect(boardHistoryProblem([commit("a", [])], [BOT], true)).toBeNull();
  });

  it("refuses another author, an unsigned commit or one a person committed", () => {
    expect(
      boardHistoryProblem(
        [commit("b", ["a"], { author: { login: "bob" } }), commit("a", [])],
        [BOT],
        true,
      ),
    ).toContain("b is not");
    expect(
      boardHistoryProblem(
        [commit("a", [], { commit: { verification: { verified: false } } })],
        [BOT],
        true,
      ),
    ).toContain("a is not");
    expect(
      boardHistoryProblem([commit("a", [], { committer: { login: "bob" } })], [BOT], true),
    ).toContain("a is not");
    expect(boardHistoryProblem([commit("a", [], { author: null })], [BOT], true)).toContain(
      "a is not",
    );
  });

  it("refuses merges, gaps and a root with a parent", () => {
    expect(boardHistoryProblem([commit("c", ["b", "x"]), commit("b", [])], [BOT], true)).toContain(
      "only parent",
    );
    expect(boardHistoryProblem([commit("c", ["x"]), commit("b", [])], [BOT], true)).toContain(
      "only parent",
    );
    // A branch off the default branch: its oldest listed commit has a parent.
    expect(boardHistoryProblem([commit("b", ["a"]), commit("a", ["main"])], [BOT], true)).toContain(
      "has a parent",
    );
    expect(boardHistoryProblem([commit("b", ["a"]), commit("a", ["z"])], [BOT], false)).toContain(
      "more than",
    );
    expect(boardHistoryProblem([], [BOT], true)).not.toBeNull();
  });
});

describe("boardHistoryProblem after a switch of Apps", () => {
  /** The App the deployment acts as after the switch, and the former App that wrote the board. */
  const CURRENT = "oxc-factory[bot]";
  const FORMER = "old-factory[bot]";
  const author = { author: { login: FORMER } };
  const history = [commit("b", ["a"], author), commit("a", [], author)];

  it("refuses a former App's board when the deployment names only the current App", () => {
    // What a switch does today: every board the former App wrote stops being the factory's.
    expect(boardHistoryProblem(history, [CURRENT], true)).toContain("b is not");
  });

  it("accepts a former App's board, and one the current App wrote on since", () => {
    expect(boardHistoryProblem(history, [CURRENT, FORMER], true)).toBeNull();
    const since = [commit("c", ["b"], { author: { login: CURRENT } }), ...history];
    expect(boardHistoryProblem(since, [CURRENT, FORMER], true)).toBeNull();
  });

  it("still refuses a commit of any bot the deployment does not name", () => {
    const other = [commit("c", ["b"], { author: { login: "renovate[bot]" } }), ...history];
    expect(boardHistoryProblem(other, [CURRENT, FORMER], true)).toContain("c is not");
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

  it("accepts an amend's tip: a changed board with a status.json beside it", () => {
    const amended = files({ "board.json": "B2", "approval.json": "A", "status.json": "S" });
    expect(approvedTreeProblem({ approved, approval, tip: amended })).toBeNull();
  });

  it("refuses a board changed without a status, or an approval changed since it was recorded", () => {
    const board = files({ "board.json": "B2", "approval.json": "A" });
    expect(approvedTreeProblem({ approved, approval, tip: board })).toContain(
      "board.json changed since its approval, without a status.json beside it",
    );
    const record = files({ "board.json": "B", "approval.json": "A2" });
    expect(approvedTreeProblem({ approved, approval, tip: record })).toContain(
      "approval.json changed",
    );
    const both = files({ "board.json": "B2", "approval.json": "A2", "status.json": "S" });
    expect(approvedTreeProblem({ approved, approval, tip: both })).toContain(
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
      fix_rounds_given_back: 0,
      conflict_rounds_given_back: 0,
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
    expect(boardHistoryProblem(commits, [BOT], complete)).toBeNull();
  });

  it("refuses a history one commit longer than MAX_REVISIONS", async () => {
    const { github, tip } = historyClient(MAX_REVISIONS + 1);
    const { commits, complete } = await readHistory(github, ref, 42, tip);
    expect(complete).toBe(false);
    expect(commits).toHaveLength(MAX_REVISIONS);
    expect(boardHistoryProblem(commits, [BOT], complete)).toContain("more than");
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
      approvedBoard: board,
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

const BOARD_ISSUE = 42;
const APPROVED_SHA = "1".repeat(40);
const APPROVAL_SHA = "2".repeat(40);
const AMEND_SHA = "3".repeat(40);
const SECOND_AMEND_SHA = "4".repeat(40);

/** A board `checkBoard()` and an amend's check both accept, with `extra` on top. */
function approvedBoard(extra: Partial<Board> = {}): Board {
  const result = validatePlan(
    {
      summary: "A plan.",
      questions: [{ id: "q1", text: "Which pages?", options: ["all", "some"], recommended: "a" }],
      out_of_scope: [],
      tasks: [
        {
          id: "t01",
          title: "Task t01",
          depends_on: [],
          files: ["docs/t01/"],
          brief: "Do it.",
          done: ["it works"],
          size: "S",
        },
        {
          id: "t02",
          title: "Task t02",
          depends_on: [],
          files: ["docs/t02/"],
          brief: "Do it.",
          done: ["it works"],
          size: "S",
        },
      ],
    },
    NO_POLICY,
  );
  if (!result.ok) throw new Error(result.errors.join("; "));
  return {
    version: 1,
    repo: "oxc-project/oxc-factory",
    issue: BOARD_ISSUE,
    direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
    base_sha: "b".repeat(40),
    plan_run: "plan-42-x",
    planned_at: "2026-12-04T00:00:00Z",
    ...result.plan,
    answers: recommendedAnswers(result.plan.questions, "2026-12-04T00:00:00Z"),
    replan: false,
    answers_read_through: 0,
    ...extra,
  };
}

/** An amend entry that names `named`, as `mergeAmend()` writes it. */
function amendEntry(comment: number, named: string[]): AmendEntry {
  return {
    comment,
    by: "alice",
    run: `amend-42-${comment}`,
    record: { named, follow_ons: [], adds: [], drops: [] },
  };
}

const APPROVED_BOARD = approvedBoard();
const APPROVED_TEXT = JSON.stringify(APPROVED_BOARD, null, 2);
const APPROVAL_TEXT = JSON.stringify({
  approved_sha: APPROVED_SHA,
  by: "alice",
  event_id: 7,
  at: "2026-12-04T01:00:00Z",
});

/** `board`'s text, and the status a scheduler writes for it, which names the approved commit. */
function amended(board: Board): { text: string; status: string } {
  return {
    text: JSON.stringify(board, null, 2),
    status: statusText(initialStatus(board, APPROVED_SHA, 1000)),
  };
}

/** One commit of a fake board branch: its parents, and its files' text. */
interface FakeBranchCommit {
  sha: string;
  parents: string[];
  files: Record<string, string>;
}

/**
 * A GitHub client serving one board branch as the App wrote it: `getRef`, `listCommits`, and the
 * commits, trees and blobs `readApprovedBoard()` reads. A blob is keyed by its text, so two
 * commits holding the same text hold the same blob.
 */
function branchClient(commits: readonly FakeBranchCommit[]): Octokit {
  const bySha = new Map(commits.map((item) => [item.sha, item]));
  const blobs = new Map<string, string>();
  const blobOf = (text: string): string => {
    for (const [sha, held] of blobs) if (held === text) return sha;
    const sha = blobs.size.toString(16).padStart(40, "0");
    blobs.set(sha, text);
    return sha;
  };
  const treeOf = (commit: FakeBranchCommit) =>
    Object.entries(commit.files).map(([path, text]) => ({
      path,
      type: "blob",
      mode: "100644",
      sha: blobOf(text),
    }));
  const trees = new Map(commits.map((item) => [`tree-${item.sha}`, treeOf(item)]));
  return {
    rest: {
      git: {
        getRef: async ({ ref }: { ref: string }) => {
          const branch = ref.replace(/^heads\//, "");
          if (branch !== planBranch(BOARD_ISSUE) || commits[0] === undefined) {
            throw Object.assign(new Error("Not Found"), { status: 404 });
          }
          return { data: { object: { sha: commits[0].sha } } };
        },
        getCommit: async ({ commit_sha }: { commit_sha: string }) => {
          const commit = bySha.get(commit_sha);
          if (commit === undefined) throw new Error(`no commit ${commit_sha}`);
          return {
            data: {
              tree: { sha: `tree-${commit.sha}` },
              parents: commit.parents.map((sha) => ({ sha })),
            },
          };
        },
        getTree: async ({ tree_sha }: { tree_sha: string }) => ({
          data: { tree: trees.get(tree_sha) },
        }),
        getBlob: async ({ file_sha }: { file_sha: string }) => {
          const text = blobs.get(file_sha);
          if (text === undefined) throw new Error(`no blob ${file_sha}`);
          return {
            data: { content: btoa(String.fromCharCode(...new TextEncoder().encode(text))) },
          };
        },
      },
      repos: {
        listCommits: async ({ sha }: { sha: string }) => {
          const listed: ListedCommit[] = [];
          let current: string | undefined = sha;
          while (current !== undefined) {
            const item = bySha.get(current);
            if (item === undefined) break;
            listed.push(commit(item.sha, item.parents));
            current = item.parents[0];
          }
          return { data: listed };
        },
      },
    },
  } as unknown as Octokit;
}

/** The branch: the approved board, its approval on top, then `tip`'s own revisions. */
function approvedBranch(tip: readonly FakeBranchCommit[]): FakeBranchCommit[] {
  return [
    ...tip,
    {
      sha: APPROVAL_SHA,
      parents: [APPROVED_SHA],
      files: { "board.json": APPROVED_TEXT, "approval.json": APPROVAL_TEXT },
    },
    { sha: APPROVED_SHA, parents: [], files: { "board.json": APPROVED_TEXT } },
  ];
}

describe("readApprovedBoard", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };

  it("reads the approved board and the tip's, which are the same before an amend", async () => {
    const client = branchClient(approvedBranch([]));
    expect(await readApprovedBoard(client, ref, BOARD_ISSUE, [BOT])).toMatchObject({
      kind: "approved",
      tip: APPROVAL_SHA,
      approvedSha: APPROVED_SHA,
      board: APPROVED_TEXT,
      approvedBoard: APPROVED_TEXT,
    });
  });

  it("accepts a tip with an amend, and returns the approved board's own text", async () => {
    const change = approvedBoard({
      tasks: [{ ...APPROVED_BOARD.tasks[0]!, title: "Task t01, fixed" }, APPROVED_BOARD.tasks[1]!],
      amend: [amendEntry(10, ["t01"])],
      plans_read_through: 10,
    });
    const { text, status } = amended(change);
    const tip = {
      sha: AMEND_SHA,
      parents: [APPROVAL_SHA],
      files: { "board.json": text, "approval.json": APPROVAL_TEXT, "status.json": status },
    };
    expect(
      await readApprovedBoard(branchClient(approvedBranch([tip])), ref, BOARD_ISSUE, [BOT]),
    ).toMatchObject({
      kind: "approved",
      tip: AMEND_SHA,
      board: text,
      approvedBoard: APPROVED_TEXT,
    });
  });

  it("accepts a second amend on top of a first", async () => {
    const first = approvedBoard({
      tasks: [{ ...APPROVED_BOARD.tasks[0]!, title: "Task t01, fixed" }, APPROVED_BOARD.tasks[1]!],
      amend: [amendEntry(10, ["t01"])],
      plans_read_through: 10,
    });
    const second = approvedBoard({
      tasks: [
        { ...APPROVED_BOARD.tasks[0]!, title: "Task t01, fixed" },
        { ...APPROVED_BOARD.tasks[1]!, title: "Task t02, fixed" },
      ],
      amend: [amendEntry(10, ["t01"]), amendEntry(11, ["t02"])],
      plans_read_through: 11,
    });
    // Newest first, as the branch's history is.
    const tip = [second, first].map((board, index) => {
      const { text, status } = amended(board);
      return {
        sha: index === 0 ? SECOND_AMEND_SHA : AMEND_SHA,
        parents: [index === 0 ? AMEND_SHA : APPROVAL_SHA],
        files: { "board.json": text, "approval.json": APPROVAL_TEXT, "status.json": status },
      };
    });
    expect(
      await readApprovedBoard(branchClient(approvedBranch(tip)), ref, BOARD_ISSUE, [BOT]),
    ).toMatchObject({ kind: "approved", tip: SECOND_AMEND_SHA, board: amended(second).text });
  });

  it("refuses a tip whose untouched task, question, answer or direction pin drifted", async () => {
    const drifted = [
      // A task the record does not name.
      approvedBoard({
        tasks: [
          { ...APPROVED_BOARD.tasks[0]!, title: "Task t01, fixed" },
          APPROVED_BOARD.tasks[1]!,
        ],
      }),
      // A question reworded.
      approvedBoard({
        questions: [{ ...APPROVED_BOARD.questions[0]!, text: "Which pages, exactly?" }],
      }),
      // An answer changed.
      approvedBoard({ answers: [{ ...APPROVED_BOARD.answers[0]!, option: "b" }] }),
      // The direction pin moved.
      approvedBoard({
        direction: { ...APPROVED_BOARD.direction, sha256: "c".repeat(64) },
      }),
    ];
    for (const board of drifted) {
      const { text, status } = amended(board);
      const tip = {
        sha: AMEND_SHA,
        parents: [APPROVAL_SHA],
        files: { "board.json": text, "approval.json": APPROVAL_TEXT, "status.json": status },
      };
      const read = await readApprovedBoard(branchClient(approvedBranch([tip])), ref, BOARD_ISSUE, [
        BOT,
      ]);
      expect(read).toMatchObject({
        kind: "problem",
        problem: expect.stringContaining("is not the approved board plus its amends"),
      });
    }
  });

  it("refuses a tip that changed the board without a status.json beside it", async () => {
    const tip = {
      sha: AMEND_SHA,
      parents: [APPROVAL_SHA],
      files: {
        "board.json": amended(approvedBoard({ summary: "Another plan." })).text,
        "approval.json": APPROVAL_TEXT,
      },
    };
    expect(
      await readApprovedBoard(branchClient(approvedBranch([tip])), ref, BOARD_ISSUE, [BOT]),
    ).toEqual({
      kind: "problem",
      tip: AMEND_SHA,
      problem: expect.stringContaining("without a status.json beside it"),
    });
  });
});

describe("readBoardBranch", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };

  it("returns the previous board's approval record when the branch holds one", async () => {
    const client = branchClient(approvedBranch([]));
    expect(await readBoardBranch(client, ref, BOARD_ISSUE, [BOT])).toEqual({
      tip: APPROVAL_SHA,
      problem: null,
      board: APPROVED_TEXT,
      approved: true,
      // The record a re-plan settles the board's recommendations by, parsed as it is stored.
      approval: {
        approved_sha: APPROVED_SHA,
        by: "alice",
        event_id: 7,
        at: "2026-12-04T01:00:00Z",
      },
    });
  });

  it("returns no approval record for a board no one approved, or an unreadable approval.json", async () => {
    const unapproved = branchClient([
      { sha: APPROVED_SHA, parents: [], files: { "board.json": APPROVED_TEXT } },
    ]);
    expect(await readBoardBranch(unapproved, ref, BOARD_ISSUE, [BOT])).toMatchObject({
      tip: APPROVED_SHA,
      approved: false,
      approval: null,
    });
    const unreadable = branchClient([
      {
        sha: APPROVAL_SHA,
        parents: [APPROVED_SHA],
        files: { "board.json": APPROVED_TEXT, "approval.json": "{" },
      },
      { sha: APPROVED_SHA, parents: [], files: { "board.json": APPROVED_TEXT } },
    ]);
    expect(await readBoardBranch(unreadable, ref, BOARD_ISSUE, [BOT])).toMatchObject({
      tip: APPROVAL_SHA,
      approved: true,
      approval: null,
    });
  });
});

describe("writeAmend", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };
  const tip = "5".repeat(40);
  const parent = "5".repeat(40);

  function read(): ApprovedBranch {
    return {
      tip,
      approvedSha: APPROVED_SHA,
      approvalCommit: APPROVAL_SHA,
      board: APPROVED_TEXT,
      approvedBoard: APPROVED_TEXT,
      approval: APPROVAL_TEXT,
      status: null,
      boardBlob: "6".repeat(40),
      approvalBlob: "7".repeat(40),
    };
  }

  /** A client that records the write, so a test can read what it committed. */
  function recordingClient() {
    const calls: {
      tree?: { tree: { path: string; sha?: string; content?: string }[] };
      commit?: { message: string; tree: string; parents: string[] };
      ref?: { repositoryId: string; refUpdates: Record<string, unknown>[] };
    } = {};
    const github = {
      rest: {
        git: {
          createTree: async (args: {
            tree: { path: string; sha?: string; content?: string }[];
          }) => {
            calls.tree = args;
            return { data: { sha: "8".repeat(40) } };
          },
          getCommit: async () => ({
            data: { tree: { sha: "9".repeat(40) }, parents: [{ sha: parent }] },
          }),
          createCommit: async (args: { message: string; tree: string; parents: string[] }) => {
            calls.commit = args;
            return { data: { sha: "a".repeat(40) } };
          },
        },
      },
      graphql: async (
        _query: string,
        variables: { repositoryId: string; refUpdates: Record<string, unknown>[] },
      ) => {
        calls.ref = variables;
        return {};
      },
    } as unknown as Octokit;
    return { github, calls };
  }

  function write(github: Octokit, board: string, status: BuildStatus) {
    return writeAmend(github, ref, {
      repositoryId: "R_1",
      issue: BOARD_ISSUE,
      read: read(),
      parent,
      policy: NO_POLICY,
      board,
      status,
      message: "Amend t01",
    });
  }

  it("commits board.json and status.json in one commit, keeping the approval.json blob", async () => {
    const change = approvedBoard({
      tasks: [{ ...APPROVED_BOARD.tasks[0]!, title: "Task t01, fixed" }, APPROVED_BOARD.tasks[1]!],
      amend: [amendEntry(10, ["t01"])],
      plans_read_through: 10,
    });
    const { text, status } = amended(change);
    const { github, calls } = recordingClient();
    expect(await write(github, text, initialStatus(change, APPROVED_SHA, 1000))).toBe(
      "a".repeat(40),
    );
    expect(calls.tree?.tree).toEqual([
      { path: "board.json", mode: "100644", type: "blob", content: text },
      { path: "approval.json", mode: "100644", type: "blob", sha: "7".repeat(40) },
      { path: "status.json", mode: "100644", type: "blob", content: status },
    ]);
    // One commit on top of the tip it read, and the branch moves there by compare-and-swap.
    expect(calls.commit?.parents).toEqual([parent]);
    expect(calls.ref?.refUpdates).toEqual([
      {
        name: `refs/heads/${planBranch(BOARD_ISSUE)}`,
        beforeOid: parent,
        afterOid: "a".repeat(40),
        force: true,
      },
    ]);
  });

  it("publishes a mark-only update, when a refused comment advanced the mark alone", async () => {
    const marked = approvedBoard({ plans_read_through: 10 });
    const { github, calls } = recordingClient();
    await write(github, JSON.stringify(marked, null, 2), initialStatus(marked, APPROVED_SHA, 1000));
    expect(calls.tree?.tree.map((entry) => entry.path)).toEqual([
      "board.json",
      "approval.json",
      "status.json",
    ]);
  });

  it("refuses a board the approval's check fails, before writing anything", async () => {
    const { github, calls } = recordingClient();
    const unapproved = approvedBoard({
      tasks: [{ ...APPROVED_BOARD.tasks[0]!, title: "Task t01, fixed" }, APPROVED_BOARD.tasks[1]!],
    });
    await expect(
      write(
        github,
        JSON.stringify(unapproved, null, 2),
        initialStatus(unapproved, APPROVED_SHA, 1000),
      ),
    ).rejects.toThrow(/Refusing to write board\.json: t01: changes/);
    // A status that lists another board's tasks is refused too.
    const change = approvedBoard({ plans_read_through: 10 });
    const otherBoard = approvedBoard({ tasks: [APPROVED_BOARD.tasks[0]!] });
    await expect(
      write(github, JSON.stringify(change, null, 2), initialStatus(otherBoard, APPROVED_SHA, 1000)),
    ).rejects.toThrow(/Refusing to write board\.json/);
    expect(calls.tree).toBeUndefined();
  });
});
