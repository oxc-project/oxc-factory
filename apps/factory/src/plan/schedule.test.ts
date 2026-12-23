import { describe, expect, it } from "vite-plus/test";
import { buildRunId, buildTrigger } from "../build/trigger.ts";
import type { FindingCounts } from "../review/planned.ts";
import type { Board, BoardTask } from "./board.ts";
import {
  BOARD_BUDGET_MS,
  MAX_CONFLICT_ROUNDS,
  MAX_FIX_ROUNDS,
  MAX_RETRIES,
  MAX_RUNNING_TASKS,
  STATUS_CAPS,
  UNCHECKED_DONE_REASON,
  closingPull,
  heldTaskIds,
  nextActions,
  type Action,
  type BaseFacts,
  type BoardFacts,
  type PersonMerge,
  type RunOutcome,
  type TaskFacts,
} from "./schedule.ts";
import {
  amendStatus,
  carryStatus,
  confirmStatus,
  MAX_STALE_PATHS,
  initialStatus,
  measureBoard,
  parseStatus,
  replanRefusal,
  type BuildStatus,
  type HoldStatus,
} from "./status.ts";

const SHA = "c".repeat(40);
const HEAD = "d".repeat(40);
const HEAD2 = "e".repeat(40);

function task(id: string, depends_on: string[] = [], extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id,
    title: `Task ${id}`,
    depends_on,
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
    repo: "oxc-project/oxc-factory",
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

const QUIET: BoardFacts = {
  stop: null,
  resume: null,
  closedOut: [],
  personMerge: null,
  fixRequest: null,
  standingFixes: [],
  tasks: {},
  // Nothing changed since the board's base: no task is marked stale.
  merged: { paths: [], pr: null },
  // The default branch is green: nothing is held.
  hold: false,
};

function facts(tasks: Record<string, Partial<TaskFacts>>, extra: Partial<BoardFacts> = {}) {
  const full: Record<string, TaskFacts> = {};
  for (const [id, f] of Object.entries(tasks)) {
    full[id] = { run: { kind: "none" }, pr: null, review: "none", ...f };
  }
  return { ...QUIET, ...extra, tasks: full };
}

function openPr(extra: Partial<NonNullable<TaskFacts["pr"]>> = {}): TaskFacts["pr"] {
  return { number: 7, state: "open", head: HEAD, mergeable: true, othersCommits: false, ...extra };
}

/** A `person-pr` advance's merged pull request, as `personMergeFact()` reduces it. */
function personMerge(extra: Partial<PersonMerge> = {}): PersonMerge {
  return { pr: 9, head: HEAD, merged: true, intoDefault: true, task: "p", writer: true, ...extra };
}

const kinds = (actions: Action[]) =>
  actions.map((a) =>
    a.kind === "build"
      ? `build ${a.task}#${a.attempt}`
      : a.kind === "fix"
        ? `fix ${a.task}#${a.attempt}.${a.round} ${a.cause}`
        : a.kind === "fix-refused"
          ? `refused #${a.pr} ${a.reason}`
          : a.kind === "notify"
            ? `notify ${a.notice.kind}`
            : a.kind,
  );

/** A status where `id` is in `state`, with a pull request when the state has one. */
function withTask(b: Board, id: string, patch: Partial<BuildStatus["tasks"][number]>): BuildStatus {
  const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
  const t = status.tasks.find((x) => x.id === id)!;
  Object.assign(t, patch);
  // As the scheduler writes it: the measures over the tasks as they now are.
  measureBoard(status, {});
  return status;
}

function check(b: Board, status: BuildStatus) {
  return parseStatus(JSON.stringify(status), b, SHA, STATUS_CAPS);
}

/** The status after the round that was running ended on the head it started from. */
function ended(status: BuildStatus): BuildStatus {
  return {
    ...status,
    tasks: status.tasks.map(({ fix_comment: _comment, ...task }) =>
      task.state === "fixing" ? { ...task, state: "in-review" as const, fix_cause: null } : task,
    ),
  };
}

describe("nextActions", () => {
  it("starts the tasks with no dependencies, and names the ones a person builds", () => {
    const b = board([task("t01"), task("t02", ["t01"]), task("t03", [], { build: "person" })]);
    const next = nextActions(b, null, QUIET, SHA);
    expect(kinds(next.actions)).toEqual(["build t01#1", "notify person-builds"]);
    expect(next.status.tasks.map((t) => t.state)).toEqual(["building", "waiting", "person-builds"]);
    expect(next.buildingLabel).toBe(true);
    expect(next.changed).toBe(true);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("starts at most MAX_RUNNING_TASKS at once, in board order", () => {
    const b = board(["t01", "t02", "t03", "t04", "t05"].map((id) => task(id)));
    const next = nextActions(b, null, QUIET, SHA);
    expect(kinds(next.actions)).toEqual(["build t01#1", "build t02#1", "build t03#1"]);
    expect(MAX_RUNNING_TASKS).toBe(3);
  });

  it("starts a dependent only once every dependency is merged", () => {
    const b = board([task("t01"), task("t02"), task("t03", ["t01", "t02"])]);
    let status = withTask(b, "t01", { state: "merged", pr: 1, head: HEAD });
    Object.assign(status.tasks[1]!, { state: "ready", pr: 2, head: HEAD, attempt: 1 });
    const ready = facts({ t02: { pr: openPr({ number: 2 }), review: "approve" } });
    expect(kinds(nextActions(b, status, ready, SHA).actions)).toEqual([]);
    const merged = facts({ t02: { pr: openPr({ number: 2, state: "merged" }) } });
    status = nextActions(b, status, merged, SHA).status;
    expect(status.tasks[1]!.state).toBe("merged");
    expect(status.tasks[2]!.state).toBe("building");
  });

  it("is level-triggered: the same facts twice change nothing the second time", () => {
    const b = board([task("t01"), task("t02", ["t01"])]);
    const first = nextActions(b, null, QUIET, SHA);
    const running = facts({ t01: { run: { kind: "running" } } });
    const second = nextActions(b, first.status, running, SHA);
    expect(second.actions).toEqual([]);
    expect(second.changed).toBe(false);
  });

  it("sends a run's trigger again when its run cannot be found", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "building", attempt: 2, failures: 1 });
    const next = nextActions(b, status, QUIET, SHA);
    expect(kinds(next.actions)).toEqual(["build t01#2"]);
    expect(next.changed).toBe(false);
  });

  it("moves a finished build to review with its pull request, and charges its time", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const done = facts({
      t01: { run: { kind: "succeeded", ms: 1000 }, pr: openPr(), review: "pending" },
    });
    const next = nextActions(b, status, done, SHA);
    expect(next.status.tasks[0]).toMatchObject({ state: "in-review", pr: 7, head: HEAD });
    expect(next.status.sandbox_ms).toBe(1000);
    expect(next.actions).toEqual([]);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("needs a person when a build succeeded without an open pull request", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const next = nextActions(b, status, facts({ t01: { run: { kind: "succeeded", ms: 1 } } }), SHA);
    expect(next.status.tasks[0]).toMatchObject({ state: "needs-person" });
    expect(kinds(next.actions)).toEqual(["notify needs-person"]);
  });

  it("retries a failed build once, then fails it", () => {
    const b = board([task("t01")]);
    let status = withTask(b, "t01", { state: "building", attempt: 1 });
    const failed = facts({ t01: { run: { kind: "failed", ms: 5, retry: true } } });
    let next = nextActions(b, status, failed, SHA);
    expect(kinds(next.actions)).toEqual(["build t01#2"]);
    status = next.status;
    next = nextActions(b, status, failed, SHA);
    expect(next.status.tasks[0]).toMatchObject({ state: "failed", attempt: 2, failures: 2 });
    expect(kinds(next.actions)).toEqual(["notify failed"]);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("closes a task whose run found it already on main as merged, with no pull request", () => {
    const b = board([task("t01"), task("t02", ["t01"])]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const commits = ["1".repeat(40), "2".repeat(40)];
    const covered = facts({
      t01: { run: { kind: "succeeded", ms: 1000, alreadyOnMain: { commits } } },
    });
    const next = nextActions(b, status, covered, SHA);
    // No pull request, no head, no hand-off to a person: the task is done, and says what covers it.
    expect(next.status.tasks[0]).toMatchObject({
      state: "merged",
      pr: null,
      head: null,
      reason: null,
      covered_by: commits,
    });
    expect(next.status.sandbox_ms).toBe(1000);
    expect(kinds(next.actions)).toEqual(["build t02#1"]);
    expect(next.status.tasks[1]!.state).toBe("building");
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("is done when every task's run found it already on main", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const covered = facts({
      t01: { run: { kind: "succeeded", ms: 1, alreadyOnMain: { commits: [] } } },
    });
    const next = nextActions(b, status, covered, SHA);
    expect(next.status.state).toBe("done");
    expect(next.status.tasks[0]!.covered_by).toEqual([]);
    expect(kinds(next.actions)).toEqual(["notify done"]);
    expect(next.buildingLabel).toBe(false);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("closes a fixing task whose round found it already on main, dropping its closed pull request", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", {
      state: "fixing",
      attempt: 1,
      pr: 7,
      head: HEAD,
      fix_rounds: 1,
      fix_cause: "conflict",
    });
    const commits = ["3".repeat(40)];
    const covered = facts({
      t01: {
        run: { kind: "succeeded", ms: 2, alreadyOnMain: { commits } },
        pr: openPr({ state: "closed" }),
      },
    });
    const next = nextActions(b, status, covered, SHA);
    // Neither hand-off fires: the task merged with no pull request, its closed one left behind.
    expect(next.status.tasks[0]).toMatchObject({
      state: "merged",
      pr: null,
      head: null,
      fix_cause: null,
      covered_by: commits,
    });
    expect(kinds(next.actions)).toEqual(["notify done"]);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("sends an already-done claim the factory could not check to a person, and one tick closes it", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const claim = facts({
      t01: { run: { kind: "failed", ms: 5, retry: false, uncheckedDone: true } },
    });
    // A tick that arrives with the failure counts for nothing: the comment showed no box yet.
    const same = nextActions(b, status, { ...claim, closedOut: ["t01"] }, SHA);
    expect(same.status.tasks[0]).toMatchObject({
      state: "needs-person",
      already_done_claim: true,
      reason: UNCHECKED_DONE_REASON,
      failures: 0,
    });
    expect(kinds(same.actions)).toEqual(["notify needs-person"]);
    expect(check(b, same.status)).toMatchObject({ ok: true });
    // The next advance reads the tick on the box the comment rendered.
    const ticked = nextActions(b, same.status, facts({}, { closedOut: ["t01"] }), SHA);
    expect(ticked.status.tasks[0]).toMatchObject({ state: "merged", pr: null, head: null });
    expect(ticked.status.tasks[0]!.already_done_claim).toBeUndefined();
    expect(ticked.status.tasks[0]!.reason).toBeNull();
    expect(ticked.status.state).toBe("done");
    expect(check(b, ticked.status)).toMatchObject({ ok: true });
  });

  it("fails a draft task's unchecked claim as an attempt, in a status the checks accept", () => {
    const b = board([task("t01", [], { build: "draft" })]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const claim = facts({
      t01: { run: { kind: "failed", ms: 5, retry: false, uncheckedDone: true } },
    });
    const next = nextActions(b, status, claim, SHA);
    // A draft task never waits for a person, so its failed claim fails the attempt: the status the
    // advance writes passes the factory's own check, rather than one it refuses.
    expect(next.status.tasks[0]).toMatchObject({
      state: "failed",
      reason: "build attempt 1 failed in a way a retry cannot change",
    });
    expect(next.status.tasks[0]!.already_done_claim).toBeUndefined();
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("clears an already-done claim when a resume restarts the task", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", {
      state: "needs-person",
      attempt: 1,
      reason: UNCHECKED_DONE_REASON,
      already_done_claim: true,
    });
    const next = nextActions(b, status, facts({}, { resume: 5 }), SHA);
    expect(next.status.tasks[0]).toMatchObject({ state: "building", attempt: 2, reason: null });
    expect(next.status.tasks[0]!.already_done_claim).toBeUndefined();
    expect(kinds(next.actions)).toEqual(["build t01#2"]);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("never retries a failure a retry cannot change", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const failed = facts({ t01: { run: { kind: "failed", ms: 5, retry: false } } });
    const next = nextActions(b, status, failed, SHA);
    expect(next.status.tasks[0]!.state).toBe("failed");
    expect(kinds(next.actions)).toEqual(["notify failed"]);
  });

  it("marks an approved pull request ready once, and merged when a person merges it", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    const approved = facts({ t01: { pr: openPr(), review: "approve" } });
    const ready = nextActions(b, status, approved, SHA);
    expect(kinds(ready.actions)).toEqual(["notify ready"]);
    expect(kinds(nextActions(b, ready.status, approved, SHA).actions)).toEqual([]);
    const merged = nextActions(
      b,
      ready.status,
      facts({ t01: { pr: openPr({ state: "merged" }) } }),
      SHA,
    );
    expect(merged.status.state).toBe("done");
    expect(merged.buildingLabel).toBe(false);
    expect(kinds(merged.actions)).toEqual(["notify done"]);
    expect(check(b, merged.status)).toMatchObject({ ok: true });
  });

  it("starts a fix round on blocking findings, up to MAX_FIX_ROUNDS", () => {
    const b = board([task("t01")]);
    let status = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    const blocking = facts({ t01: { pr: openPr(), review: "blocking" } });
    let next = nextActions(b, status, blocking, SHA);
    expect(kinds(next.actions)).toEqual(["fix t01#1.1 review"]);
    expect(next.status.tasks[0]).toMatchObject({ fix_rounds: 1, conflict_rounds: 0 });
    expect(check(b, next.status)).toMatchObject({ ok: true });
    // The round ended on the same head, still blocked: the last fix round.
    status = ended(next.status);
    next = nextActions(b, status, blocking, SHA);
    expect(kinds(next.actions)).toEqual(["fix t01#1.2 review"]);
    expect(next.status.tasks[0]).toMatchObject({ fix_rounds: 2, conflict_rounds: 0 });
    expect(check(b, next.status)).toMatchObject({ ok: true });
    status = ended(next.status);
    next = nextActions(b, status, blocking, SHA);
    expect(next.status.tasks[0]).toMatchObject({
      state: "needs-person",
      fix_rounds: MAX_FIX_ROUNDS,
      conflict_rounds: 0,
      reason: `the review still blocks it after ${MAX_FIX_ROUNDS} fix rounds`,
    });
    expect(kinds(next.actions)).toEqual(["notify needs-person"]);
  });

  it("gives a conflict rounds of its own, so it never spends the fix rounds", () => {
    const b = board([task("t01")]);
    // Both fix rounds are used, and the pull request now conflicts.
    let status = withTask(b, "t01", {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      fix_rounds: MAX_FIX_ROUNDS,
    });
    const conflict = facts({ t01: { pr: openPr({ mergeable: false }) } });
    let next = nextActions(b, status, conflict, SHA);
    expect(kinds(next.actions)).toEqual([`fix t01#1.${MAX_FIX_ROUNDS + 1} conflict`]);
    expect(next.status.tasks[0]).toMatchObject({
      state: "fixing",
      fix_rounds: MAX_FIX_ROUNDS,
      conflict_rounds: 1,
      fix_cause: "conflict",
    });
    expect(check(b, next.status)).toMatchObject({ ok: true });
    // Each further conflict round spends only the conflict cap, and raises the round's number.
    status = ended(next.status);
    for (let round = 2; round <= MAX_CONFLICT_ROUNDS; round++) {
      next = nextActions(b, status, conflict, SHA);
      expect(kinds(next.actions)).toEqual([`fix t01#1.${MAX_FIX_ROUNDS + round} conflict`]);
      expect(next.status.tasks[0]).toMatchObject({
        state: "fixing",
        fix_rounds: MAX_FIX_ROUNDS,
        conflict_rounds: round,
      });
      expect(check(b, next.status)).toMatchObject({ ok: true });
      status = ended(next.status);
    }
    next = nextActions(b, status, conflict, SHA);
    expect(next.status.tasks[0]).toMatchObject({
      state: "needs-person",
      fix_rounds: MAX_FIX_ROUNDS,
      conflict_rounds: MAX_CONFLICT_ROUNDS,
      reason: `its pull request conflicts, and its ${MAX_CONFLICT_ROUNDS} conflict rounds are used`,
    });
    expect(kinds(next.actions)).toEqual(["notify needs-person"]);
  });

  describe("a writer's /fix", () => {
    const request = { comment: 900, pr: 7 };
    const inReview = (b: Board, extra: Partial<BuildStatus["tasks"][number]> = {}) =>
      withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD, ...extra });

    it("starts a writer's round on an in-review task, naming the comment it read", () => {
      const b = board([task("t01")]);
      const next = nextActions(
        b,
        inReview(b),
        facts({ t01: { pr: openPr() } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(next.actions)).toEqual(["fix t01#1.1 writer"]);
      expect(next.actions[0]).toMatchObject({
        kind: "fix",
        cause: "writer",
        comment: 900,
        pr: 7,
        head: HEAD,
      });
      expect(next.status.tasks[0]).toMatchObject({
        state: "fixing",
        fix_cause: "writer",
        fix_comment: 900,
        fix_rounds: 1,
      });
      expect(check(b, next.status)).toMatchObject({ ok: true });
    });

    it("resends a writer's round it cannot find with its comment, and drops it when it ends", () => {
      const b = board([task("t01")]);
      const started = nextActions(
        b,
        inReview(b),
        facts({ t01: { pr: openPr() } }, { fixRequest: request }),
        SHA,
      ).status;
      // The trigger never arrived: the advance sends it again, still naming the comment.
      const resent = nextActions(b, started, facts({ t01: { pr: openPr() } }), SHA);
      expect(kinds(resent.actions)).toEqual(["fix t01#1.1 writer"]);
      expect(resent.actions[0]).toMatchObject({ comment: 900, pr: 7, head: HEAD });
      const ended = nextActions(
        b,
        started,
        facts({ t01: { run: { kind: "succeeded", ms: 5 }, pr: openPr({ head: HEAD2 }) } }),
        SHA,
      );
      expect(ended.status.tasks[0]).toMatchObject({ state: "in-review", fix_cause: null });
      expect(ended.status.tasks[0]).not.toHaveProperty("fix_comment");
      expect(check(b, ended.status)).toMatchObject({ ok: true });
    });

    it("starts one on a ready task too", () => {
      const b = board([task("t01")]);
      const next = nextActions(
        b,
        inReview(b, { state: "ready" }),
        facts({ t01: { pr: openPr(), review: "approve" } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(next.actions)).toEqual(["fix t01#1.1 writer"]);
      expect(next.status.tasks[0]).toMatchObject({ state: "fixing", fix_cause: "writer" });
    });

    it("counts against MAX_FIX_ROUNDS, and answers the request once they are used", () => {
      const b = board([task("t01")]);
      let status = inReview(b);
      for (let round = 1; round <= MAX_FIX_ROUNDS; round++) {
        const next = nextActions(
          b,
          status,
          facts({ t01: { pr: openPr() } }, { fixRequest: request }),
          SHA,
        );
        expect(kinds(next.actions)).toEqual([`fix t01#1.${round} writer`]);
        // The round ended on the same head, which the scheduler read again.
        const { fix_comment: _comment, ...ended } = next.status.tasks[0]!;
        status = { ...next.status, tasks: [{ ...ended, state: "in-review", fix_cause: null }] };
        expect(check(b, status)).toMatchObject({ ok: true });
      }
      const capped = nextActions(
        b,
        status,
        facts({ t01: { pr: openPr() } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(capped.actions)).toEqual(["refused #7 cap"]);
      expect(capped.status.tasks[0]).toMatchObject({
        state: "in-review",
        fix_rounds: MAX_FIX_ROUNDS,
        conflict_rounds: 0,
      });
      expect(capped.changed).toBe(false);
    });

    it("answers every request that starts nothing on its pull request", () => {
      const b = board([task("t01")]);
      // No task's status names the pull request.
      let next = nextActions(
        b,
        inReview(b, { pr: 8, head: HEAD }),
        facts({ t01: { pr: openPr({ number: 8 }) } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(next.actions)).toEqual(["refused #7 no-task"]);
      // A round is already running on it.
      const fixing = withTask(b, "t01", {
        state: "fixing",
        attempt: 1,
        fix_rounds: 1,
        fix_cause: "review",
        pr: 7,
        head: HEAD,
      });
      next = nextActions(
        b,
        fixing,
        facts({ t01: { run: { kind: "running" }, pr: openPr() } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(next.actions)).toEqual(["refused #7 running"]);
      // A draft task's or a person's status names a pull request only one the checks refuse.
      for (const [build, state] of [
        ["draft", "in-review"],
        ["person", "person-builds"],
      ] as const) {
        const own = board([task("t01", [], { build })]);
        next = nextActions(
          own,
          withTask(own, "t01", { state, attempt: 1, pr: 7, head: HEAD }),
          facts({ t01: { pr: openPr() } }, { fixRequest: request }),
          SHA,
        );
        expect(kinds(next.actions)).toEqual([`refused #7 ${build}`]);
      }
      // The board is not building.
      const stopped = { ...inReview(b), state: "stopped" as const, stopped: "person" as const };
      next = nextActions(
        b,
        stopped,
        facts({ t01: { pr: openPr() } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(next.actions)).toEqual(["refused #7 stopped"]);
    });

    it("starts one on a task a person has, on its open pull request's live head", () => {
      const b = board([task("t01")]);
      const needs = inReview(b, {
        state: "needs-person",
        fix_rounds: 1,
        reason: "fix round 1 failed",
      });
      const next = nextActions(
        b,
        needs,
        facts({ t01: { pr: openPr({ head: HEAD2 }) } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(next.actions)).toEqual(["fix t01#1.2 writer"]);
      expect(next.actions[0]).toMatchObject({ comment: 900, head: HEAD2 });
      expect(next.status.tasks[0]).toMatchObject({
        state: "fixing",
        fix_cause: "writer",
        fix_rounds: 2,
        head: HEAD2,
        reason: null,
      });
      expect(check(b, next.status)).toMatchObject({ ok: true });
    });

    it("answers a request on a task a person has that a round cannot fix", () => {
      const b = board([task("t01")]);
      const needs = (extra: Partial<BuildStatus["tasks"][number]> = {}) =>
        inReview(b, { state: "needs-person", reason: "it needs a person", ...extra });
      for (const [status, pr, reason] of [
        [needs({ fix_rounds: MAX_FIX_ROUNDS }), openPr(), "cap"],
        [needs(), openPr({ othersCommits: true }), "others"],
        [needs(), openPr({ state: "closed" }), "not-open"],
        [needs(), null, "not-open"],
      ] as const) {
        const next = nextActions(b, status, facts({ t01: { pr } }, { fixRequest: request }), SHA);
        expect(kinds(next.actions)).toEqual([`refused #7 ${reason}`]);
        expect(next.status.tasks[0]!.state).toBe("needs-person");
        expect(next.changed).toBe(false);
      }
      // One that just lost its pull request is handed to a person, and answered, in one advance.
      const lost = nextActions(
        b,
        inReview(b),
        facts({ t01: { pr: openPr({ othersCommits: true }) } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(lost.actions)).toEqual(["refused #7 others", "notify needs-person"]);
    });

    it("leaves the round to a blocking review when both want it", () => {
      const b = board([task("t01")]);
      const next = nextActions(
        b,
        inReview(b),
        facts({ t01: { pr: openPr(), review: "blocking" } }, { fixRequest: request }),
        SHA,
      );
      expect(kinds(next.actions)).toEqual(["fix t01#1.1 review"]);
      expect(next.status.tasks[0]).toMatchObject({ state: "fixing", fix_cause: "review" });
    });

    describe("while every slot is taken", () => {
      const b = board([task("t01"), task("t02"), task("t03"), task("t04")]);
      const busy = (patch: Partial<BuildStatus["tasks"][number]> = {}) => {
        const status = withTask(b, "t04", {
          state: "in-review",
          attempt: 1,
          pr: 7,
          head: HEAD,
          ...patch,
        });
        for (const id of ["t01", "t02", "t03"]) {
          Object.assign(
            status.tasks.find((t) => t.id === id)!,
            { state: "building", attempt: 1 },
          );
        }
        return status;
      };
      const running = { run: { kind: "running" as const } };
      const done = { run: { kind: "failed" as const, ms: 0, retry: false } };
      const waiting = { comment: 900, pr: 7, head: HEAD };
      const t04 = (next: { status: BuildStatus }) => next.status.tasks[3]!;

      it("keeps the granted request in the status, unanswered", () => {
        const next = nextActions(
          b,
          busy(),
          facts(
            { t01: running, t02: running, t03: running, t04: { pr: openPr() } },
            { fixRequest: request },
          ),
          SHA,
        );
        expect(next.actions).toEqual([]);
        expect(t04(next)).toMatchObject({ state: "in-review", fix_request: waiting });
        expect(next.changed).toBe(true);
        expect(check(b, next.status)).toMatchObject({ ok: true });
      });

      it("keeps a waiting request while no slot frees, changing nothing", () => {
        const status = busy({ fix_request: waiting });
        const next = nextActions(
          b,
          status,
          facts(
            { t01: running, t02: running, t03: running, t04: { pr: openPr() } },
            { standingFixes: [900] },
          ),
          SHA,
        );
        expect(next.actions).toEqual([]);
        expect(t04(next).fix_request).toEqual(waiting);
        expect(next.changed).toBe(false);
      });

      it("starts the waiting request once a slot frees, naming its comment", () => {
        const next = nextActions(
          b,
          busy({ fix_request: waiting }),
          facts(
            { t01: done, t02: running, t03: running, t04: { pr: openPr() } },
            { standingFixes: [900] },
          ),
          SHA,
        );
        expect(kinds(next.actions)).toEqual(["fix t04#1.1 writer", "notify failed"]);
        expect(next.actions[0]).toMatchObject({ comment: 900, pr: 7, head: HEAD });
        expect(t04(next)).toMatchObject({ state: "fixing", fix_cause: "writer" });
        expect(t04(next).fix_request).toBeUndefined();
        expect(check(b, next.status)).toMatchObject({ ok: true });
      });

      it("starts a waiting request on a task a person has", () => {
        const next = nextActions(
          b,
          busy({
            state: "needs-person",
            reason: "fix round 1 failed",
            fix_rounds: 1,
            fix_request: waiting,
          }),
          facts(
            { t01: done, t02: running, t03: running, t04: { pr: openPr() } },
            { standingFixes: [900] },
          ),
          SHA,
        );
        expect(kinds(next.actions)).toEqual(["fix t04#1.2 writer", "notify failed"]);
        expect(t04(next)).toMatchObject({ state: "fixing", reason: null });
      });

      it("drops a waiting request, answered, when its pull request closed, its head moved, or its rounds are used", () => {
        for (const [patch, pr, reason] of [
          [{}, openPr({ state: "closed" }), "not-open"],
          [{}, openPr({ head: HEAD2 }), "moved"],
          [{ fix_rounds: MAX_FIX_ROUNDS }, openPr(), "cap"],
          [{}, openPr({ othersCommits: true }), "others"],
          [{}, openPr({ head: HEAD2, othersCommits: true }), "others"],
        ] as const) {
          const next = nextActions(
            b,
            busy({ ...patch, fix_request: waiting }),
            facts({ t01: done, t02: running, t03: running, t04: { pr } }, { standingFixes: [900] }),
            SHA,
          );
          expect(kinds(next.actions)).toContain(`refused #7 ${reason}`);
          expect(next.actions.some((a) => a.kind === "fix" && a.cause === "writer")).toBe(false);
          expect(t04(next).fix_request).toBeUndefined();
          expect(check(b, next.status)).toMatchObject({ ok: true });
        }
      });

      it("drops a waiting request, answered, when the board stops", () => {
        const next = nextActions(
          b,
          busy({ fix_request: waiting }),
          facts(
            { t01: running, t02: running, t03: running, t04: { pr: openPr() } },
            { standingFixes: [900], stop: 5 },
          ),
          SHA,
        );
        expect(kinds(next.actions)).toContain("refused #7 stopped");
        expect(t04(next).fix_request).toBeUndefined();
        // Its own answer, or none once it merged, rather than the stop's.
        for (const [pr, answer] of [
          [openPr({ head: HEAD2 }), ["refused #7 moved"]],
          [openPr({ state: "merged" }), []],
        ] as const) {
          const other = nextActions(
            b,
            busy({ fix_request: waiting }),
            facts(
              { t01: running, t02: running, t03: running, t04: { pr } },
              { standingFixes: [900], stop: 5 },
            ),
            SHA,
          );
          expect(kinds(other.actions).filter((k) => k.startsWith("refused"))).toEqual(answer);
        }
      });

      it("drops a waiting request unanswered when its comment no longer stands, the task merged, or a review takes the round", () => {
        for (const [standing, t04Facts] of [
          [[], { pr: openPr() }],
          [[900], { pr: openPr({ state: "merged" }) }],
          [[900], { pr: openPr(), review: "blocking" }],
        ] as const) {
          const next = nextActions(
            b,
            busy({ fix_request: waiting }),
            facts(
              { t01: done, t02: running, t03: running, t04: t04Facts },
              { standingFixes: standing },
            ),
            SHA,
          );
          expect(next.actions.some((a) => a.kind === "fix-refused")).toBe(false);
          expect(next.actions.some((a) => a.kind === "fix" && a.cause === "writer")).toBe(false);
          expect(t04(next).fix_request).toBeUndefined();
        }
      });

      it("replaces a waiting request with a newer one on the same pull request", () => {
        const next = nextActions(
          b,
          busy({ fix_request: waiting }),
          facts(
            { t01: running, t02: running, t03: running, t04: { pr: openPr() } },
            { fixRequest: { comment: 901, pr: 7 } },
          ),
          SHA,
        );
        expect(next.actions).toEqual([]);
        expect(t04(next).fix_request).toEqual({ ...waiting, comment: 901 });
      });
    });
  });

  it("ends a fix round's task merged when its pull request merged, once the round ended", () => {
    const b = board([task("t01"), task("t02", ["t01"])]);
    const status = withTask(b, "t01", {
      state: "fixing",
      attempt: 1,
      fix_rounds: 1,
      fix_cause: "review",
      pr: 7,
      head: HEAD,
    });
    const merged = openPr({ state: "merged", head: HEAD2 });
    // A round still running keeps the task `fixing`, so the time it ends with is charged.
    const running = nextActions(
      b,
      status,
      facts({ t01: { run: { kind: "running" }, pr: merged } }),
      SHA,
    );
    expect(running.status.tasks[0]).toMatchObject({ state: "fixing", head: HEAD });
    expect(running.actions).toEqual([]);
    expect(running.changed).toBe(false);
    for (const run of [
      { kind: "none" },
      { kind: "succeeded", ms: 5 },
      { kind: "failed", ms: 5, retry: true },
    ] as const) {
      const next = nextActions(b, running.status, facts({ t01: { run, pr: merged } }), SHA);
      expect(next.status.tasks[0]).toMatchObject({ state: "merged", head: HEAD2, fix_cause: null });
      expect(next.status.sandbox_ms).toBe(run.kind === "none" ? 0 : 5);
      expect(kinds(next.actions)).toEqual(["build t02#1"]);
      expect(check(b, next.status)).toMatchObject({ ok: true });
    }
    // Another pull request merged from the branch is not the round's.
    const other = nextActions(
      b,
      status,
      facts({
        t01: { run: { kind: "succeeded", ms: 5 }, pr: openPr({ number: 8, state: "merged" }) },
      }),
      SHA,
    );
    expect(other.status.tasks[0]!.state).toBe("needs-person");
  });

  describe("a fix round that failed", () => {
    const fixing = (b: Board, extra: Partial<BuildStatus["tasks"][number]> = {}) =>
      withTask(b, "t01", {
        state: "fixing",
        attempt: 1,
        fix_rounds: 1,
        fix_cause: "review",
        pr: 7,
        head: HEAD,
        ...extra,
      });
    const failed = (retry: boolean) => ({ kind: "failed", ms: 5, retry }) as const;

    it("takes another round, while rounds are left, on a failure a retry may change", () => {
      const b = board([task("t01")]);
      const review = nextActions(
        b,
        fixing(b),
        facts({ t01: { run: failed(true), pr: openPr(), review: "blocking" } }),
        SHA,
      );
      expect(kinds(review.actions)).toEqual(["fix t01#1.2 review"]);
      expect(review.status.tasks[0]).toMatchObject({
        state: "fixing",
        fix_rounds: 2,
        fix_cause: "review",
        reason: null,
      });
      expect(review.status.sandbox_ms).toBe(5);
      expect(check(b, review.status)).toMatchObject({ ok: true });

      const conflict = nextActions(
        b,
        fixing(b, { fix_rounds: 0, conflict_rounds: 1, fix_cause: "conflict" }),
        facts({ t01: { run: failed(true), pr: openPr({ mergeable: false }) } }),
        SHA,
      );
      expect(conflict.actions[0]).toMatchObject({ kind: "fix", round: 2, cause: "conflict" });
      expect(conflict.status.tasks[0]).toMatchObject({ fix_rounds: 0, conflict_rounds: 2 });
    });

    it("retries a failed conflict round while conflict rounds are left, not fix rounds", () => {
      const b = board([task("t01")]);
      const conflict = facts({ t01: { run: failed(true), pr: openPr({ mergeable: false }) } });
      // Both fix rounds are used, and the conflict round that just failed was the last one.
      const next = nextActions(
        b,
        fixing(b, {
          fix_rounds: MAX_FIX_ROUNDS,
          conflict_rounds: MAX_CONFLICT_ROUNDS - 1,
          fix_cause: "conflict",
        }),
        conflict,
        SHA,
      );
      expect(kinds(next.actions)).toEqual([
        `fix t01#1.${MAX_FIX_ROUNDS + MAX_CONFLICT_ROUNDS} conflict`,
      ]);
      expect(next.status.tasks[0]).toMatchObject({
        state: "fixing",
        fix_rounds: MAX_FIX_ROUNDS,
        conflict_rounds: MAX_CONFLICT_ROUNDS,
        fix_cause: "conflict",
      });
      expect(check(b, next.status)).toMatchObject({ ok: true });
      // The same failure with no conflict round left hands the task to a person, naming the round.
      const last = nextActions(
        b,
        fixing(b, {
          fix_rounds: MAX_FIX_ROUNDS,
          conflict_rounds: MAX_CONFLICT_ROUNDS,
          fix_cause: "conflict",
        }),
        conflict,
        SHA,
      );
      expect(last.status.tasks[0]).toMatchObject({
        state: "needs-person",
        reason: `fix round ${MAX_FIX_ROUNDS + MAX_CONFLICT_ROUNDS} failed`,
      });
      expect(kinds(last.actions)).toEqual(["notify needs-person"]);
    });

    it("leaves the task in review when its pull request no longer wants a round", () => {
      const b = board([task("t01")]);
      const next = nextActions(
        b,
        fixing(b, { fix_cause: "conflict" }),
        facts({ t01: { run: failed(true), pr: openPr() } }),
        SHA,
      );
      expect(next.actions).toEqual([]);
      expect(next.status.tasks[0]).toMatchObject({ state: "in-review", fix_cause: null });
      expect(check(b, next.status)).toMatchObject({ ok: true });
    });

    it("observes the pull request like a task in review before it retries", () => {
      const b = board([task("t01")]);
      for (const pr of [openPr({ othersCommits: true }), openPr({ state: "closed" }), null]) {
        const next = nextActions(
          b,
          // A closed pull request is named as closed, even when the round moved its head.
          fixing(b, pr?.state === "closed" ? { head: HEAD2 } : {}),
          facts({ t01: { run: failed(true), pr, review: "blocking" } }),
          SHA,
        );
        expect(next.status.tasks[0]!.state).toBe("needs-person");
        expect(next.status.tasks[0]!.reason).not.toMatch(/fix round/);
        expect(kinds(next.actions)).toEqual(["notify needs-person"]);
      }
    });

    it("hands the task to a person on a failure a retry cannot change, a writer's, the last, or one that moved its branch", () => {
      const b = board([task("t01")]);
      for (const [status, run] of [
        [fixing(b), failed(false)],
        [fixing(b, { fix_cause: "writer" }), failed(true)],
        [fixing(b, { fix_rounds: MAX_FIX_ROUNDS }), failed(true)],
        // The round moved the branch, then failed: nothing would review the new head.
        [fixing(b, { head: HEAD2 }), failed(true)],
      ] as const) {
        const next = nextActions(
          b,
          status,
          facts({ t01: { run, pr: openPr(), review: "blocking" } }),
          SHA,
        );
        expect(next.status.tasks[0]).toMatchObject({
          state: "needs-person",
          fix_cause: null,
          reason: `fix round ${status.tasks[0]!.fix_rounds} failed`,
        });
        expect(kinds(next.actions)).toEqual(["notify needs-person"]);
        expect(check(b, next.status)).toMatchObject({ ok: true });
      }
    });
  });

  it("hands a task to a person when its branch has someone else's commit or its PR closes", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    for (const pr of [openPr({ othersCommits: true }), openPr({ state: "closed" }), null]) {
      const next = nextActions(b, status, facts({ t01: { pr } }), SHA);
      expect(next.status.tasks[0]!.state).toBe("needs-person");
    }
  });

  it("stops on plan: stop, lets running attempts finish, and starts nothing new", () => {
    const b = board([task("t01"), task("t02"), task("t03", ["t01"])]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const stop = facts(
      { t01: { run: { kind: "succeeded", ms: 1 }, pr: openPr(), review: "blocking" } },
      { stop: 3 },
    );
    const next = nextActions(b, status, stop, SHA);
    expect(next.status).toMatchObject({ state: "stopped", stopped: "person" });
    expect(next.status.tasks.map((t) => t.state)).toEqual(["in-review", "waiting", "waiting"]);
    expect(kinds(next.actions)).toEqual(["remove-stop-label", "notify stopped"]);
    expect(next.buildingLabel).toBe(false);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("lets a newer stop win over a resume in the same read, and consumes the resume", () => {
    const b = board([task("t01")]);
    const status = { ...initialStatus(b, SHA, BOARD_BUDGET_MS), handled_resume: 2 };
    for (const stop of [6, "unknown"] as const) {
      const next = nextActions(b, status, { ...QUIET, stop, resume: 5 }, SHA);
      expect(next.status).toMatchObject({ state: "stopped", stopped: "person", handled_resume: 5 });
      expect(kinds(next.actions)).toEqual(["remove-stop-label", "notify stopped"]);
      const later = nextActions(b, next.status, { ...QUIET, resume: 5 }, SHA);
      expect(later.status.state).toBe("stopped");
      expect(later.changed).toBe(false);
    }
  });

  it("lets a newer resume win over a stop in the same read, and removes the stop", () => {
    const b = board([task("t01")]);
    const status = { ...initialStatus(b, SHA, BOARD_BUDGET_MS), handled_resume: 2 };
    const next = nextActions(b, status, { ...QUIET, stop: 4, resume: 5 }, SHA);
    expect(next.status).toMatchObject({ state: "building", stopped: null, handled_resume: 5 });
    expect(kinds(next.actions)).toEqual(["remove-stop-label", "build t01#1"]);
    const stopped = { ...status, state: "stopped" as const, stopped: "person" as const };
    const resumed = nextActions(b, stopped, { ...QUIET, stop: 4, resume: 5 }, SHA);
    expect(resumed.status).toMatchObject({ state: "building", stopped: null, handled_resume: 5 });
    expect(kinds(resumed.actions)).toEqual(["remove-stop-label", "build t01#1"]);
  });

  it("stops at the budget, and a resume grants one more budget", () => {
    const b = board([task("t01"), task("t02")]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    status.sandbox_ms = BOARD_BUDGET_MS - 10;
    const spent = facts({ t01: { run: { kind: "failed", ms: 10, retry: true } } });
    const stopped = nextActions(b, status, spent, SHA);
    expect(stopped.status).toMatchObject({ state: "stopped", stopped: "budget" });
    expect(kinds(stopped.actions)).toEqual(["notify stopped"]);
    const resumed = nextActions(b, stopped.status, { ...QUIET, resume: 5 }, SHA);
    expect(resumed.status).toMatchObject({ state: "building", budget_ms: 2 * BOARD_BUDGET_MS });
    expect(kinds(resumed.actions)).toEqual(["build t01#2", "build t02#1"]);
  });

  it("gives a failed task one more attempt on resume, and a restarted one a fresh pull request", () => {
    const b = board([task("t01"), task("t02")]);
    const status = withTask(b, "t01", { state: "failed", attempt: 2, failures: 2, reason: "x" });
    Object.assign(status.tasks[1]!, {
      state: "needs-person",
      attempt: 1,
      fix_rounds: 1,
      conflict_rounds: 1,
      pr: 8,
      head: HEAD,
      reason: "closed",
    });
    const resume = facts({ t02: { pr: openPr({ number: 8, state: "closed" }) } }, { resume: 5 });
    let next = nextActions(b, status, resume, SHA);
    expect(kinds(next.actions)).toEqual(["build t01#3", "build t02#2"]);
    expect(next.status.tasks[1]).toMatchObject({
      pr: null,
      fix_rounds: 0,
      conflict_rounds: 0,
      reason: null,
    });
    expect(check(b, next.status)).toMatchObject({ ok: true });
    next = nextActions(
      b,
      next.status,
      facts({ t01: { run: { kind: "failed", ms: 1, retry: true } } }),
      SHA,
    );
    expect(next.status.tasks[0]!.state).toBe("failed");
  });

  it("keeps a needs-person task with an open pull request on resume, and sees it merged", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", {
      state: "needs-person",
      attempt: 1,
      pr: 7,
      head: HEAD,
      reason: "x",
    });
    const kept = nextActions(b, status, facts({ t01: { pr: openPr() } }, { resume: 5 }), SHA);
    expect(kept.status.tasks[0]!.state).toBe("needs-person");
    expect(kept.actions).toEqual([]);
    const merged = nextActions(b, status, facts({ t01: { pr: openPr({ state: "merged" }) } }), SHA);
    expect(merged.status.tasks[0]).toMatchObject({ state: "merged", reason: null });
    expect(merged.status.state).toBe("done");
  });

  it("takes the approval on the first advance as handled, closing out no person's task", () => {
    const b = board([task("p", [], { build: "person" }), task("f", ["p"])]);
    const next = nextActions(b, null, { ...QUIET, resume: 5 }, SHA);
    expect(next.status.tasks.map((t) => t.state)).toEqual(["person-builds", "waiting"]);
    expect(next.status.handled_resume).toBe(5);
    expect(kinds(next.actions)).toEqual(["notify person-builds"]);
    const again = nextActions(b, next.status, { ...QUIET, resume: 5 }, SHA);
    expect(again.changed).toBe(false);
  });

  it("never closes out a person's task on a resume that retries a failed one", () => {
    const b = board([task("p", [], { build: "person" }), task("f"), task("g", ["p"])]);
    const status = withTask(b, "f", { state: "failed", attempt: 2, failures: 2, reason: "x" });
    const next = nextActions(b, status, { ...QUIET, resume: 5 }, SHA);
    expect(next.status.tasks.map((t) => t.state)).toEqual(["person-builds", "building", "waiting"]);
    expect(kinds(next.actions)).toEqual(["build f#3"]);
  });

  it("closes out a person's task a writer closed out, once its dependencies are merged", () => {
    const b = board([task("t01"), task("p", ["t01"], { build: "person" }), task("g", ["p"])]);
    const status = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    const closed = { closedOut: ["p"] };
    const early = nextActions(b, status, facts({ t01: { pr: openPr() } }, closed), SHA);
    expect(early.status.tasks[1]!.state).toBe("person-builds");
    const late = nextActions(
      b,
      status,
      facts({ t01: { pr: openPr({ state: "merged" }) } }, closed),
      SHA,
    );
    // The comment that showed p's box was rendered before t01 merged, so the tick waits.
    expect(late.status.tasks.map((t) => t.state)).toEqual(["merged", "person-builds", "waiting"]);
    const shown = nextActions(b, late.status, facts({}, closed), SHA);
    expect(shown.status.tasks.map((t) => t.state)).toEqual(["merged", "merged", "building"]);
    expect(kinds(shown.actions)).toEqual(["build g#1"]);
    expect(check(b, shown.status)).toMatchObject({ ok: true });
  });

  it("closes a person's task out from its merged pull request, recording it as its own", () => {
    const b = board([task("p", [], { build: "person" })]);
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    const next = nextActions(b, status, facts({}, { personMerge: personMerge() }), SHA);
    expect(next.status.tasks[0]).toMatchObject({
      state: "merged",
      pr: 9,
      head: HEAD,
      reason: null,
    });
    expect(next.status.state).toBe("done");
    expect(kinds(next.actions)).toEqual(["notify done"]);
    // `parseStatus()` accepts a merged person's task with the pull request it records.
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("closes nothing out when the merge is not a writer's, into the default branch, naming a task", () => {
    const b = board([task("p", [], { build: "person" })]);
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    for (const fact of [
      personMerge({ merged: false }),
      personMerge({ intoDefault: false }),
      personMerge({ task: null }),
      personMerge({ task: "t99" }),
      personMerge({ writer: false }),
    ]) {
      const next = nextActions(b, status, facts({}, { personMerge: fact }), SHA);
      expect(next.status.tasks[0]!.state).toBe("person-builds");
      expect(next.changed).toBe(false);
      expect(next.status.state).toBe("building");
    }
  });

  it("closes a person's task out only once every dependency is merged", () => {
    const b = board([task("t01"), task("p", ["t01"], { build: "person" })]);
    const status = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    const early = nextActions(
      b,
      status,
      facts({ t01: { pr: openPr() } }, { personMerge: personMerge() }),
      SHA,
    );
    expect(early.status.tasks[1]!.state).toBe("person-builds");
    const late = nextActions(
      b,
      status,
      facts({ t01: { pr: openPr({ state: "merged" }) } }, { personMerge: personMerge() }),
      SHA,
    );
    expect(late.status.tasks[1]).toMatchObject({ state: "merged", pr: 9, head: HEAD });
  });

  it("closes a drafted task out from the merged pull request a person opened for its diff", () => {
    const b = board([
      task("t01", [], { build: "draft", files: [".github/"] }),
      task("t02", ["t01"]),
    ]);
    const status = withTask(b, "t01", { state: "drafted", attempt: 1 });
    const next = nextActions(
      b,
      status,
      facts({}, { personMerge: personMerge({ task: "t01" }) }),
      SHA,
    );
    expect(next.status.tasks[0]).toMatchObject({ state: "merged", pr: 9, head: HEAD });
    expect(kinds(next.actions)).toEqual(["build t02#1"]);
    expect(check(b, next.status)).toMatchObject({ ok: true });
    // A draft task that has not posted its diff waits for its build, not for a pull request.
    const building = withTask(b, "t01", { state: "building", attempt: 1 });
    const early = nextActions(
      b,
      building,
      facts({}, { personMerge: personMerge({ task: "t01" }) }),
      SHA,
    );
    expect(early.status.tasks[0]!.state).toBe("building");
  });

  it("drafts a draft task's change, and closes it out once a writer ticks the box it showed", () => {
    const draft = { build: "draft" as const, files: [".github/workflows/"] };
    const b = board([task("t01", [], draft), task("t02", ["t01"])]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const done = facts({ t01: { run: { kind: "succeeded", ms: 500, drafted: true } } });
    const drafted = nextActions(b, status, done, SHA);
    expect(drafted.status.tasks.map((t) => t.state)).toEqual(["drafted", "waiting"]);
    expect(drafted.status.tasks[0]).toMatchObject({ pr: null, head: null });
    expect(drafted.status.sandbox_ms).toBe(500);
    expect(kinds(drafted.actions)).toEqual(["notify drafted"]);
    expect(check(b, drafted.status)).toMatchObject({ ok: true });
    // A tick read with the status that was still building never showed the box.
    const early = nextActions(b, status, { ...done, closedOut: ["t01"] }, SHA);
    expect(early.status.tasks[0]!.state).toBe("drafted");
    const closed = nextActions(b, drafted.status, facts({}, { closedOut: ["t01"] }), SHA);
    expect(closed.status.tasks.map((t) => t.state)).toEqual(["merged", "building"]);
    expect(kinds(closed.actions)).toEqual(["build t02#1"]);
    expect(check(b, closed.status)).toMatchObject({ ok: true });
  });

  it("fails a draft task whose run succeeded without posting a draft, and retries a failed one", () => {
    const b = board([task("t01", [], { build: "draft", files: [".github/"] })]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const none = nextActions(b, status, facts({ t01: { run: { kind: "succeeded", ms: 1 } } }), SHA);
    expect(none.status.tasks[0]).toMatchObject({ state: "failed", pr: null });
    expect(kinds(none.actions)).toEqual(["notify failed"]);
    const failed = facts({ t01: { run: { kind: "failed", ms: 1, retry: true } } });
    expect(nextActions(b, status, failed, SHA).status.tasks[0]).toMatchObject({
      state: "building",
      attempt: 2,
    });
  });

  it("closes out a chain of person tasks one layer per advance, in any board order", () => {
    const b = board([task("p2", ["p1"], { build: "person" }), task("p1", [], { build: "person" })]);
    const both = { ...QUIET, closedOut: ["p2", "p1"] };
    expect(nextActions(b, null, both, SHA).status.tasks.map((t) => t.state)).toEqual([
      "person-builds",
      "person-builds",
    ]);
    const first = nextActions(b, initialStatus(b, SHA, BOARD_BUDGET_MS), both, SHA);
    expect(first.status.tasks.map((t) => t.state)).toEqual(["person-builds", "merged"]);
    expect(nextActions(b, first.status, both, SHA).status.state).toBe("done");
  });

  it("records a resume that changes nothing, so a later failure is not restarted by it", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "building", attempt: 2, failures: 1 });
    const running = facts({ t01: { run: { kind: "running" } } }, { resume: 5 });
    const resumed = nextActions(b, status, running, SHA);
    expect(resumed.changed).toBe(true);
    expect(resumed.status.handled_resume).toBe(5);
    const failed = facts({ t01: { run: { kind: "failed", ms: 1, retry: true } } }, { resume: 5 });
    const next = nextActions(b, resumed.status, failed, SHA);
    expect(next.status.tasks[0]!.state).toBe("failed");
    expect(kinds(next.actions)).toEqual(["notify failed"]);
  });

  it("ignores facts once the board is done", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "merged", attempt: 1, pr: 7, head: HEAD });
    status.state = "done";
    const next = nextActions(b, status, { ...QUIET, resume: 5 }, SHA);
    expect(next.changed).toBe(false);
    expect(next.actions).toEqual([]);
  });

  /** A hold a writer's comment `comment` puts on a task, which nothing has lifted yet. */
  function hold(comment: number, extra: Partial<HoldStatus> = {}): HoldStatus {
    return { comment, author: "maintainer", outcome: null, ...extra };
  }

  it("binds a held task's dependants, directly or not, and nothing once it lifts", () => {
    const b = board([task("t01"), task("t02", ["t01"]), task("t03", ["t02"]), task("t04")]);
    const status = withTask(b, "t02", { held: hold(900) });
    // A task that depends on a held task is held too, and so is one that depends on that one.
    expect([...heldTaskIds(b, status)].sort()).toEqual(["t02", "t03"]);
    // A lift another advance recorded binds nothing.
    expect(heldTaskIds(b, withTask(b, "t02", { held: hold(900, { outcome: "fix" }) }))).toEqual(
      new Set(),
    );
  });

  it("starts no build for a held task or a task that depends on one", () => {
    const b = board([task("t01"), task("t02", ["t01"])]);
    // The board as the scheduler records it before any hold: both tasks wait, and t02 waits for
    // t01, so the first advance builds t01 alone.
    expect(kinds(nextActions(b, withTask(b, "t01", {}), QUIET, SHA).actions)).toEqual([
      "build t01#1",
    ]);
    // A hold on t01 binds t02 as well, whatever their own entries say.
    const held = withTask(b, "t01", { held: hold(900) });
    const next = nextActions(b, held, QUIET, SHA);
    expect(kinds(next.actions)).toEqual([]);
    expect(next.status.tasks.map((state) => state.state)).toEqual(["waiting", "waiting"]);
    expect(check(b, next.status)).toMatchObject({ ok: true });
    // A hold on a task that already merged binds the tasks built on it (q4's answer).
    const merged = withTask(b, "t01", { state: "merged", held: hold(900) });
    expect(kinds(nextActions(b, merged, QUIET, SHA).actions)).toEqual([]);
    // Without the hold, t02 starts on its merged dependency, as it always did.
    expect(
      kinds(nextActions(b, withTask(b, "t01", { state: "merged" }), QUIET, SHA).actions),
    ).toEqual(["build t02#1"]);
  });

  it("finishes a running attempt on a held task, and starts nothing beside it", () => {
    const b = board([task("t01")]);
    const building = withTask(b, "t01", { state: "building", attempt: 1, held: hold(900) });
    const next = nextActions(b, building, facts({ t01: { run: { kind: "running" } } }), SHA);
    expect(next.actions).toEqual([]);
    expect(next.status.tasks[0]!.state).toBe("building");
    // A round that is running on a held task finishes the same way.
    const fixing = withTask(b, "t01", {
      state: "fixing",
      attempt: 1,
      pr: 7,
      head: HEAD,
      fix_rounds: 1,
      fix_cause: "review",
      held: hold(900),
    });
    const round = nextActions(
      b,
      fixing,
      facts({ t01: { run: { kind: "running" }, pr: openPr() } }),
      SHA,
    );
    expect(round.actions).toEqual([]);
    expect(round.status.tasks[0]).toMatchObject({ state: "fixing", fix_cause: "review" });
  });

  it("sends no lost run again for a held task, and gives its round back", () => {
    const b = board([task("t01")]);
    // A build whose trigger was lost goes back to waiting, so the hold keeps it there.
    const building = withTask(b, "t01", { state: "building", attempt: 1, held: hold(900) });
    const next = nextActions(b, building, QUIET, SHA);
    expect(kinds(next.actions)).toEqual([]);
    expect(next.status.tasks[0]).toMatchObject({ state: "waiting", attempt: 1 });
    expect(check(b, next.status)).toMatchObject({ ok: true });
    // A round whose run is missing gives its round back, as one on a red base does.
    const fixing = withTask(b, "t01", {
      state: "fixing",
      attempt: 1,
      pr: 7,
      head: HEAD,
      fix_rounds: 1,
      fix_cause: "review",
      held: hold(900),
    });
    const round = nextActions(b, fixing, facts({ t01: { pr: openPr() } }), SHA);
    expect(kinds(round.actions)).toEqual([]);
    expect(round.status.tasks[0]).toMatchObject({
      state: "in-review",
      fix_cause: null,
      fix_rounds: 1,
      fix_rounds_given_back: 1,
    });
    expect(check(b, round.status)).toMatchObject({ ok: true });
  });

  it("starts no fix round for a held task in review", () => {
    const b = board([task("t01")]);
    const free = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    const blocking = facts({ t01: { pr: openPr(), review: "blocking" } });
    expect(kinds(nextActions(b, free, blocking, SHA).actions)).toEqual(["fix t01#1.1 review"]);
    const held = withTask(b, "t01", {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      held: hold(900),
    });
    expect(kinds(nextActions(b, held, blocking, SHA).actions)).toEqual([]);
    // A conflict waits the same way.
    const conflict = facts({ t01: { pr: openPr({ mergeable: false }) } });
    expect(kinds(nextActions(b, held, conflict, SHA).actions)).toEqual([]);
  });

  it("runs a writer's /fix that answers the hold, and answers held to one that links nothing", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      held: hold(900),
    });
    const request = (comment: number) =>
      facts({ t01: { pr: openPr() } }, { fixRequest: { comment, pr: 7 } });
    // A request written after the comment that holds the task answers it: the hold lifts, and the
    // round it asks for runs.
    const answered = nextActions(b, status, request(901), SHA);
    expect(kinds(answered.actions)).toEqual(["fix t01#1.1 writer"]);
    expect(answered.status.tasks[0]!.state).toBe("fixing");
    // One written before that comment links nothing: it is answered `held`, and nothing starts.
    const older = nextActions(b, status, request(899), SHA);
    expect(kinds(older.actions)).toEqual(["refused #7 held"]);
    expect(older.status.tasks[0]!.state).toBe("in-review");
    // A request that waited for a slot is decided the same way, on its own comment.
    const waiting = withTask(b, "t01", {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      held: hold(900),
      fix_request: { comment: 899, pr: 7, head: HEAD },
    });
    expect(
      kinds(
        nextActions(b, waiting, facts({ t01: { pr: openPr() } }, { standingFixes: [899] }), SHA)
          .actions,
      ),
    ).toEqual(["refused #7 held"]);
    const newer = withTask(b, "t01", {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      held: hold(899),
      fix_request: { comment: 900, pr: 7, head: HEAD },
    });
    expect(
      kinds(
        nextActions(b, newer, facts({ t01: { pr: openPr() } }, { standingFixes: [900] }), SHA)
          .actions,
      ),
    ).toEqual(["fix t01#1.1 writer"]);
  });

  it("checks the task's hold beside the red base's, and neither lifts the other", () => {
    const b = board([task("t01"), task("t02", ["t01"])]);
    // The red base alone starts nothing, and a hold alone starts nothing.
    expect(
      kinds(nextActions(b, withTask(b, "t01", {}), { ...QUIET, hold: true }, SHA).actions),
    ).toEqual([]);
    const held = withTask(b, "t01", { held: hold(900) });
    expect(kinds(nextActions(b, held, QUIET, SHA).actions)).toEqual([]);
    // A red base holds a held task's dependants too: together they start nothing.
    const both = nextActions(b, held, { ...QUIET, hold: true }, SHA);
    expect(kinds(both.actions)).toEqual([]);
    // The red base lifting does not lift the task's hold.
    expect(kinds(nextActions(b, held, { ...QUIET, hold: false }, SHA).actions)).toEqual([]);
    // The hold lifting does not lift the red base.
    expect(
      kinds(nextActions(b, withTask(b, "t01", {}), { ...QUIET, hold: true }, SHA).actions),
    ).toEqual([]);
    // A writer's `/fix` that answers a hold waits for the red base's release, as any granted
    // request does, and starts once it lifts.
    const review = withTask(b, "t01", {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      held: hold(900),
    });
    const request = facts(
      { t01: { pr: openPr() } },
      { hold: true, fixRequest: { comment: 901, pr: 7 } },
    );
    const waiting = nextActions(b, review, request, SHA);
    expect(kinds(waiting.actions)).toEqual([]);
    expect(waiting.status.tasks[0]!.fix_request).toEqual({ comment: 901, pr: 7, head: HEAD });
    expect(
      kinds(
        nextActions(
          b,
          waiting.status,
          { ...request, hold: false, fixRequest: null, standingFixes: [901] },
          SHA,
        ).actions,
      ),
    ).toEqual(["fix t01#1.1 writer"]);
  });
});

describe("the board's measures", () => {
  const b = board([task("t01")]);
  const inReview = () => withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
  const reviewed = (head: string, counts?: FindingCounts | null) =>
    facts({
      t01: { pr: openPr({ head }), review: "approve", ...(counts === undefined ? {} : { counts }) },
    });

  it("counts a review once, by the head it reviewed, and a new head as a new review", () => {
    const first = { blocking: 2, suggestion: 1, question: 0 };
    const next = nextActions(b, inReview(), reviewed(HEAD, first), SHA);
    expect(next.status.measures!.findings).toEqual({ ...first, reviews: 1, unknown: 0 });
    expect(next.status.tasks[0]!.review_counted).toBe(HEAD);
    // The same head, read again by a later advance, adds nothing.
    const again = nextActions(b, next.status, reviewed(HEAD, first), SHA);
    expect(again.status.measures!.findings).toEqual({ ...first, reviews: 1, unknown: 0 });
    expect(check(b, again.status)).toMatchObject({ ok: true });
    // A new head is a new review.
    const moved = nextActions(
      b,
      again.status,
      reviewed(HEAD2, { blocking: 0, suggestion: 1, question: 0 }),
      SHA,
    );
    expect(moved.status.measures!.findings).toEqual({
      blocking: 2,
      suggestion: 2,
      question: 0,
      reviews: 2,
      unknown: 0,
    });
    expect(moved.status.tasks[0]!.review_counted).toBe(HEAD2);
    expect(check(b, moved.status)).toMatchObject({ ok: true });
  });

  it("counts a review recorded before the factory kept counts as unknown, never as zero", () => {
    const next = nextActions(b, inReview(), reviewed(HEAD, null), SHA);
    expect(next.status.measures!.findings).toEqual({
      blocking: 0,
      suggestion: 0,
      question: 0,
      reviews: 0,
      unknown: 1,
    });
    // Counted once, like a review with counts.
    const again = nextActions(b, next.status, reviewed(HEAD, null), SHA);
    expect(again.status.measures!.findings.unknown).toBe(1);
  });

  it("counts nothing while no review of the head recorded a verdict", () => {
    const pending = facts({ t01: { pr: openPr(), review: "pending" } });
    const next = nextActions(b, inReview(), pending, SHA);
    expect(next.status.measures!.findings).toEqual({
      blocking: 0,
      suggestion: 0,
      question: 0,
      reviews: 0,
      unknown: 0,
    });
    expect(next.status.tasks[0]!.review_counted).toBeUndefined();
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("counts the fix rounds a merged task spent, never a conflict's", () => {
    const status = withTask(b, "t01", {
      state: "merged",
      attempt: 1,
      fix_rounds: 2,
      conflict_rounds: 3,
      pr: 7,
      head: HEAD,
    });
    expect(status.measures!.merged_fix_rounds).toEqual({ rounds: 2, tasks: 1 });
    const next = nextActions(b, status, facts({ t01: { pr: openPr({ state: "merged" }) } }), SHA);
    expect(next.status.measures!.merged_fix_rounds).toEqual({ rounds: 2, tasks: 1 });
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });
});

describe("parseStatus", () => {
  const b = board([task("t01"), task("t02", [], { build: "person" })]);
  const errors = (status: unknown, sha = SHA) => {
    const result = parseStatus(JSON.stringify(status), b, sha, STATUS_CAPS);
    return result.ok ? [] : result.errors;
  };

  it("accepts a fresh status and refuses another board's", () => {
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    expect(errors(status)).toEqual([]);
    expect(errors(status, HEAD)).toEqual([`status.json tracks ${SHA}, not ${HEAD}`]);
    expect(parseStatus("{", b, SHA, STATUS_CAPS).ok).toBe(false);
  });

  it("refuses unknown keys, missing or reordered tasks", () => {
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    expect(errors({ ...status, extra: 1 })).not.toEqual([]);
    expect(errors({ ...status, tasks: [status.tasks[1], status.tasks[0]] })).toEqual([
      "status.json lists tasks t02,t01, not t01,t02",
    ]);
  });

  it("records a pull request on a merged person's or draft's task only", () => {
    const base = initialStatus(b, SHA, BOARD_BUDGET_MS);
    const at = (i: number, patch: object) => ({
      ...base,
      tasks: base.tasks.map((t, j) => (j === i ? { ...t, ...patch } : t)),
    });
    // t02 is a person's task: its merged state records the pull request a writer merged.
    expect(errors(at(1, { state: "merged", pr: 9, head: HEAD }))).toEqual([]);
    expect(errors(at(1, { state: "person-builds", pr: 9, head: HEAD }))).toEqual([
      "status.json: t02: a person builds it, but it records a pull request",
    ]);
    expect(errors(at(1, { state: "merged", pr: 9 }))).not.toEqual([]);
    // A draft's merged state does the same, and its drafted state records none.
    const draftBoard = board([task("t01", [], { build: "draft", files: [".github/"] })]);
    const draft = initialStatus(draftBoard, SHA, BOARD_BUDGET_MS);
    const draftErrors = (patch: object, state: BuildStatus["state"] = "building") => {
      const status = { ...draft, state, tasks: draft.tasks.map((t) => ({ ...t, ...patch })) };
      const result = parseStatus(JSON.stringify(status), draftBoard, SHA, STATUS_CAPS);
      return result.ok ? [] : result.errors;
    };
    // Its only task merged, the board is done.
    expect(draftErrors({ state: "merged", pr: 9, head: HEAD }, "done")).toEqual([]);
    expect(draftErrors({ state: "drafted", pr: 9, head: HEAD })).toEqual([
      "status.json: t01: a draft task, but it records a pull request",
    ]);
  });

  it("refuses states that do not fit the task", () => {
    const base = initialStatus(b, SHA, BOARD_BUDGET_MS);
    const at = (i: number, patch: object) => ({
      ...base,
      tasks: base.tasks.map((t, j) => (j === i ? { ...t, ...patch } : t)),
    });
    expect(errors(at(1, { state: "building", attempt: 1 }))).not.toEqual([]);
    expect(errors(at(0, { state: "person-builds" }))).not.toEqual([]);
    expect(errors(at(0, { state: "in-review", attempt: 1 }))).not.toEqual([]);
    expect(
      errors(at(0, { state: "fixing", attempt: 1, pr: 1, head: HEAD, fix_rounds: 1 })),
    ).not.toEqual([]);
    expect(errors(at(0, { fix_rounds: MAX_FIX_ROUNDS + 1 }))).not.toEqual([]);
    expect(errors(at(0, { conflict_rounds: MAX_CONFLICT_ROUNDS + 1 }))).not.toEqual([]);
    expect(errors(at(0, { state: "failed", attempt: 1, failures: 1 }))).not.toEqual([]);
    expect(errors(at(0, { state: "building" }))).not.toEqual([]);
    expect(errors({ ...base, state: "done" })).not.toEqual([]);
    expect(errors({ ...base, stopped: "budget" })).not.toEqual([]);
  });

  it("reads a status written before conflict rounds as 0, and counts them against their cap", () => {
    const base = initialStatus(b, SHA, BOARD_BUDGET_MS);
    // A status written before the counter existed has no `conflict_rounds` on any task.
    const older = {
      ...base,
      tasks: base.tasks.map(({ conflict_rounds: _rounds, ...task }) => task),
    };
    const parsed = parseStatus(JSON.stringify(older), b, SHA, STATUS_CAPS);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.status.tasks.map((t) => t.conflict_rounds)).toEqual([0, 0]);
    const at = (patch: object) => ({
      ...base,
      tasks: base.tasks.map((t, j) => (j === 0 ? { ...t, ...patch } : t)),
    });
    expect(errors(at({ conflict_rounds: MAX_CONFLICT_ROUNDS + 1 }))).toEqual([
      `status.json: t01: ${MAX_CONFLICT_ROUNDS + 1} conflict rounds, over ${MAX_CONFLICT_ROUNDS}`,
    ]);
    expect(errors(at({ conflict_rounds: MAX_CONFLICT_ROUNDS }))).toEqual([]);
    // A conflict round raises no fix round, so `fixing` needs one of the two, not `fix_rounds`.
    expect(
      errors(
        at({
          state: "fixing",
          attempt: 1,
          pr: 1,
          head: HEAD,
          fix_cause: "conflict",
          conflict_rounds: 1,
        }),
      ),
    ).toEqual([]);
    // A person's task and a draft's record no round of either kind.
    const person = board([task("t01", [], { build: "person" })]);
    const theirs = initialStatus(person, SHA, BOARD_BUDGET_MS);
    theirs.tasks[0]!.conflict_rounds = 1;
    const personCheck = parseStatus(JSON.stringify(theirs), person, SHA, STATUS_CAPS);
    expect(personCheck.ok ? [] : personCheck.errors).toEqual([
      "status.json: t01: a person builds it, but it records a factory build",
    ]);
    const draftBoard = board([task("t01", [], { build: "draft", files: [".github/"] })]);
    const draft = initialStatus(draftBoard, SHA, BOARD_BUDGET_MS);
    draft.tasks[0]!.conflict_rounds = 1;
    const draftCheck = parseStatus(JSON.stringify(draft), draftBoard, SHA, STATUS_CAPS);
    expect(draftCheck.ok ? [] : draftCheck.errors).toEqual([
      "status.json: t01: a draft task, but it records a pull request",
    ]);
  });

  it("accepts a writer's fix cause, and still refuses fixing without one", () => {
    const base = initialStatus(b, SHA, BOARD_BUDGET_MS);
    const fixing = (patch: object) => ({
      ...base,
      tasks: base.tasks.map((t, j) =>
        j === 0
          ? { ...t, state: "fixing", attempt: 1, pr: 1, head: HEAD, fix_rounds: 1, ...patch }
          : t,
      ),
    });
    for (const cause of ["review", "conflict", "writer"] as const) {
      expect(errors(fixing({ fix_cause: cause }))).toEqual([]);
    }
    expect(errors(fixing({}))).toEqual(["status.json: t01: a fix cause goes with fixing only"]);
  });

  it("keeps a fix comment only with a writer's round", () => {
    const base = initialStatus(b, SHA, BOARD_BUDGET_MS);
    const at = (patch: object) => ({
      ...base,
      tasks: base.tasks.map((t, j) =>
        j === 0 ? { ...t, attempt: 1, pr: 1, head: HEAD, ...patch } : t,
      ),
    });
    const fixing = { state: "fixing", fix_rounds: 1 };
    expect(errors(at({ ...fixing, fix_cause: "writer", fix_comment: 9 }))).toEqual([]);
    const only = "status.json: t01: a fix comment goes with a writer's fix round only";
    expect(errors(at({ ...fixing, fix_cause: "review", fix_comment: 9 }))).toEqual([only]);
    expect(errors(at({ state: "in-review", fix_comment: 9 }))).toEqual([only]);
    expect(errors(at({ ...fixing, fix_cause: "writer", fix_comment: 0 }))).not.toEqual([]);
  });

  it("accepts a waiting fix request only on its own pull request, in a state that can take it", () => {
    const base = initialStatus(b, SHA, BOARD_BUDGET_MS);
    const withRequest = (patch: object, request: object) => ({
      ...base,
      tasks: base.tasks.map((t, j) =>
        j === 0 ? { ...t, attempt: 1, pr: 1, head: HEAD, ...patch, fix_request: request } : t,
      ),
    });
    const request = { comment: 9, pr: 1, head: HEAD };
    expect(errors(withRequest({ state: "in-review" }, request))).toEqual([]);
    expect(errors(withRequest({ state: "ready" }, request))).toEqual([]);
    expect(errors(withRequest({ state: "needs-person", reason: "r" }, request))).toEqual([]);
    expect(
      errors(withRequest({ state: "fixing", fix_rounds: 1, fix_cause: "writer" }, request)),
    ).toEqual(["status.json: t01: a waiting fix request, but it is fixing"]);
    expect(errors(withRequest({ state: "in-review" }, { ...request, pr: 2 }))).toEqual([
      "status.json: t01: a waiting fix request on a pull request that is not its own",
    ]);
    expect(errors(withRequest({ state: "in-review" }, { ...request, extra: 1 }))).not.toEqual([]);
  });

  it("keeps a draft task without a pull request, and drafted to draft tasks", () => {
    const d = board([task("t01", [], { build: "draft", files: [".github/"] }), task("t02")]);
    const base = initialStatus(d, SHA, BOARD_BUDGET_MS);
    const at = (i: number, patch: object) => ({
      ...base,
      tasks: base.tasks.map((t, j) => (j === i ? { ...t, ...patch } : t)),
    });
    const draftErrors = (status: unknown) => {
      const result = parseStatus(JSON.stringify(status), d, SHA, STATUS_CAPS);
      return result.ok ? [] : result.errors;
    };
    expect(draftErrors(at(0, { state: "drafted", attempt: 1 }))).toEqual([]);
    expect(draftErrors(at(1, { state: "drafted", attempt: 1 }))).not.toEqual([]);
    expect(draftErrors(at(0, { state: "in-review", attempt: 1, pr: 1, head: HEAD }))).not.toEqual(
      [],
    );
    expect(draftErrors(at(0, { state: "needs-person", reason: "x" }))).not.toEqual([]);
    expect(draftErrors(at(0, { state: "person-builds" }))).not.toEqual([]);
  });
});

describe("carryStatus", () => {
  it("keeps a merged task whose work is unchanged, and restarts every other", () => {
    const old = board([task("t01"), task("t02"), task("t03")]);
    const status = withTask(old, "t01", { state: "merged", attempt: 1, pr: 7, head: HEAD });
    status.tasks[1] = {
      ...status.tasks[1]!,
      state: "merged",
      attempt: 1,
      pr: 8,
      head: HEAD,
      conflict_rounds: 2,
    };
    status.sandbox_ms = 99;
    const next = board([task("t01"), task("t02", [], { brief: "Do it better." }), task("t04")]);
    const carried = carryStatus({ board: old, status }, next, HEAD2, BOARD_BUDGET_MS);
    expect(carried.tasks.map((t) => [t.id, t.state, t.pr])).toEqual([
      ["t01", "merged", 7],
      ["t02", "waiting", null],
      ["t04", "waiting", null],
    ]);
    // The counters start over with the re-planned board, as `fix_rounds` does.
    expect(carried.tasks.map((t) => [t.fix_rounds, t.conflict_rounds])).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expect(carried).toMatchObject({
      board_sha: HEAD2,
      sandbox_ms: 99,
      budget_ms: BOARD_BUDGET_MS,
      state: "building",
    });
    expect(parseStatus(JSON.stringify(carried), next, HEAD2, STATUS_CAPS).ok).toBe(true);
  });

  it("adds a budget when the budget is spent, so the re-planned board does not stop at once", () => {
    const old = board([task("t01")]);
    const status = withTask(old, "t01", { state: "failed", attempt: 2, failures: 2, reason: "x" });
    Object.assign(status, { state: "stopped", stopped: "budget", handled_resume: 5 });
    status.sandbox_ms = BOARD_BUDGET_MS + 7;
    const next = board([task("t01", [], { brief: "Do it better." })]);
    const carried = carryStatus({ board: old, status }, next, HEAD2, BOARD_BUDGET_MS);
    expect(carried).toMatchObject({ budget_ms: 2 * BOARD_BUDGET_MS + 7, handled_resume: 5 });
    const advance = nextActions(next, carried, { ...QUIET, resume: 9 }, HEAD2);
    expect(advance.status.state).toBe("building");
    expect(kinds(advance.actions)).toEqual(["build t01#1"]);
  });

  it("dispatches a re-planned task's restart under the new board's revision", () => {
    const old = board([task("t01")]);
    const status = withTask(old, "t01", { state: "failed", attempt: 1, failures: 1, reason: "x" });
    const next = board([task("t01", [], { brief: "Do it better." })]);
    const carried = carryStatus({ board: old, status }, next, HEAD2, BOARD_BUDGET_MS);
    const advance = nextActions(next, carried, QUIET, HEAD2);
    expect(kinds(advance.actions)).toEqual(["build t01#1"]);
    const action = advance.actions.find(
      (a): a is Extract<Action, { kind: "build" }> => a.kind === "build",
    )!;
    // The restart is named under the new revision, never as the old board's first attempt of the
    // same task id, whose run id the task's build agent already holds (`buildRunId()`).
    expect(action.board).toBe(HEAD2);
    const trigger = buildTrigger(42, action);
    expect(buildRunId(trigger)).toBe(`build-42-t01-${HEAD2.slice(0, 12)}-a1`);
    expect(buildRunId(trigger)).not.toBe(
      buildRunId({ issue: 42, task: "t01", kind: "build", attempt: 1, board: SHA }),
    );
  });
});

describe("an amended board's runs", () => {
  it("names a changed task's runs by the amend tip and an untouched task's by the board", () => {
    const before = board([task("t01"), task("t02")]);
    const status = withTask(before, "t01", { state: "building", attempt: 1 });
    status.tasks[1] = {
      ...status.tasks[1]!,
      state: "failed",
      attempt: 1,
      failures: 1,
      reason: "x",
    };
    const nextBoard = board([task("t01"), task("t02", [], { brief: "Do it better." })]);
    const amended = amendStatus({ board: before, status }, nextBoard, HEAD2);
    expect(check(nextBoard, amended)).toMatchObject({ ok: true });
    // The changed task waits for a writer's confirm, and starts nothing until one comes.
    const waiting = nextActions(nextBoard, amended, QUIET, SHA);
    expect(kinds(waiting.actions)).toEqual(["build t01#1"]);
    expect(waiting.status.tasks[1]).toMatchObject({ state: "needs-confirm", run_key: HEAD2 });
    const advance = nextActions(nextBoard, confirmStatus(amended, nextBoard.tasks[1]!), QUIET, SHA);
    expect(kinds(advance.actions)).toEqual(["build t01#1", "build t02#1"]);
    const builds = advance.actions.filter(
      (a): a is Extract<Action, { kind: "build" }> => a.kind === "build",
    );
    // The untouched task's run keeps its id: the board's revision still names it.
    expect(builds[0]!.board).toBe(SHA);
    // The changed task restarts under the amend's tip, never as its old attempt on the board.
    expect(builds[1]!.board).toBe(HEAD2);
    const trigger = buildTrigger(42, builds[1]!);
    expect(buildRunId(trigger)).toBe(`build-42-t02-${HEAD2.slice(0, 12)}-a1`);
    expect(buildRunId(trigger)).not.toBe(
      buildRunId({ issue: 42, task: "t02", kind: "build", attempt: 1, board: SHA }),
    );
  });

  it("names a changed task's fix round by the amend tip", () => {
    const before = board([task("t01")]);
    const status = withTask(before, "t01", {
      state: "failed",
      attempt: 1,
      failures: 1,
      reason: "x",
    });
    const nextBoard = board([task("t01", [], { brief: "Do it better." })]);
    // A writer confirms the changed brief, and its build opens a pull request.
    const amended = confirmStatus(
      amendStatus({ board: before, status }, nextBoard, HEAD2),
      nextBoard.tasks[0]!,
    );
    // The restarted task built, and a review asked for a fix round on the head it opened.
    amended.tasks[0] = {
      ...amended.tasks[0]!,
      state: "fixing",
      attempt: 1,
      fix_rounds: 1,
      fix_cause: "review",
      pr: 7,
      head: HEAD,
    };
    const advance = nextActions(nextBoard, amended, QUIET, SHA);
    expect(kinds(advance.actions)).toEqual(["fix t01#1.1 review"]);
    const fix = advance.actions.find(
      (a): a is Extract<Action, { kind: "fix" }> => a.kind === "fix",
    )!;
    expect(fix.board).toBe(HEAD2);
  });
});

describe("replanRefusal", () => {
  it("names active tasks while building, and only running ones once stopped", () => {
    const b = board([task("t01"), task("t02")]);
    const status = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    status.tasks[1] = { ...status.tasks[1]!, state: "building", attempt: 1 };
    expect(replanRefusal(null)).toEqual([]);
    expect(replanRefusal(status)).toEqual(["t01", "t02"]);
    expect(replanRefusal({ ...status, state: "stopped", stopped: "person" })).toEqual(["t02"]);
  });
});

describe("a task waiting for its brief to be confirmed", () => {
  it("starts no build and no fix round, and never blocks a re-plan", () => {
    const b = board([task("t01"), task("t02")]);
    // `t01` is merged, so nothing blocks `t02`, which waits for its confirm.
    const status = withTask(b, "t01", { state: "merged", attempt: 1, pr: 1, head: HEAD });
    Object.assign(status.tasks[1]!, { state: "needs-confirm", run_key: HEAD2 });
    status.state = "building";
    const advance = nextActions(b, status, QUIET, SHA);
    expect(kinds(advance.actions)).toEqual([]);
    expect(advance.status.tasks[1]).toMatchObject({
      state: "needs-confirm",
      attempt: 0,
      run_key: HEAD2,
    });
    // A writer may still edit or drop it, and a re-plan is never refused for it.
    expect(replanRefusal(advance.status)).toEqual([]);
    expect(replanRefusal({ ...advance.status, state: "stopped", stopped: "person" })).toEqual([]);
  });
});

describe("closingPull", () => {
  /** A board of `t01` (merged, pull request 1) and `t02` in `patch`. */
  function lastLeft(patch: Partial<BuildStatus["tasks"][number]>): BuildStatus {
    const b = board([task("t01"), task("t02")]);
    const status = withTask(b, "t01", { state: "merged", attempt: 1, pr: 1, head: HEAD });
    Object.assign(status.tasks[1]!, {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      ...patch,
    });
    return status;
  }

  it("names the only task left while it has a pull request", () => {
    expect(closingPull(lastLeft({}))).toEqual({ task: "t02", pr: 7 });
    expect(closingPull(lastLeft({ state: "ready" }))).toEqual({ task: "t02", pr: 7 });
    expect(closingPull(lastLeft({ state: "fixing", fix_rounds: 1, fix_cause: "review" }))).toEqual({
      task: "t02",
      pr: 7,
    });
  });

  it("names none while the last task has no pull request", () => {
    // A person's task, and a draft's, wait for a tick, not for a merge.
    expect(
      closingPull(lastLeft({ state: "needs-person", pr: null, reason: "its build failed" })),
    ).toBeNull();
    const b = board([task("t01"), task("t02", [], { build: "person" })]);
    const status = withTask(b, "t01", { state: "merged", attempt: 1, pr: 1, head: HEAD });
    expect(closingPull(status)).toBeNull();
  });

  it("names none with two tasks left, or once the board is done", () => {
    const status = lastLeft({});
    const two = {
      ...status,
      tasks: [{ ...status.tasks[0]!, state: "in-review" as const }, status.tasks[1]!],
    };
    expect(closingPull(two)).toBeNull();
    const done = {
      ...status,
      tasks: [status.tasks[0]!, { ...status.tasks[1]!, state: "merged" as const }],
    };
    expect(closingPull(done)).toBeNull();
  });

  it("names none for a re-plan that adds a task", () => {
    // The task whose pull request closed the issue's board merged; the added one waits.
    const status = lastLeft({ state: "waiting", pr: null, head: null });
    expect(closingPull(status)).toBeNull();
  });

  it("is what nextActions reports", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    const next = nextActions(b, status, facts({ t01: { pr: openPr() } }), SHA);
    expect(next.closing).toEqual({ task: "t01", pr: 7 });
    expect(nextActions(b, null, QUIET, SHA).closing).toBeNull();
    const merged = nextActions(b, status, facts({ t01: { pr: openPr({ state: "merged" }) } }), SHA);
    expect(merged.status.state).toBe("done");
    expect(merged.closing).toBeNull();
  });
});

describe("the stale mark", () => {
  /** The status of `b` with each named task as its patch leaves it, measures included. */
  function statusOf(b: Board, patches: Record<string, Partial<BuildStatus["tasks"][number]>>) {
    const status = initialStatus(b, SHA, BOARD_BUDGET_MS);
    for (const [id, patch] of Object.entries(patches)) {
      Object.assign(
        status.tasks.find((task) => task.id === id)!,
        patch,
      );
    }
    measureBoard(status, {});
    return status;
  }
  const mark = (status: BuildStatus, id: string) =>
    status.tasks.find((task) => task.id === id)!.stale;
  /** The stale notices of `next`, which there must be at most one of. */
  const staleNotices = (next: ReturnType<typeof nextActions>) =>
    next.actions.flatMap((action) =>
      action.kind === "notify" && action.notice.kind === "stale" ? [action.notice] : [],
    );
  /** A board whose second task waits on the first, which is in review. */
  const waiting = () => {
    const b = board([task("t01"), task("t02", ["t01"])]);
    const status = statusOf(b, {
      t01: { state: "in-review", attempt: 1, pr: 5, head: HEAD },
    });
    const read = facts({ t01: { pr: openPr({ number: 5 }) } });
    return { b, status, read };
  };

  it("marks a waiting task whose area changed, and says so once for the advance", () => {
    const { b, status, read } = waiting();
    const next = nextActions(
      b,
      status,
      { ...read, merged: { paths: ["docs/t02.md", "apps/factory/src/plan/report.ts"], pr: 12 } },
      SHA,
    );
    expect(mark(next.status, "t02")).toEqual({ pr: 12, paths: ["docs/t02.md"] });
    expect(next.actions).toEqual([
      { kind: "notify", notice: { kind: "stale", tasks: ["t02"], pr: 12 } },
    ]);
    expect(next.changed).toBe(true);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("lists the paths of the task's area only, sorted, deduped and at most MAX_STALE_PATHS", () => {
    const b = board([task("t01"), task("t02", ["t01"], { files: ["docs/"] })]);
    const status = statusOf(b, { t01: { state: "in-review", attempt: 1, pr: 5, head: HEAD } });
    const read = facts({ t01: { pr: openPr({ number: 5 }) } });
    const many = Array.from({ length: MAX_STALE_PATHS + 5 }, (_, i) => `docs/${i}.md`);
    const next = nextActions(
      b,
      status,
      {
        ...read,
        merged: { paths: [...many, "docs/1.md", "apps/factory/src/plan/report.ts"], pr: null },
      },
      SHA,
    );
    expect(mark(next.status, "t02")).toEqual({
      pr: null,
      paths: [...many].sort().slice(0, MAX_STALE_PATHS),
    });
    expect(mark(next.status, "t02")!.paths).toHaveLength(MAX_STALE_PATHS);
  });

  it("marks every waiting task, with one notice for them all, when the compare cannot tell", () => {
    const b = board([task("t01"), task("t02", ["t01"]), task("t03", ["t01"])]);
    const status = statusOf(b, { t01: { state: "in-review", attempt: 1, pr: 5, head: HEAD } });
    const read = facts({ t01: { pr: openPr({ number: 5 }) } });
    const next = nextActions(b, status, { ...read, merged: { paths: null, pr: 9 } }, SHA);
    expect(mark(next.status, "t02")).toEqual({ pr: 9, paths: null });
    expect(mark(next.status, "t03")).toEqual({ pr: 9, paths: null });
    expect(staleNotices(next)).toEqual([{ kind: "stale", tasks: ["t02", "t03"], pr: 9 }]);
    expect(next.actions).toHaveLength(1);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("keeps a lasting mark's pull request, recomputes only its paths, and says nothing again", () => {
    const { b, status, read } = waiting();
    const before = statusOf(b, {
      t01: { state: "in-review", attempt: 1, pr: 5, head: HEAD },
      t02: { stale: { pr: 12, paths: ["docs/t02.md"] } },
    });
    const again = nextActions(
      b,
      before,
      { ...read, merged: { paths: ["docs/t02.md", "docs/t01.md"], pr: 30 } },
      SHA,
    );
    expect(mark(again.status, "t02")).toEqual({ pr: 12, paths: ["docs/t02.md"] });
    expect(again.changed).toBe(false);
    expect(again.actions).toEqual([]);
    // A path that no longer changes clears the mark, and a new mark names no pull request of its
    // own on an advance that was not a merge.
    const cleared = nextActions(
      b,
      before,
      { ...read, merged: { paths: ["docs/t01.md"], pr: null } },
      SHA,
    );
    expect(mark(cleared.status, "t02")).toBeUndefined();
    expect(cleared.changed).toBe(true);
    const fresh = nextActions(
      b,
      status,
      { ...read, merged: { paths: ["docs/t02.md"], pr: null } },
      SHA,
    );
    expect(mark(fresh.status, "t02")).toEqual({ pr: null, paths: ["docs/t02.md"] });
  });

  it("drops the mark of a task that leaves waiting", () => {
    const b = board([task("t01")]);
    const status = statusOf(b, {
      t01: { state: "waiting", stale: { pr: 12, paths: ["docs/t01.md"] } },
    });
    const next = nextActions(
      b,
      status,
      { ...QUIET, merged: { paths: ["docs/t01.md"], pr: 12 } },
      SHA,
    );
    expect(next.status.tasks[0]).toMatchObject({ state: "building" });
    expect(next.status.tasks[0]!.stale).toBeUndefined();
    expect(kinds(next.actions)).toEqual(["build t01#1"]);
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });

  it("never marks a shortcut's board", () => {
    const { b, status, read } = waiting();
    const shortcut = { ...b, source: "implement" as const };
    const next = nextActions(shortcut, status, { ...read, merged: { paths: null, pr: 9 } }, SHA);
    expect(next.status.tasks[1]!.stale).toBeUndefined();
    expect(kinds(next.actions)).toEqual([]);
  });
});

describe("a gate failure on a red base", () => {
  const MAIN = "f".repeat(40);
  const RUN_BASE = "a".repeat(40);

  /** The fact an advance reads of a failed run's base: the base's checks, and main's head. */
  function base(
    state: "red" | "green" | "unknown",
    main: "red" | "green" | "unknown" | null = null,
  ): BaseFacts {
    return { sha: RUN_BASE, state, main: main === null ? null : { head: MAIN, state: main } };
  }

  /** A run that failed its gate, based on `at`. */
  function gate(at: BaseFacts): RunOutcome {
    return { kind: "failed", ms: 5, retry: true, why: { kind: "gate", exitCode: 1 }, base: at.sha };
  }

  /** A task's facts of a gate failure based on `at`: its run, and the base the advance read. */
  function failed(at: BaseFacts, extra: Partial<TaskFacts> = {}): Partial<TaskFacts> {
    return { run: gate(at), base: at, ...extra };
  }

  it("spends no retry on a red base, and leaves the task waiting while the hold lasts", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const next = nextActions(
      b,
      status,
      facts({ t01: failed(base("red", "red")) }, { hold: true }),
      SHA,
    );
    expect(next.status.tasks[0]).toMatchObject({ state: "waiting", failures: 0 });
    // The hold keeps it there: nothing starts, and the run's time still counts.
    expect(kinds(next.actions)).toEqual([]);
    expect(next.status.sandbox_ms).toBe(5);
    expect(check(b, next.status)).toMatchObject({ ok: true });
    // A repeat of the same facts changes nothing.
    const again = nextActions(
      b,
      next.status,
      facts({ t01: failed(base("red", "red")) }, { hold: true }),
      SHA,
    );
    expect(again.status.tasks[0]).toMatchObject({ state: "waiting", failures: 0 });
  });

  it("spends the retry as today on a green base, and on an unknown one", () => {
    const b = board([task("t01")]);
    for (const state of ["green", "unknown"] as const) {
      const status = withTask(b, "t01", { state: "building", attempt: 1 });
      const next = nextActions(b, status, facts({ t01: failed(base(state)) }), SHA);
      // The retry is spent, and the next attempt starts at once, as it always did.
      expect(next.status.tasks[0]).toMatchObject({ state: "building", attempt: 2, failures: 1 });
      expect(kinds(next.actions)).toEqual(["build t01#2"]);
      expect(check(b, next.status)).toMatchObject({ ok: true });
    }
    // A failed run that recorded no base reads the same way.
    const status = withTask(b, "t01", { state: "building", attempt: 1 });
    const bare: RunOutcome = {
      kind: "failed",
      ms: 5,
      retry: true,
      why: { kind: "gate", exitCode: 1 },
    };
    const next = nextActions(b, status, facts({ t01: { run: bare } }), SHA);
    expect(next.status.tasks[0]).toMatchObject({ state: "building", attempt: 2, failures: 1 });
  });

  it("grants one free retry for a red base whose head is green again, once per head", () => {
    const b = board([task("t01")]);
    const green = base("red", "green");
    const first = nextActions(
      b,
      withTask(b, "t01", { state: "building", attempt: 1 }),
      facts({ t01: failed(green) }),
      SHA,
    );
    // The free retry is not spent: the task builds again, and the status keeps the head it was
    // granted for.
    expect(first.status.tasks[0]).toMatchObject({ state: "building", attempt: 2, failures: 0 });
    expect(first.status.tasks[0]!.free_retry).toBe(MAIN);
    expect(check(b, first.status)).toMatchObject({ ok: true });
    // The same head again: the retry is spent, as it always was.
    const second = nextActions(
      b,
      withTask(b, "t01", { state: "building", attempt: 2, free_retry: MAIN }),
      facts({ t01: failed(green) }),
      SHA,
    );
    expect(second.status.tasks[0]).toMatchObject({ state: "building", attempt: 3, failures: 1 });
    expect(second.status.tasks[0]!.free_retry).toBe(MAIN);
  });

  it("gives a failed fix round its round back, and never lowers the counters", () => {
    const b = board([task("t01")]);
    for (const cause of ["review", "conflict", "writer"] as const) {
      const status = withTask(b, "t01", {
        state: "fixing",
        attempt: 1,
        pr: 7,
        head: HEAD,
        fix_rounds: cause === "conflict" ? 0 : 1,
        conflict_rounds: cause === "conflict" ? 1 : 0,
        fix_cause: cause,
      });
      const next = nextActions(
        b,
        status,
        facts({ t01: failed(base("red", "red"), { pr: openPr() }) }, { hold: true }),
        SHA,
      );
      const t = next.status.tasks[0]!;
      expect(t.state).toBe("in-review");
      // The counters only go up: the round is given back, never subtracted.
      expect(t.fix_rounds).toBe(cause === "conflict" ? 0 : 1);
      expect(t.conflict_rounds).toBe(cause === "conflict" ? 1 : 0);
      expect(t.fix_rounds_given_back).toBe(cause === "conflict" ? 0 : 1);
      expect(t.conflict_rounds_given_back).toBe(cause === "conflict" ? 1 : 0);
      expect(next.status.sandbox_ms).toBe(5);
      // Nothing starts while the hold lasts, and the status passes the checks.
      expect(kinds(next.actions)).toEqual([]);
      expect(check(b, next.status)).toMatchObject({ ok: true });
    }
  });

  it("counts the rounds spent minus the rounds given back, and keeps the raw counters", () => {
    const b = board([task("t01")]);
    // Two fix rounds given back: a third is left, and a writer's `/fix` is granted.
    const status = withTask(b, "t01", {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      fix_rounds: MAX_FIX_ROUNDS + 1,
      fix_rounds_given_back: 2,
    });
    expect(check(b, status)).toMatchObject({ ok: true });
    const next = nextActions(
      b,
      status,
      facts({ t01: { pr: openPr() } }, { fixRequest: { comment: 9, pr: 7 } }),
      SHA,
    );
    const fix = next.actions.find((action) => action.kind === "fix");
    // The run is named by the raw counters: the third round is `-f3`, not `-f1`.
    expect(fix).toMatchObject({
      kind: "fix",
      task: "t01",
      round: MAX_FIX_ROUNDS + 2,
      cause: "writer",
    });
    expect(next.status.tasks[0]).toMatchObject({
      state: "fixing",
      fix_rounds: MAX_FIX_ROUNDS + 2,
      fix_rounds_given_back: 2,
    });
    expect(check(b, next.status)).toMatchObject({ ok: true });
    if (fix?.kind !== "fix") throw new Error("expected a fix round");
    expect(buildRunId(buildTrigger(42, fix))).toContain(`-f${MAX_FIX_ROUNDS + 2}`);
    // A review's round on a conflict task counts the conflict cap the same way.
    const conflict = withTask(b, "t01", {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: HEAD,
      conflict_rounds: MAX_CONFLICT_ROUNDS + 1,
      conflict_rounds_given_back: 2,
    });
    expect(check(b, conflict)).toMatchObject({ ok: true });
    const wanted = nextActions(
      b,
      conflict,
      facts({ t01: { pr: openPr({ mergeable: false }) } }),
      SHA,
    );
    expect(kinds(wanted.actions)).toContain(`fix t01#1.${MAX_CONFLICT_ROUNDS + 2} conflict`);
  });

  it("starts nothing while it holds, and keeps a granted /fix for the release", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", { state: "in-review", attempt: 1, pr: 7, head: HEAD });
    const request = { comment: 9, pr: 7 };
    const held = facts({ t01: { pr: openPr() } }, { hold: true, fixRequest: request });
    const next = nextActions(b, status, held, SHA);
    // Granted, but kept for the release: no round starts, and the task records the request.
    expect(kinds(next.actions)).toEqual([]);
    expect(next.status.tasks[0]!.fix_request).toEqual({ comment: 9, pr: 7, head: HEAD });
    expect(check(b, next.status)).toMatchObject({ ok: true });
    // The release starts the round it kept, with no new comment from the writer.
    const released = nextActions(
      b,
      next.status,
      { ...held, hold: false, fixRequest: null, standingFixes: [9] },
      SHA,
    );
    expect(kinds(released.actions)).toEqual(["fix t01#1.1 writer"]);
  });

  it("holds new builds, finishes running runs, and still counts a red-main run's time", () => {
    const b = board([task("t01"), task("t02", ["t01"])]);
    const building = withTask(b, "t01", { state: "building", attempt: 1 });
    // A lost run's trigger is still sent again while it holds.
    expect(kinds(nextActions(b, building, { ...QUIET, hold: true }, SHA).actions)).toEqual([
      "build t01#1",
    ]);
    // A running run finishes: nothing starts beside it.
    const running = facts({ t01: { run: { kind: "running" } } }, { hold: true });
    const next = nextActions(b, building, running, SHA);
    expect(next.status.tasks[0]!.state).toBe("building");
    expect(next.actions).toEqual([]);
    // Its gate fails on a red base: the time counts, and the task waits for the release.
    const ended = facts({ t01: failed(base("red", "red")) }, { hold: true });
    const after = nextActions(b, next.status, ended, SHA);
    expect(after.status.sandbox_ms).toBe(5);
    expect(after.status.tasks[0]).toMatchObject({ state: "waiting", failures: 0 });
    expect(kinds(after.actions)).toEqual([]);
    // The release builds it again, with no writer's resume.
    const released = nextActions(b, after.status, { ...ended, hold: false }, SHA);
    expect(kinds(released.actions)).toEqual(["build t01#2"]);
  });

  it("resets the given-back rounds when a resume restarts a failed task", () => {
    const b = board([task("t01")]);
    const status = withTask(b, "t01", {
      state: "failed",
      attempt: 2,
      failures: MAX_RETRIES,
      reason: "its build opened no pull request",
      fix_rounds: 2,
      fix_rounds_given_back: 1,
      conflict_rounds: 1,
      conflict_rounds_given_back: 1,
    });
    const next = nextActions(b, status, { ...QUIET, resume: 5 }, SHA);
    expect(next.status.tasks[0]).toMatchObject({
      state: "building",
      attempt: 3,
      failures: MAX_RETRIES,
      fix_rounds: 0,
      conflict_rounds: 0,
      fix_rounds_given_back: 0,
      conflict_rounds_given_back: 0,
    });
    expect(check(b, next.status)).toMatchObject({ ok: true });
  });
});
