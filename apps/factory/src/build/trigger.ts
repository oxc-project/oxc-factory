/**
 * What starts a build agent's run, and its name. Pure, so it is unit-tested. Only the scheduler
 * (`PlanWorkflow`'s advance, through `Builder.dispatch()`) sends these, after it recorded the
 * attempt or fix round in `status.json`; the run checks that record again (`load-task`).
 */
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import type { BuildAction } from "../plan/advance.ts";
import type { FixCause } from "../plan/schedule.ts";
import type { TaskStatus } from "../plan/status.ts";
import { LIST_FILES_LIMIT } from "../review/report.ts";

/**
 * A request to the task's build agent; also the BuildWorkflow's params.
 * - `build`: build attempt `attempt` from the default branch's head;
 * - `fix`: fix round `round` of attempt `attempt` on the task's pull request `pr` at `head`, of
 *   `cause` (a review's findings, a conflict, or a writer's `/fix`), with the writer's `comment`
 *   when the scheduler's advance had the request that named it. A round is named by
 *   `fix_rounds + conflict_rounds`, since each round raises exactly one of the two counters;
 * - `board`: the revision the run is named by: the task's own run key when an amend restarted
 *   it (`TaskStatus.run_key`), else the approved board revision `status.json` names
 *   (`board_sha`). A re-plan reuses task ids and restarts their attempts, and an amend restarts
 *   the tasks it changed, so the revision is what tells one run, and its recorded result, from
 *   another's.
 *
 * A trigger stored before runs were named by revision (the queue's pending slot) has no `board`:
 * see `LegacyBuildTrigger`.
 */
export type BuildTrigger =
  | { issue: number; task: string; kind: "build"; attempt: number; board: string }
  | {
      issue: number;
      task: string;
      kind: "fix";
      attempt: number;
      round: number;
      cause: FixCause;
      /**
       * A writer's round (`cause: "writer"`): the `/fix` comment's id, which load-task reads live
       * again. Absent on a review's or a conflict's round, and on a writer's round the scheduler
       * resent without the request's advance: that round refuses, since it has no request to read.
       */
      comment?: number;
      pr: number;
      head: string;
      board: string;
    };

/**
 * A `BuildTrigger` as the build agent may read it back: one stored, or started, before runs were
 * named by board revision has no `board`. It keeps its old run id (`buildRunId()`), so the queue
 * neither throws on it nor takes it for a new run, and it names no run (`namesRun()`), so it is
 * superseded at load-task and the scheduler dispatches the attempt again under its new id. A run
 * that passed load-task before the change was deployed goes on under its old id; the build agent's
 * `outcome()` reads it there (`legacyOutcome()`).
 */
export type LegacyBuildTrigger = BuildTrigger | DistributiveOmit<BuildTrigger, "board">;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The trigger that starts `action` on `issue`'s board. */
export function buildTrigger(issue: number, action: BuildAction): BuildTrigger {
  if (action.kind === "build") {
    return {
      issue,
      task: action.task,
      kind: "build",
      attempt: action.attempt,
      board: action.board,
    };
  }
  const { task, attempt, round, cause, comment, pr, head, board } = action;
  return {
    issue,
    task,
    kind: "fix",
    attempt,
    round,
    cause,
    pr,
    head,
    board,
    ...(comment === undefined ? {} : { comment }),
  };
}

/** How many of the revision's sha characters a run id keeps (`boardTag()`). */
export const BOARD_TAG_CHARS = 12;

/**
 * The run id's piece for the approved board revision `boardSha`: the first 12 characters of its
 * sha. Every approved revision is its own commit, so a re-plan's differs from the board it
 * replaced, and, with 48 bits over at most `MAX_REVISIONS` revisions, their runs never share an
 * id. The website shortens it the same way (`taskRuns()` in `apps/website/src/plan-board.ts`).
 */
export function boardTag(boardSha: string): string {
  return boardSha.slice(0, BOARD_TAG_CHARS);
}

/**
 * The Workflow instance id of a trigger: `[A-Za-z0-9_-]`, at most 100 characters. Named by
 * issue, task, board revision, attempt and fix round, so the same attempt or round of the same
 * revision always gets the same id and a repeated dispatch starts nothing new, while a re-plan,
 * which restarts a reused task id's attempts, gets ids of its own.
 */
export function buildRunId(
  trigger: Pick<BuildTrigger, "issue" | "task" | "attempt"> & {
    kind: string;
    round?: number;
    /** Absent on a `LegacyBuildTrigger`, which keeps the id it had: no board piece. */
    board?: string;
  },
): string {
  const board =
    "board" in trigger && trigger.board !== undefined ? `-${boardTag(trigger.board)}` : "";
  const base = `build-${trigger.issue}-${trigger.task}${board}-a${trigger.attempt}`;
  return trigger.kind === "fix" ? `${base}-f${trigger.round}` : base;
}

/**
 * The run id of the task's current run, as `status.json` names it: fix round
 * `fix_rounds + conflict_rounds` while the task is `fixing`, else build attempt `attempt`. The
 * task's own run key (`TaskStatus.run_key`) names it when it has one, else the board revision
 * `board`. Without either, the id the run had before runs were named by revision
 * (`LegacyBuildTrigger`).
 */
export function currentRunId(issue: number, board: string | undefined, task: TaskStatus): string {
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

/**
 * Whether the task's `status.json` entry, on the run revision the task names (`run_key`) or the
 * board revision `board` that the status tracks, names `trigger` as its current run: `building`
 * at this attempt, or `fixing` at this attempt and round, for the same cause, pull request and
 * head. A `LegacyBuildTrigger` names none. Pure, so it is unit-tested.
 */
export function namesRun(
  current: Pick<
    TaskStatus,
    "state" | "attempt" | "fix_rounds" | "conflict_rounds" | "fix_cause" | "pr" | "head" | "run_key"
  >,
  board: string,
  trigger: LegacyBuildTrigger,
): boolean {
  const revision = current.run_key ?? board;
  if (!("board" in trigger) || revision !== trigger.board) return false;
  if (current.attempt !== trigger.attempt) return false;
  if (trigger.kind === "build") return current.state === "building";
  return (
    current.state === "fixing" &&
    current.fix_rounds + current.conflict_rounds === trigger.round &&
    current.fix_cause === trigger.cause &&
    current.pr === trigger.pr &&
    current.head === trigger.head
  );
}

/**
 * Why the status does not name `trigger` (`namesRun()` false), for the superseded run's record:
 * the run revision (the task's `run_key`, else the board revision) when that is what differs,
 * else the task's state, attempt and fix round.
 */
export function supersededReason(
  current: Pick<
    TaskStatus,
    "id" | "state" | "attempt" | "fix_rounds" | "conflict_rounds" | "run_key"
  >,
  board: string,
  trigger: LegacyBuildTrigger,
): string {
  if (!("board" in trigger)) {
    return "the trigger was sent before build runs were named by board revision";
  }
  const revision = current.run_key ?? board;
  if (trigger.board !== revision) {
    return `the status tracks board revision ${boardTag(revision)}, not ${boardTag(trigger.board)}`;
  }
  const round = current.fix_rounds + current.conflict_rounds;
  return `the status shows ${current.id} ${current.state}, attempt ${current.attempt}, fix round ${round}`;
}

/** What `fixPullProblem()` reads of the round's pull request (`pulls.get`). */
export interface FixPull {
  state: string;
  merged_at: string | null;
  user: { login: string } | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

/**
 * Why fix round `trigger` cannot run on its pull request `pull`, read live: refused unless the
 * App (any of `ownLogins`, the current App or a former one) opened it from the task's build branch `branch` in `repo`, so someone else's
 * pull request is never checked out and installed in the build sandbox; superseded once it
 * closed or moved off the head the scheduler read. Null when the round may run. Pure, so it is
 * unit-tested.
 */
export function fixPullProblem(
  pull: FixPull,
  trigger: Extract<LegacyBuildTrigger, { kind: "fix" }>,
  expected: { branch: string; repo: string; ownLogins: OwnLogins },
): { kind: "refused" | "superseded"; reason: string } | null {
  const { pr, head } = trigger;
  const sameRepo = pull.head.repo?.full_name.toLowerCase() === expected.repo.toLowerCase();
  if (pull.head.ref !== expected.branch || !sameRepo) {
    return { kind: "refused", reason: `pull request #${pr} is not from ${expected.branch}` };
  }
  if (!isOwnLogin(expected.ownLogins, pull.user?.login)) {
    return { kind: "refused", reason: `pull request #${pr} is not the factory's own` };
  }
  if (pull.state !== "open" || pull.merged_at !== null) {
    return { kind: "superseded", reason: `pull request #${pr} is no longer open` };
  }
  if (pull.head.sha !== head) {
    return { kind: "superseded", reason: `pull request #${pr} moved since the scheduler read it` };
  }
  return null;
}

/** The branch tip's commit, as `repos.getCommit` reads it, when the tip is not the round's head. */
export interface TipCommit {
  sha: string;
  /** Whether the App made it (`isAppCommit`). */
  app: boolean;
  parents: readonly string[];
  message: string;
  tree: string;
}

/**
 * Why a fix round must not move its build branch from `tip`, the branch's tip read at the push,
 * or null. The round's change is made on (a review's) or replaces (a conflict's) `fix.head`, so
 * any other tip, such as an "Update branch" merge pushed during the round, would be dropped.
 * The one exception is the round's own earlier push, which a retried pull-request step finds:
 * `own.commit` is then the App's, with `own.base` (the commit the round builds on) as its only
 * parent, a message that names `own.runId`, and, once the retry has made its commit, the same
 * tree (`own.tree`). Anything else, or a tip commit that could not be read, fails closed.
 * Pure, so it is unit-tested.
 */
export function fixTipProblem(
  fix: { pr: number; head: string },
  tip: string | null,
  own?: { commit: TipCommit | null; base: string; runId: string; tree?: string },
): string | null {
  if (tip === fix.head) return null;
  const commit = own?.commit;
  if (
    tip !== null &&
    commit?.sha === tip &&
    commit.app &&
    commit.parents.length === 1 &&
    commit.parents[0] === own!.base &&
    commit.message.includes(`(${own!.runId})`) &&
    (own!.tree === undefined || commit.tree === own!.tree)
  ) {
    return null;
  }
  return `the branch of pull request #${fix.pr} moved to ${tip ?? "nothing"} since load-task`;
}

/**
 * Why the pull request's file list cannot be trusted as complete, or null: `pulls.listFiles`
 * stops at `LIST_FILES_LIMIT` files, so a list at that cap, or one whose length differs from the
 * pull request's `changed_files`, may miss paths the policy refuses. Pure, so it is unit-tested.
 */
export function incompleteFileList(listed: number, changed: number): string | null {
  return listed >= LIST_FILES_LIMIT || listed !== changed
    ? `GitHub listed ${listed} of the ${changed} files the pull request changes, so the factory cannot check them all`
    : null;
}
