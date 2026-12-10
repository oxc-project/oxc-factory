import { describe, expect, it } from "vite-plus/test";
import {
  MAX_LABELER_CHECKS,
  buildPull,
  carriedStatus,
  closedOutFact,
  fixRequestFact,
  mayRemoveStop,
  previousBoard,
  pullFacts,
  replanBlockers,
  replanCheck,
  resumeFact,
  stopFact,
  type ListedPull,
} from "./advance.ts";
import type { Board, BoardTask } from "./board.ts";
import type { ListedEvent } from "./direction.ts";
import { BOARD_BUDGET_MS, STATUS_CAPS } from "./schedule.ts";
import { initialStatus, parseStatus, type BuildStatus } from "./status.ts";

const REPO = "oxc-project/oxc-factory";
const SHA = "c".repeat(40);
const SHA2 = "f".repeat(40);
const TIP = "e".repeat(40);

function labeled(id: number, label: string, login: string, type = "User"): ListedEvent {
  return {
    id,
    event: "labeled",
    created_at: `2026-12-04T00:00:${String(id % 60).padStart(2, "0")}Z`,
    actor: { login, type },
    label: { name: label },
  };
}

const writers = (...logins: string[]) => {
  const asked: string[] = [];
  const canPush = async (login: string) => {
    asked.push(login);
    return logins.includes(login);
  };
  return { asked, canPush };
};

function task(id: string, extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id,
    title: `Task ${id}`,
    depends_on: [],
    files: [`docs/${id}.md`],
    brief: "Do it.",
    done: ["it works"],
    size: "S",
    build: "factory",
    merge: "person",
    ...extra,
  };
}

function board(tasks: BoardTask[]): Board {
  return {
    version: 1,
    repo: REPO,
    issue: 42,
    direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
    base_sha: "b".repeat(40),
    plan_run: "plan-42-x",
    planned_at: "2026-12-04T00:00:00Z",
    summary: "A plan.",
    questions: [],
    out_of_scope: [],
    answers: [],
    replan: false,
    answers_read_through: 0,
    tasks,
  };
}

describe("stopFact", () => {
  it("is null without the label, whatever the events say", async () => {
    const { canPush, asked } = writers("bob");
    expect(await stopFact([labeled(5, "plan: stop", "bob")], ["plan: approved"], canPush)).toBe(
      null,
    );
    expect(asked).toEqual([]);
  });

  it("names the newest stop a writer added, skipping people who cannot push and bots", async () => {
    const { canPush } = writers("bob");
    const events = [
      labeled(3, "plan: stop", "bob"),
      labeled(4, "Plan: Stop", "bob"),
      labeled(5, "plan: stop", "mallory"),
      labeled(6, "plan: stop", "factory[bot]", "Bot"),
      labeled(7, "plan: run", "bob"),
    ];
    expect(await stopFact(events, ["plan: stop"], canPush)).toBe(4);
  });

  it("ignores a label only people who cannot push added, instead of reading it as unknown", async () => {
    const { canPush } = writers("bob");
    const events = [labeled(5, "plan: stop", "mallory"), labeled(6, "plan: stop", "eve")];
    expect(await stopFact(events, ["plan: stop"], canPush)).toBe(null);
  });

  it("is unknown when the events show no one adding the label", async () => {
    const { canPush } = writers("bob");
    expect(await stopFact([labeled(5, "plan: run", "bob")], ["plan: stop"], canPush)).toBe(
      "unknown",
    );
    expect(
      await stopFact([labeled(6, "plan: stop", "factory[bot]", "Bot")], ["plan: stop"], canPush),
    ).toBe("unknown");
  });

  it("is unknown, which stops the board, when the check cap leaves a writer unread", async () => {
    const { canPush, asked } = writers("bob");
    const events = [labeled(1, "plan: stop", "bob")];
    for (let i = 0; i < MAX_LABELER_CHECKS; i++)
      events.push(labeled(10 + i, "plan: stop", `p${i}`));
    expect(await stopFact(events, ["plan: stop"], canPush)).toBe("unknown");
    expect(asked).toHaveLength(MAX_LABELER_CHECKS);
  });

  it("checks each person once", async () => {
    const { canPush, asked } = writers();
    const events = [labeled(1, "plan: stop", "eve"), labeled(2, "plan: stop", "Eve")];
    expect(await stopFact(events, ["plan: stop"], canPush)).toBe(null);
    expect(asked).toEqual(["Eve"]);
  });
});

describe("resumeFact", () => {
  it("is the floor when no writer added plan: approved after it", async () => {
    const { canPush, asked } = writers("bob");
    const events = [labeled(5, "plan: approved", "bob"), labeled(9, "plan: approved", "eve")];
    expect(await resumeFact(events, 5, canPush)).toBe(5);
    // Only events after the floor are checked.
    expect(asked).toEqual(["eve"]);
  });

  it("is the newest writer's plan: approved after the floor", async () => {
    const { canPush } = writers("bob", "carol");
    const events = [
      labeled(5, "plan: approved", "bob"),
      labeled(8, "plan: approved", "carol"),
      labeled(9, "plan: approved", "eve"),
    ];
    expect(await resumeFact(events, 5, canPush)).toBe(8);
  });

  it("resumes nothing when the cap leaves the writer unread", async () => {
    const { canPush } = writers("bob");
    const events = [labeled(6, "plan: approved", "bob")];
    for (let i = 0; i < MAX_LABELER_CHECKS; i++) {
      events.push(labeled(10 + i, "plan: approved", `p${i}`));
    }
    expect(await resumeFact(events, 5, canPush)).toBe(5);
  });
});

describe("closedOutFact", () => {
  const closeOut = { status: TIP, tasks: ["t02"] };

  it("counts a writer's ticks on the status passed in", () => {
    expect(closedOutFact(closeOut, true, TIP)).toEqual(["t02"]);
  });

  it("counts nothing from someone who cannot push, on an older render, or without a tick", () => {
    expect(closedOutFact(closeOut, false, TIP)).toEqual([]);
    expect(closedOutFact(closeOut, true, SHA)).toEqual([]);
    expect(closedOutFact({ status: null, tasks: ["t02"] }, true, TIP)).toEqual([]);
    expect(closedOutFact(undefined, true, TIP)).toEqual([]);
  });
});

describe("fixRequestFact", () => {
  const request = {
    issue: 42,
    kind: "advance" as const,
    deliveryId: "fix-42-1",
    reason: "fix-request" as const,
    pr: 7,
    comment: 900,
    sender: "alice",
  };

  it("names the comment and pull request of a writer's request read live", () => {
    expect(fixRequestFact(request, true, null)).toEqual({ comment: 900, pr: 7 });
  });

  it("is null for every other advance", () => {
    expect(fixRequestFact({ ...request, reason: "review" }, true, null)).toBeNull();
    expect(fixRequestFact({ ...request, reason: "pr-closed" }, true, null)).toBeNull();
  });

  it("is null for a request that no longer stands, or whose sender cannot push", () => {
    expect(fixRequestFact({ ...request, pr: undefined }, true, null)).toBeNull();
    expect(fixRequestFact({ ...request, comment: undefined }, true, null)).toBeNull();
    expect(fixRequestFact(request, false, null)).toBeNull();
    expect(fixRequestFact(request, true, "deleted")).toBeNull();
    expect(fixRequestFact(request, true, "no-push")).toBeNull();
  });
});

function pull(extra: Partial<ListedPull> = {}): ListedPull {
  return {
    number: 7,
    state: "open",
    merged_at: null,
    head: { sha: SHA, ref: "factory/build-42-t01", repo: { full_name: REPO } },
    mergeable: true,
    ...extra,
  };
}

describe("pullFacts", () => {
  it("reads merged, closed and open pull requests", () => {
    expect(pullFacts(pull(), [])).toEqual({
      number: 7,
      state: "open",
      head: SHA,
      mergeable: true,
      othersCommits: false,
    });
    expect(pullFacts(pull({ state: "closed", merged_at: "2026-12-04T00:00:00Z" }), []).state).toBe(
      "merged",
    );
    expect(pullFacts(pull({ state: "closed" }), []).state).toBe("closed");
  });

  it("treats an unknown mergeable as still computing, and flags someone else's commits", () => {
    const { mergeable, othersCommits } = pullFacts(pull({ mergeable: undefined }), ["abc"]);
    expect(mergeable).toBe(null);
    expect(othersCommits).toBe(true);
  });
});

describe("buildPull", () => {
  it("takes the newest pull request from the branch in the repository", () => {
    const pulls = [
      pull({ number: 3 }),
      pull({ number: 9 }),
      pull({
        number: 12,
        head: { sha: SHA, ref: "factory/build-42-t01", repo: { full_name: "x/y" } },
      }),
      pull({
        number: 13,
        head: { sha: SHA, ref: "factory/build-42-t02", repo: { full_name: REPO } },
      }),
      pull({ number: 14, head: { sha: SHA, ref: "factory/build-42-t01", repo: null } }),
    ];
    expect(buildPull(pulls, REPO, "factory/build-42-t01")?.number).toBe(9);
    expect(buildPull([], REPO, "factory/build-42-t01")).toBe(null);
  });
});

describe("replanBlockers", () => {
  const b = board([task("t01"), task("t02"), task("t03")]);

  function status(states: BuildStatus["tasks"][number]["state"][], state: BuildStatus["state"]) {
    const s = initialStatus(b, SHA, BOARD_BUDGET_MS);
    s.state = state;
    s.stopped = state === "stopped" ? "person" : null;
    s.tasks.forEach((t, i) => (t.state = states[i]!));
    return JSON.stringify(s);
  }

  it("refuses while tasks are active, and once stopped only while they run", () => {
    expect(replanBlockers(status(["building", "in-review", "waiting"], "building"))).toEqual([
      "t01",
      "t02",
    ]);
    expect(replanBlockers(status(["fixing", "in-review", "waiting"], "stopped"))).toEqual(["t01"]);
    expect(replanBlockers(status(["merged", "in-review", "failed"], "stopped"))).toEqual([]);
  });

  it("is null for text that is not a status", () => {
    expect(replanBlockers("{")).toBe(null);
    expect(replanBlockers(JSON.stringify({ state: "building", tasks: [{ id: "t01" }] }))).toBe(
      null,
    );
    expect(replanBlockers(JSON.stringify({ state: "paused", tasks: [] }))).toBe(null);
  });

  // An on-hold board's status is never written again (rm3: the remedy the on-hold comment names
  // must be accepted, or the board deadlocks).
  it("lets a writer's stop re-plan a board on hold, whatever its status still shows", () => {
    const frozen = status(["merged", "in-review", "building"], "building");
    expect(replanCheck(frozen, true, 1200)).toEqual({ kind: "ok" });
    expect(replanCheck("{", true, 1200)).toEqual({ kind: "ok" });
    // No stop, a stop no writer added, or a stop whose adder the events do not show yet.
    for (const stop of [null, "unknown"] as const) {
      expect(replanCheck(frozen, true, stop)).toEqual({
        kind: "blocked",
        tasks: ["t02", "t03"],
        stopped: false,
        onHold: true,
      });
    }
    expect(replanCheck("{", true, null)).toEqual({ kind: "unreadable" });
  });

  it("keeps refusing a board that is not on hold while its tasks run, stop or not", () => {
    const building = status(["merged", "in-review", "building"], "building");
    expect(replanCheck(building, false, 1200)).toEqual({
      kind: "blocked",
      tasks: ["t02", "t03"],
      stopped: false,
      onHold: false,
    });
    const stopped = status(["merged", "in-review", "building"], "stopped");
    expect(replanCheck(stopped, false, 1200)).toEqual({
      kind: "blocked",
      tasks: ["t03"],
      stopped: true,
      onHold: false,
    });
    expect(replanCheck(status(["merged", "in-review", "failed"], "stopped"), false, null)).toEqual({
      kind: "ok",
    });
    expect(replanCheck("{", false, 1200)).toEqual({ kind: "unreadable" });
  });
});

describe("previousBoard and carriedStatus", () => {
  const old = board([task("t01"), task("t02", { depends_on: ["t01"] })]);

  it("reads an earlier board's tasks for parseStatus() and carryStatus()", () => {
    const tasks = previousBoard(JSON.stringify(old));
    expect(tasks).not.toBe(null);
    const s = initialStatus(old, SHA, BOARD_BUDGET_MS);
    s.tasks[0]!.state = "merged";
    Object.assign(s.tasks[0]!, { pr: 7, head: TIP, attempt: 1 });
    s.handled_resume = 10;
    s.sandbox_ms = 1000;
    const parsed = parseStatus(JSON.stringify(s), tasks!, SHA, STATUS_CAPS);
    expect(parsed.ok).toBe(true);

    const next = board([task("t01"), task("t02", { brief: "Do it differently." })]);
    const carried = carriedStatus({ board: tasks!, status: s }, next, SHA2, 25);
    expect(carried.board_sha).toBe(SHA2);
    expect(carried.tasks.map((t) => t.state)).toEqual(["merged", "waiting"]);
    expect(carried.sandbox_ms).toBe(1000);
    // The new approval is handled, so it resumes nothing.
    expect(carried.handled_resume).toBe(25);
    expect(carriedStatus({ board: tasks!, status: s }, next, SHA2, 3).handled_resume).toBe(10);
    expect(parseStatus(JSON.stringify(carried), next, SHA2, STATUS_CAPS).ok).toBe(true);
  });

  it("is null for text that is not a board", () => {
    expect(previousBoard("nope")).toBe(null);
    expect(previousBoard(JSON.stringify({ tasks: [{ id: "t01" }] }))).toBe(null);
    expect(previousBoard(JSON.stringify({ tasks: [{ ...task("t01"), build: "robot" }] }))).toBe(
      null,
    );
  });
});

describe("mayRemoveStop", () => {
  it("removes the label only when no one added it again since the stop it acted on", () => {
    const events = [labeled(4, "plan: stop", "bob")];
    expect(mayRemoveStop(events, 4)).toBe(true);
    expect(mayRemoveStop([...events, labeled(9, "plan: stop", "carol")], 4)).toBe(false);
    // A bot's label is not a stop.
    expect(mayRemoveStop([...events, labeled(9, "plan: stop", "x[bot]", "Bot")], 4)).toBe(true);
    expect(mayRemoveStop([...events, labeled(9, "plan: stop", "carol")], "unknown")).toBe(true);
  });
});
