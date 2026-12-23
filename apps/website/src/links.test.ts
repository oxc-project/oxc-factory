import { describe, expect, test } from "vite-plus/test";
import { boardPath, briefPath, runPath } from "./links.ts";
import { boardView, planRepo } from "./plan-board.ts";
import { toLogEntry, toRunView } from "./run-log.ts";

/**
 * Another repository the factory serves: the deployment serves every repository of the factory's
 * owner, so a run and a board of this one must link and read exactly as the factory's own do.
 */
const OTHER = "oxc-project/oxc";
const ISSUE = 12;
const BOARD_SHA = "a".repeat(40);
const STATUS_SHA = "b".repeat(40);
/** The task's runs are keyed by the revision the status tracks, as the factory names them. */
const TAG = STATUS_SHA.slice(0, 12);
const RUN = `build-${ISSUE}-t03-${TAG}-a1`;

function board() {
  return {
    version: 1,
    repo: OTHER,
    issue: ISSUE,
    direction: { title: "A direction", sha256: "0".repeat(64), updated_at: "2026-12-01T00:00:00Z" },
    base_sha: BOARD_SHA,
    plan_run: `plan-${ISSUE}-run`,
    planned_at: "2026-12-01T00:00:00Z",
    summary: "One task.",
    questions: [],
    answers: [],
    out_of_scope: [],
    tasks: [
      {
        id: "t03",
        title: "Task t03",
        depends_on: [],
        files: ["apps/oxc/src/"],
        brief: "Do it.",
        done: ["It is done."],
        size: "S",
        build: "factory",
        merge: "person",
      },
    ],
    replan: false,
    answers_read_through: 0,
  };
}

function status() {
  return {
    version: 1,
    board_sha: STATUS_SHA,
    state: "building",
    stopped: null,
    sandbox_ms: 60_000,
    budget_ms: 43_200_000,
    handled_resume: 1,
    tasks: [
      {
        id: "t03",
        state: "building",
        attempt: 1,
        failures: 0,
        fix_rounds: 0,
        fix_cause: null,
        pr: null,
        head: null,
        reason: null,
      },
    ],
  };
}

/** The board of the other repository, as the page reads it at one tip. */
function view() {
  return boardView(OTHER, ISSUE, {
    tip: STATUS_SHA,
    board: JSON.stringify(board()),
    status: JSON.stringify(status()),
    approval: null,
  });
}

/** The instance the Cloudflare API returns for that board's first build run. */
function instance() {
  return {
    status: "running" as const,
    trigger: { source: "api" },
    queued: "2026-12-08T10:00:00Z",
    start: "2026-12-08T10:00:01Z",
    end: null,
    output: { kind: "pr-opened", pr: 34 },
    steps: [
      {
        name: "prepare",
        type: "step",
        start: "2026-12-08T10:00:01Z",
        end: "2026-12-08T10:01:00Z",
        success: true,
        attempts: [{ start: "2026-12-08T10:00:01Z", success: true }],
      },
    ],
  };
}

const T = Date.parse("2026-12-08T10:00:02Z");

/** One log event, as the factory logs it, of the run `runId`. */
function event(runId: string, name = "run-start", fields: Record<string, unknown> = {}) {
  return {
    timestamp: T,
    source: { event: name, runId, issue: ISSUE, ...fields },
    $metadata: { id: `${runId}-${name}` },
  };
}

describe("a run of another served repository", () => {
  test("its view renders the run, whichever repository it ran in", () => {
    const run = toRunView(instance());
    expect(run).toMatchObject({
      status: "running",
      trigger: "api",
      queued: "2026-12-08T10:00:00Z",
      start: "2026-12-08T10:00:01Z",
      end: null,
      error: null,
      outputJson: JSON.stringify({ kind: "pr-opened", pr: 34 }),
    });
    expect(run.steps).toEqual([
      {
        name: "prepare",
        start: "2026-12-08T10:00:01Z",
        end: "2026-12-08T10:01:00Z",
        success: true,
        attemptCount: 1,
        errors: [],
      },
    ]);
  });

  test("its log keeps that run's events and drops another repository's", () => {
    expect(toLogEntry(event(RUN), RUN)).toMatchObject({
      kind: "event",
      title: "run-start",
      summary: `issue=${ISSUE}`,
    });
    // A concurrent build of the factory's own repository, in the same account and time window.
    expect(toLogEntry(event("build-256-t01-0123456789ab-a1"), RUN)).toBeNull();
  });

  test("its run, board and brief links name the repository on every path", () => {
    const page = view();
    const [task] = page.tasks;

    expect(task?.id).toBe("t03");
    // The board page links the task's own build run, which resolves on the page that serves every
    // repository's runs.
    expect(task?.status?.runs).toEqual([RUN]);
    expect(runPath("build", RUN)).toBe(`/agents/build/runs/${RUN}`);

    // The board link names the repository, so the route reads this repository's board (#351).
    expect(planRepo("oxc-project", "oxc")).toBe(OTHER);
    expect(boardPath(page.repo, page.issue)).toBe(`/plans/oxc-project/oxc/${ISSUE}`);

    // The brief link is the board's path with the task's id, which the page renders as its anchor.
    expect(briefPath(page.repo, page.issue, task!.id)).toBe(`/plans/oxc-project/oxc/${ISSUE}#t03`);
    expect(page.tasks.map((one) => one.id)).toContain("t03");
  });

  test("the factory's own repository links the same way", () => {
    expect(boardPath("oxc-project/oxc-factory", 256)).toBe("/plans/oxc-project/oxc-factory/256");
    expect(briefPath("oxc-project/oxc-factory", 256, "t01")).toBe(
      "/plans/oxc-project/oxc-factory/256#t01",
    );
    expect(runPath("plan", "plan-256-run")).toBe("/agents/plan/runs/plan-256-run");
  });

  test("a repository with no page is not a board link the site can serve", () => {
    // Another owner's repository has no board page, so the factory writes no such link.
    expect(planRepo("someone", "else")).toBeNull();
  });
});
