import { describe, expect, it } from "vite-plus/test";
import { shapeCompare, siblingPull } from "../build/base-diff.ts";
import { COMPARE_FILE_CAP } from "../review/merge.ts";
import { LIST_FILES_LIMIT } from "../review/report.ts";
import {
  MAX_LABELER_CHECKS,
  advanceMainRead,
  baseFacts,
  buildPull,
  carriedStatus,
  closedOutFact,
  commentHolds,
  failureReports,
  fixRequestFact,
  gateFailures,
  holdFact,
  mayRemoveStop,
  mergedPaths,
  previousBoard,
  pullFacts,
  registryChange,
  replanBlockers,
  replanCheck,
  resumeFact,
  stopFact,
  type ListedPull,
} from "./advance.ts";
import type { Board, BoardTask } from "./board.ts";
import type { ListedEvent } from "./direction.ts";
import type { FailureWhy } from "../build/progress.ts";
import {
  BOARD_BUDGET_MS,
  MAX_RETRIES,
  STATUS_CAPS,
  nextActions,
  type BoardFacts,
  type RunOutcome,
  type TaskFacts,
} from "./schedule.ts";
import { initialStatus, parseStatus, type BuildStatus, type TaskStatus } from "./status.ts";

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

describe("failureReports", () => {
  const one = board([task("t01")]);
  const ERROR: FailureWhy = { kind: "error", step: "verify", timeout: false };
  const HEAD = "d".repeat(40);

  /** The status the advance read: `t01` with `patch` applied. */
  function before(patch: Partial<TaskStatus>): BuildStatus {
    const status = initialStatus(one, SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, patch);
    return status;
  }

  /** What the advance read of `t01`: its run, and its pull request when it has one. */
  function facts(run: RunOutcome, pr: TaskFacts["pr"] = null): BoardFacts {
    return {
      stop: null,
      resume: null,
      closedOut: [],
      personMerge: null,
      fixRequest: null,
      standingFixes: [],
      tasks: { t01: { run, pr, review: "none" } },
      merged: { paths: [], pr: null },
      hold: false,
    };
  }

  /** The reports of one advance: `nextActions()` on `status`, then `failureReports()`. */
  function advance(status: BuildStatus, read: BoardFacts) {
    const schedule = nextActions(one, status, read, SHA);
    const reports = failureReports({
      repo: REPO,
      issue: 42,
      board: SHA,
      before: status,
      after: schedule.status,
      tasks: read.tasks,
    });
    return { state: schedule.status.tasks[0]!.state, reports };
  }

  const failed = (why: FailureWhy | undefined, retry = true): RunOutcome => ({
    kind: "failed",
    ms: 1000,
    retry,
    ...(why === undefined ? {} : { why }),
  });

  it("files nothing for an attempt the scheduler retries", () => {
    const status = before({ state: "building", attempt: 1, failures: 0 });
    // It goes back to waiting, and the same advance starts its next attempt.
    expect(advance(status, facts(failed(ERROR)))).toEqual({ state: "building", reports: [] });
  });

  it("files the task that just failed for good, naming its board revision and its run", () => {
    const status = before({ state: "building", attempt: 2, failures: MAX_RETRIES });
    const { state, reports } = advance(status, facts(failed(ERROR)));
    expect(state).toBe("failed");
    expect(reports).toEqual([
      {
        kind: "build",
        repo: REPO,
        issue: 42,
        task: "t01",
        rev: SHA,
        run: `build-42-t01-${SHA.slice(0, 12)}-a2`,
        why: ERROR,
      },
    ]);
  });

  it("files only the kinds q2 names: a lost sandbox, an error, no report", () => {
    const filed = (why: FailureWhy) =>
      advance(before({ state: "building", attempt: 1 }), facts(failed(why, false))).reports.map(
        (report) => report.kind === "build" && report.why.kind,
      );
    expect(filed({ kind: "sandbox-lost" })).toEqual(["sandbox-lost"]);
    expect(filed(ERROR)).toEqual(["error"]);
    expect(filed({ kind: "no-report", turns: 2 })).toEqual(["no-report"]);
    // A gate failure is judged by the base's CI, which t06 reads: nothing is filed here.
    expect(filed({ kind: "gate", exitCode: 1 })).toEqual([]);
    // The task's own failures are its retry's, its rounds' and a re-plan's.
    expect(filed({ kind: "too-big", turns: 3 })).toEqual([]);
    expect(filed({ kind: "not-implemented", reason: "no" })).toEqual([]);
    expect(
      filed({ kind: "area", outside: { shown: [], total: 1 }, links: { shown: [], total: 0 } }),
    ).toEqual([]);
    expect(filed({ kind: "unknown" })).toEqual([]);
  });

  it("files nothing for a failure that recorded no reason", () => {
    const status = before({ state: "building", attempt: 1 });
    expect(advance(status, facts(failed(undefined, false)))).toEqual({
      state: "failed",
      reports: [],
    });
  });

  it("files a failed fix round that hands the task to a person, and not one that retries", () => {
    const fixing = (cause: TaskStatus["fix_cause"]) =>
      before({
        state: "fixing",
        attempt: 1,
        fix_rounds: 1,
        fix_cause: cause,
        pr: 7,
        head: HEAD,
      });
    const pr = {
      number: 7,
      state: "open" as const,
      head: HEAD,
      mergeable: true,
      othersCommits: false,
    };
    // A writer's round never retries: the task needs a person, and its run is named by its round.
    const writer = advance(fixing("writer"), facts(failed({ kind: "sandbox-lost" }), pr));
    expect(writer.state).toBe("needs-person");
    expect(writer.reports.map((report) => report.kind === "build" && report.run)).toEqual([
      `build-42-t01-${SHA.slice(0, 12)}-a1-f1`,
    ]);
    // A review's round with rounds left goes back to review: it is retried, so nothing is filed.
    expect(advance(fixing("review"), facts(failed({ kind: "sandbox-lost" }), pr))).toEqual({
      state: "in-review",
      reports: [],
    });
  });

  it("files nothing for a task that was already given up, or gave up without a run's failure", () => {
    const given = before({ state: "failed", attempt: 2, failures: 2, reason: "failed" });
    expect(advance(given, facts(failed(ERROR, false))).reports).toEqual([]);
    // A pull request closed without merging hands the task to a person: no run failed.
    const review = before({ state: "in-review", attempt: 1, pr: 7, head: HEAD });
    const closed = {
      number: 7,
      state: "closed" as const,
      head: HEAD,
      mergeable: null,
      othersCommits: false,
    };
    expect(advance(review, facts(failed(ERROR, false), closed))).toEqual({
      state: "needs-person",
      reports: [],
    });
    // The first advance reads no status: nothing ran yet.
    expect(
      failureReports({
        repo: REPO,
        issue: 42,
        board: SHA,
        before: null,
        after: before({ state: "failed" }),
        tasks: { t01: { run: failed(ERROR, false), pr: null, review: "none" } },
      }),
    ).toEqual([]);
  });
});

describe("registryChange", () => {
  it("puts a board that builds or stopped, with its revision and approved sha", () => {
    const put = { issue: 42, revision: 5, approved: SHA };
    expect(registryChange({ ...put, state: "building", closed: false })).toEqual({
      kind: "put",
      board: put,
    });
    expect(registryChange({ ...put, state: "stopped", closed: false })).toEqual({
      kind: "put",
      board: put,
    });
  });

  it("removes a board that is done, or whose issue is closed", () => {
    const input = { issue: 42, revision: 5, approved: SHA };
    expect(registryChange({ ...input, state: "done", closed: false })).toEqual({
      kind: "remove",
      issue: 42,
    });
    expect(registryChange({ ...input, state: "building", closed: true })).toEqual({
      kind: "remove",
      issue: 42,
    });
  });
});

describe("mergedPaths", () => {
  const file = (filename: string, previous_filename?: string) => ({
    filename,
    ...(previous_filename === undefined ? {} : { previous_filename }),
  });
  const compare = (files: ReturnType<typeof file>[], status = "ahead") =>
    shapeCompare({ status, commits: [{ sha: TIP }], files });

  it("takes what the compare lists, minus the board's own work, sorted and deduped", () => {
    const own = siblingPull(7, [file("apps/factory/src/plan/report.ts")]);
    expect(
      mergedPaths(
        compare([
          file("docs/design/m2.md"),
          file("apps/factory/src/plan/report.ts"),
          // A rename counts at its old path and at its new one.
          file("apps/factory/src/plan/status.ts", "apps/factory/src/plan/state.ts"),
          file("docs/design/m2.md"),
        ]),
        [own],
      ),
    ).toEqual([
      "apps/factory/src/plan/state.ts",
      "apps/factory/src/plan/status.ts",
      "docs/design/m2.md",
    ]);
  });

  it("marks nothing when the compare is identical", () => {
    expect(mergedPaths(compare([], "identical"), [])).toEqual([]);
  });

  it("cannot tell when the compare is cut, refused, or not ahead", () => {
    const many = Array.from({ length: COMPARE_FILE_CAP }, (_, i) => file(`docs/${i}.md`));
    expect(mergedPaths(compare(many), [])).toBeNull();
    expect(mergedPaths(shapeCompare(null), [])).toBeNull();
    expect(mergedPaths(compare([file("docs/a.md")], "diverged"), [])).toBeNull();
    expect(mergedPaths(compare([file("docs/a.md")], "behind"), [])).toBeNull();
  });

  it("cannot tell when one of the board's own lists is cut", () => {
    const cut = siblingPull(
      7,
      Array.from({ length: LIST_FILES_LIMIT }, (_, i) => file(`f${i}`)),
    );
    expect(cut.paths).toBeNull();
    expect(mergedPaths(compare([file("docs/a.md")]), [cut])).toBeNull();
  });
});

describe("a gate failure's base", () => {
  const BASE = "b".repeat(40);
  const HEAD = "d".repeat(40);

  /** A task's facts of a failed run of `why`, based on `base` when it recorded one. */
  function failed(why: FailureWhy, base?: string): TaskFacts {
    return {
      run: { kind: "failed", ms: 1, retry: true, why, ...(base === undefined ? {} : { base }) },
      pr: null,
      review: "none",
    };
  }

  it("reads the base of a gate failure that recorded one, and of no other failure", () => {
    const tasks = {
      t01: failed({ kind: "gate", exitCode: 1 }, BASE),
      t02: failed({ kind: "gate", exitCode: 1 }),
      t03: failed({ kind: "error", step: "verify", timeout: false }, BASE),
      t04: { run: { kind: "running" as const }, pr: null, review: "none" as const },
    };
    expect(gateFailures(tasks)).toEqual([{ task: "t01", base: BASE }]);
  });

  it("passes the base's checks and main's head into the facts, and reports its own read", () => {
    const facts = baseFacts({ sha: BASE, state: "red", main: { head: HEAD, state: "green" } });
    expect(facts).toEqual({ sha: BASE, state: "red", main: { head: HEAD, state: "green" } });
    // An unknown read names no head: nothing was read of it.
    expect(baseFacts({ sha: BASE, state: "unknown", main: null })).toMatchObject({ main: null });
    // The advance's read is of the head itself, so the object records it (`recordMainRead()`).
    expect(advanceMainRead(HEAD, "red", 7)).toEqual({
      head: HEAD,
      sha: HEAD,
      state: "red",
      reader: "advance",
      now: 7,
    });
  });

  it("schedules a red base into BoardFacts: no retry, and the task waits", () => {
    const b = board([task("t01")]);
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, { state: "building", attempt: 1 });
    const read: BoardFacts = {
      stop: null,
      resume: null,
      closedOut: [],
      personMerge: null,
      fixRequest: null,
      standingFixes: [],
      tasks: {
        t01: {
          ...failed({ kind: "gate", exitCode: 1 }, BASE),
          base: baseFacts({ sha: BASE, state: "red", main: { head: HEAD, state: "red" } }),
        },
      },
      merged: { paths: [], pr: null },
      hold: true,
    };
    const next = nextActions(b, status, read, SHA);
    expect(next.status.tasks[0]).toMatchObject({ state: "waiting", failures: 0 });
    expect(next.actions).toEqual([]);
  });
});

describe("holdFact", () => {
  it("is what the red-main record says", async () => {
    expect(await holdFact(async () => true)).toBe(true);
    expect(await holdFact(async () => false)).toBe(false);
  });

  it("throws a failed read, so the step that read it is retried, never read as no hold", async () => {
    await expect(holdFact(() => Promise.reject(new Error("the object is gone")))).rejects.toThrow(
      "the object is gone",
    );
  });
});

describe("commentHolds", () => {
  const APPROVED = "2026-12-04T00:00:00Z";

  function comment(
    id: number,
    body: string,
    options: { author?: string; type?: string; createdAt?: string } = {},
  ) {
    const author = options.author ?? "alice";
    return {
      id,
      body,
      user: { login: author, type: options.type ?? "User" },
      created_at: options.createdAt ?? "2026-12-04T01:00:00Z",
    };
  }

  it("reads each person's comment written after the approval that holds tasks", async () => {
    const { asked, canPush } = writers("alice", "bob");
    const holds = await commentHolds(
      [
        comment(11, "Hold: t02", { author: "alice" }),
        comment(12, "> Task t03: Ship it\n\nWait.", { author: "bob" }),
      ],
      APPROVED,
      canPush,
    );
    expect(holds).toEqual([
      { id: 11, author: "alice", tasks: ["t02"] },
      { id: 12, author: "bob", tasks: ["t03"] },
    ]);
    // Each author's write access is read live, never taken from the comment.
    expect(asked).toEqual(["alice", "bob"]);
  });

  it("holds nothing for a comment written before the approval, or at the same moment", async () => {
    const { asked, canPush } = writers("alice");
    const holds = await commentHolds(
      [
        comment(11, "Hold: t02", { createdAt: "2026-12-03T23:59:59Z" }),
        comment(12, "Hold: t02", { createdAt: APPROVED }),
      ],
      APPROVED,
      canPush,
    );
    expect(holds).toEqual([]);
    // A comment the approval already covers is dropped before its author is checked.
    expect(asked).toEqual([]);
  });

  it("holds nothing for a bot's comment, a command, or a comment that names no task", async () => {
    const { asked, canPush } = writers("alice", "renovate");
    const holds = await commentHolds(
      [
        comment(11, "Hold: t02", { author: "renovate", type: "Bot" }),
        comment(12, "Hold: t02", { author: "oxc-factory[bot]", type: "User" }),
        comment(13, "/plan edit t02 hold it"),
        comment(14, "/fix rename it"),
        comment(15, "t02 looks wrong to me"),
        comment(16, "Thanks, that works."),
      ],
      APPROVED,
      canPush,
    );
    expect(holds).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("holds nothing for someone who cannot push", async () => {
    const { asked, canPush } = writers("alice");
    const holds = await commentHolds(
      [comment(11, "Hold: t02", { author: "mallory" })],
      APPROVED,
      canPush,
    );
    expect(holds).toEqual([]);
    expect(asked).toEqual(["mallory"]);
  });
});
