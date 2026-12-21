import { describe, expect, it, vi } from "vite-plus/test";
import type { RunOutcome } from "../plan/schedule.ts";
import type { TaskStatus } from "../plan/status.ts";
import type { RecordedVerdict } from "../review/planned.ts";
import { createBuilder, failureOf } from "./builder.ts";
import type { FailureWhy, RunProgress, TaskProgress } from "./progress.ts";
import { currentRunId, type BuildTrigger } from "./trigger.ts";

// The agents package imports the Workers runtime, which these Node tests do not run in: the
// scheduler's hand-over only needs a stub for the named agent it asks the namespace for.
vi.mock("agents", () => ({
  getAgentByName: async (namespace: DurableObjectNamespace, name: string) =>
    namespace.get(namespace.idFromName(name)),
}));

// `Builder.dispatch()` logs its hand-over; these tests need no log output.
vi.spyOn(console, "log").mockImplementation(() => {});

const BOARD = "b".repeat(40);
const HEAD = "a".repeat(40);
const REPO = "oxc-project/oxc-factory";
/** A second repository the same deployment serves, whose runs get their own agents. */
const OTHER_REPO = "oxc-project/oxc";

/**
 * A Worker's env with a `BUILD_AGENT` namespace that records the agent names it is asked for and
 * the triggers the agents it hands out are enqueued with, and a `REVIEW_AGENT` namespace whose
 * agent records the heads it is asked about and hands back `recorded`, the verdict a review posted
 * on them (null while no review of the head recorded one).
 */
function fakeEnv(recorded: RecordedVerdict | null = null) {
  const names: string[] = [];
  const triggers: BuildTrigger[] = [];
  const heads: string[] = [];
  const buildStub = {
    __unsafe_ensureInitialized: async () => {},
    enqueue: async (trigger: BuildTrigger) => {
      triggers.push(trigger);
      return { status: "queued" };
    },
  };
  const reviewStub = {
    __unsafe_ensureInitialized: async () => {},
    verdict: async (head: string) => {
      heads.push(head);
      return recorded;
    },
  };
  const namespace = (stub: object) => ({
    idFromName: (name: string) => {
      names.push(name);
      return name;
    },
    get: () => stub,
  });
  const env = {
    BUILD_AGENT: namespace(buildStub),
    REVIEW_AGENT: namespace(reviewStub),
  } as unknown as Env;
  return { env, names, triggers, heads };
}

describe("Builder.dispatch", () => {
  it("enqueues a writer's fix round, comment and all, on the task's build agent", async () => {
    const { env, names, triggers } = fakeEnv();
    const builder = createBuilder(env, REPO);
    expect(builder).not.toBeNull();
    await builder!.dispatch(42, {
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
    expect(triggers).toEqual([
      {
        issue: 42,
        task: "t02",
        kind: "fix",
        attempt: 2,
        round: 1,
        cause: "writer",
        comment: 900,
        pr: 7,
        head: HEAD,
        board: BOARD,
      },
    ]);
    expect(names).toEqual([`${REPO}#42/t02`]);
  });

  it("enqueues a review's round without a comment, and a build attempt as one", async () => {
    const { env, triggers } = fakeEnv();
    const builder = createBuilder(env, REPO)!;
    await builder.dispatch(42, {
      kind: "fix",
      task: "t02",
      attempt: 2,
      round: 1,
      cause: "review",
      pr: 7,
      head: HEAD,
      board: BOARD,
    });
    await builder.dispatch(42, { kind: "build", task: "t01", attempt: 1, board: BOARD });
    expect(triggers[0]).not.toHaveProperty("comment");
    expect(triggers[1]).toEqual({
      issue: 42,
      task: "t01",
      kind: "build",
      attempt: 1,
      board: BOARD,
    });
  });

  it("has no builder while the Worker binds no build agent", () => {
    expect(createBuilder({} as unknown as Env, REPO)).toBeNull();
  });
});

describe("Builder of a run on another repository", () => {
  it("hands every run to the agents named for that repository, not the first one listed", async () => {
    const { env, names } = fakeEnv();
    const builder = createBuilder(env, OTHER_REPO)!;
    await builder.dispatch(42, { kind: "build", task: "t01", attempt: 1, board: BOARD });
    expect(await builder.review(42, "t01", 7, HEAD)).toEqual({ verdict: "pending", counts: null });
    expect(names).toEqual([`${OTHER_REPO}#42/t01`, `${OTHER_REPO}#7`]);
  });
});

describe("Builder.review", () => {
  const counts = { blocking: 2, suggestion: 1, question: 0 };

  it("hands the verdict and the findings the review posted, from the pull request's agent", async () => {
    const { env, names, heads } = fakeEnv({
      verdict: "request-changes",
      runId: "review-7-1",
      counts,
    });
    const builder = createBuilder(env, REPO)!;
    expect(await builder.review(42, "t02", 7, HEAD)).toEqual({
      verdict: "blocking",
      counts: { blocking: 2, suggestion: 1, question: 0 },
    });
    expect(names).toEqual([`${REPO}#7`]);
    expect(heads).toEqual([HEAD]);
  });

  it("hands a verdict recorded before the factory kept counts as no counts, never as zero", async () => {
    const { env } = fakeEnv({ verdict: "approve", runId: "review-7-1" });
    const builder = createBuilder(env, REPO)!;
    expect(await builder.review(42, "t02", 7, HEAD)).toEqual({
      verdict: "approve",
      counts: null,
    });
  });

  it("hands a comment verdict as none, with its counts", async () => {
    const { env } = fakeEnv({ verdict: "comment", runId: "review-7-1", counts });
    const builder = createBuilder(env, REPO)!;
    expect(await builder.review(42, "t02", 7, HEAD)).toEqual({ verdict: "none", counts });
  });

  it("hands pending, and no counts, while no review of the head recorded a verdict", async () => {
    const { env, heads } = fakeEnv(null);
    const builder = createBuilder(env, REPO)!;
    expect(await builder.review(42, "t02", 7, HEAD)).toEqual({ verdict: "pending", counts: null });
    expect(heads).toEqual([HEAD]);
  });
});

describe("Builder.outcome", () => {
  const APPROVED_AT = "2026-01-01T00:00:00Z";
  const ERROR: FailureWhy = { kind: "error", step: "implement", timeout: false };
  const task: TaskStatus = {
    id: "t01",
    state: "building",
    attempt: 2,
    failures: 1,
    fix_rounds: 0,
    conflict_rounds: 0,
    fix_cause: null,
    pr: null,
    head: null,
    reason: null,
  };
  const runId = currentRunId(42, BOARD, task);
  const legacyRunId = currentRunId(42, undefined, task);

  /** One run of the task's progress record, ended as `end` says. */
  function run(id: string, end: RunProgress["end"]): RunProgress {
    return {
      runId: id,
      attempt: 2,
      round: null,
      cause: null,
      startedAt: 1,
      stage: "implementing",
      stageAt: 1,
      updatedAt: 2,
      end,
      endedAt: end === null ? null : 2,
    };
  }

  /**
   * A Worker's env whose build agent answers `outcome` for the run, and `progress` (or throws
   * `unread`) for its progress record; it records the run ids it was asked about.
   */
  function outcomeEnv(
    outcome: RunOutcome,
    progress: TaskProgress | null,
    unread: Error | null = null,
  ) {
    const asked: string[][] = [];
    let reads = 0;
    const stub = {
      __unsafe_ensureInitialized: async () => {},
      outcome: async (current: string, _board: string, legacy: string) => {
        asked.push([current, legacy]);
        return outcome;
      },
      readProgress: async () => {
        reads += 1;
        if (unread) throw unread;
        return progress;
      },
    };
    const env = {
      BUILD_AGENT: { idFromName: (name: string) => name, get: () => stub },
    } as unknown as Env;
    return { env, asked, reads: () => reads };
  }

  const record = (...runs: RunProgress[]): TaskProgress => ({
    approvedSha: BOARD,
    title: "Task t01",
    commentId: null,
    runs,
  });

  it("carries the typed failure the run recorded in the task's progress record", async () => {
    const { env, asked } = outcomeEnv(
      { kind: "failed", ms: 10, retry: true },
      record(
        run("build-42-t01-older-a1", {
          kind: "failed",
          retry: true,
          why: { kind: "gate", exitCode: 1 },
        }),
        run(runId, { kind: "failed", retry: true, why: ERROR }),
      ),
    );
    const outcome = await createBuilder(env, REPO)!.outcome(42, BOARD, task, APPROVED_AT);
    expect(outcome).toEqual({ kind: "failed", ms: 10, retry: true, why: ERROR });
    expect(asked).toEqual([[runId, legacyRunId]]);
  });

  it("reads the same attempt's legacy run when the run under its new id recorded none", async () => {
    const { env } = outcomeEnv(
      { kind: "failed", ms: 10, retry: false },
      record(run(legacyRunId, { kind: "failed", retry: false, why: { kind: "sandbox-lost" } })),
    );
    expect(await createBuilder(env, REPO)!.outcome(42, BOARD, task, APPROVED_AT)).toEqual({
      kind: "failed",
      ms: 10,
      retry: false,
      why: { kind: "sandbox-lost" },
    });
  });

  it("keeps the base the run's outcome names, optional until a run records one", async () => {
    const base = "e".repeat(40);
    const { env } = outcomeEnv(
      { kind: "failed", ms: 10, retry: true, base },
      record(run(runId, { kind: "failed", retry: true, why: ERROR })),
    );
    expect(await createBuilder(env, REPO)!.outcome(42, BOARD, task, APPROVED_AT)).toEqual({
      kind: "failed",
      ms: 10,
      retry: true,
      why: ERROR,
      base,
    });
  });

  it("carries no failure kind when the record holds none, and reads none for a run that did not fail", async () => {
    const none = outcomeEnv({ kind: "failed", ms: 10, retry: true }, record(run(runId, null)));
    expect(await createBuilder(none.env, REPO)!.outcome(42, BOARD, task, APPROVED_AT)).toEqual({
      kind: "failed",
      ms: 10,
      retry: true,
    });
    const succeeded = outcomeEnv({ kind: "succeeded", ms: 10 }, null);
    expect(await createBuilder(succeeded.env, REPO)!.outcome(42, BOARD, task, APPROVED_AT)).toEqual(
      { kind: "succeeded", ms: 10 },
    );
    expect(succeeded.reads()).toBe(0);
  });

  it("logs a progress record it cannot read, and still hands the outcome", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env } = outcomeEnv(
      { kind: "failed", ms: 10, retry: true },
      null,
      new Error("storage is gone"),
    );
    expect(await createBuilder(env, REPO)!.outcome(42, BOARD, task, APPROVED_AT)).toEqual({
      kind: "failed",
      ms: 10,
      retry: true,
    });
    expect(JSON.stringify(warn.mock.calls)).toContain("build-failure-unread");
    warn.mockRestore();
  });
});

describe("failureOf", () => {
  it("reads the first named run that ended failed, and nothing from a run still going", () => {
    const why: FailureWhy = { kind: "no-report", turns: 2 };
    const progress: TaskProgress = {
      title: "Task t01",
      commentId: null,
      runs: [
        {
          runId: "a",
          attempt: 1,
          round: null,
          cause: null,
          startedAt: 1,
          stage: null,
          stageAt: 1,
          updatedAt: 1,
          end: { kind: "superseded" },
          endedAt: 1,
        },
        {
          runId: "b",
          attempt: 1,
          round: null,
          cause: null,
          startedAt: 1,
          stage: null,
          stageAt: 1,
          updatedAt: 1,
          end: { kind: "failed", retry: true, why },
          endedAt: 1,
        },
      ],
    };
    expect(failureOf(progress, ["a", "b"])).toEqual(why);
    expect(failureOf(progress, ["a"])).toBeNull();
    expect(failureOf(progress, ["c"])).toBeNull();
    expect(failureOf(null, ["b"])).toBeNull();
  });
});
