import { describe, expect, it } from "vite-plus/test";
import type { Octokit } from "../github.ts";
import {
  boardTips,
  fanOutMerged,
  finishedStatus,
  leftAloneReason,
  statusPulls,
  type FanOut,
} from "./merged.ts";
import type { MergedPull, PlanTrigger } from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
/** A merge into the default branch of a person's pull request that names no task. */
const MERGED: MergedPull = { number: 300, headRef: "feature/thing", body: "Some work." };

/** One board branch, and the files the fake GitHub holds at its tip. */
interface BoardSpec {
  issue: number;
  board?: string;
  approval?: string;
  status?: string;
}

const APPROVED = JSON.stringify({ approved_sha: "a".repeat(40) });
const BUILDING = JSON.stringify({ state: "building", tasks: [{ id: "t01", pr: null }] });

/** An approved board whose build runs, with no task's pull request yet. */
function approved(issue: number, files: Partial<BoardSpec> = {}): BoardSpec {
  return { issue, board: "{}", approval: APPROVED, status: BUILDING, ...files };
}

/**
 * A GitHub client over `boards`: `listMatchingRefs` names each one's branch, and `getContent`
 * serves the files it holds, recording every read as `<tip> <path>`. A file a board does not hold
 * is a 404, as GitHub answers one.
 */
function githubClient(boards: BoardSpec[], reads: string[] = []): Octokit {
  const byTip = new Map(boards.map((board) => [`tip-${board.issue}`, board]));
  return {
    rest: {
      git: {
        listMatchingRefs: async () => ({
          data: boards.map((board) => ({
            ref: `refs/heads/factory/plan-${board.issue}`,
            object: { type: "commit", sha: `tip-${board.issue}` },
          })),
        }),
      },
      repos: {
        getContent: async ({ path, ref }: { path: string; ref: string }) => {
          reads.push(`${ref} ${path}`);
          const board = byTip.get(ref);
          const text =
            path === "board.json"
              ? board?.board
              : path === "approval.json"
                ? board?.approval
                : path === "status.json"
                  ? board?.status
                  : undefined;
          if (text === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
          return { data: { type: "file", encoding: "base64", content: btoa(text) } };
        },
      },
    },
  } as unknown as Octokit;
}

/** `list` in ascending order: the fan-out's own lists come in the order its reads settle. */
function sorted(list: number[]): number[] {
  return [...list].sort((a, b) => a - b);
}

/** The fan-out over `boards`, with a queue that starts every board but those in `busy`. */
async function fanOut(
  boards: BoardSpec[],
  options: {
    merged?: MergedPull;
    busy?: number[];
    failing?: number[];
    reads?: string[];
    woken?: PlanTrigger[];
  } = {},
): Promise<FanOut> {
  const reads = options.reads ?? [];
  const woken = options.woken ?? [];
  return fanOutMerged({
    github: githubClient(boards, reads),
    repo: REPO,
    merged: options.merged ?? MERGED,
    deliveryId: DELIVERY,
    wake: async (trigger) => {
      woken.push(trigger);
      if (options.failing?.includes(trigger.issue)) throw new Error("start failed");
      return options.busy?.includes(trigger.issue) ? "busy" : "started";
    },
  });
}

describe("boardTips", () => {
  it("lists each board branch with its tip, and nothing that is not one", async () => {
    const github = githubClient([approved(42), approved(7)]);
    expect(await boardTips(github, { owner: "oxc-project", repo: "oxc-factory" })).toEqual([
      { issue: 42, tip: "tip-42" },
      { issue: 7, tip: "tip-7" },
    ]);
  });
});

describe("finishedStatus", () => {
  it("reads a done board, and nothing else", () => {
    expect(finishedStatus(JSON.stringify({ state: "done", tasks: [] }))).toBe(true);
    expect(finishedStatus(BUILDING)).toBe(false);
    expect(finishedStatus(JSON.stringify({ state: "stopped" }))).toBe(false);
    expect(finishedStatus(null)).toBe(false);
    expect(finishedStatus("not json")).toBe(false);
  });
});

describe("statusPulls", () => {
  it("names the pull request of each task that has one", () => {
    const status = JSON.stringify({
      state: "building",
      tasks: [{ pr: 12 }, { pr: null }, { pr: 13 }, {}, "not an object"],
    });
    expect(statusPulls(status)).toEqual([12, 13]);
    expect(statusPulls(null)).toEqual([]);
  });
});

describe("leftAloneReason", () => {
  const facts = {
    issue: 42,
    board: "{}",
    approval: APPROVED,
    status: BUILDING,
    merged: MERGED,
  };

  it("wakes an approved board that is not the merged pull request's own", () => {
    expect(leftAloneReason(facts)).toBeNull();
  });

  it("leaves a board without its files alone", () => {
    expect(leftAloneReason({ ...facts, board: null })).toContain("board.json");
    expect(leftAloneReason({ ...facts, approval: null })).toContain("not approved");
  });

  it("leaves a shortcut's board alone", () => {
    expect(leftAloneReason({ ...facts, board: JSON.stringify({ source: "implement" }) })).toContain(
      "shortcut",
    );
    expect(leftAloneReason({ ...facts, board: JSON.stringify({ source: "bug" }) })).toContain(
      "shortcut",
    );
  });

  it("leaves the merged pull request's own board alone, however it names it", () => {
    const byStatus = JSON.stringify({ state: "building", tasks: [{ pr: 300 }] });
    expect(leftAloneReason({ ...facts, status: byStatus })).toContain("its own");
    const byBody = { ...MERGED, body: "Some work.\n\nBuilds #42 t01\n" };
    expect(leftAloneReason({ ...facts, merged: byBody })).toContain("its own");
    const byBranch = { ...MERGED, headRef: "factory/build-42-t01" };
    expect(leftAloneReason({ ...facts, merged: byBranch })).toContain("its own");
  });

  it("does not read another board's pull request as its own", () => {
    const byStatus = JSON.stringify({ state: "building", tasks: [{ pr: 301 }] });
    expect(leftAloneReason({ ...facts, status: byStatus })).toBeNull();
    const byBody = { ...MERGED, body: "Builds #43 t01" };
    expect(leftAloneReason({ ...facts, merged: byBody })).toBeNull();
    const byBranch = { ...MERGED, headRef: "factory/build-43-t01" };
    expect(leftAloneReason({ ...facts, merged: byBranch })).toBeNull();
  });
});

describe("fanOutMerged", () => {
  it("starts an advance of every approved, unfinished board", async () => {
    const woken: PlanTrigger[] = [];
    const result = await fanOut([approved(42), { issue: 43, board: "{}", approval: APPROVED }], {
      woken,
    });
    expect(sorted(result.started)).toEqual([42, 43]);
    expect(result.busy).toEqual([]);
    expect(result.left).toEqual([]);
    expect(woken.sort((a, b) => a.issue - b.issue)).toEqual([
      {
        issue: 42,
        kind: "advance",
        reason: "default-branch-merged",
        pr: 300,
        deliveryId: DELIVERY,
      },
      {
        issue: 43,
        kind: "advance",
        reason: "default-branch-merged",
        pr: 300,
        deliveryId: DELIVERY,
      },
    ]);
  });

  it("reads status.json first, and a finished board's other files not at all", async () => {
    const reads: string[] = [];
    const result = await fanOut(
      [approved(42, { status: JSON.stringify({ state: "done", tasks: [] }) }), approved(43)],
      { reads },
    );
    expect(result.started).toEqual([43]);
    expect(result.left).toEqual([42]);
    expect(reads).toContain("tip-42 status.json");
    expect(reads).not.toContain("tip-42 board.json");
    expect(reads).not.toContain("tip-42 approval.json");
    expect(reads.indexOf("tip-43 status.json")).toBeLessThan(reads.indexOf("tip-43 board.json"));
  });

  it("leaves a shortcut's board and an unapproved one alone", async () => {
    const result = await fanOut([
      approved(42, { board: JSON.stringify({ source: "bug" }) }),
      { issue: 43, board: "{}" },
      approved(44),
    ]);
    expect(sorted(result.left)).toEqual([42, 43]);
    expect(result.started).toEqual([44]);
  });

  it("leaves the board whose own pull request merged alone, and wakes the others", async () => {
    const merged: MergedPull = {
      number: 300,
      headRef: "factory/build-43-t01",
      body: "Some work.\n\nBuilds #42 t01\n",
    };
    const result = await fanOut(
      [
        approved(42, { status: JSON.stringify({ state: "building", tasks: [{ pr: null }] }) }),
        approved(43, { status: JSON.stringify({ state: "building", tasks: [{ pr: 300 }] }) }),
        approved(44),
      ],
      { merged },
    );
    expect(sorted(result.left)).toEqual([42, 43]);
    expect(result.started).toEqual([44]);
  });

  it("reports a busy queue, and starts the other boards", async () => {
    const result = await fanOut([approved(42), approved(43), approved(44)], { busy: [43] });
    expect(result.busy).toEqual([43]);
    expect(sorted(result.started)).toEqual([42, 44]);
    expect(result.left).toEqual([]);
  });

  it("reports a board whose start failed, and still starts the others", async () => {
    const result = await fanOut([approved(42), approved(43)], { failing: [42] });
    expect(result.failed).toEqual([42]);
    expect(result.started).toEqual([43]);
  });

  it("starts nothing when the repository holds no board branch", async () => {
    expect(await fanOut([])).toEqual({ started: [], busy: [], left: [], failed: [] });
  });
});
