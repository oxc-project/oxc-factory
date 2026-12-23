/**
 * The scheduler's decision (`docs/design/self-development-m2.md` §3, §5): `nextActions()` takes an
 * approved board, its `status.json` and what the scheduler just read from GitHub, and returns the
 * new status and what to do: builds and fix rounds to start, notices for the issue, and labels.
 * Pure and level-triggered: it recomputes from the facts every time, so a lost or repeated advance
 * only delays work, and the caps below are enforced here. The scheduler (the plan agent's
 * `advance` run) gathers the facts and does the actions in steps.
 */
import type { FailureWhy } from "../build/progress.ts";
import type { CheckState } from "../filing/report.ts";
import type { FixRefusal } from "../fix-command.ts";
import type { FindingCounts } from "../review/planned.ts";
import type { Board } from "./board.ts";
import { countAreaFiles } from "./count.ts";
import {
  MAX_STALE_PATHS,
  PR_STATES,
  RUNNING_STATES,
  initialStatus,
  measureBoard,
  type CountedReview,
  type FixRequestStatus,
  type BuildStatus,
  type StopReason,
  type TaskStatus,
} from "./status.ts";

/** Tasks building or fixing at once, per board; others wait. */
export const MAX_RUNNING_TASKS = 3;
/** Automatic retries of a failed build attempt, before the task is `failed`. */
export const MAX_RETRIES = 1;
/**
 * Fix rounds per task, before it needs a person: the review's findings or a writer's `/fix` (each
 * takes one, and a review's cause wins a shared round).
 */
export const MAX_FIX_ROUNDS = 2;
/**
 * Conflict rounds per task, before it needs a person, counted apart from `MAX_FIX_ROUNDS`: a
 * conflict comes from a sibling's merge, not from the task being wrong, so fixing one never uses
 * up the rounds a review's findings have.
 */
export const MAX_CONFLICT_ROUNDS = 3;

/** What a fix round fixes: a review's findings, a merge conflict, or a writer's `/fix`. */
export type FixCause = "review" | "conflict" | "writer";

/**
 * Why a task whose implementer claimed it was already done, and whose claim the factory's check
 * could not confirm, needs a person: the factory's own words, never the run's. The status comment
 * shows a close-out box for the task, and one tick closes it out (`BoardFacts.closedOut`).
 */
export const UNCHECKED_DONE_REASON =
  "its claim that the task is already done failed the factory's check";

/** The implement step of a build attempt; past it, the attempt fails. */
export const BUILD_STEP_MS = 2 * 60 * 60 * 1000;
/** The fix step of a fix round; past it, the round fails. */
export const FIX_STEP_MS = 60 * 60 * 1000;
/** Sandbox time a board may spend (build and fix steps) before it stops; a resume adds as much. */
export const BOARD_BUDGET_MS = 12 * 60 * 60 * 1000;

/** The caps `parseStatus()` checks a status against. */
export const STATUS_CAPS = {
  retries: MAX_RETRIES,
  fixRounds: MAX_FIX_ROUNDS,
  conflictRounds: MAX_CONFLICT_ROUNDS,
} as const;

/**
 * The outcome of the task's current run: the build attempt `attempt`, or, in `fixing`, the fix
 * round `fix_rounds + conflict_rounds` of it. `none` means no such run is known (its trigger may
 * have been lost); `ms` is the sandbox time its build or fix step took. A failure with
 * `retry: false` is one a retry cannot change: an area or policy violation, or an invalid policy.
 * `drafted`: the run of a draft task posted its diff on the issue, instead of opening a pull
 * request. `alreadyOnMain`: the run found the task's change already on the default branch, and
 * opened none. `uncheckedDone`: the implementer claimed the task was already done, and the
 * factory's check of that claim failed, which no retry changes.
 *
 * A failure also carries what the run recorded of it, when it did (`Builder.outcome()`): `why`,
 * the typed failure from the task's progress record (`FailureWhy`), which the advance files from
 * (`failureReports()`), and `base`, the commit the run was based on (`RunProgress.baseSha`). Both
 * are optional: a run that ended without a record has neither. `why` names the failure the
 * advance files; `base` is what the advance reads the base's checks for on a gate failure
 * (`TaskFacts.base`).
 */
export type RunOutcome =
  | { kind: "none" }
  | { kind: "running" }
  | {
      kind: "succeeded";
      ms: number;
      drafted?: boolean;
      /**
       * The run found the task's change already on the default branch (`already-on-main`), so it
       * opened no pull request: `commits` are the commits since the board's base that cover it.
       * The scheduler closes the task as done, with no pull request to review.
       */
      alreadyOnMain?: { commits: string[] };
    }
  | {
      kind: "failed";
      ms: number;
      retry: boolean;
      /**
       * The implementer claimed the task was already done, and the factory's check of that claim
       * failed: a person reads the claim and its paths, so the scheduler sends the task to them
       * with one tick rather than retrying it.
       */
      uncheckedDone?: boolean;
      /** The typed failure the task's progress record holds (`FailureWhy`), when it has one. */
      why?: FailureWhy;
      /** The commit the run was based on, once a run records it (t06). */
      base?: string;
    };

/** The task's pull request from `factory/build-<n>-<id>`, read live. */
export interface PullFacts {
  number: number;
  state: "open" | "closed" | "merged";
  head: string;
  /** GitHub's `mergeable`; `null` while it computes it. */
  mergeable: boolean | null;
  /** Whether its branch holds a commit that is not the App's (`branchState()`). */
  othersCommits: boolean;
}

/**
 * A `person-pr` advance's pull request, re-read live (`personMergeFact()` in `advance.ts`), and
 * what it says about closing a task out with no tick: merged into the default branch, by someone
 * who can push, its body still naming a task of this board. `nextActions()` closes the task out
 * only when every field holds.
 */
export interface PersonMerge {
  pr: number;
  /** Its head commit, which the status records as the merged task's `head`. */
  head: string;
  /** Whether it is merged (`merged_at`). */
  merged: boolean;
  /** Whether its base is the default branch. */
  intoDefault: boolean;
  /** The task its body names, when that is a task of this board; null when it names none. */
  task: string | null;
  /** Whether the person who merged it (`merged_by`) passes `hasWriteAccess`. */
  writer: boolean;
}

/** The review agent's recorded verdict on the pull request's head (`PullFacts.head`). */
export type ReviewVerdict = "none" | "pending" | "approve" | "blocking";

/**
 * What the review agent recorded on a pull request's head, as `Builder.review()` hands it to the
 * scheduler: the verdict it decides with (`ReviewVerdict`), and the findings the review posted, by
 * severity, for the board's measures. `counts` is null on a verdict recorded before the factory
 * kept them, which counts as unknown, never as zero findings; the verdict is `pending` while no
 * review of the head recorded one.
 */
export interface ReviewedPull {
  verdict: ReviewVerdict;
  counts: FindingCounts | null;
}

/**
 * What the advance read of a failed run's base (`TaskFacts.base`), on a gate failure and only
 * then: a red base is the default branch's fault, not the task's, so the scheduler spends no retry
 * and no round on it.
 */
export interface BaseFacts {
  /** The commit the run was based on (`RunOutcome.failed.base`). */
  sha: string;
  /** What the checks on `sha` said: red, green, or unknown (a rate-limited or failed read). */
  state: CheckState;
  /**
   * The default branch's current head, read when `state` is red: what the hold is judged by, and
   * the head a task's one free retry is granted for. Null when it was not read.
   */
  main: { head: string; state: CheckState } | null;
}

export interface TaskFacts {
  run: RunOutcome;
  pr: PullFacts | null;
  review: ReviewVerdict;
  /**
   * What the advance read of the base a failed run of the task was based on (`BaseFacts`), when
   * the run failed its gate: absent on every other run, and on one that recorded no base.
   */
  base?: BaseFacts;
  /**
   * The findings the review of `pr.head` posted, when `Builder.review()` read a recorded verdict:
   * null for one recorded before the factory kept them, and absent when no review of the head
   * recorded one (the verdict is `pending`), so nothing is counted yet.
   */
  counts?: FindingCounts | null;
}

/**
 * What the scheduler read, with every label and tick attributed to a writer from the issue's
 * events (or the comment edit) and checked live, as M1 does:
 * - `stop`: `plan: stop` is on the issue: the issue event id of the newest one a writer added, or
 *   `"unknown"` when the events do not show which, or `null` when the label is not there. The
 *   later of the stop and `resume` wins; a stop whose order is unknown wins. The scheduler removes
 *   the label once the stop is recorded, or when a newer resume overrides it.
 * - `resume`: the issue event id of the newest `plan: approved` a writer added, or `null`. It
 *   resumes only when it is newer than the status's `handled_resume`, and the first advance takes
 *   it as the approval itself, which resumes nothing.
 * - `closedOut`: the `build: "person"` tasks, `drafted` tasks and tasks whose already-done claim
 *   failed a writer closed out (ticked done in the status comment, which shows a person's box only
 *   once the task's dependencies are merged, a draft's once it is drafted, and a claim's while it
 *   needs a person), counting only
 *   ticks made after the status revision passed in was rendered: the only evidence that a person's
 *   work is merged. A resume never closes one out.
 * - `personMerge`: a `person-pr` advance's pull request, re-read live (`personMergeFact()` in
 *   `advance.ts`): a merged pull request whose body still names a task of this board closes that
 *   task out with no tick, when someone who can push merged it into the default branch and the task
 *   waits for a person. Null otherwise, and for every other advance.
 * - `fixRequest`: a writer's `/fix` on a build pull request, read live by id: the comment and the
 *   pull request it is on. The review agent routed it; this advance re-read the comment and its
 *   author's write access (`fixCommandProblem()`), so a deleted or edited comment, or one from
 *   someone who cannot push, is not here. Null otherwise: the request starts nothing.
 * - `standingFixes`: of the writers' `/fix` requests waiting in the status for a free slot
 *   (`TaskStatus.fix_request`), the comment ids this advance re-read live and found still
 *   standing, as for `fixRequest`. A waiting request whose comment is not here is dropped
 *   unanswered, as a request that no longer stands is.
 * - `merged`: what the advance's one compare of the board's `base_sha` with the default branch
 *   head found reached it since, minus the files of the board's own work (`MergedWork`).
 * - `hold`: whether new builds and fix rounds wait while the default branch is red (`hold`).
 * A task the map leaves out has no run, pull request or review; a read that fails must fail the
 * step, never leave a task out.
 */
export interface BoardFacts {
  stop: number | "unknown" | null;
  resume: number | null;
  closedOut: readonly string[];
  personMerge: PersonMerge | null;
  fixRequest: { comment: number; pr: number } | null;
  standingFixes: readonly number[];
  tasks: Readonly<Record<string, TaskFacts>>;
  /**
   * What the advance's one compare of the board's `base_sha` with the default branch head says
   * reached it since, minus the files of the board's own work (`MergedWork`).
   */
  merged: MergedWork;
  /**
   * Whether new builds and fix rounds wait, because the default branch's own checks are red: the
   * advance reads the filing object's red-main record (`mainHeld()` in `filing/main.ts`), and a
   * red read on a gate failure starts it too. While it holds, a lost run's trigger is still sent
   * again, running runs finish and their sandbox time still counts, and a writer's `/fix` that
   * `writerFix()` grants waits in the task's status for the release. The record is the factory's
   * own, so it holds whatever `agents.self_filing` says: only the sweep's green reads release it.
   */
  hold: boolean;
}

/**
 * The merged work since the board's base, as `mergedPaths()` in `advance.ts` reduces the advance's
 * compare (`build/base-diff.ts`): the paths that are not this board's own, and the pull request
 * whose merge woke the board.
 */
export interface MergedWork {
  /**
   * The changed paths, sorted and deduped, or null when the compare cannot tell which files
   * changed: a cut compare or file list, a 404 or a 422, or a status other than `ahead`. Empty
   * when nothing changed since the base, which marks nothing.
   */
  paths: string[] | null;
  /**
   * The pull request whose merge woke the board, from a `default-branch-merged` trigger, or null
   * on every other advance. A task newly marked on this advance names it; a mark that lasts keeps
   * the pull request it was made with.
   */
  pr: number | null;
}

/** Something a writer must see on the issue, posted as a short comment. */
export type Notice =
  | { kind: "person-builds"; tasks: string[] }
  | { kind: "drafted"; task: string }
  | { kind: "needs-person"; task: string; reason: string }
  | { kind: "failed"; task: string; reason: string }
  | { kind: "ready"; task: string; pr: number }
  /**
   * The waiting tasks this advance marked `stale`, and the merge that woke the board when one did:
   * one notice for them all, never one per task. `pr` is null when the compare cannot tell.
   */
  | { kind: "stale"; tasks: string[]; pr: number | null }
  /**
   * The tasks a writer's comment holds (`TaskStatus.held`): one notice for them all, posted while
   * a hold still holds (`openAsks()` in `asks.ts`), and it names what lifts it.
   */
  | { kind: "held"; tasks: string[] }
  | { kind: "stopped"; reason: StopReason }
  | { kind: "done" };

export type Action =
  /**
   * Start build attempt `attempt` of run revision `board`, from the default branch's head; a
   * repeat starts nothing new. `board` is the task's own run key when it has one
   * (`TaskStatus.run_key`), else the board revision.
   */
  | { kind: "build"; task: string; attempt: number; board: string }
  /**
   * Start fix round `round` (`fix_rounds + conflict_rounds`, so each round has its own) of run
   * revision `board` (the task's own key when it has one, else the board revision), on the task's
   * pull request, at `head`.
   * `comment` is the writer's `/fix` comment id (`cause: "writer"`, `TaskStatus.fix_comment`),
   * which the round reads again, a resent trigger included; absent on a review's or a conflict's
   * round, and on a writer's round dispatched before the status recorded it.
   */
  | {
      kind: "fix";
      task: string;
      attempt: number;
      round: number;
      cause: FixCause;
      comment?: number;
      pr: number;
      head: string;
      board: string;
    }
  /** Answer a writer's `/fix` on pull request `pr` that started nothing, in `reason`'s phrase. */
  | { kind: "fix-refused"; pr: number; reason: FixRefusal }
  | { kind: "notify"; notice: Notice }
  /** Remove `plan: stop`, once the stop it asked for is recorded. */
  | { kind: "remove-stop-label" };

export interface Schedule {
  status: BuildStatus;
  actions: Action[];
  /** Whether the issue should carry `plan: building`. */
  buildingLabel: boolean;
  /** Whether `status` differs from the status passed in, so it needs a new revision. */
  changed: boolean;
  /** The pull request that should close the issue, when the board has one left (`closingPull()`). */
  closing: ClosingPull | null;
}

const NO_FACTS: TaskFacts = { run: { kind: "none" }, pr: null, review: "none" };

/** Whether every task `task` depends on is merged. */
function unblocked(board: Board, status: BuildStatus, id: string): boolean {
  const task = board.tasks.find((t) => t.id === id)!;
  return task.depends_on.every((dep) => status.tasks.find((t) => t.id === dep)?.state === "merged");
}

/**
 * Whether `task`'s `status.json` entry carries a hold that still holds: a writer's comment holds it
 * (t07's advance records it in `TaskStatus.held`), and no lift (`/fix`, `/plan edit`, a re-plan, a
 * merge or the comment's deletion) has cleared it yet. It is not the red base's hold
 * (`BoardFacts.hold`), which holds every task of every board while the default branch is red.
 */
function isHeld(task: TaskStatus): boolean {
  return task.held !== undefined && task.held.outcome === null;
}

/**
 * Whether a writer's `/fix` comment `comment` answers `task`'s hold, so the hold lifts and the
 * round it asks for runs (#256 Part C item 4). The status comment links the comment that holds the
 * task, and GitHub numbers comments in the order they are written, so a `/fix` written after that
 * comment is the writer answering the hold it links. A request written before the hold, which
 * waited for a free slot (`TaskStatus.fix_request`), answers nothing, and is refused `held`.
 */
function answersHold(task: TaskStatus, comment: number): boolean {
  return isHeld(task) && comment > task.held!.comment;
}

/**
 * The tasks a hold binds on this advance: every task whose entry carries a hold that still holds,
 * and every task that depends on one, directly or not, so a hold on a task that already merged
 * holds the tasks built on it (q4's answer). `lifted` names the tasks whose hold a writer's `/fix`
 * answers on this advance (`answersHold()`): their hold lifts, and it no longer holds their
 * dependants either. Pure, so it is unit-tested.
 */
export function heldTaskIds(
  board: Board,
  status: BuildStatus,
  lifted: ReadonlySet<string> = new Set(),
): Set<string> {
  const held = new Set(
    status.tasks.filter((task) => isHeld(task) && !lifted.has(task.id)).map((task) => task.id),
  );
  for (let grew = held.size > 0; grew;) {
    grew = false;
    for (const task of board.tasks) {
      if (held.has(task.id) || !task.depends_on.some((dep) => held.has(dep))) continue;
      held.add(task.id);
      grew = true;
    }
  }
  return held;
}

/** The number of the task's current fix round: each round raises exactly one counter. */
function roundOf(task: TaskStatus): number {
  return task.fix_rounds + task.conflict_rounds;
}

/** The rounds of `cause` the task has given back: 0 when it gave none back, or an older status. */
function givenBack(task: TaskStatus, cause: FixCause | null): number {
  return cause === "conflict"
    ? (task.conflict_rounds_given_back ?? 0)
    : (task.fix_rounds_given_back ?? 0);
}

/**
 * What the rounds of `cause` have spent on the task, and their cap: the rounds dispatched minus
 * the ones given back, since a round given back is not spent (`TaskStatus`).
 */
function roundsOf(task: TaskStatus, cause: FixCause | null): { spent: number; cap: number } {
  return cause === "conflict"
    ? { spent: task.conflict_rounds - givenBack(task, cause), cap: MAX_CONFLICT_ROUNDS }
    : { spent: task.fix_rounds - givenBack(task, cause), cap: MAX_FIX_ROUNDS };
}

/**
 * The task with one round of `cause` given back: a round that failed because the default branch
 * was red is not the task's fault, so it spends none of its cap. The counters themselves only go
 * up, since a round number names a run (`buildRunId()`'s `-f${round}`).
 */
function giveBack(task: TaskStatus, cause: FixCause | null): void {
  if (cause === "conflict") task.conflict_rounds_given_back = givenBack(task, cause) + 1;
  else task.fix_rounds_given_back = givenBack(task, cause) + 1;
}

/**
 * Whether `base`, the base a failed run was based on, is red: the default branch's own checks
 * failed there, so the failure is not the task's. An unknown read (a rate-limited one included)
 * is not red: the scheduler goes on as it always did.
 */
function redBase(base: BaseFacts | undefined): boolean {
  return base?.state === "red";
}

/**
 * Whether a failed run based on a red base spends no retry: it does not, unless the base was red
 * but the default branch's head is green again and this task's one free retry for that head was
 * already granted. A red base whose head is not green (red, unknown, or not read) is still the
 * default branch's fault. The head a free retry is granted for is kept in the status
 * (`TaskStatus.free_retry`), so a task gets at most one for each head.
 */
function freeRetry(task: TaskStatus, base: BaseFacts | undefined): boolean {
  if (!redBase(base)) return false;
  const main = base!.main;
  if (main === null || main.state !== "green") return true;
  if (task.free_retry === main.head) return false;
  task.free_retry = main.head;
  return true;
}

function toPerson(task: TaskStatus, reason: string, notices: Notice[]): void {
  task.state = "needs-person";
  task.reason = reason;
  notices.push({ kind: "needs-person", task: task.id, reason });
}

/**
 * Applies what the pull request shows to a task that has one (`in-review` or `ready`). Returns
 * the fix the task wants, if any; the dispatch phase decides whether it starts now.
 */
function observePull(
  task: TaskStatus,
  pr: PullFacts | null,
  review: ReviewVerdict,
  notices: Notice[],
): "review" | "conflict" | null {
  if (!pr || pr.number !== task.pr) {
    toPerson(task, "its pull request is gone", notices);
    return null;
  }
  if (pr.state === "merged") {
    task.state = "merged";
    task.head = pr.head;
    return null;
  }
  if (pr.state === "closed") {
    toPerson(task, "its pull request was closed without merging", notices);
    return null;
  }
  if (pr.othersCommits) {
    toPerson(task, "someone else committed to its branch", notices);
    return null;
  }
  task.head = pr.head;
  const cause = pr.mergeable === false ? "conflict" : review === "blocking" ? "review" : null;
  if (cause) {
    const { spent, cap } = roundsOf(task, cause);
    if (spent >= cap) {
      toPerson(
        task,
        cause === "conflict"
          ? `its pull request conflicts, and its ${cap} conflict rounds are used`
          : `the review still blocks it after ${cap} fix rounds`,
        notices,
      );
      return null;
    }
    task.state = "in-review";
    return cause;
  }
  if (review === "approve") {
    if (task.state !== "ready") notices.push({ kind: "ready", task: task.id, pr: pr.number });
    task.state = "ready";
  } else {
    task.state = "in-review";
  }
  return null;
}

/**
 * What a writer's `/fix` (`BoardFacts.fixRequest`) does to the board: the task whose `status.json`
 * entry names that pull request starts a fix round of its own, with rounds left, when it is in
 * review, unless a review's or a conflict's round already wants it (that cause wins the shared
 * round), or when it needs a person and its pull request is still open with only the App's
 * commits (a round that failed, or a cause past its rounds, hands a task to a person). Anything
 * else starts nothing: `refuse` is the answer to post on the pull request, and `ignore` means none
 * (the round it asked for runs anyway, or the task is past fixing). A task a writer's comment holds
 * (`isHeld()`) refuses `held` unless the request answers the comment that holds it, and then the
 * hold lifts and the round runs.
 */
function writerFix(
  board: Board,
  s: BuildStatus,
  request: { comment: number; pr: number },
  wantsFix: ReadonlyMap<string, FixCause>,
  factsOf: (id: string) => TaskFacts,
): { kind: "grant"; id: string } | { kind: "refuse"; reason: FixRefusal } | { kind: "ignore" } {
  const task = s.tasks.find((t) => t.pr === request.pr);
  if (!task) return { kind: "refuse", reason: "no-task" };
  const { pr } = factsOf(task.id);
  // A status `parseStatus()` would refuse names a pull request for a task the factory never built.
  const built = board.tasks.find((t) => t.id === task.id)?.build;
  if (built === "draft") return { kind: "refuse", reason: "draft" };
  if (built === "person") return { kind: "refuse", reason: "person" };
  // A writer's comment holds the task: a request that does not answer it starts nothing, and the
  // one that does lifts the hold, so its round runs.
  if (isHeld(task) && !answersHold(task, request.comment)) {
    return { kind: "refuse", reason: "held" };
  }
  if (task.state === "fixing") return { kind: "refuse", reason: "running" };
  if (task.state === "needs-person") {
    // The rounds spent, minus the ones given back: a round given back is not spent.
    if (roundsOf(task, null).spent >= MAX_FIX_ROUNDS) return { kind: "refuse", reason: "cap" };
    // Its pull request, read live: still open, and holding only the App's commits, so the round
    // moves the branch over nothing of anyone else's (the round checks both again).
    if (!pr || pr.number !== task.pr || pr.state !== "open") {
      return { kind: "refuse", reason: "not-open" };
    }
    if (pr.othersCommits) return { kind: "refuse", reason: "others" };
    return { kind: "grant", id: task.id };
  }
  if (task.state !== "in-review" && task.state !== "ready") return { kind: "ignore" };
  if (roundsOf(task, null).spent >= MAX_FIX_ROUNDS) return { kind: "refuse", reason: "cap" };
  if (wantsFix.has(task.id)) return { kind: "ignore" };
  return { kind: "grant", id: task.id };
}

/**
 * What a writer's `/fix` that waited in task `task`'s status for a free slot does now: dropped and
 * answered when its pull request is no longer open (unanswered when it merged), holds someone
 * else's commit, or its head moved off the one the request was granted on, since the writer asked
 * about that head; otherwise
 * decided as a new request is (`writerFix()`), on the task it waited on.
 */
function waitingFix(
  board: Board,
  s: BuildStatus,
  task: TaskStatus,
  request: FixRequestStatus,
  wantsFix: ReadonlyMap<string, FixCause>,
  factsOf: (id: string) => TaskFacts,
): ReturnType<typeof writerFix> {
  const { pr } = factsOf(task.id);
  if (task.state === "merged" || (pr?.number === request.pr && pr.state === "merged")) {
    return { kind: "ignore" };
  }
  if (task.pr !== request.pr || !pr || pr.number !== request.pr || pr.state !== "open") {
    return { kind: "refuse", reason: "not-open" };
  }
  // Someone else's push moves the head too; say why a new comment would not help either.
  if (pr.othersCommits) return { kind: "refuse", reason: "others" };
  if (pr.head !== request.head) return { kind: "refuse", reason: "moved" };
  return writerFix(board, s, request, wantsFix, factsOf);
}

/** The board's last task, and its pull request: the one whose merge closes the issue. */
export interface ClosingPull {
  task: string;
  pr: number;
}

/**
 * The task whose pull request should close the issue, and that pull request: the board's only
 * task not `merged`, while it has one (`in-review`, `fixing` or `ready`). A board with two tasks
 * left, or whose last task has no pull request (a person's, or a draft's), has none: the advance
 * closes the issue itself once the board is done (`advance-close`).
 */
export function closingPull(status: BuildStatus): ClosingPull | null {
  const left = status.tasks.filter((task) => task.state !== "merged");
  const last = left.length === 1 ? left[0]! : null;
  if (!last || last.pr === null || !PR_STATES.includes(last.state)) return null;
  return { task: last.id, pr: last.pr };
}

/**
 * The reviews this advance read on the board's tasks, by task id (`measureBoard()`): the head each
 * one reviewed, and the findings it posted. A pull request that is not open, and a head no review
 * of it recorded (`pending`, which leaves `counts` out), are left out: nothing is counted yet.
 */
function reviewsOf(
  status: BuildStatus,
  factsOf: (id: string) => TaskFacts,
): Record<string, CountedReview> {
  const reviews: Record<string, CountedReview> = {};
  for (const task of status.tasks) {
    const { pr, review, counts } = factsOf(task.id);
    if (!pr || pr.state !== "open" || review === "pending" || counts === undefined) continue;
    reviews[task.id] = { head: pr.head, counts };
  }
  return reviews;
}

/**
 * The scheduler's next step for an approved board. `status` is the board's `status.json`, already
 * checked by `parseStatus()`, or `null` before the first advance, which starts from
 * `initialStatus()` and names the tasks a person builds.
 *
 * In order: a resume (`plan: approved` again, newer than `handled_resume`) lifts a stop, adds one
 * budget after a budget stop, gives each `failed` task one more attempt, and restarts a
 * `needs-person` task whose pull request is closed or gone; it is recorded, so it applies once. A
 * stop (`plan: stop`) starts nothing new; running attempts finish and open pull requests stay.
 * Of a stop and a resume read together, the later wins and consumes the other; a stop whose order
 * is unknown wins. Then each task's run and pull request are observed: a run that found the task's
 * change already on the default branch closes it as `merged` with no pull request, naming the
 * covering commits (`covered_by`), and a run whose already-done claim did not check out sends the
 * task to a person with `already_done_claim`, where one tick closes it out. A person's merged pull
 * request closes its task out (`facts.personMerge`), a task a writer closed out is merged if the
 * status passed in showed its box, the board is done when every task is merged, and stops when its
 * sandbox time reaches the budget.
 * A gate failure is judged by the base the run was based on (`TaskFacts.base`): a red base is
 * the default branch's fault, so the task spends no retry and the round spends no round, and the
 * task waits for the hold to release. On a red base whose head is green again, a task gets one
 * free retry for that head (`TaskStatus.free_retry`). A green or unknown base reads as it always
 * did: the retry is spent.
 * Only then, while the board builds, are fix rounds and builds started, in board order, up to
 * `MAX_RUNNING_TASKS` running; while `facts.hold` says the default branch is red, nothing new
 * starts: a lost run's trigger is still sent again, running runs finish, and a writer's granted
 * `/fix` waits in the task's status for the release; a hold a writer's comment puts on a task
 * (`TaskStatus.held`) holds it and every task that depends on it the same way, but it starts no
 * lost run again, and a `/fix` written after the comment that holds the task lifts the hold, so
 * its round runs; the red base's hold and a task's hold are checked beside each other, and neither
 * lifts the other;
 * a task starts once every task it depends on is merged. A writer's `/fix` (`facts.fixRequest`)
 * takes a round on the task whose status names its pull request; one that starts nothing is
 * answered on the pull request, or ignored when a round it asked for runs anyway. A granted one
 * that finds every slot taken waits in the task's status (`fix_request`), and each later advance
 * decides it again (`waitingFix()`) until a slot frees: it is dropped, and answered, when the pull
 * request is no longer open, its head moved, its rounds are used or the board stops, and dropped
 * unanswered when its comment no longer stands, a review's or a conflict's round takes the task,
 * or the task merged. A newer request on the same pull request replaces it. Finally each waiting
 * task whose area `merged` finds a changed path in is marked `stale`, one notice names the tasks
 * the advance marks, and a task that leaves `waiting` loses its mark. The schedule names the
 * board's last pull request (`closingPull()`), whose merge closes the issue.
 */
export function nextActions(
  board: Board,
  status: BuildStatus | null,
  facts: BoardFacts,
  boardSha: string,
): Schedule {
  const notices: Notice[] = [];
  const actions: Action[] = [];
  const s: BuildStatus = status
    ? structuredClone(status)
    : initialStatus(board, boardSha, BOARD_BUDGET_MS);
  if (!status) {
    const people = s.tasks.filter((t) => t.state === "person-builds").map((t) => t.id);
    if (people.length > 0) notices.push({ kind: "person-builds", tasks: people });
  }
  const factsOf = (id: string): TaskFacts => facts.tasks[id] ?? NO_FACTS;

  // The first advance records the approval as handled: it created the status and resumes nothing.
  const resume =
    status !== null &&
    facts.resume !== null &&
    facts.resume > (s.handled_resume ?? 0) &&
    s.state !== "done";
  if ((!status || resume) && facts.resume !== null) s.handled_resume = facts.resume;
  // A stop older than the newest approval was overridden by it, whether or not that approval
  // resumes anything now; a stop whose order is unknown wins.
  const stop =
    facts.stop !== null &&
    (facts.stop === "unknown" || facts.resume === null || facts.stop > facts.resume);
  if (resume && !stop) {
    if (s.state === "stopped") {
      if (s.stopped === "budget")
        s.budget_ms = Math.max(s.budget_ms, s.sandbox_ms) + BOARD_BUDGET_MS;
      s.state = "building";
      s.stopped = null;
    }
    for (const task of s.tasks) {
      const pr = factsOf(task.id).pr;
      const restart =
        task.state === "failed" ||
        (task.state === "needs-person" && (!pr || pr.number !== task.pr || pr.state === "closed"));
      if (restart) {
        Object.assign(task, {
          state: "waiting",
          failures: MAX_RETRIES,
          fix_rounds: 0,
          conflict_rounds: 0,
          fix_rounds_given_back: 0,
          conflict_rounds_given_back: 0,
        });
        Object.assign(task, { pr: null, head: null, reason: null });
        delete task.already_done_claim;
      }
    }
  }
  if (facts.stop !== null) {
    if (stop && s.state === "building") {
      s.state = "stopped";
      s.stopped = "person";
      notices.push({ kind: "stopped", reason: "person" });
    }
    actions.push({ kind: "remove-stop-label" });
  }

  const wantsFix = new Map<string, FixCause>();
  for (const task of s.tasks) {
    const { run, pr, review } = factsOf(task.id);
    if (task.state === "fixing" && pr && pr.number === task.pr && pr.state === "merged") {
      // Merged during its fix round (a review of an earlier round's head, or a person): the work
      // is in, whatever the round does. A round still running stays `fixing` until it ends, so
      // its sandbox time is counted: it cannot push meanwhile, since the builder refuses a pull
      // request that is no longer open, and it hands the board back when it ends.
      if (run.kind === "running") continue;
      if (run.kind === "succeeded" || run.kind === "failed") s.sandbox_ms += run.ms;
      Object.assign(task, { state: "merged", head: pr.head, fix_cause: null, reason: null });
      delete task.fix_comment;
      continue;
    }
    if (RUNNING_STATES.includes(task.state)) {
      if (run.kind === "none" || run.kind === "running") continue;
      s.sandbox_ms += run.ms;
      const fixing = task.state === "fixing";
      // A draft's build commits nothing, and a draft task never waits for a person
      // (`DRAFT_STATES` in `status.ts`).
      const draft = board.tasks.find((t) => t.id === task.id)?.build === "draft";
      const fixCause = task.fix_cause;
      task.fix_cause = null;
      delete task.fix_comment;
      if (run.kind === "failed") {
        if (run.uncheckedDone && !draft) {
          // The implementer said the task was already done, and the factory's check of that claim
          // failed: a person reads the claim and the paths it named, so no retry changes it. The
          // reason is the factory's own; a tick on the box the comment shows closes it out. A draft
          // task never waits for a person, so its claim fails the attempt below, as any failure a
          // retry cannot change does.
          toPerson(task, UNCHECKED_DONE_REASON, notices);
          task.already_done_claim = true;
          continue;
        }
        const base = factsOf(task.id).base;
        if (fixing) {
          // A round that failed because the default branch was red is not the task's fault: it
          // gets its round back and goes back to review, and the task is observed again, as after
          // a round a retry may change.
          if (redBase(base)) {
            giveBack(task, fixCause);
            task.state = "in-review";
            const cause = observePull(task, pr, review, notices);
            if (cause) wantsFix.set(task.id, cause);
            continue;
          }
          // A review's or a conflict's round that failed in a way a retry may change takes another
          // round while rounds are left, if its pull request still wants one: it is observed
          // again, like a task in review. Not when its branch moved off the head the round started
          // from (the round pushed, then failed): nothing requests a review of that head, so the
          // task would wait in review for good. A writer's round never retries: it did what a
          // writer asked once, and the writer asks again, with a new `/fix`, on the task a person has.
          const moved =
            pr !== null && pr.number === task.pr && pr.state === "open" && pr.head !== task.head;
          const { spent, cap } = roundsOf(task, fixCause);
          if (run.retry && fixCause !== "writer" && spent < cap && !moved) {
            task.state = "in-review";
            const cause = observePull(task, pr, review, notices);
            if (cause) wantsFix.set(task.id, cause);
          } else {
            toPerson(task, `fix round ${roundOf(task)} failed`, notices);
          }
        } else {
          // A build that failed because the default branch was red spends no retry either: it
          // goes back to `waiting`, and the hold keeps it there until main is green again.
          if (freeRetry(task, base)) {
            Object.assign(task, { state: "waiting", pr: null, head: null });
            continue;
          }
          task.failures += 1;
          if (run.retry && task.failures <= MAX_RETRIES) {
            Object.assign(task, { state: "waiting", pr: null, head: null });
          } else {
            const reason = run.retry
              ? `build attempt ${task.attempt} failed, with no retries left`
              : `build attempt ${task.attempt} failed in a way a retry cannot change`;
            task.state = "failed";
            task.reason = reason;
            notices.push({ kind: "failed", task: task.id, reason });
          }
        }
        continue;
      }
      if (run.alreadyOnMain) {
        // The run found the task's change already on the default branch: the task is done, with no
        // pull request to review, and no hand-off to a person for a missing one. `covered_by`
        // names the commits that cover it, and its dependents start as after any merge. It records
        // no pull request, so the closed pull request of a conflict round is not taken for its own.
        Object.assign(task, {
          state: "merged",
          pr: null,
          head: null,
          reason: null,
          covered_by: run.alreadyOnMain.commits,
        });
        continue;
      }
      if (draft) {
        // A draft's build commits nothing: it posts the diff, and a person applies it.
        if (run.drafted) {
          task.state = "drafted";
          notices.push({ kind: "drafted", task: task.id });
        } else {
          const reason = `build attempt ${task.attempt} posted no draft`;
          Object.assign(task, { state: "failed", reason });
          notices.push({ kind: "failed", task: task.id, reason });
        }
        continue;
      }
      if (!pr || pr.state !== "open" || (fixing && pr.number !== task.pr)) {
        toPerson(
          task,
          fixing
            ? "its fix round ended without its pull request open"
            : "its build opened no pull request",
          notices,
        );
        continue;
      }
      task.state = "in-review";
      task.pr = pr.number;
      task.head = pr.head;
    }
    if (task.state === "in-review" || task.state === "ready") {
      const cause = observePull(task, pr, review, notices);
      if (cause) wantsFix.set(task.id, cause);
    } else if (
      task.state === "needs-person" &&
      pr &&
      pr.number === task.pr &&
      pr.state === "merged"
    ) {
      task.state = "merged";
      task.head = pr.head;
      task.reason = null;
      // Whatever a person was asked to check no longer waits for them.
      delete task.already_done_claim;
    }
  }

  // A person's merged pull request closes their task out with no tick: the advance read it live,
  // and the task records it as its pull request and head. Only a task still waiting for a person
  // counts, with every dependency merged; a tick still closes a task out on its own, below.
  const person = facts.personMerge;
  if (person && person.merged && person.intoDefault && person.writer && person.task !== null) {
    const task = s.tasks.find((t) => t.id === person.task);
    if (
      task !== undefined &&
      (task.state === "person-builds" || task.state === "drafted") &&
      unblocked(board, s, task.id)
    ) {
      Object.assign(task, { state: "merged", pr: person.pr, head: person.head });
    }
  }
  // Only a box the comment showed counts: a person's task whose dependencies were merged in the
  // status passed in, or a task drafted in it. A chain of person tasks closes out one layer per
  // advance, as each box appears.
  if (status) {
    for (const [index, task] of s.tasks.entries()) {
      if (!facts.closedOut.includes(task.id)) continue;
      const shown =
        (task.state === "person-builds" && unblocked(board, status, task.id)) ||
        (task.state === "drafted" && status.tasks[index]?.state === "drafted") ||
        // A task whose already-done claim failed shows a box once the status passed in names it, as
        // a drafted task does: the claim is the factory's, and a person ticked it.
        (task.state === "needs-person" &&
          task.already_done_claim === true &&
          status.tasks[index]?.state === "needs-person" &&
          status.tasks[index]?.already_done_claim === true);
      if (shown) {
        Object.assign(task, { state: "merged", reason: null });
        delete task.already_done_claim;
      }
    }
  }
  if (s.state !== "done" && s.tasks.every((t) => t.state === "merged")) {
    s.state = "done";
    s.stopped = null;
    notices.push({ kind: "done" });
  }
  if (s.state === "building" && s.sandbox_ms >= s.budget_ms) {
    s.state = "stopped";
    s.stopped = "budget";
    notices.push({ kind: "stopped", reason: "budget" });
  }

  const requested = facts.fixRequest;
  // The writers' requests that waited for a slot: each is decided again below, and stays on its
  // task only when it still waits (`stillWaiting`). A newer request on the same pull request
  // replaces it, unanswered.
  const waiting: { task: TaskStatus; request: FixRequestStatus }[] = [];
  const stillWaiting = new Map<string, FixRequestStatus>();
  for (const task of s.tasks) {
    const request = task.fix_request;
    if (request === undefined) continue;
    if (requested?.pr === request.pr) continue;
    if (!facts.standingFixes.includes(request.comment)) continue;
    waiting.push({ task, request });
  }
  if (s.state !== "building") {
    if (requested) actions.push({ kind: "fix-refused", pr: requested.pr, reason: "stopped" });
    if (s.state === "stopped") {
      for (const { task, request } of waiting) {
        // One that would not wait anyway gets its own answer, or none once its task merged.
        const answer = waitingFix(board, s, task, request, wantsFix, factsOf);
        if (answer.kind === "ignore") continue;
        const reason = answer.kind === "refuse" ? answer.reason : "stopped";
        actions.push({ kind: "fix-refused", pr: request.pr, reason });
      }
    }
  } else {
    let running = s.tasks.filter((t) => RUNNING_STATES.includes(t.state)).length;
    // A writer's `/fix` asks for a round on the task whose status names its pull request. The
    // loop below starts it in board order, like any other round, with the comment it must read
    // again; with every slot taken it waits in the task's status for a later advance.
    const granted = new Map<string, FixRequestStatus>();
    // The tasks whose hold a writer's `/fix` answers on this advance (`answersHold()`): the hold
    // lifts, so the round the request asks for starts.
    const lifted = new Set<string>();
    for (const { task, request } of waiting) {
      const answer = waitingFix(board, s, task, request, wantsFix, factsOf);
      if (answer.kind === "refuse") {
        actions.push({ kind: "fix-refused", pr: request.pr, reason: answer.reason });
      } else if (answer.kind === "grant") {
        wantsFix.set(task.id, "writer");
        granted.set(task.id, request);
        if (answersHold(task, request.comment)) lifted.add(task.id);
      }
    }
    if (requested) {
      const answer = writerFix(board, s, requested, wantsFix, factsOf);
      if (answer.kind === "refuse") {
        actions.push({ kind: "fix-refused", pr: requested.pr, reason: answer.reason });
      } else if (answer.kind === "grant") {
        wantsFix.set(answer.id, "writer");
        // `writerFix()` granted it on an open pull request, read live.
        const head = factsOf(answer.id).pr!.head;
        granted.set(answer.id, { ...requested, head });
        const task = s.tasks.find((candidate) => candidate.id === answer.id);
        if (task && answersHold(task, requested.comment)) lifted.add(task.id);
      }
    }
    // The tasks a hold binds now: a writer's `/fix` that answers a hold lifts it here.
    const held = heldTaskIds(board, s, lifted);
    for (const task of s.tasks) {
      const run = factsOf(task.id).run;
      if (RUNNING_STATES.includes(task.state) && run.kind === "none") {
        if (held.has(task.id)) {
          // A held task starts nothing, so a run the scheduler cannot find is not sent again: a
          // build waits again, and a fix round gives its round back, as one on a red base does.
          if (task.state === "fixing") {
            giveBack(task, task.fix_cause);
            Object.assign(task, { state: "in-review", fix_cause: null });
            delete task.fix_comment;
          } else {
            task.state = "waiting";
          }
          continue;
        }
        // A run the scheduler started but cannot find: send its trigger again. The trigger is named
        // by its board revision, attempt and round, so a repeat of one that did arrive starts
        // nothing new.
        actions.push(dispatch(task, boardSha));
        continue;
      }
      const cause = wantsFix.get(task.id);
      if (facts.hold || held.has(task.id)) {
        // The default branch is red (`facts.hold`), or a writer's comment holds the task or one it
        // depends on (`held`): nothing new starts. A writer's granted `/fix` waits for the release
        // in the task's status, as one with no free slot does, and every other round is decided
        // again on a later advance. The two holds are checked beside each other: neither lifts the
        // other, and a red base holds a held task's dependants too.
        const request = granted.get(task.id);
        if (cause === "writer" && request) stillWaiting.set(task.id, request);
        continue;
      }
      if (running >= MAX_RUNNING_TASKS) {
        // No slot: a writer's granted request waits for one in the task's status.
        const request = granted.get(task.id);
        if (cause === "writer" && request) stillWaiting.set(task.id, request);
        continue;
      }
      if (cause) {
        if (task.state === "needs-person") {
          // A writer's round on a task a person had: on the head read live, as for a task in
          // review, whose `othersCommits` vouched for it. The round answers the claim, so the
          // task no longer carries it.
          task.head = factsOf(task.id).pr!.head;
          task.reason = null;
          delete task.already_done_claim;
        }
        task.state = "fixing";
        // A conflict spends its own rounds; a review's or a writer's spend `fix_rounds`.
        if (cause === "conflict") task.conflict_rounds += 1;
        else task.fix_rounds += 1;
        task.fix_cause = cause;
        // A writer's round names the comment it must read again, a resent trigger too; a review's
        // or conflict's none.
        const comment = cause === "writer" ? granted.get(task.id)?.comment : undefined;
        if (comment !== undefined) task.fix_comment = comment;
        actions.push(dispatch(task, boardSha));
        running += 1;
      } else if (task.state === "waiting" && unblocked(board, s, task.id)) {
        task.state = "building";
        task.attempt += 1;
        actions.push(dispatch(task, boardSha));
        running += 1;
      }
    }
  }

  // Set in place, so a request that still waits keeps its key's place and changes nothing.
  for (const task of s.tasks) {
    const request = stillWaiting.get(task.id);
    if (request) task.fix_request = request;
    else delete task.fix_request;
  }

  // The mark on a waiting task whose area the default branch changed since the board was planned
  // (`build/base-diff.ts`): the build reads what changed before it builds, and reports the task
  // `already_done` when the change already covers it. One compare serves every task, so a mark
  // whose changed paths are gone is cleared here, an existing mark keeps its pull request and only
  // its paths are recomputed, and a task that left `waiting` loses its mark. A shortcut's board
  // (`source`) is never marked: its one task's area is every path, and no planner read what it
  // changes. The approved board itself is never touched: the mark lives in `status.json` only.
  const merged = facts.merged;
  const newlyMarked: string[] = [];
  let staleChanged = false;
  for (const task of s.tasks) {
    const area = board.tasks.find((other) => other.id === task.id)?.files ?? [];
    const paths =
      merged.paths === null
        ? null
        : [...new Set(merged.paths.filter((path) => countAreaFiles([path], area) > 0))]
            .sort()
            .slice(0, MAX_STALE_PATHS);
    if (task.state !== "waiting" || board.source !== undefined || paths?.length === 0) {
      if (task.stale !== undefined) {
        delete task.stale;
        staleChanged = true;
      }
      continue;
    }
    const was = task.stale;
    const pr = was === undefined ? merged.pr : was.pr;
    if (was === undefined) {
      task.stale = { pr, paths };
      newlyMarked.push(task.id);
      staleChanged = true;
    } else if (!samePaths(was.paths, paths)) {
      task.stale = { pr, paths };
      staleChanged = true;
    }
  }
  // One notice for the whole advance, never one per task: the tasks it marks now or, when the
  // compare cannot tell, every waiting task, since the advance marks them all. A repeat that
  // changes no mark says nothing.
  const staleTasks =
    merged.paths === null
      ? s.tasks.filter((task) => task.state === "waiting").map((task) => task.id)
      : newlyMarked;
  if (
    staleTasks.length > 0 &&
    (newlyMarked.length > 0 || (merged.paths === null && staleChanged))
  ) {
    notices.push({ kind: "stale", tasks: staleTasks, pr: merged.pr });
  }

  // The board's measures, with each review this advance read counted once, by its head.
  s.measures = measureBoard(s, reviewsOf(s, factsOf));

  actions.push(...notices.map((notice): Action => ({ kind: "notify", notice })));
  return {
    status: s,
    actions,
    buildingLabel: s.state === "building",
    changed: JSON.stringify(s) !== JSON.stringify(status),
    closing: closingPull(s),
  };
}

/** Whether two stale marks list the same paths, null ("changed too much to tell") included. */
function samePaths(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((path, index) => path === b[index]);
}

/**
 * The trigger that starts (or restarts) the task's current run: the run is named by the task's own
 * revision (`TaskStatus.run_key`, the tip an amend wrote on top of) when it has one, else by the
 * board revision `board` (`buildRunId()`). So a re-plan never reuses the replaced board's runs,
 * an amended task's restart never reuses the runs its old entry had, and an untouched task's runs
 * keep their ids. A writer's round names its `/fix` comment (`TaskStatus.fix_comment`).
 */
function dispatch(task: TaskStatus, board: string): Action {
  const revision = task.run_key ?? board;
  if (task.state === "fixing") {
    const fix = {
      kind: "fix" as const,
      task: task.id,
      attempt: task.attempt,
      round: roundOf(task),
      cause: task.fix_cause!,
      pr: task.pr!,
      head: task.head!,
      board: revision,
    };
    const comment = task.fix_comment;
    return comment === undefined ? fix : { ...fix, comment };
  }
  return { kind: "build", task: task.id, attempt: task.attempt, board: revision };
}
