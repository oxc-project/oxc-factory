/**
 * `status.json`, the build status of an approved board (`docs/design/self-development-m2.md` §3):
 * its shape, `parseStatus()`, which checks a committed one against its board, `initialStatus()`
 * for a newly approved board, and `carryStatus()` across a re-plan. It sits beside `board.json`
 * and `approval.json` on `factory/plan-<n>`, and only the scheduler writes it. Pure, so it is
 * unit-tested.
 */
import { z } from "zod";
import type { Board, BoardTask } from "./board.ts";

export const STATUS_FILE = "status.json";

/**
 * A task's state:
 * - `waiting`: not started; it starts once every task it depends on is `merged`.
 * - `building`: a build attempt is running; `fixing`: a fix round is running on its pull request.
 * - `in-review`: its pull request waits for the review agent; `ready`: approved, waiting for a merge.
 * - `merged`: done. `failed`: its attempts failed. `needs-person`: a person must act on it.
 * - `person-builds`: a `build: "person"` task, until a writer closes it out (`BoardFacts.closedOut`
 *   in `schedule.ts`), which makes it `merged`.
 * - `drafted`: a `build: "draft"` task whose build posted its diff on the issue; a person applies
 *   it, and a writer closes it out like a person's task.
 */
export const TASK_STATES = [
  "waiting",
  "building",
  "in-review",
  "fixing",
  "ready",
  "merged",
  "failed",
  "needs-person",
  "person-builds",
  "drafted",
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** The states in which a run of the task's is in flight. */
export const RUNNING_STATES: readonly TaskState[] = ["building", "fixing"];
/** The states in which `plan: run` is refused (`replanRefusal()`). */
export const ACTIVE_STATES: readonly TaskState[] = ["building", "in-review", "fixing"];
/** The states a `build: "draft"` task can be in: it never has a pull request. */
const DRAFT_STATES: readonly TaskState[] = ["waiting", "building", "drafted", "failed", "merged"];
/** The states in which a task has a pull request. */
export const PR_STATES: readonly TaskState[] = ["in-review", "fixing", "ready"];
/** The states in which a writer's `/fix` can wait for a slot (`TaskStatus.fix_request`). */
export const FIX_REQUEST_STATES: readonly TaskState[] = ["in-review", "ready", "needs-person"];

export interface TaskStatus {
  id: string;
  state: TaskState;
  /** Build attempts dispatched so far, across retries and resumes; it names the run's trigger. */
  attempt: number;
  /** Failed build attempts counted against the retry cap since the last grant. */
  failures: number;
  /**
   * Fix rounds dispatched on its pull request: a review's findings or a writer's `/fix`
   * (`MAX_FIX_ROUNDS` of them). A conflict spends `conflict_rounds` instead, so it never uses up
   * the review's rounds.
   */
  fix_rounds: number;
  /** Conflict rounds dispatched on its pull request (`MAX_CONFLICT_ROUNDS` of them). */
  conflict_rounds: number;
  /** What the running fix round fixes; set exactly while `fixing`. */
  fix_cause: "review" | "conflict" | "writer" | null;
  /**
   * The writer's `/fix` comment id a running writer's round reads again, kept so a resent trigger
   * (`nextActions()`, a run it cannot find) still names it. Only while `fixing` for a writer;
   * absent otherwise, and on a writer's round dispatched before it was recorded.
   */
  fix_comment?: number;
  pr: number | null;
  /** The pull request's head commit the scheduler last recorded. */
  head: string | null;
  /** Why it is `failed` or `needs-person`, as the factory wrote it (never agent text). */
  reason: string | null;
  /**
   * A writer's `/fix` the scheduler granted but could not start, every slot being taken
   * (`MAX_RUNNING_TASKS`): the comment, the pull request it is on (the task's) and the head it
   * asked about. A later advance reads the comment again and starts the round when a slot frees,
   * or drops it. Absent when there is none; only in `in-review`, `ready` and `needs-person`.
   */
  fix_request?: FixRequestStatus;
}

/** `TaskStatus.fix_request`: a writer's granted `/fix` waiting for a free slot. */
export interface FixRequestStatus {
  comment: number;
  pr: number;
  head: string;
}

export type BoardState = "building" | "stopped" | "done";
export type StopReason = "person" | "budget";

export interface BuildStatus {
  version: 1;
  /** The board revision (the approved commit) this status tracks. */
  board_sha: string;
  state: BoardState;
  stopped: StopReason | null;
  /** Sandbox time spent by the board's build and fix steps, in milliseconds. */
  sandbox_ms: number;
  /** The sandbox time the board may spend; a resume after a budget stop adds one budget. */
  budget_ms: number;
  /**
   * The issue event id of the newest `plan: approved` the scheduler has handled: the approval on
   * the first advance, then each resume. One at or before it is not applied again.
   */
  handled_resume: number | null;
  tasks: TaskStatus[];
}

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const count = z.number().int().nonnegative();

const statusSchema = z
  .object({
    version: z.literal(1),
    board_sha: sha,
    state: z.enum(["building", "stopped", "done"]),
    stopped: z.enum(["person", "budget"]).nullable(),
    sandbox_ms: count,
    budget_ms: count,
    handled_resume: z.number().int().positive().nullable(),
    tasks: z.array(
      z
        .object({
          id: z.string(),
          state: z.enum(TASK_STATES),
          attempt: count,
          failures: count,
          fix_rounds: count,
          // A status written before conflict rounds had a counter of their own reads as 0.
          conflict_rounds: count.default(0),
          fix_cause: z.enum(["review", "conflict", "writer"]).nullable(),
          fix_comment: z.number().int().positive().optional(),
          pr: z.number().int().positive().nullable(),
          head: sha.nullable(),
          reason: z.string().max(500).nullable(),
          fix_request: z
            .object({
              comment: z.number().int().positive(),
              pr: z.number().int().positive(),
              head: sha,
            })
            .strict()
            .optional(),
        })
        .strict(),
    ),
  })
  .strict();

export type StatusCheck = { ok: true; status: BuildStatus } | { ok: false; errors: string[] };

/**
 * Why `task`'s status cannot be right for its board task: a person's task only waits for one or
 * is closed out, a draft task is the only one `drafted`, and each records a pull request only once
 * merged (the one a writer merged, `personMergeFact()`); a task with a pull request names it and
 * its head, a task that never had one names neither, and the counts fit the caps.
 */
function taskErrors(
  status: TaskStatus,
  task: BoardTask,
  caps: { retries: number; fixRounds: number; conflictRounds: number },
): string[] {
  const errors: string[] = [];
  const at = `${STATUS_FILE}: ${status.id}`;
  if (task.build === "person") {
    if (status.state !== "person-builds" && status.state !== "merged") {
      errors.push(`${at}: a person builds it, but it is ${status.state}`);
    }
    if (status.attempt !== 0 || status.fix_rounds !== 0 || status.conflict_rounds !== 0) {
      errors.push(`${at}: a person builds it, but it records a factory build`);
    }
    // A merged person's task records the pull request a writer merged; before that, it has none.
    if (status.pr !== null && status.state !== "merged") {
      errors.push(`${at}: a person builds it, but it records a pull request`);
    }
  } else if (status.state === "person-builds") {
    errors.push(`${at}: the factory builds it, but it is person-builds`);
  }
  if (task.build === "draft") {
    if (!DRAFT_STATES.includes(status.state)) {
      errors.push(`${at}: a draft task, but it is ${status.state}`);
    }
    // As for a person's task, a merged draft task records the pull request a writer merged.
    if (
      status.fix_rounds !== 0 ||
      status.conflict_rounds !== 0 ||
      (status.pr !== null && status.state !== "merged")
    ) {
      errors.push(`${at}: a draft task, but it records a pull request`);
    }
  } else if (status.state === "drafted") {
    errors.push(`${at}: drafted, but it is not a draft task`);
  }
  if (PR_STATES.includes(status.state) && (status.pr === null || status.head === null)) {
    errors.push(`${at}: ${status.state} without a pull request and its head`);
  }
  if ((status.pr === null) !== (status.head === null)) {
    errors.push(`${at}: a pull request and its head go together`);
  }
  if (status.state === "building" && status.attempt === 0) {
    errors.push(`${at}: building, but no attempt was dispatched`);
  }
  if (status.state === "waiting" && status.pr !== null) {
    errors.push(`${at}: waiting, but it has a pull request`);
  }
  if (status.failures > Math.min(status.attempt, caps.retries + 1)) {
    errors.push(`${at}: ${status.failures} failures in ${status.attempt} attempts`);
  }
  if ((status.state === "fixing") !== (status.fix_cause !== null)) {
    errors.push(`${at}: a fix cause goes with fixing only`);
  }
  if (status.fix_comment !== undefined && status.fix_cause !== "writer") {
    errors.push(`${at}: a fix comment goes with a writer's fix round only`);
  }
  if (status.state === "fixing" && status.fix_rounds + status.conflict_rounds === 0) {
    errors.push(`${at}: fixing, but no fix round was dispatched`);
  }
  if (status.fix_rounds > caps.fixRounds) {
    errors.push(`${at}: ${status.fix_rounds} fix rounds, over ${caps.fixRounds}`);
  }
  if (status.conflict_rounds > caps.conflictRounds) {
    errors.push(`${at}: ${status.conflict_rounds} conflict rounds, over ${caps.conflictRounds}`);
  }
  if ((status.state === "failed" || status.state === "needs-person") !== (status.reason !== null)) {
    errors.push(`${at}: a reason goes with failed and needs-person only`);
  }
  if (status.fix_request !== undefined) {
    if (!FIX_REQUEST_STATES.includes(status.state)) {
      errors.push(`${at}: a waiting fix request, but it is ${status.state}`);
    }
    if (status.fix_request.pr !== status.pr) {
      errors.push(`${at}: a waiting fix request on a pull request that is not its own`);
    }
  }
  return errors;
}

/**
 * Checks a committed `status.json` against the board it tracks: it parses, names `boardSha`,
 * lists the board's tasks in order, each in a state its board task allows, and the board's state
 * agrees with its tasks. Anything else fails closed: the scheduler refuses to act on it.
 */
export function parseStatus(
  text: string,
  board: Board,
  boardSha: string,
  caps: { retries: number; fixRounds: number; conflictRounds: number },
): StatusCheck {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [`${STATUS_FILE} is not JSON: ${String(error)}`] };
  }
  const parsed = statusSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues
        .slice(0, 30)
        .map((issue) => `${STATUS_FILE}: ${issue.path.join(".") || "(root)"}: ${issue.message}`),
    };
  }
  const status: BuildStatus = parsed.data;
  if (status.board_sha !== boardSha) {
    return { ok: false, errors: [`${STATUS_FILE} tracks ${status.board_sha}, not ${boardSha}`] };
  }
  const ids = status.tasks.map((task) => task.id).join(",");
  const expected = board.tasks.map((task) => task.id).join(",");
  if (ids !== expected) {
    return { ok: false, errors: [`${STATUS_FILE} lists tasks ${ids}, not ${expected}`] };
  }
  const errors = status.tasks.flatMap((task, index) => taskErrors(task, board.tasks[index]!, caps));
  if ((status.state === "stopped") !== (status.stopped !== null)) {
    errors.push(`${STATUS_FILE}: a stop reason goes with the stopped state only`);
  }
  const allMerged = status.tasks.every((task) => task.state === "merged");
  if ((status.state === "done") !== allMerged) {
    errors.push(`${STATUS_FILE}: the board is done exactly when every task is merged`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, status };
}

function freshTask(task: BoardTask): TaskStatus {
  return {
    id: task.id,
    state: task.build === "person" ? "person-builds" : "waiting",
    attempt: 0,
    failures: 0,
    fix_rounds: 0,
    conflict_rounds: 0,
    fix_cause: null,
    pr: null,
    head: null,
    reason: null,
  };
}

/**
 * The status of a newly approved board: nothing started, a person's tasks theirs, and
 * `budgetMs` of sandbox time (`BOARD_BUDGET_MS` in `schedule.ts`).
 */
export function initialStatus(board: Board, boardSha: string, budgetMs: number): BuildStatus {
  return {
    version: 1,
    board_sha: boardSha,
    state: "building",
    stopped: null,
    sandbox_ms: 0,
    budget_ms: budgetMs,
    handled_resume: null,
    tasks: board.tasks.map(freshTask),
  };
}

/** Whether a re-plan left a task as it was, so its merge still counts. */
function sameWork(a: BoardTask, b: BoardTask): boolean {
  return (
    a.id === b.id &&
    a.brief === b.brief &&
    a.build === b.build &&
    JSON.stringify(a.files) === JSON.stringify(b.files) &&
    JSON.stringify(a.done) === JSON.stringify(b.done)
  );
}

/**
 * The status of a re-planned board, approved at `boardSha`: a task keeps its `merged` state (and
 * pull request) only when the previous board had a merged task with the same id, files, brief,
 * done conditions and builder; every other task starts over. The time spent, the budget and the
 * handled resume carry over, so a re-plan does not reset the cap; but when the budget is spent,
 * the new approval adds `budgetMs` (`BOARD_BUDGET_MS` in `schedule.ts`), as a resume after a
 * budget stop does, since the carried board starts `building` and would stop again at once.
 */
export function carryStatus(
  previous: { board: Board; status: BuildStatus },
  board: Board,
  boardSha: string,
  budgetMs: number,
): BuildStatus {
  const { sandbox_ms, budget_ms, handled_resume } = previous.status;
  const budget = sandbox_ms >= budget_ms ? sandbox_ms + budgetMs : budget_ms;
  const next = initialStatus(board, boardSha, budget);
  next.sandbox_ms = sandbox_ms;
  next.handled_resume = handled_resume;
  next.tasks = board.tasks.map((task) => {
    const index = previous.board.tasks.findIndex((old) => old.id === task.id);
    const old = previous.board.tasks[index];
    const oldStatus = previous.status.tasks[index];
    if (old && oldStatus?.state === "merged" && sameWork(old, task)) {
      return { ...freshTask(task), state: "merged", pr: oldStatus.pr, head: oldStatus.head };
    }
    return freshTask(task);
  });
  if (next.tasks.every((task) => task.state === "merged")) next.state = "done";
  return next;
}

/**
 * The tasks that make `plan: run` refused: while the board builds, those building, in review or
 * fixing (the comment says to add `plan: stop` first); once it is stopped, only those still
 * running, since a stop starts nothing new but lets a running attempt finish, and a pull request
 * in review stays open. Empty when a re-plan may start.
 */
export function replanRefusal(status: BuildStatus | null): string[] {
  if (!status) return [];
  const blocking = status.state === "stopped" ? RUNNING_STATES : ACTIVE_STATES;
  return status.tasks.filter((task) => blocking.includes(task.state)).map((task) => task.id);
}
