import { describe, expect, it } from "vite-plus/test";
import { PROGRESS_STAGES, type RunProgress, type TaskProgress } from "../build/progress.ts";
import { UNKNOWN_RUN_MS } from "../build/outcome.ts";
import { BUILD_STEP_MS, FIX_STEP_MS } from "../plan/schedule.ts";
import { TRANSIENT_BACKOFF_MS } from "../turn-error.ts";
import {
  endedStatus,
  isStuck,
  mergeStuck,
  runEnded,
  runningTasks,
  stageLimits,
  stuckKey,
  stuckRecord,
  TRANSIENT_WAIT_MS,
  type StuckConfig,
  type StuckRun,
} from "./stuck.ts";

const REPO = "oxc-project/oxc-factory";
/** The board's revision: the sha `status.json` names, and its run ids' tag. */
const BOARD = "a".repeat(40);
/** The direction issue whose board the sweep reads. */
const ISSUE = 7;
/** The run a test judges, as a build attempt of `t01` names it. */
const RUN = `build-7-t01-${BOARD.slice(0, 12)}-a2`;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A repository's settings, with the full check longer than a fix round's. */
const CONFIG: StuckConfig = {
  build_timeout_ms: 8 * MINUTE,
  checks: {
    full: { command: "vp run ready", timeout_ms: 30 * MINUTE },
    fix: { command: "vp run ready:changed", timeout_ms: 20 * MINUTE },
  },
  sandbox: { start_timeout_ms: 10 * MINUTE },
};

/** A run in stage `stage`, started at `stageAt`, which has not ended. */
function run(overrides: Partial<RunProgress> = {}): RunProgress {
  return {
    runId: RUN,
    attempt: 2,
    round: null,
    cause: null,
    startedAt: 0,
    stage: "implementing",
    stageAt: 0,
    updatedAt: 0,
    end: null,
    endedAt: null,
    ...overrides,
  };
}

/** `isStuck()` of `record`, at `now`, with the Workflow saying `live`. */
function stuck(record: RunProgress | null, now: number, live: string | null = "running"): boolean {
  return isStuck({ run: record, live, now, config: CONFIG });
}

describe("a build stage's limit", () => {
  it("gives every stage in PROGRESS_STAGES a limit, for a build and for a fix round", () => {
    const build = stageLimits(CONFIG, false);
    const fix = stageLimits(CONFIG, true);
    for (const stage of PROGRESS_STAGES) {
      expect(build[stage]).toBeGreaterThan(0);
      expect(fix[stage]).toBeGreaterThan(0);
      // A run whose record is lost costs UNKNOWN_RUN_MS; no stage's limit is that number.
      expect(build[stage]).not.toBe(UNKNOWN_RUN_MS);
      expect(fix[stage]).not.toBe(UNKNOWN_RUN_MS);
    }
    expect(Object.keys(build).sort()).toEqual([...PROGRESS_STAGES].sort());
  });

  it("takes each stage's limit from its own step's timeout, plus the transient back-off", () => {
    const build = stageLimits(CONFIG, false);
    const fix = stageLimits(CONFIG, true);
    const wait = TRANSIENT_BACKOFF_MS.reduce((total, one) => total + one, 0);
    expect(TRANSIENT_WAIT_MS).toBe(wait);
    expect(build.preparing).toBe(CONFIG.build_timeout_ms + CONFIG.sandbox.start_timeout_ms + wait);
    expect(build.implementing).toBe(BUILD_STEP_MS + wait);
    expect(fix.implementing).toBe(FIX_STEP_MS + wait);
    expect(build.verifying).toBe(CONFIG.checks.full.timeout_ms + wait);
    expect(fix.verifying).toBe(CONFIG.checks.fix.timeout_ms + wait);
    expect(fix["verifying-again"]).toBe(CONFIG.checks.fix.timeout_ms + wait);
    // The stages the first plan missed have limits of their own, none of them another's.
    expect(build["fixing-gate"]).toBe(HOUR + wait);
    expect(build["self-reviewing"]).toBe(45 * MINUTE + CONFIG.checks.full.timeout_ms + wait);
    expect(build["opening-pr"]).toBeGreaterThan(30 * MINUTE);
    expect(build.drafting).toBe(build["opening-pr"]);
  });
});

describe("isStuck", () => {
  it("reports a run past its stage's limit, and not one inside it", () => {
    const limit = stageLimits(CONFIG, false).implementing;
    expect(stuck(run(), limit + 1)).toBe(true);
    expect(stuck(run(), limit - 1)).toBe(false);
    expect(stuck(run(), limit)).toBe(false);
  });

  it("judges a fix round by its own shorter implement turn", () => {
    const fix = run({ round: 1, cause: "review" });
    const between = FIX_STEP_MS + TRANSIENT_WAIT_MS + MINUTE;
    expect(between).toBeLessThan(BUILD_STEP_MS + TRANSIENT_WAIT_MS);
    expect(stuck(fix, between)).toBe(true);
    expect(stuck(run({ round: null, cause: null }), between)).toBe(false);
  });

  it("judges every stage by its own limit, the ones the first plan missed too", () => {
    for (const stage of PROGRESS_STAGES) {
      const limit = stageLimits(CONFIG, false)[stage];
      expect(stuck(run({ stage }), limit - 1)).toBe(false);
      expect(stuck(run({ stage }), limit + 1)).toBe(true);
    }
  });

  it("reports nothing for a run that ended, has no record, or waits for a slot", () => {
    const past = stageLimits(CONFIG, false).implementing + HOUR;
    expect(stuck(null, past)).toBe(false);
    expect(
      stuck(
        run({ end: { kind: "failed", retry: true, why: { kind: "unknown" } }, endedAt: 1 }),
        past,
      ),
    ).toBe(false);
    // Queued behind the build Workflow's concurrency limit: it has started no stage.
    expect(stuck(run(), past, "queued")).toBe(false);
    for (const live of ["complete", "errored", "terminated"]) {
      expect(stuck(run(), past, live)).toBe(false);
    }
    // An instance past retention answers nothing: the record itself says the run is mid-stage.
    expect(stuck(run(), past, null)).toBe(true);
    expect(endedStatus("queued")).toBe(false);
    expect(endedStatus("complete")).toBe(true);
    expect(endedStatus(null)).toBe(false);
  });
});

describe("the tasks a sweep judges", () => {
  /** A `status.json` whose board is `BOARD`, with `tasks` on it. */
  function status(tasks: readonly Record<string, unknown>[]): string {
    return JSON.stringify({ board_sha: BOARD, state: "building", tasks });
  }

  it("names each building or fixing task's current run", () => {
    const running = runningTasks(
      status([
        { id: "t01", state: "building", attempt: 2, fix_rounds: 0, conflict_rounds: 0 },
        {
          id: "t02",
          state: "fixing",
          attempt: 1,
          fix_rounds: 2,
          conflict_rounds: 1,
          fix_cause: "conflict",
        },
        { id: "t03", state: "merged", attempt: 1, fix_rounds: 1, conflict_rounds: 0 },
        { id: "t04", state: "waiting", attempt: 0, fix_rounds: 0, conflict_rounds: 0 },
      ]),
      ISSUE,
    );
    expect(running).toEqual([
      { issue: ISSUE, task: "t01", run: RUN },
      {
        issue: ISSUE,
        task: "t02",
        run: `build-7-t02-${BOARD.slice(0, 12)}-a1-f3`,
      },
    ]);
  });

  it("names an amended task's run by its own run key", () => {
    const key = "b".repeat(40);
    expect(
      runningTasks(
        status([
          {
            id: "t01",
            state: "building",
            attempt: 1,
            fix_rounds: 0,
            conflict_rounds: 0,
            run_key: key,
          },
        ]),
        ISSUE,
      ),
    ).toEqual([{ issue: ISSUE, task: "t01", run: `build-7-t01-${key.slice(0, 12)}-a1` }]);
  });

  it("names nothing for a file that does not parse, or a task that does not say enough", () => {
    expect(runningTasks(null, ISSUE)).toEqual([]);
    expect(runningTasks("not json", ISSUE)).toEqual([]);
    expect(runningTasks("[]", ISSUE)).toEqual([]);
    expect(
      runningTasks(status([{ id: "t01", state: "building", attempt: "2", fix_rounds: 0 }]), ISSUE),
    ).toEqual([]);
    expect(runningTasks(status([{ id: "t01", state: "someday", attempt: 1 }]), ISSUE)).toEqual([]);
  });
});

describe("the stuck-run record", () => {
  const FIRST: StuckRun = { issue: ISSUE, task: "t01", run: RUN };
  const SECOND: StuckRun = { issue: ISSUE, task: "t02", run: "build-7-t02-a1" };

  it("keys a report by its run, so two sweeps of one run share an issue", () => {
    expect(stuckKey(REPO, FIRST)).toBe(`stuck:stuck:${REPO}#7/t01@${RUN}`);
    expect(stuckKey(REPO, FIRST)).toBe(stuckKey(REPO, { ...FIRST }));
    expect(stuckKey(REPO, SECOND)).not.toBe(stuckKey(REPO, FIRST));
  });

  it("keeps one entry per run, oldest first", () => {
    expect(mergeStuck([], [FIRST])).toEqual([FIRST]);
    expect(mergeStuck([FIRST], [FIRST, SECOND])).toEqual([FIRST, SECOND]);
    expect(mergeStuck([FIRST, SECOND], [])).toEqual([FIRST, SECOND]);
  });

  it("reads the object's record, and nothing from a value that does not name a run", () => {
    expect(stuckRecord([FIRST, SECOND])).toEqual([FIRST, SECOND]);
    expect(stuckRecord(null)).toEqual([]);
    expect(stuckRecord({ runs: [FIRST] })).toEqual([]);
    expect(
      stuckRecord([FIRST, { issue: 7, task: "t02" }, { issue: "7", task: "t02", run: "r" }]),
    ).toEqual([FIRST]);
  });

  it("reads a run as ended once its record says so, or no longer names it", () => {
    const progress: TaskProgress = {
      approvedSha: BOARD,
      title: "Add the page",
      commentId: null,
      runs: [run()],
    };
    expect(runEnded(progress, RUN)).toBe(false);
    expect(runEnded(null, RUN)).toBe(true);
    expect(runEnded(progress, "build-7-t09-a1")).toBe(true);
    const ended: TaskProgress = {
      ...progress,
      runs: [run({ end: { kind: "pr-opened", pr: 12 }, endedAt: 5 })],
    };
    expect(runEnded(ended, RUN)).toBe(true);
  });
});
