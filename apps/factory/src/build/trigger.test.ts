import { describe, expect, it } from "vite-plus/test";
import type { TaskStatus } from "../plan/status.ts";
import {
  buildRunId,
  buildTrigger,
  currentRunId,
  fixPullProblem,
  fixTipProblem,
  incompleteFileList,
  namesRun,
  supersededReason,
  type BuildTrigger,
  type LegacyBuildTrigger,
  type FixPull,
  type TipCommit,
} from "./trigger.ts";

/** The approved board revision a run builds; `NEXT` the one a re-plan approved in its place. */
const BOARD = "b".repeat(40);
const NEXT = "c".repeat(40);

const task = (state: TaskStatus["state"]): TaskStatus => ({
  id: "t02",
  state,
  attempt: 2,
  failures: 0,
  fix_rounds: 1,
  conflict_rounds: 0,
  fix_rounds_given_back: 0,
  conflict_rounds_given_back: 0,
  fix_cause: state === "fixing" ? "review" : null,
  pr: 9,
  head: "a".repeat(40),
  reason: null,
});

describe("build triggers", () => {
  it("names a run by issue, task, board revision, attempt and fix round", () => {
    const build = buildTrigger(42, { kind: "build", task: "t02", attempt: 2, board: BOARD });
    expect(build).toEqual({ issue: 42, task: "t02", kind: "build", attempt: 2, board: BOARD });
    expect(buildRunId(build)).toBe("build-42-t02-bbbbbbbbbbbb-a2");
    const fix = buildTrigger(42, {
      kind: "fix",
      task: "t02",
      attempt: 2,
      round: 1,
      cause: "conflict",
      pr: 9,
      head: "a".repeat(40),
      board: BOARD,
    });
    expect(buildRunId(fix)).toBe("build-42-t02-bbbbbbbbbbbb-a2-f1");
  });

  it("maps a writer's fix action, comment and all, and leaves a review's without one", () => {
    const writer = buildTrigger(42, {
      kind: "fix",
      task: "t02",
      attempt: 2,
      round: 1,
      cause: "writer",
      comment: 900,
      pr: 9,
      head: "a".repeat(40),
      board: BOARD,
    });
    expect(writer).toEqual({
      issue: 42,
      task: "t02",
      kind: "fix",
      attempt: 2,
      round: 1,
      cause: "writer",
      comment: 900,
      pr: 9,
      head: "a".repeat(40),
      board: BOARD,
    });
    // The run id is the round's, so a repeat of the same round starts nothing new.
    expect(buildRunId(writer)).toBe("build-42-t02-bbbbbbbbbbbb-a2-f1");
    const review = buildTrigger(42, {
      kind: "fix",
      task: "t02",
      attempt: 2,
      round: 1,
      cause: "review",
      pr: 9,
      head: "a".repeat(40),
      board: BOARD,
    });
    expect(review).not.toHaveProperty("comment");
  });

  it("names a re-plan's attempt apart from the replaced board's, and a repeat alike", () => {
    const old = { issue: 42, task: "t01", kind: "build" as const, attempt: 1, board: BOARD };
    const replanned = { ...old, board: NEXT };
    expect(buildRunId(old)).toBe("build-42-t01-bbbbbbbbbbbb-a1");
    expect(buildRunId(replanned)).toBe("build-42-t01-cccccccccccc-a1");
    // A re-plan restarts a reused task id's attempts; the revision keeps the runs, and the
    // results the build agent records under them, apart.
    expect(buildRunId(old)).not.toBe(buildRunId(replanned));
    // A repeated dispatch of the same attempt still starts nothing new.
    expect(buildRunId(replanned)).toBe(buildRunId({ ...replanned }));
  });

  it("finds the current run's id from the status", () => {
    expect(currentRunId(42, BOARD, task("building"))).toBe("build-42-t02-bbbbbbbbbbbb-a2");
    expect(currentRunId(42, BOARD, task("fixing"))).toBe("build-42-t02-bbbbbbbbbbbb-a2-f1");
    // A round is named by the sum of the two counters: a conflict round raised `conflict_rounds`
    // alone, so the round after a review round is the second.
    const both = { ...task("fixing"), fix_rounds: 1, conflict_rounds: 1 };
    expect(currentRunId(42, BOARD, both)).toBe("build-42-t02-bbbbbbbbbbbb-a2-f2");
  });

  it("keeps run ids within the Workflows limit", () => {
    const id = buildRunId({
      issue: 9_999_999_999,
      task: "t12",
      kind: "fix",
      attempt: 99,
      round: 9,
      board: "d".repeat(40),
    });
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
  });
});

describe("namesRun", () => {
  const HEAD = "a".repeat(40);
  const fixing: TaskStatus = {
    ...task("fixing"),
    fix_cause: "review",
    pr: 7,
    head: HEAD,
  };
  const fix: BuildTrigger = {
    issue: 42,
    task: "t02",
    kind: "fix",
    attempt: 2,
    round: 1,
    cause: "review",
    pr: 7,
    head: HEAD,
    board: BOARD,
  };

  it("names a build only while the attempt is building", () => {
    const build: BuildTrigger = { issue: 42, task: "t02", kind: "build", attempt: 2, board: BOARD };
    expect(namesRun(task("building"), BOARD, build)).toBe(true);
    expect(namesRun(task("building"), BOARD, { ...build, attempt: 1 })).toBe(false);
    expect(namesRun(fixing, BOARD, build)).toBe(false);
  });

  it("names a run only on the board revision the status tracks", () => {
    const build: BuildTrigger = { issue: 42, task: "t02", kind: "build", attempt: 2, board: BOARD };
    // A re-plan's status, which restarts the task's attempts, never names the replaced board's.
    expect(namesRun(task("building"), NEXT, build)).toBe(false);
    expect(namesRun(task("building"), BOARD, { ...build, board: NEXT })).toBe(false);
    expect(namesRun(fixing, NEXT, fix)).toBe(false);
  });

  it("names the round the sum of the two counters gives", () => {
    const both: TaskStatus = { ...fixing, conflict_rounds: 1, fix_cause: "conflict" };
    const second: BuildTrigger = { ...fix, round: 2, cause: "conflict" };
    expect(namesRun(both, BOARD, second)).toBe(true);
    expect(namesRun(both, BOARD, fix)).toBe(false);
    expect(namesRun(fixing, BOARD, second)).toBe(false);
    expect(supersededReason(both, BOARD, fix)).toBe(
      "the status shows t02 fixing, attempt 2, fix round 2",
    );
  });

  it("names a fix round only for the same round, cause, pull request and head", () => {
    expect(namesRun(fixing, BOARD, fix)).toBe(true);
    expect(namesRun(task("in-review"), BOARD, fix)).toBe(false);
    expect(namesRun(fixing, BOARD, { ...fix, round: 2 })).toBe(false);
    expect(namesRun(fixing, BOARD, { ...fix, cause: "conflict" })).toBe(false);
    expect(namesRun(fixing, BOARD, { ...fix, pr: 8 })).toBe(false);
    expect(namesRun(fixing, BOARD, { ...fix, head: "b".repeat(40) })).toBe(false);
    expect(namesRun(fixing, BOARD, { ...fix, attempt: 1 })).toBe(false);
  });

  it("names a writer's round by its cause, and takes no review's or conflict's trigger for it", () => {
    const writer = buildTrigger(42, {
      kind: "fix",
      task: "t02",
      attempt: 2,
      round: 1,
      cause: "writer",
      comment: 900,
      pr: 7,
      head: HEAD,
      board: BOARD,
    });
    const asked = { ...fixing, fix_cause: "writer" as const };
    expect(namesRun(asked, BOARD, writer)).toBe(true);
    expect(namesRun(fixing, BOARD, writer)).toBe(false);
    expect(namesRun(asked, BOARD, fix)).toBe(false);
  });
});

describe("fix rounds' live checks", () => {
  const HEAD = "a".repeat(40);
  const fix = {
    issue: 42,
    task: "t02",
    kind: "fix",
    attempt: 2,
    round: 1,
    cause: "review",
    pr: 7,
    head: HEAD,
    board: BOARD,
  } as const;
  const expected = {
    branch: "factory/build-42-t02",
    repo: "o/r",
    ownLogins: ["factory[bot]"] as const,
  };
  const pull: FixPull = {
    state: "open",
    merged_at: null,
    user: { login: "factory[bot]" },
    head: { ref: "factory/build-42-t02", sha: HEAD, repo: { full_name: "O/R" } },
  };

  it("runs a round only on the App's open pull request from the build branch at its head", () => {
    expect(fixPullProblem(pull, fix, expected)).toBeNull();
    expect(
      fixPullProblem({ ...pull, head: { ...pull.head, ref: "other" } }, fix, expected),
    ).toEqual({ kind: "refused", reason: "pull request #7 is not from factory/build-42-t02" });
    expect(
      fixPullProblem(
        { ...pull, head: { ...pull.head, repo: { full_name: "fork/r" } } },
        fix,
        expected,
      )?.kind,
    ).toBe("refused");
    expect(
      fixPullProblem({ ...pull, head: { ...pull.head, repo: null } }, fix, expected)?.kind,
    ).toBe("refused");
  });

  it("refuses someone else's pull request from the build branch before checking it out", () => {
    // Even closed or moved: it is never the round's.
    for (const user of [{ login: "writer" }, null]) {
      expect(fixPullProblem({ ...pull, user, state: "closed" }, fix, expected)).toEqual({
        kind: "refused",
        reason: "pull request #7 is not the factory's own",
      });
    }
  });

  it("runs a round on a former App's pull request only while the deployment names that App", () => {
    const former = { ...pull, user: { login: "old-factory[bot]" } };
    // What a switch does today: the former App's open build pull request is no longer the factory's.
    expect(fixPullProblem(former, fix, expected)).toEqual({
      kind: "refused",
      reason: "pull request #7 is not the factory's own",
    });
    const both = { ...expected, ownLogins: ["factory[bot]", "old-factory[bot]"] as const };
    expect(fixPullProblem(former, fix, both)).toBeNull();
    // Any other bot is still someone else.
    const other = { ...pull, user: { login: "renovate[bot]" } };
    expect(fixPullProblem(other, fix, both)?.kind).toBe("refused");
  });

  it("supersedes a round whose pull request closed, merged or moved", () => {
    expect(fixPullProblem({ ...pull, state: "closed" }, fix, expected)?.kind).toBe("superseded");
    expect(
      fixPullProblem({ ...pull, merged_at: "2026-12-08T00:00:00Z" }, fix, expected)?.kind,
    ).toBe("superseded");
    expect(
      fixPullProblem({ ...pull, head: { ...pull.head, sha: "b".repeat(40) } }, fix, expected),
    ).toEqual({ kind: "superseded", reason: "pull request #7 moved since the scheduler read it" });
  });

  it("moves the branch only from the head the round started from", () => {
    expect(fixTipProblem(fix, HEAD)).toBeNull();
    // An "Update branch" merge pushed during the round would be dropped.
    expect(fixTipProblem(fix, "c".repeat(40))).toContain("moved to cccc");
    expect(fixTipProblem(fix, null)).toContain("moved to nothing");
  });

  it("accepts only the round's own earlier push from a retried step", () => {
    const C1 = "c".repeat(40);
    const tree = "e".repeat(40);
    const runId = "build-25-t1-a1-f1";
    const commit: TipCommit = {
      sha: C1,
      app: true,
      parents: [HEAD],
      message: `Fix it\n\nAutomated by the oxc-factory build agent (${runId}) for t1 of #25.`,
      tree,
    };
    const own = { commit, base: HEAD, runId };
    expect(fixTipProblem(fix, C1, own)).toBeNull();
    expect(fixTipProblem(fix, C1, { ...own, tree })).toBeNull();
    // Someone else's commit, or another run's, on top of the head.
    expect(fixTipProblem(fix, C1, { ...own, commit: { ...commit, app: false } })).not.toBeNull();
    expect(fixTipProblem(fix, C1, { ...own, runId: "build-25-t1-a1-f2" })).not.toBeNull();
    expect(fixTipProblem(fix, C1, { ...own, runId: "build-25-t1-a1-f" })).not.toBeNull();
    // Not built on the round's base, a merge, or a different change.
    expect(fixTipProblem(fix, C1, { ...own, base: "d".repeat(40) })).not.toBeNull();
    expect(
      fixTipProblem(fix, C1, { ...own, commit: { ...commit, parents: [HEAD, "d".repeat(40)] } }),
    ).not.toBeNull();
    expect(fixTipProblem(fix, C1, { ...own, tree: "f".repeat(40) })).not.toBeNull();
    // The commit read is not the tip, or none was read.
    expect(fixTipProblem(fix, "d".repeat(40), own)).not.toBeNull();
    expect(fixTipProblem(fix, C1, { ...own, commit: null })).not.toBeNull();
    expect(fixTipProblem(fix, null, own)).not.toBeNull();
  });

  it("refuses a file list that may be incomplete", () => {
    expect(incompleteFileList(12, 12)).toBeNull();
    expect(incompleteFileList(2999, 2999)).toBeNull();
    expect(incompleteFileList(3000, 3000)).not.toBeNull();
    expect(incompleteFileList(3000, 4500)).toBe(
      "GitHub listed 3000 of the 4500 files the pull request changes, so the factory cannot check them all",
    );
    expect(incompleteFileList(11, 12)).not.toBeNull();
  });
});

describe("a task's own run revision", () => {
  // An amend restarts the tasks it changed under the tip it writes on top of.
  const amended = { ...task("building"), run_key: NEXT };
  const onNext: BuildTrigger = { issue: 42, task: "t02", kind: "build", attempt: 2, board: NEXT };
  const onBoard: BuildTrigger = { ...onNext, board: BOARD };

  it("names the current run by the task's key, and the board's revision without one", () => {
    expect(currentRunId(42, BOARD, amended)).toBe(`build-42-t02-${NEXT.slice(0, 12)}-a2`);
    expect(currentRunId(42, BOARD, task("building"))).toBe(`build-42-t02-${BOARD.slice(0, 12)}-a2`);
    const amendedFix = { ...task("fixing"), run_key: NEXT };
    expect(currentRunId(42, BOARD, amendedFix)).toBe(`build-42-t02-${NEXT.slice(0, 12)}-a2-f1`);
  });

  it("names a run only on the revision the task keys its runs by", () => {
    expect(namesRun(amended, BOARD, onNext)).toBe(true);
    expect(namesRun(amended, BOARD, onBoard)).toBe(false);
    expect(namesRun(task("building"), BOARD, onNext)).toBe(false);
    expect(namesRun(task("building"), BOARD, onBoard)).toBe(true);
  });

  it("says which revision the task's runs are keyed by", () => {
    expect(supersededReason(amended, BOARD, onBoard)).toBe(
      `the status tracks board revision ${NEXT.slice(0, 12)}, not ${BOARD.slice(0, 12)}`,
    );
  });
});

describe("triggers stored before runs were named by board revision", () => {
  // The queue's pending slot can hold one across the deploy: it has no `board`.
  const legacyBuild: LegacyBuildTrigger = { issue: 42, task: "t02", kind: "build", attempt: 2 };
  const legacyFix: LegacyBuildTrigger = {
    issue: 42,
    task: "t02",
    kind: "fix",
    attempt: 2,
    round: 1,
    cause: "review",
    pr: 9,
    head: "a".repeat(40),
  };

  it("keep the id they had, without throwing", () => {
    expect(buildRunId(legacyBuild)).toBe("build-42-t02-a2");
    expect(buildRunId(legacyFix)).toBe("build-42-t02-a2-f1");
    expect(currentRunId(42, undefined, task("building"))).toBe("build-42-t02-a2");
    expect(currentRunId(42, undefined, task("fixing"))).toBe("build-42-t02-a2-f1");
    // Never the id of the same attempt on any revision, so the queue never reads it as a repeat.
    expect(buildRunId(legacyBuild)).not.toBe(currentRunId(42, BOARD, task("building")));
  });

  it("name no run, so load-task supersedes them and says why", () => {
    expect(namesRun(task("building"), BOARD, legacyBuild)).toBe(false);
    expect(namesRun(task("fixing"), BOARD, legacyFix)).toBe(false);
    expect(supersededReason(task("building"), BOARD, legacyBuild)).toBe(
      "the trigger was sent before build runs were named by board revision",
    );
  });

  it("are checked at the push on the revision load-task read", () => {
    expect(namesRun(task("building"), BOARD, { ...legacyBuild, board: BOARD })).toBe(true);
    expect(namesRun(task("building"), NEXT, { ...legacyBuild, board: BOARD })).toBe(false);
  });
});

describe("supersededReason", () => {
  const build: BuildTrigger = { issue: 42, task: "t02", kind: "build", attempt: 2, board: BOARD };

  it("names the board revision when that is what differs", () => {
    expect(supersededReason(task("building"), NEXT, build)).toBe(
      "the status tracks board revision cccccccccccc, not bbbbbbbbbbbb",
    );
  });

  it("names the task's state otherwise", () => {
    expect(supersededReason(task("waiting"), BOARD, build)).toBe(
      "the status shows t02 waiting, attempt 2, fix round 1",
    );
  });
});
