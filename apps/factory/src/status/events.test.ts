import { describe, expect, it } from "vite-plus/test";
import {
  EMPTY_STATUS,
  MAX_EVENT_CHARS,
  MAX_STATUS_HISTORY,
  MAX_STATUS_RUNS,
  REVIEW_QUEUED,
  applyEvent,
  fixRoundOf,
  fixRoundPhase,
  latestRuns,
  nowRun,
  planningRuns,
  runIdsByTask,
  stateVersion,
  type StatusEvent,
} from "./events.ts";

/** One run boundary, as an agent tells the owner about it. */
function event(overrides: Partial<StatusEvent> = {}): StatusEvent {
  return {
    runId: "build-256-t01-a1",
    agent: "build",
    kind: "started",
    task: "t01",
    at: "2026-12-04T09:03:00Z",
    ...overrides,
  };
}

describe("applyEvent", () => {
  it("folds a run's boundaries into its latest one", () => {
    let state = applyEvent(EMPTY_STATUS, event());
    state = applyEvent(
      state,
      event({ kind: "phase", phase: "review", at: "2026-12-04T09:10:00Z" }),
    );
    state = applyEvent(state, event({ kind: "ended", at: "2026-12-04T09:20:00Z" }));
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]).toEqual({
      runId: "build-256-t01-a1",
      agent: "build",
      task: "t01",
      phase: "ended",
      ended: true,
      revision: null,
      result: null,
      issue: null,
      verdict: null,
      review: null,
      why: null,
      merge: null,
      round: null,
      startedAt: "2026-12-04T09:03:00Z",
      at: "2026-12-04T09:20:00Z",
    });
    // Every boundary is in the history, newest last.
    expect(state.history.map((boundary) => boundary.phase)).toEqual(["started", "review", "ended"]);
  });

  it("records two runs apart", () => {
    const state = applyEvent(
      applyEvent(EMPTY_STATUS, event()),
      event({ runId: "review-256-a1", agent: "review", task: null, at: "2026-12-04T09:05:00Z" }),
    );
    expect(state.runs.map((run) => run.runId)).toEqual(["build-256-t01-a1", "review-256-a1"]);
    expect(state.runs[1]?.task).toBeNull();
  });

  it("records nothing for an event with no run, no agent, or no time", () => {
    expect(applyEvent(EMPTY_STATUS, event({ runId: " " }))).toBe(EMPTY_STATUS);
    expect(applyEvent(EMPTY_STATUS, event({ agent: "" }))).toBe(EMPTY_STATUS);
    expect(applyEvent(EMPTY_STATUS, event({ at: "yesterday" }))).toBe(EMPTY_STATUS);
  });

  it("keeps a long field on one line, cut to its cap", () => {
    const state = applyEvent(EMPTY_STATUS, event({ runId: `a\nb${"c".repeat(400)}` }));
    const run = state.runs[0]!;
    expect(run.runId.startsWith("a b")).toBe(true);
    expect(run.runId).toHaveLength(MAX_EVENT_CHARS);
  });

  it("keeps the newest runs and boundaries only", () => {
    let state = EMPTY_STATUS;
    for (let index = 0; index < MAX_STATUS_RUNS + 5; index++) {
      state = applyEvent(
        state,
        event({ runId: `run-${index}`, at: `2026-12-04T09:${String(index).padStart(2, "0")}:00Z` }),
      );
    }
    expect(state.runs).toHaveLength(MAX_STATUS_RUNS);
    expect(state.runs.at(-1)?.runId).toBe(`run-${MAX_STATUS_RUNS + 4}`);
    expect(state.history).toHaveLength(MAX_STATUS_HISTORY);
  });

  it("names a phase the event does not", () => {
    const state = applyEvent(EMPTY_STATUS, event({ kind: "phase" }));
    expect(state.runs[0]?.phase).toBe("phase");
  });
});

describe("a late or repeated event", () => {
  it("records a retried step's boundary once", () => {
    const state = applyEvent(EMPTY_STATUS, event());
    expect(applyEvent(state, event({ at: "2026-12-04T09:04:00Z" }))).toBe(state);
  });

  it("does not bring an ended run back", () => {
    let state = applyEvent(EMPTY_STATUS, event());
    state = applyEvent(state, event({ kind: "ended", at: "2026-12-04T09:20:00Z" }));
    const late = event({ kind: "phase", phase: "review", at: "2026-12-04T09:10:00Z" });
    expect(applyEvent(state, late)).toBe(state);
    expect(nowRun(state)).toBeNull();
  });
});

describe("a build run's turns", () => {
  it("keeps when the phase started, so its since time and limit do not restart", () => {
    let state = applyEvent(
      EMPTY_STATUS,
      event({ kind: "phase", phase: "implementing", at: "2026-12-04T09:23:00Z" }),
    );
    const limitAt = "2026-12-04T11:23:00Z";
    state = applyEvent(
      state,
      event({
        kind: "phase",
        phase: "implementing",
        turn: 2,
        turns: 3,
        limitAt,
        at: "2026-12-04T10:01:00Z",
      }),
    );
    expect(state.runs[0]).toMatchObject({
      phase: "implementing",
      phaseAt: "2026-12-04T09:23:00Z",
      turn: 2,
      turns: 3,
      limitAt,
      at: "2026-12-04T10:01:00Z",
    });
    // A later stage starts its own phase: the turn and its limit are that stage's.
    state = applyEvent(
      state,
      event({ kind: "phase", phase: "verifying", at: "2026-12-04T10:20:00Z" }),
    );
    expect(state.runs[0]?.phase).toBe("verifying");
    expect(state.runs[0]?.phaseAt).toBeUndefined();
    expect(state.runs[0]?.turn ?? null).toBeNull();
    expect(state.runs[0]?.limitAt ?? null).toBeNull();
  });

  it("keeps a writer's /fix comment and the round a run is", () => {
    const state = applyEvent(
      EMPTY_STATUS,
      event({
        kind: "phase",
        phase: "preparing",
        round: 2,
        fix: { pr: 7, comment: 900, by: "maintainer" },
        at: "2026-12-04T09:23:00Z",
      }),
    );
    expect(state.runs[0]).toMatchObject({
      round: 2,
      fix: { pr: 7, comment: 900, by: "maintainer" },
    });
    // A boundary that names neither keeps what the run recorded.
    const next = applyEvent(state, event({ kind: "phase", phase: "implementing" }));
    expect(next.runs[0]).toMatchObject({ round: 2, fix: { comment: 900 } });
  });
});
describe("runIdsByTask", () => {
  it("links each task's newest run, by its latest boundary", () => {
    let state = applyEvent(
      EMPTY_STATUS,
      event({ runId: "build-256-t01-a1", at: "2026-12-04T09:03:00Z" }),
    );
    state = applyEvent(
      state,
      event({ runId: "build-256-t01-a1", kind: "ended", at: "2026-12-04T09:20:00Z" }),
    );
    // A fix round's later run wins over the attempt it followed.
    state = applyEvent(state, event({ runId: "build-256-t01-a1-f1", at: "2026-12-04T10:00:00Z" }));
    state = applyEvent(
      state,
      event({ runId: "build-256-t02-a1", task: "t02", at: "2026-12-04T09:00:00Z" }),
    );
    expect([...runIdsByTask(state)]).toEqual([
      ["t01", "build-256-t01-a1-f1"],
      ["t02", "build-256-t02-a1"],
    ]);
  });
});
describe("stateVersion", () => {
  it("changes when a boundary lands", () => {
    const first = applyEvent(EMPTY_STATUS, event());
    expect(stateVersion(applyEvent(first, event({ kind: "ended" })))).not.toBe(stateVersion(first));
    expect(stateVersion(applyEvent(first, event()))).toBe(stateVersion(first));
  });
});

describe("nowRun", () => {
  it("names the newest run that has not ended", () => {
    const state = applyEvent(
      applyEvent(EMPTY_STATUS, event({ kind: "ended", at: "2026-12-04T09:01:00Z" })),
      event({ runId: "review-1", agent: "review", task: null, at: "2026-12-04T09:02:00Z" }),
    );
    expect(nowRun(state)?.runId).toBe("review-1");
    expect(nowRun(EMPTY_STATUS)).toBeNull();
    expect(nowRun(applyEvent(EMPTY_STATUS, event({ kind: "ended" })))).toBeNull();
  });
});

describe("latestRuns", () => {
  it("shows one run per task, newest first, and every run with no task", () => {
    let state = applyEvent(EMPTY_STATUS, event({ at: "2026-12-04T09:01:00Z" }));
    state = applyEvent(state, event({ runId: "build-256-t01-a2", at: "2026-12-04T09:02:00Z" }));
    state = applyEvent(
      state,
      event({ runId: "plan-256-1", agent: "plan", task: null, at: "2026-12-04T09:03:00Z" }),
    );
    state = applyEvent(
      state,
      event({ runId: "build-256-t02-a1", task: "t02", at: "2026-12-04T09:04:00Z" }),
    );
    expect(latestRuns(state).map((run) => run.runId)).toEqual([
      "build-256-t02-a1",
      "plan-256-1",
      "build-256-t01-a2",
    ]);
  });
});

describe("a plan run's line", () => {
  it("keeps the board revision and the result it recorded", () => {
    const state = applyEvent(
      EMPTY_STATUS,
      event({
        agent: "plan",
        task: null,
        kind: "ended",
        revision: "a".repeat(40),
        result: "published the board for approval",
      }),
    );
    expect(state.runs[0]).toMatchObject({
      agent: "plan",
      revision: "a".repeat(40),
      result: "published the board for approval",
    });
    expect(planningRuns(state).map((run) => run.runId)).toEqual(["build-256-t01-a1"]);
  });

  it("ignores a repeated boundary that carries the same revision and result", () => {
    const once = event({ kind: "ended", revision: "a".repeat(40), result: "published the board" });
    const state = applyEvent(applyEvent(EMPTY_STATUS, once), {
      ...once,
      at: "2026-12-04T10:00:00Z",
    });
    expect(state.history).toHaveLength(1);
  });

  it("renders again when a run's result or revision moves", () => {
    const first = applyEvent(EMPTY_STATUS, event({ kind: "ended", result: "published the board" }));
    const second = applyEvent(first, event({ kind: "ended", result: "recorded the answers" }));
    expect(stateVersion(second)).not.toBe(stateVersion(first));
  });

  it("cuts a long revision or result as it cuts the other fields", () => {
    const state = applyEvent(
      EMPTY_STATUS,
      event({
        kind: "ended",
        revision: "a".repeat(MAX_EVENT_CHARS + 40),
        result: "r".repeat(MAX_EVENT_CHARS + 40),
      }),
    );
    expect(state.runs[0]?.revision).toHaveLength(MAX_EVENT_CHARS);
    expect(state.runs[0]?.result).toHaveLength(MAX_EVENT_CHARS);
  });
});

describe("a pull request's lines", () => {
  it("keeps the issue, the verdict, the review, why and the merge a run recorded", () => {
    const state = applyEvent(
      EMPTY_STATUS,
      event({
        runId: "review-7-a1",
        agent: "review",
        task: null,
        kind: "ended",
        issue: 42,
        verdict: "approved",
        review: "https://github.com/oxc-project/oxc-factory/pull/7#pullrequestreview-1",
        why: "the review's findings",
        merge: "merged",
      }),
    );
    expect(state.runs[0]).toMatchObject({
      issue: 42,
      verdict: "approved",
      review: "https://github.com/oxc-project/oxc-factory/pull/7#pullrequestreview-1",
      why: "the review's findings",
      merge: "merged",
    });
    expect(state.history[0]).toMatchObject({ issue: 42, verdict: "approved", merge: "merged" });
  });

  it("records no issue for a number that is not a positive integer", () => {
    for (const issue of [0, -1, 1.5, Number.NaN]) {
      const state = applyEvent(EMPTY_STATUS, event({ issue }));
      expect(state.runs[0]?.issue).toBeNull();
    }
  });

  it("cuts the new fields as it cuts the other fields", () => {
    const long = "x".repeat(MAX_EVENT_CHARS + 40);
    const state = applyEvent(
      EMPTY_STATUS,
      event({ verdict: long, review: long, why: long, merge: long }),
    );
    expect(state.runs[0]?.verdict).toHaveLength(MAX_EVENT_CHARS);
    expect(state.runs[0]?.review).toHaveLength(MAX_EVENT_CHARS);
    expect(state.runs[0]?.why).toHaveLength(MAX_EVENT_CHARS);
    expect(state.runs[0]?.merge).toHaveLength(MAX_EVENT_CHARS);
  });

  it("renders again when a verdict, a review, why or the merge moves", () => {
    const first = applyEvent(EMPTY_STATUS, event({ kind: "ended", verdict: "approved" }));
    const second = applyEvent(first, event({ kind: "ended", verdict: "changes requested" }));
    expect(stateVersion(second)).not.toBe(stateVersion(first));
    expect(stateVersion(applyEvent(first, event({ kind: "ended", verdict: "approved" })))).toBe(
      stateVersion(first),
    );
  });

  it("keeps a finished review's line when the queue ends its wait again", () => {
    const review = { runId: "review-7-a1", agent: "review", task: null } as const;
    const done = applyEvent(
      EMPTY_STATUS,
      event({ ...review, kind: "ended", verdict: "approve", merge: "merged" }),
    );
    // A redelivered webhook: `#start()` answers `duplicate`, and the queue records a bare end.
    const again = applyEvent(done, event({ ...review, kind: "ended", at: "2026-12-04T11:00:00Z" }));
    expect(again).toBe(done);
  });

  it("never lets a wait replace what the run recorded", () => {
    const review = { runId: "review-7-a1", agent: "review", task: null } as const;
    const started = applyEvent(EMPTY_STATUS, event({ ...review, kind: "started" }));
    expect(applyEvent(started, event({ ...review, kind: "phase", phase: REVIEW_QUEUED }))).toBe(
      started,
    );
  });

  it("names the fix round a build run's phase holds, and nothing else", () => {
    expect(fixRoundPhase(2)).toBe("fix round 2");
    expect(fixRoundOf(fixRoundPhase(2))).toBe(2);
    expect(fixRoundOf("fix round 12")).toBe(12);
    expect(fixRoundOf("Review queued")).toBeNull();
    expect(fixRoundOf("fix round x")).toBeNull();
  });
});
