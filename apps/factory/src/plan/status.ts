/**
 * `status.json`, the build status of an approved board (`docs/design/self-development-m2.md` §3):
 * its shape, `parseStatus()`, which checks a committed one against its board, `initialStatus()`
 * for a newly approved board, `carryStatus()` across a re-plan, `amendStatus()` across an amend,
 * and the board's measures (`measureBoard()`). It sits beside `board.json` and `approval.json` on `factory/plan-<n>`,
 * and only the scheduler writes it. Pure, so it is unit-tested.
 */
import { z } from "zod";
import type { FindingCounts } from "../review/planned.ts";
import type { Board, BoardTask } from "./board.ts";

export const STATUS_FILE = "status.json";

/**
 * A task's state:
 * - `waiting`: not started; it starts once every task it depends on is `merged`.
 * - `needs-confirm`: an amend added or changed it, and it waits for a writer's `/plan confirm tNN`
 *   before it starts (`amendStatus()`); a person's and a draft task wait the same way.
 * - `building`: a build attempt is running; `fixing`: a fix round is running on its pull request.
 * - `in-review`: its pull request waits for the review agent; `ready`: approved, waiting for a merge.
 * - `merged`: done, by its merged pull request or, with `covered_by` and no pull request, because
 *   the default branch already covers it. `failed`: its attempts failed. `needs-person`: a person
 *   must act on it.
 * - `person-builds`: a `build: "person"` task, until a writer closes it out (`BoardFacts.closedOut`
 *   in `schedule.ts`), which makes it `merged`.
 * - `drafted`: a `build: "draft"` task whose build posted its diff on the issue; a person applies
 *   it, and a writer closes it out like a person's task.
 */
export const TASK_STATES = [
  "waiting",
  "needs-confirm",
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
const DRAFT_STATES: readonly TaskState[] = [
  "waiting",
  "needs-confirm",
  "building",
  "drafted",
  "failed",
  "merged",
];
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
  /**
   * Fix rounds given back, which a cap check never counts (`roundsOf()` in `schedule.ts`): a
   * round that failed because the default branch's own checks were red is not the task's fault,
   * so the scheduler gives it back. The counters only ever go up, since a round number names a
   * run (`buildRunId()`'s `-f${round}`); every cap check reads the rounds spent minus the
   * rounds given back. 0 on a status written before the factory kept it, and on one that never
   * gave a round back (`parseStatus()` fills the 0 in).
   */
  fix_rounds_given_back?: number;
  /** Conflict rounds given back, by the same rule as `fix_rounds_given_back`. */
  conflict_rounds_given_back?: number;
  /**
   * The default branch head a task's one free retry was granted for (`nextActions()` in
   * `schedule.ts`): a gate failure on a red base whose head is green again spends no retry, once
   * per head. Absent until one is granted.
   */
  free_retry?: string;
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
   * The commits since the board's base that already cover the task, when its run ended
   * `already-on-main` (`RunOutcome.alreadyOnMain` in `schedule.ts`): the scheduler closes such a
   * task as `merged` with no pull request, so `pr` and `head` stay null. Absent on every other
   * task, and on one that merged as any other does.
   */
  covered_by?: string[];
  /**
   * Set while the task is `needs-person` after the implementer claimed it was already done and the
   * factory's check of that claim failed (`RunOutcome.uncheckedDone`): the status comment shows a
   * close-out box for it, and a tick closes the task out as `merged`, with no pull request. Absent
   * otherwise, and cleared when a resume restarts the task.
   */
  already_done_claim?: boolean;
  /**
   * The revision this task's runs are keyed by, when an amend restarted it (`amendStatus()`): the
   * tip the amend wrote on top of, a commit that exists, so a run id may name it. Absent on a
   * task the approved board itself started, whose runs the board revision (`board_sha`) names.
   */
  run_key?: string;
  /**
   * The head of the last review the board's measures counted for it (`measureBoard()`): a later
   * advance that reads the same head again counts nothing, and a new head counts as a new review.
   * Absent before a review of its pull request is counted, and on a status written before the
   * board kept measures.
   */
  review_counted?: string;
  /**
   * A writer's `/fix` the scheduler granted but could not start, every slot being taken
   * (`MAX_RUNNING_TASKS`): the comment, the pull request it is on (the task's) and the head it
   * asked about. A later advance reads the comment again and starts the round when a slot frees,
   * or drops it. Absent when there is none; only in `in-review`, `ready` and `needs-person`.
   */
  fix_request?: FixRequestStatus;
  /**
   * The mark that the default branch changed a file in its area since the board was planned
   * (`nextActions()`): the build reads what changed before it builds (`build/base-diff.ts`), and
   * reports the task `already_done` when the change already covers it. Only a `waiting` task
   * carries one: a task that starts, or leaves `waiting` for any other state, loses it. Absent on
   * a task that has none, and on a re-planned one (`carryStatus()`).
   */
  stale?: StaleMark;
  /**
   * The writer's comment that holds the task, with its author and what lifted it
   * (`HoldStatus`): a quote-reply on the task's line or an exact `Hold:` comment holds it, and
   * every task that depends on it, until a re-plan, a `/plan edit`, a `/fix`, the task's merge or
   * the comment's deletion lifts it. Absent on a task no comment holds.
   */
  held?: HoldStatus;
}

/** `TaskStatus.fix_request`: a writer's granted `/fix` waiting for a free slot. */
export interface FixRequestStatus {
  comment: number;
  pr: number;
  head: string;
}

/**
 * Most changed paths a `TaskStatus.stale` mark lists: more is not one read, and the build reads
 * the whole diff since the board's base anyway (`build/base-diff.ts`).
 */
export const MAX_STALE_PATHS = 20;

/** `TaskStatus.stale`: the mark on a `waiting` task whose area the default branch changed. */
export interface StaleMark {
  /**
   * The pull request whose merge woke the board (a `default-branch-merged` advance), or null for
   * a mark made on another advance. A mark keeps it while it lasts: a later recompute never flips
   * it, so a mark never names a pull request that changed nothing of its own.
   */
  pr: number | null;
  /**
   * The changed paths in the task's area, sorted and deduped, at most `MAX_STALE_PATHS` of them;
   * null when the compare cannot tell which files changed ("changed too much to tell").
   */
  paths: string[] | null;
}

/**
 * What lifted a task's hold (`TaskStatus.held`): a re-plan (`carryStatus()`), a `/plan edit`
 * (`amendStatus()`), a writer's `/fix`, the task's merge, or the deletion of the comment that
 * held it, which holds nothing any more. `carryStatus()` carries a record across a re-plan; the
 * lift itself is recorded by the advance that finds it.
 */
export const HOLD_LIFTS = ["replan", "plan-edit", "fix", "merge", "deleted"] as const;
export type HoldLift = (typeof HOLD_LIFTS)[number];

/**
 * `TaskStatus.held`: a writer's comment that holds a task, and every task that depends on it,
 * until something lifts it.
 */
export interface HoldStatus {
  /** The comment that holds it: a quote-reply on the task's line, or an exact `Hold:` comment. */
  comment: number;
  /** The login of the writer whose comment holds it. */
  author: string;
  /** null while it holds; what lifted it once it no longer does (`HOLD_LIFTS`). */
  outcome: HoldLift | null;
}

/**
 * The board's measures (`docs/design/self-development-m2.md` §3): what the advance logs and the
 * board page shows. Fix rounds are the ones a review asked for (`fix_rounds`), never a conflict's,
 * so the measure stays on the review loop. Each pair is a numerator and the count it is a share
 * of, so a reader divides them and a board with no merged task divides nothing.
 */
export interface BoardMeasures {
  /** The fix rounds the board's merged tasks spent, and how many merged tasks they cover. */
  merged_fix_rounds: { rounds: number; tasks: number };
  /** The board's tasks a person must act on (`needs-person`), and how many tasks it has. */
  needs_person: { tasks: number; total: number };
  /**
   * The findings the counted reviews posted, by severity, how many of them carry counts
   * (`reviews`), and how many were recorded before the factory kept them (`unknown`).
   */
  findings: FindingCounts & { reviews: number; unknown: number };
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
  /**
   * The board's measures, written on every advance (`measureBoard()`). Absent on a status written
   * before the board kept them, which reads as no measures yet.
   */
  measures?: BoardMeasures;
}

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const count = z.number().int().nonnegative();

/**
 * `BuildStatus.measures`: optional, since a status written before the board kept them has none.
 * `parseStatus()` checks its shape only: the numbers are what the scheduler last counted, the
 * findings are a running sum no task shows, and nothing merges or waits on them.
 */
const measuresSchema = z
  .object({
    merged_fix_rounds: z.object({ rounds: count, tasks: count }).strict(),
    needs_person: z.object({ tasks: count, total: count }).strict(),
    findings: z
      .object({
        blocking: count,
        suggestion: count,
        question: count,
        reviews: count,
        unknown: count,
      })
      .strict(),
  })
  .strict();

const statusSchema = z
  .object({
    version: z.literal(1),
    board_sha: sha,
    state: z.enum(["building", "stopped", "done"]),
    stopped: z.enum(["person", "budget"]).nullable(),
    sandbox_ms: count,
    budget_ms: count,
    handled_resume: z.number().int().positive().nullable(),
    measures: measuresSchema.optional(),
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
          // So does one written before a round could be given back, and before a free retry.
          fix_rounds_given_back: count.default(0),
          conflict_rounds_given_back: count.default(0),
          free_retry: sha.optional(),
          fix_cause: z.enum(["review", "conflict", "writer"]).nullable(),
          fix_comment: z.number().int().positive().optional(),
          pr: z.number().int().positive().nullable(),
          head: sha.nullable(),
          reason: z.string().max(500).nullable(),
          covered_by: z.array(sha).optional(),
          already_done_claim: z.boolean().optional(),
          run_key: sha.optional(),
          review_counted: sha.optional(),
          fix_request: z
            .object({
              comment: z.number().int().positive(),
              pr: z.number().int().positive(),
              head: sha,
            })
            .strict()
            .optional(),
          stale: z
            .object({
              pr: z.number().int().positive().nullable(),
              paths: z.array(z.string().min(1)).max(MAX_STALE_PATHS).nullable(),
            })
            .strict()
            .optional(),
          held: z
            .object({
              comment: z.number().int().positive(),
              author: z.string().min(1),
              outcome: z.enum(HOLD_LIFTS).nullable(),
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
 * Why `task`'s status cannot be right for its board task: a person's task only waits for its
 * confirm, for one, or is closed out, a draft task is the only one `drafted`, and each records a
 * pull request only once merged (the one a writer merged, `personMergeFact()`); a task with a pull
 * request names it and its head, a task that never had one names neither, and the counts fit the
 * caps. A task waiting for its confirm (`needs-confirm`) has run nothing, whichever builder it
 * has, so a person's one records no attempt, no pull request and no run revision.
 */
function taskErrors(
  status: TaskStatus,
  task: BoardTask,
  caps: { retries: number; fixRounds: number; conflictRounds: number },
): string[] {
  const errors: string[] = [];
  const at = `${STATUS_FILE}: ${status.id}`;
  if (task.build === "person") {
    if (
      status.state !== "person-builds" &&
      status.state !== "needs-confirm" &&
      status.state !== "merged"
    ) {
      errors.push(`${at}: a person builds it, but it is ${status.state}`);
    }
    if (status.attempt !== 0 || status.fix_rounds !== 0 || status.conflict_rounds !== 0) {
      errors.push(`${at}: a person builds it, but it records a factory build`);
    }
    // A merged person's task records the pull request a writer merged; before that, it has none.
    if (status.pr !== null && status.state !== "merged") {
      errors.push(`${at}: a person builds it, but it records a pull request`);
    }
    // A person's task runs nothing, so an amend restarts it with no run revision to key.
    if (status.run_key !== undefined) {
      errors.push(`${at}: a person builds it, but it names a run revision`);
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
  // A round given back is not spent: the caps count the rounds spent minus those given back.
  const fixGivenBack = status.fix_rounds_given_back ?? 0;
  const conflictGivenBack = status.conflict_rounds_given_back ?? 0;
  if (fixGivenBack > status.fix_rounds) {
    errors.push(`${at}: ${fixGivenBack} fix rounds given back, of ${status.fix_rounds}`);
  }
  if (conflictGivenBack > status.conflict_rounds) {
    errors.push(
      `${at}: ${conflictGivenBack} conflict rounds given back, of ${status.conflict_rounds}`,
    );
  }
  const fixSpent = status.fix_rounds - fixGivenBack;
  if (fixSpent > caps.fixRounds) {
    errors.push(`${at}: ${fixSpent} fix rounds, over ${caps.fixRounds}`);
  }
  const conflictSpent = status.conflict_rounds - conflictGivenBack;
  if (conflictSpent > caps.conflictRounds) {
    errors.push(`${at}: ${conflictSpent} conflict rounds, over ${caps.conflictRounds}`);
  }
  if ((status.state === "failed" || status.state === "needs-person") !== (status.reason !== null)) {
    errors.push(`${at}: a reason goes with failed and needs-person only`);
  }
  // A task the default branch already covers is merged with no pull request (`covered_by`), and an
  // already-done claim is what a person acts on while the task needs one.
  if (status.covered_by !== undefined) {
    if (status.state !== "merged") {
      errors.push(`${at}: covered by commits, but it is ${status.state}`);
    } else if (status.pr !== null || status.head !== null) {
      errors.push(`${at}: covered with no pull request, but it records one`);
    }
  }
  if (status.already_done_claim === true && status.state !== "needs-person") {
    errors.push(`${at}: an already-done claim, but it is ${status.state}`);
  }
  if (status.fix_request !== undefined) {
    if (!FIX_REQUEST_STATES.includes(status.state)) {
      errors.push(`${at}: a waiting fix request, but it is ${status.state}`);
    }
    if (status.fix_request.pr !== status.pr) {
      errors.push(`${at}: a waiting fix request on a pull request that is not its own`);
    }
  }
  // The mark is a `waiting` task's: a task that starts, or leaves `waiting` for any other state,
  // loses it (`nextActions()`), and a mark with no changed path would say nothing.
  if (status.stale !== undefined) {
    if (status.state !== "waiting") {
      errors.push(`${at}: marked stale, but it is ${status.state}`);
    }
    if (status.stale.paths !== null && status.stale.paths.length === 0) {
      errors.push(`${at}: marked stale with no changed path`);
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

/** One review an advance read on a task's pull request, as the board's measures count it. */
export interface CountedReview {
  /** The head the review reviewed. */
  head: string;
  /**
   * The findings it posted, by severity; null for a review recorded before the factory kept them,
   * which counts as unknown, never as zero findings.
   */
  counts: FindingCounts | null;
}

/** The measures of a board no review has counted yet, with no task merged or waiting for a person. */
function emptyMeasures(): BoardMeasures {
  return {
    merged_fix_rounds: { rounds: 0, tasks: 0 },
    needs_person: { tasks: 0, total: 0 },
    findings: { blocking: 0, suggestion: 0, question: 0, reviews: 0, unknown: 0 },
  };
}

/**
 * The board's measures (`BoardMeasures`) of `status`, with `reviews` (the reviews this advance
 * read, by task id) counted in: the fix rounds its merged tasks spent, the tasks a person must act
 * on, and the findings the reviews posted, by severity. A review counts once: the task keeps the
 * head it counted (`TaskStatus.review_counted`), so an advance that reads the same head again adds
 * nothing, and a new head counts as a new review. A review with no counts was recorded before the
 * factory kept them, so it counts as unknown, never as zero findings. Sets `status.measures` and
 * each counted task's head, and returns the measures.
 */
export function measureBoard(
  status: BuildStatus,
  reviews: Readonly<Record<string, CountedReview>>,
): BoardMeasures {
  const measures = status.measures ? structuredClone(status.measures) : emptyMeasures();
  for (const task of status.tasks) {
    const review = reviews[task.id];
    if (!review || task.review_counted === review.head) continue;
    if (review.counts) {
      measures.findings.blocking += review.counts.blocking;
      measures.findings.suggestion += review.counts.suggestion;
      measures.findings.question += review.counts.question;
      measures.findings.reviews += 1;
    } else {
      measures.findings.unknown += 1;
    }
    task.review_counted = review.head;
  }
  const merged = status.tasks.filter((task) => task.state === "merged");
  measures.merged_fix_rounds = {
    rounds: merged.reduce((sum, task) => sum + task.fix_rounds, 0),
    tasks: merged.length,
  };
  measures.needs_person = {
    tasks: status.tasks.filter((task) => task.state === "needs-person").length,
    total: status.tasks.length,
  };
  status.measures = measures;
  return measures;
}

function freshTask(task: BoardTask): TaskStatus {
  return {
    id: task.id,
    state: task.build === "person" ? "person-builds" : "waiting",
    attempt: 0,
    failures: 0,
    fix_rounds: 0,
    conflict_rounds: 0,
    fix_rounds_given_back: 0,
    conflict_rounds_given_back: 0,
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
  const status: BuildStatus = {
    version: 1,
    board_sha: boardSha,
    state: "building",
    stopped: null,
    sandbox_ms: 0,
    budget_ms: budgetMs,
    handled_resume: null,
    tasks: board.tasks.map(freshTask),
  };
  // Nothing started, no review counted: the measures of a board that has done nothing yet.
  measureBoard(status, {});
  return status;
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
 * budget stop does, since the carried board starts `building` and would stop again at once. A
 * task that is still on the board keeps its hold record (`TaskStatus.held`), whether it keeps its
 * merge or starts over, so the re-plan's lift can be recorded on it.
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
    // A hold record stays with the task it names, so the re-plan that lifts it can say so.
    const held = oldStatus?.held === undefined ? {} : { held: structuredClone(oldStatus.held) };
    if (old && oldStatus?.state === "merged" && sameWork(old, task)) {
      return {
        ...freshTask(task),
        ...held,
        state: "merged",
        pr: oldStatus.pr,
        head: oldStatus.head,
        // A task the default branch already covers keeps the commits that show it.
        ...(oldStatus.covered_by === undefined ? {} : { covered_by: oldStatus.covered_by }),
      };
    }
    return { ...freshTask(task), ...held };
  });
  // The measures start over with the re-planned tasks: a carried merge keeps no rounds, and no
  // review of the replaced board's pull requests is counted for the new one.
  measureBoard(next, {});
  if (next.tasks.every((task) => task.state === "merged")) next.state = "done";
  return next;
}

/**
 * The status of an amended board (`/plan add`, `/plan edit`, `/plan drop`): the approved board
 * (`board_sha`, so `parseStatus()` and the runs in flight keep working) gains or loses a task. A
 * task the amend leaves as it was keeps its entry byte for byte — state, attempts, failures,
 * rounds, pull request, head and any waiting `/fix` — so its runs go on under the ids they had. A
 * task the amend changes or adds starts again from `freshTask()`, in the confirm-waiting state
 * (`needs-confirm`): it starts nothing until a writer comments `/plan confirm tNN`, and
 * `confirmStatus()` then moves it to the state a fresh task has. When the factory builds it, it
 * also names `tip` as the revision its runs are keyed by (`TaskStatus.run_key`): the commit the
 * amend writes on top of, since a `status.json` cannot hold the sha of the commit it is written
 * in. The
 * sandbox time, the budget and the handled resume carry over, and so do the measures' counted
 * findings (`measureBoard(status, {})`), which are recomputed over the board as it now is. The
 * board is `done` exactly when every task is merged, so an add on a done board makes it `building`
 * again and a drop of the last unmerged task makes it `done`; a stopped board keeps its stop.
 */
export function amendStatus(
  previous: { board: Board; status: BuildStatus },
  board: Board,
  tip: string,
): BuildStatus {
  const { board_sha, state, stopped, sandbox_ms, budget_ms, handled_resume } = previous.status;
  const next: BuildStatus = {
    version: 1,
    board_sha,
    state,
    stopped,
    sandbox_ms,
    budget_ms,
    handled_resume,
    tasks: board.tasks.map((task) => {
      const index = previous.board.tasks.findIndex((old) => old.id === task.id);
      const old = previous.board.tasks[index];
      const oldStatus = previous.status.tasks[index];
      if (old && oldStatus && sameWork(old, task)) return oldStatus;
      // A changed or added task waits for a writer's confirm, whichever builder it has.
      const fresh = { ...freshTask(task), state: "needs-confirm" as const };
      // A person's task runs nothing, so it names no revision for runs to be keyed by.
      return task.build === "person" ? fresh : { ...fresh, run_key: tip };
    }),
  };
  if (previous.status.measures) next.measures = previous.status.measures;
  measureBoard(next, {});
  const allMerged = next.tasks.every((task) => task.state === "merged");
  next.state = allMerged ? "done" : state === "stopped" ? "stopped" : "building";
  if (allMerged) next.stopped = null;
  return next;
}

/**
 * The status of an approved board after a writer confirms `task` (`/plan confirm tNN`): the task
 * leaves the confirm-waiting state for the one a fresh task has (`freshTask()`), `person-builds`
 * for a person's task and `waiting` for the factory's, so the next advance starts it when its
 * dependencies are merged. It keeps its revision key, so its runs are still keyed by the revision
 * the amend named, and every other entry is the one it had. The caller checks that the task waits
 * for a confirm and is still on the board (`commandRefusal()` in `plan/amend-command.ts`); a task
 * that is not on the board changes nothing.
 */
export function confirmStatus(status: BuildStatus, task: BoardTask): BuildStatus {
  const next = structuredClone(status);
  const entry = next.tasks.find((candidate) => candidate.id === task.id);
  if (entry) entry.state = task.build === "person" ? "person-builds" : "waiting";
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
