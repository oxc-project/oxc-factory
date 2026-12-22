/**
 * Stuck runs: a build run that sits in one stage past that stage's own time limit will not finish
 * by itself, and nothing else in the factory would notice. Each sweep judges every board's
 * building and fixing tasks by their build agent's progress record (`RunProgress.stageAt`) and the
 * stage's real time limit, and reports a run past it through the filing helper
 * (`stuckRunReport()`): the report's key names the run, so one stuck run is one issue however many
 * sweeps see it, and the issue closes once the run has ended (`runEnded()`).
 *
 * A stage's limit is its step's real timeout, plus the back-off a prompt turn may wait on a
 * transient model error before it resumes (`TRANSIENT_BACKOFF_MS`): a turn sleeping out a rate
 * limit is still that turn, so the wait is part of its stage's time. The implement phase's limit
 * is the board's own (`implementStepMs()`): a bump board's weekly upgrade may take three hours
 * where a build may take two, so the sweep reads the board's `board.json` for its source. A run
 * that waits for a slot behind the build Workflow's concurrency limit has not started a stage, so
 * its record is no evidence either; nor is a run that has ended.
 *
 * The issue a stuck run files is the factory's own, so the sweep closes it once the run has ended
 * — unless the no-chains rule put the report on the board's direction issue itself, which is a
 * bump board's weekly upgrade issue: that one stays open (`ownStuckIssue()`).
 *
 * Pure: no Durable Object, no I/O, so it is unit-tested; the sweep's steps read the status file,
 * the agent's record and the Workflow's status.
 */
import { implementStepMs, SELF_REVIEW_TURN_MS } from "../build/budget.ts";
import type { ProgressStage, RunProgress, TaskProgress } from "../build/progress.ts";
import { buildRunId } from "../build/trigger.ts";
import type { RepositoryConfig } from "../environment.ts";
import { reportKey, stuckRunReport } from "../filing/report.ts";
import type { FixCause } from "../plan/schedule.ts";
import { RUNNING_STATES, TASK_STATES, type TaskState, type TaskStatus } from "../plan/status.ts";
import { TRANSIENT_BACKOFF_MS } from "../turn-error.ts";

/** The repository's settings a stage's limit comes from. */
export type StuckConfig = Pick<RepositoryConfig, "build_timeout_ms" | "checks"> & {
  sandbox: Pick<RepositoryConfig["sandbox"], "start_timeout_ms">;
};

/** The limit of every build stage, in milliseconds, for one kind of run. */
export type StageLimits = Readonly<Record<ProgressStage, number>>;

/**
 * The waits a prompt turn may take on a transient model error before it resumes
 * (`TRANSIENT_BACKOFF_MS`), summed: they are part of the turn's time, not a sign it is stuck.
 */
export const TRANSIENT_WAIT_MS = TRANSIENT_BACKOFF_MS.reduce((total, wait) => total + wait, 0);

/** The fix-gate turn's own limit, as `GATE_TURN_MS` in `../build/workflow.ts` sets it. */
export const GATE_TURN_LIMIT_MS = 60 * 60 * 1000;

/**
 * The worst case of a step that writes to GitHub with `GITHUB_RETRY` (`../steps.ts`): six attempts
 * of five minutes, and the waits between them (10 s, doubling to 160 s). The `pull-request` and
 * `draft` steps are one such step each.
 */
export const GITHUB_STEP_LIMIT_MS = 6 * 5 * 60_000 + (10 + 20 + 40 + 80 + 160) * 1000;

/**
 * The limit of every stage of a build run, for a run whose fix cause is `cause` (null for a build
 * attempt): each stage's own step timeout, and the transient back-off.
 *
 * `implementing` is the implement phase's own limit, `implementStepMs()` as the build Workflow
 * gives it: a bump task's implement turn and its conflict rebuild get `BUMP_STEP_MS`, a review's
 * or a writer's round `FIX_STEP_MS`, and any other build `BUILD_STEP_MS`. A fix round's check is
 * its own (`checks.fix`) and a build attempt's the full check (`checks.full`). `preparing` is the
 * sandbox's environment build (`build_timeout_ms`) and the start it waits for
 * (`sandbox.start_timeout_ms`): the environment's usual path, which a `prepare` step that retries
 * (`PREPARE_STEP` in `../steps.ts`) can outlast, so such a run is reported late rather than early.
 * `self-reviewing` is the self-review turn and the check after it; `opening-pr` spans two
 * GitHub-writing steps (`pull-request`, then the best-effort `request-review`), and `drafting` one.
 */
export function stageLimits(
  config: StuckConfig,
  cause: FixCause | null,
  /** The board is a bump board's (`source: "bump"`), whose implement phase is longer. */
  bump = false,
): StageLimits {
  const check = cause === null ? config.checks.full.timeout_ms : config.checks.fix.timeout_ms;
  const wait = TRANSIENT_WAIT_MS;
  return {
    preparing: config.build_timeout_ms + config.sandbox.start_timeout_ms + wait,
    implementing: implementStepMs(cause, bump) + wait,
    verifying: check + wait,
    "fixing-gate": GATE_TURN_LIMIT_MS + wait,
    "verifying-again": check + wait,
    "self-reviewing": SELF_REVIEW_TURN_MS + check + wait,
    "opening-pr": 2 * GITHUB_STEP_LIMIT_MS + wait,
    drafting: GITHUB_STEP_LIMIT_MS + wait,
  };
}

/**
 * The Workflow statuses of a run that has ended: `complete`, `errored`, or `terminated`. A run
 * whose instance is past retention answers none of them, so its own record says whether it ended.
 */
const ENDED: ReadonlySet<string> = new Set(["complete", "errored", "terminated"]);

/**
 * The Workflow statuses of a run that is not running: `queued` waits for a concurrency slot and
 * has started no step, and the ended ones have finished.
 */
const NOT_RUNNING: ReadonlySet<string> = new Set(["queued", ...ENDED]);

/** Whether Workflow status `status` is one a run ends in; false when there is none to read. */
export function endedStatus(status: string | null): boolean {
  return status !== null && ENDED.has(status);
}

/** What the sweep reads of one running task's run. */
export interface StuckAsk {
  /** The run, as the build agent's progress record holds it; null when it holds none. */
  run: RunProgress | null;
  /**
   * The run's Workflow status, as `status()` gives it, or null when no instance answers by that
   * id: the run never started, or its instance is past retention.
   */
  live: string | null;
  /** The tick, in epoch milliseconds. */
  now: number;
  /** The repository's settings the limits come from. */
  config: StuckConfig;
  /**
   * The run's board is a bump board's (`source: "bump"`, `bumpBoard()`): the weekly dependency
   * upgrade's implement turn and its conflict rebuild are longer than a build's.
   */
  bump?: boolean;
}

/**
 * Whether `ask.run` is stuck: it has sat in its stage longer than that stage's limit, and nothing
 * explains the wait. A run with no record is not stuck (a run waiting for a slot, or one that
 * never wrote a stage, records none); nor is one that has ended, or whose Workflow says `queued`
 * (behind the concurrency limit, so not started) or that it ended. A record with no stage is
 * judged by `preparing`, the stage every run starts in.
 */
export function isStuck(ask: StuckAsk): boolean {
  const { run, live, now } = ask;
  if (run === null || run.end !== null) return false;
  if (live !== null && NOT_RUNNING.has(live)) return false;
  const stage = run.stage ?? "preparing";
  return now - run.stageAt > stageLimits(ask.config, run.cause, ask.bump ?? false)[stage];
}

/**
 * Whether a board branch's `board.json` says the board is a bump board's (`source: "bump"`): the
 * weekly dependency upgrade's one task, whose implement turn and conflict rebuild get
 * `BUMP_STEP_MS` (`implementStepMs()`). A branch with no board file, or text that is not a board,
 * says no: the sweep judges such a run by the ordinary limit rather than guess.
 */
export function bumpBoard(board: string | null): boolean {
  return jsonObject(board)?.source === "bump";
}

/** A run in flight, as the sweep names it: its board's direction issue, its task, and its id. */
export interface StuckRun {
  /** The direction issue whose board the run builds. */
  issue: number;
  /** The task's id on the board. */
  task: string;
  /** The run's Workflow instance id. */
  run: string;
}

/** The `status.json` entry of one task, as far as a run's id needs it. */
type RunningStatus = Pick<
  TaskStatus,
  "id" | "state" | "attempt" | "fix_rounds" | "conflict_rounds"
> & { run_key?: string };

/**
 * The tasks of direction issue `issue` whose run is in flight, as `status.json`'s text names them:
 * each `building` or `fixing` task, with the run id `currentRunId()` gives it. A file that does
 * not parse, or a task missing what its id needs, names nothing: the sweep reports no run on a
 * guess.
 */
export function runningTasks(text: string | null, issue: number): StuckRun[] {
  const status = jsonObject(text);
  if (status === null) return [];
  const board = typeof status.board_sha === "string" ? status.board_sha : undefined;
  const tasks = Array.isArray(status.tasks) ? status.tasks : [];
  const running: StuckRun[] = [];
  for (const value of tasks) {
    const task = taskOf(value);
    if (task === null || !RUNNING_STATES.includes(task.state)) continue;
    running.push({ issue, task: task.id, run: runOf(issue, board, task) });
  }
  return running;
}

/**
 * The run a `building` or `fixing` task's status names, as `currentRunId()` reads it: the task's
 * own run key when an amend restarted it, else the board revision, and the attempt and round its
 * state gives.
 */
function runOf(issue: number, board: string | undefined, task: RunningStatus): string {
  const revision = task.run_key ?? board;
  return task.state === "fixing"
    ? buildRunId({
        issue,
        task: task.id,
        kind: "fix",
        attempt: task.attempt,
        round: task.fix_rounds + task.conflict_rounds,
        board: revision,
      })
    : buildRunId({ issue, task: task.id, kind: "build", attempt: task.attempt, board: revision });
}

/** `text` as a JSON object, or null: the sweep reads a few fields, not a schema. */
function jsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A task's `status.json` entry, or null when it does not say what a run's id needs. */
function taskOf(value: unknown): RunningStatus | null {
  if (value === null || typeof value !== "object") return null;
  const task = value as Record<string, unknown>;
  const { id, state, run_key: runKey } = task;
  if (typeof id !== "string" || typeof state !== "string" || !isTaskState(state)) return null;
  const attempt = countOf(task.attempt);
  const fixRounds = countOf(task.fix_rounds);
  const conflictRounds = countOf(task.conflict_rounds ?? 0);
  if (attempt === null || fixRounds === null || conflictRounds === null) return null;
  return {
    id,
    state,
    attempt,
    fix_rounds: fixRounds,
    conflict_rounds: conflictRounds,
    ...(typeof runKey === "string" ? { run_key: runKey } : {}),
  };
}

/** Whether `value` is one of the states a task's status may name. */
function isTaskState(value: string): value is TaskState {
  return (TASK_STATES as readonly string[]).includes(value);
}

/** A non-negative integer from `value`, or null. */
function countOf(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Whether the issue a stuck run's key recorded is one the factory opened for that run, so the
 * sweep may close it. It is not, when the issue is the board's own direction issue: the no-chains
 * rule (`chainIssue()` in `../filing/report.ts`) puts the report on that issue as a comment when
 * the App wrote it — a bump board's direction issue is the weekly upgrade issue the App filed
 * itself — and closing it would close the board, which drops it from the registry and stops its
 * task's fix rounds. `repo` is the repository whose board holds the run, so an issue of that
 * number in another repository is the factory's own.
 */
export function ownStuckIssue(
  keyed: { repo: string; issue: number },
  repo: string,
  run: StuckRun,
): boolean {
  return keyed.repo !== repo || keyed.issue !== run.issue;
}

/** A stuck run the sweep found, with the stage it sits in, which its report's cause names. */
export interface StuckFind extends StuckRun {
  stage: string;
}

/** One recorded stuck run as the close step read it: whether it ended, and the issue its key maps to. */
export interface StuckClosing {
  run: StuckRun;
  ended: boolean;
  keyed: { repo: string; issue: number } | null;
}

/**
 * What the close step does with each recorded run: `close` its issue; `none` for a run that has
 * not ended or whose key filed nothing; `own-issue` for the board's own direction issue
 * (`ownStuckIssue()`), never closed; `waiting` for an issue that still lists a run that has not
 * ended, since a group's issue (`../filing/group.ts`) closes only once every run it lists has
 * ended; `duplicate` for an issue an earlier run of the list already closes.
 */
export type StuckCloseVerdict = "close" | "none" | "own-issue" | "waiting" | "duplicate";

/** The verdict for each of `runs`, in order (`StuckCloseVerdict`). */
export function stuckCloseVerdicts(
  repo: string,
  runs: readonly StuckClosing[],
): StuckCloseVerdict[] {
  const id = (keyed: { repo: string; issue: number }) => `${keyed.repo}#${keyed.issue}`;
  const open = new Set(
    runs.flatMap((one) => (one.ended || one.keyed === null ? [] : [id(one.keyed)])),
  );
  const closing = new Set<string>();
  return runs.map(({ run, ended, keyed }) => {
    if (!ended || keyed === null) return "none";
    if (!ownStuckIssue(keyed, repo, run)) return "own-issue";
    if (open.has(id(keyed))) return "waiting";
    if (closing.has(id(keyed))) return "duplicate";
    closing.add(id(keyed));
    return "close";
  });
}

/** The key of the `stuck` report for `run` in `repo`, as `reportKey()` names it. */
export function stuckKey(repo: string, run: StuckRun): string {
  return reportKey(
    stuckRunReport({ repo, issue: run.issue, task: run.task, run: run.run, agent: "build" }),
  );
}

/**
 * Whether the run `runId` of `progress` has ended: the record marks its end (`RunProgress.end`),
 * or no longer names the run (a re-plan's task started its record afresh, or the record is gone).
 * A run whose record still shows it mid-stage has not ended.
 */
export function runEnded(progress: TaskProgress | null, runId: string): boolean {
  const run = progress?.runs.find((one) => one.runId === runId) ?? null;
  return run === null || run.end !== null;
}

/** `current` with `added` after it, one entry per run, oldest first, as the record reads. */
export function mergeStuck(current: readonly StuckRun[], added: readonly StuckRun[]): StuckRun[] {
  const seen = new Set(current.map(runIdOf));
  const merged = [...current];
  for (const run of added) {
    const id = runIdOf(run);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(run);
  }
  return merged;
}

/** The name one stuck run's record entry goes by: its board's issue, its task and its run. */
function runIdOf(run: StuckRun): string {
  return `${run.issue}/${run.task}@${run.run}`;
}

/**
 * The `stuck` record `value` holds, as the object stored it: one entry per run, oldest first. A
 * value that is not a list, or an entry that does not name a run, says nothing: the sweep closes
 * no issue on a guess.
 */
export function stuckRecord(value: unknown): StuckRun[] {
  if (!Array.isArray(value)) return [];
  const runs: StuckRun[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const { issue, task, run } = entry as Record<string, unknown>;
    if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue <= 0) continue;
    if (typeof task !== "string" || task === "" || typeof run !== "string" || run === "") continue;
    runs.push({ issue, task, run });
  }
  return runs;
}
