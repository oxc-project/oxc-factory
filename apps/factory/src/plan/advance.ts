/**
 * What the scheduler's advance reads from GitHub, reduced to `BoardFacts` for `nextActions()`
 * (`docs/design/self-development-m2.md` §3, §5), and the builder it hands work to. Pure, so it
 * is unit-tested; the plan workflow reads GitHub and checks every person live.
 */
import { z } from "zod";
import { type BaseCompare, type SiblingPull } from "../build/base-diff.ts";
import { currentRunId } from "../build/trigger.ts";
import type { BoardRecord } from "../filing/agent.ts";
import type { MainRead } from "../filing/main.ts";
import {
  buildFailureReport,
  type BuildReport,
  type CheckState,
  type FileableBuildWhy,
} from "../filing/report.ts";
import type { Board } from "./board.ts";
import type { ListedEvent } from "./direction.ts";
import {
  BOARD_BUDGET_MS,
  type Action,
  type BaseFacts,
  type PersonMerge,
  type PullFacts,
  type ReviewedPull,
  type RunOutcome,
  type TaskFacts,
} from "./schedule.ts";
import {
  RUNNING_STATES,
  TASK_STATES,
  carryStatus,
  replanRefusal,
  type BuildStatus,
  type TaskStatus,
} from "./status.ts";
import { heldBy, isCommandComment, type HoldComment } from "./hold.ts";
import { PLAN_LABELS, personBuildLine, type PlanTrigger } from "./webhook.ts";
import type { FixRefusal } from "../fix-command.ts";
import { isBot } from "../webhook.ts";

/**
 * Most distinct people whose write access one fact checks, newest first. A `plan: stop` whose
 * newest writer is further back reads as `"unknown"`, which stops the board (fail closed); a
 * `plan: approved` that far back resumes nothing (fail safe).
 */
export const MAX_LABELER_CHECKS = 20;

/** A build or fix round the scheduler starts (`nextActions()`). */
export type BuildAction = Extract<Action, { kind: "build" | "fix" }>;

/**
 * The builder an advance hands work to, and asks about its runs: one build agent per task, whose
 * runs are named by board revision, task, attempt and fix round, so a repeated dispatch starts
 * nothing new and a re-plan's runs never reuse the replaced board's
 * (`docs/design/self-development-m2.md` §1). Row 4 of the spec's §8 adds it; until it is wired,
 * the scheduler has none and starts nothing (`PlanWorkflow`).
 */
export interface Builder {
  /**
   * The outcome of the task's current run on board revision `board`: build attempt `attempt`,
   * or fix round `fix_rounds + conflict_rounds` (a round raises exactly one of the two counters).
   * `approvedAt` is when that revision was approved (`approval.json`'s `at`), by which a run from
   * before runs were named by revision is told apart from a replaced board's
   * (`legacyOutcome()`). A failure carries the typed reason the run recorded (`why`, from the
   * task's progress record), which the advance files from (`failureReports()`), and the commit
   * the run was based on (`base`), once a run records it; either is absent when the run recorded
   * none.
   */
  outcome(issue: number, board: string, task: TaskStatus, approvedAt: string): Promise<RunOutcome>;
  /**
   * The review agent's recorded verdict on the task's pull request at `head`, with the findings
   * that review posted (`ReviewedPull`): the scheduler decides with the verdict and counts the
   * findings in the board's measures.
   */
  review(issue: number, task: string, pr: number, head: string): Promise<ReviewedPull>;
  /** Starts the run of `action`; a repeat of one that arrived starts nothing new. */
  dispatch(issue: number, action: BuildAction): Promise<void>;
}

/** `label`'s `labeled` events by people who are not bots, newest first. */
function added(events: readonly ListedEvent[], label: string): ListedEvent[] {
  const name = label.toLowerCase();
  return events
    .filter(
      (event) =>
        event.event === "labeled" &&
        event.label?.name?.toLowerCase() === name &&
        !isBot(event.actor ?? undefined),
    )
    .reverse();
}

/**
 * The newest of `candidates` (newest first) whose actor `canPush`, checking each person once and
 * at most `MAX_LABELER_CHECKS` people: the event, `"none"` when none of them can push, or
 * `"unchecked"` when the cap left some unchecked.
 */
async function newestByWriter(
  candidates: readonly ListedEvent[],
  canPush: (login: string) => Promise<boolean>,
): Promise<ListedEvent | "none" | "unchecked"> {
  const checked = new Map<string, boolean>();
  for (const event of candidates) {
    const login = event.actor?.login;
    if (!login) continue;
    let writer = checked.get(login.toLowerCase());
    if (writer === undefined) {
      if (checked.size >= MAX_LABELER_CHECKS) return "unchecked";
      writer = await canPush(login);
      checked.set(login.toLowerCase(), writer);
    }
    if (writer) return event;
  }
  return "none";
}

/**
 * `BoardFacts.stop`: null when the issue does not carry `plan: stop`, or only people who cannot
 * push added it (the label is then left alone, and stops nothing); the event id of the newest
 * `plan: stop` a writer added; or `"unknown"` when the label is there but the events show no one
 * adding it (GitHub's events can lag the label), or more people than `MAX_LABELER_CHECKS` added it
 * since the newest writer did. `"unknown"` stops the board.
 */
export async function stopFact(
  events: readonly ListedEvent[],
  labels: readonly string[],
  canPush: (login: string) => Promise<boolean>,
): Promise<number | "unknown" | null> {
  const name = PLAN_LABELS.stop.name;
  if (!labels.some((label) => label.toLowerCase() === name)) return null;
  const candidates = added(events, name);
  if (candidates.length === 0) return "unknown";
  const found = await newestByWriter(candidates, canPush);
  if (found === "none") return null;
  if (found === "unchecked") return "unknown";
  return found.id;
}

/**
 * `BoardFacts.resume`: the event id of the newest `plan: approved` a writer added after `floor`
 * (the status's `handled_resume`, or on the first advance the approval's own event), or `floor`
 * when there is none, which resumes nothing. Only events newer than `floor` are checked.
 */
export async function resumeFact(
  events: readonly ListedEvent[],
  floor: number,
  canPush: (login: string) => Promise<boolean>,
): Promise<number> {
  const candidates = added(events, PLAN_LABELS.approved.name).filter((event) => event.id > floor);
  const found = await newestByWriter(candidates, canPush);
  return typeof found === "string" ? floor : Math.max(found.id, floor);
}

/**
 * `BoardFacts.closedOut`: the tasks a `close-out` advance's edit ticked done, when its sender can
 * push (`writer`) and the comment showed the status at `tip`, the status this advance passes to
 * `nextActions()`. A tick on an older render counts for nothing; the render this advance posts
 * undoes it.
 */
export function closedOutFact(
  closeOut: { status: string | null; tasks: readonly string[] } | undefined,
  writer: boolean,
  tip: string,
): string[] {
  if (!closeOut || !writer || closeOut.status !== tip) return [];
  return [...closeOut.tasks];
}

/**
 * A comment of the issue's, as `issues.listComments` returns it, reduced to what a hold reads.
 * The advance reads the comments live, never from the trigger.
 */
export interface ListedComment {
  id: number;
  body?: string | null;
  user?: { login: string; type?: string } | null;
  /** When GitHub says it was written, ISO 8601: one written before the approval holds nothing. */
  created_at?: string;
}

/**
 * The comments that hold tasks on the issue's approved board (`plan/hold.ts`, #256 Part C): of
 * `comments`, as the advance read them live, each person's comment created after the approval
 * (`approvedAt`, `approval.json`'s `at`) that names a task by a `Task tNN:` quote-reply or an
 * exact `Hold:` line, and whose author `canPush` says can push now. A bot's comment, a command,
 * and a comment written before the approval hold nothing, so the comments written before this
 * shipped hold nothing. Never the trigger: a comment can be edited or deleted after the delivery.
 */
export async function commentHolds(
  comments: readonly ListedComment[],
  approvedAt: string,
  canPush: (login: string) => Promise<boolean>,
): Promise<HoldComment[]> {
  const at = Date.parse(approvedAt);
  const holds: HoldComment[] = [];
  for (const comment of comments) {
    if (isBot(comment.user ?? undefined)) continue;
    const body = comment.body ?? "";
    if (isCommandComment(body)) continue;
    const tasks = heldBy(body);
    if (tasks.length === 0) continue;
    // Only a comment written after the approval holds: an older one was read as feedback.
    const created = comment.created_at === undefined ? Number.NaN : Date.parse(comment.created_at);
    if (!(created > at)) continue;
    const author = comment.user?.login;
    if (author === undefined || !(await canPush(author))) continue;
    holds.push({ id: comment.id, author, tasks });
  }
  return holds;
}

/**
 * `BoardFacts.personMerge` of a `person-pr` advance's pull request, read live (`pulls.get`): null
 * for every other advance, and for one with no pull request to read. Every field is a fact about
 * that pull request, and `nextActions()` closes the task out only when all of them hold. The task's
 * own state and its dependencies are not here: `nextActions()` alone knows the status
 * (`unblocked()`), and it decides.
 */
export function personMergeFact(
  trigger: Pick<PlanTrigger, "reason">,
  pull: ListedPull | null,
  board: Board,
  issue: number,
  defaultBranch: string,
  writer: boolean,
): PersonMerge | null {
  if (trigger.reason !== "person-pr" || pull === null) return null;
  // A body is untrusted text: it only says which task the pull request is about, and only a task
  // of this board counts.
  const named = personBuildLine(pull.body ?? "");
  const task =
    named !== null && named.issue === issue && board.tasks.some((t) => t.id === named.task)
      ? named.task
      : null;
  return {
    pr: pull.number,
    head: pull.head.sha,
    merged: pull.merged_at !== null,
    intoDefault: pull.base?.ref === defaultBranch,
    task,
    writer,
  };
}

/**
 * `BoardFacts.fixRequest`: a `fix-request` advance's `/fix` comment and the pull request it is on,
 * when its `sender` can push and the live re-read of the comment (`fixCommandProblem()`) found no
 * `problem`. Null for every other advance, and for a request that no longer stands, which starts
 * nothing: the writer can comment again.
 */
export function fixRequestFact(
  trigger: Pick<PlanTrigger, "reason" | "pr" | "comment">,
  sender: boolean,
  problem: FixRefusal | null,
): { comment: number; pr: number } | null {
  if (trigger.reason !== "fix-request") return null;
  if (trigger.pr === undefined || trigger.comment === undefined) return null;
  if (!sender || problem !== null) return null;
  return { comment: trigger.comment, pr: trigger.pr };
}

/**
 * A pull request as `pulls.get` or `pulls.list` returns it, reduced to what `pullFacts()` and
 * `personMergeFact()` read. A read that does not carry a field closes nothing out on it.
 */
export interface ListedPull {
  number: number;
  state: string;
  merged_at: string | null;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  /** Its base, of which only `ref` is read: the default branch a close-out needs. */
  base?: { ref: string };
  /** Who merged it; null while it is not merged. */
  merged_by?: { login: string } | null;
  /** Its body, in which a person's pull request names its task (`personBuildLine()`). */
  body?: string | null;
  mergeable?: boolean | null;
}

/**
 * `PullFacts` of a task's pull request: merged, closed or open, its head, GitHub's `mergeable`
 * (`null` while it computes it, and for a list entry, which does not carry it), and whether its
 * branch holds commits that are not the App's (`foreign`, from `branchState()`).
 */
export function pullFacts(pull: ListedPull, foreign: readonly string[]): PullFacts {
  return {
    number: pull.number,
    state: pull.merged_at !== null ? "merged" : pull.state === "open" ? "open" : "closed",
    head: pull.head.sha,
    mergeable: pull.mergeable ?? null,
    othersCommits: foreign.length > 0,
  };
}

/**
 * The pull request a build opened from `branch` in `repo`: the newest one, from pull requests
 * listed by head (`pulls.list` with `head`), whose head is that branch in that repository. A
 * fork's pull request never counts.
 */
export function buildPull<T extends ListedPull>(
  pulls: readonly T[],
  repo: string,
  branch: string,
): T | null {
  const own = pulls.filter(
    (pull) =>
      pull.head.ref === branch && pull.head.repo?.full_name.toLowerCase() === repo.toLowerCase(),
  );
  return own.reduce<T | null>(
    (newest, pull) => (newest && newest.number > pull.number ? newest : pull),
    null,
  );
}

/**
 * The merged work since the board's base (`BoardFacts.merged`): the paths the advance's compare of
 * the board's `base_sha` with the default branch head lists (`shapeCompare()` in
 * `build/base-diff.ts`), minus the files of this board's own work, sorted and deduplicated; or null
 * when the compare cannot tell which files changed. `own` is one `SiblingPull` per pull request of
 * the board's own work: each one its `status.json` names, and a `person-pr` trigger's. A list
 * GitHub cut at `LIST_FILES_LIMIT` may miss a path of the board's own, so it cannot be excluded,
 * and the whole mark is unknown, as a cut compare (`COMPARE_FILE_CAP`), a refused compare (404 or
 * 422, which `shapeCompare(null)` shapes with a null status) and a status other than `ahead` are.
 * `identical` changes nothing between the two commits, so it marks nothing. Pure, so it is
 * unit-tested; the workflow makes the calls.
 */
export function mergedPaths(compare: BaseCompare, own: readonly SiblingPull[]): string[] | null {
  if (compare.status === "identical") return [];
  if (!compare.complete) return null;
  if (own.some((pull) => pull.paths === null)) return null;
  const excluded = new Set(own.flatMap((pull) => pull.paths ?? []));
  return [...new Set(compare.paths.filter((path) => !excluded.has(path)))].sort();
}

const looseStatus = z.object({
  state: z.enum(["building", "stopped", "done"]),
  tasks: z.array(z.object({ id: z.string(), state: z.enum(TASK_STATES) })),
});

/**
 * The tasks that refuse `plan: run` on an approved board (`replanRefusal()`), read from its
 * `status.json` text without its board, which may no longer pass the factory's checks (a re-plan
 * is how it is fixed). Null when the text is not a status: the re-plan is refused then, since a
 * run may be in flight.
 */
export function replanBlockers(statusText: string): string[] | null {
  let json: unknown;
  try {
    json = JSON.parse(statusText);
  } catch {
    return null;
  }
  const parsed = looseStatus.safeParse(json);
  if (!parsed.success) return null;
  // `replanRefusal()` reads only the board's state and each task's id and state.
  return replanRefusal(parsed.data as unknown as BuildStatus);
}

/**
 * Whether `plan: run` may re-plan an approved board whose status is `statusText`:
 * - `ok`: it may;
 * - `unreadable`: the text is not a status, so a run may be in flight;
 * - `blocked`: `tasks` still run (`replanBlockers()`) on a board that is `stopped` or building,
 *   or is `onHold`.
 *
 * A board on hold (it fails the factory's checks now) keeps a status no advance can change, since
 * `writeStatus()` never writes one beside it, so its tasks would show as running for good. Once a
 * writer's `plan: stop` is on the issue (`stop`, from `stopFact()`, is an event id), its re-plan
 * is allowed whatever the status says: it writes an unapproved revision, so nothing new starts
 * until a writer approves it. An `"unknown"` stop does not count, since no writer is known to
 * have added it.
 */
export type ReplanCheck =
  | { kind: "ok" }
  | { kind: "unreadable" }
  | { kind: "blocked"; tasks: string[]; stopped: boolean; onHold: boolean };

export function replanCheck(
  statusText: string,
  onHold: boolean,
  stop: number | "unknown" | null,
): ReplanCheck {
  if (onHold && typeof stop === "number") return { kind: "ok" };
  const tasks = replanBlockers(statusText);
  if (tasks === null) return { kind: "unreadable" };
  if (tasks.length === 0) return { kind: "ok" };
  // `replanBlockers()` parsed it, so it is a JSON object with a state.
  const stopped = (JSON.parse(statusText) as { state: string }).state === "stopped";
  return { kind: "blocked", tasks, stopped, onHold };
}

const looseTask = z.object({
  id: z.string(),
  depends_on: z.array(z.string()),
  files: z.array(z.string()),
  brief: z.string(),
  done: z.array(z.string()),
  build: z.enum(["factory", "person", "draft"]),
});

/**
 * The tasks of an earlier approved board, for carrying its status to a re-plan
 * (`carryStatus()`), or null if the text is not a board. Read without `checkBoard()`: that board
 * is the App's own, checked when it was approved, and the policy may have changed since, which is
 * why it was re-planned; only which of its tasks were merged, and with what work, is used.
 */
export function previousBoard(text: string): Board | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = z.object({ tasks: z.array(looseTask) }).safeParse(json);
  if (!parsed.success) return null;
  // `parseStatus()` and `carryStatus()` read only the tasks' fields checked above.
  return { tasks: parsed.data.tasks } as unknown as Board;
}

/**
 * The status a re-planned board starts from: the previous approved board's (`carryStatus()`),
 * with the new approval's event as handled, so the approval itself resumes nothing.
 */
export function carriedStatus(
  previous: { board: Board; status: BuildStatus },
  board: Board,
  approvedSha: string,
  approvalEvent: number,
): BuildStatus {
  const status = carryStatus(previous, board, approvedSha, BOARD_BUDGET_MS);
  status.handled_resume = Math.max(status.handled_resume ?? 0, approvalEvent);
  return status;
}

/**
 * Whether the advance may remove `plan: stop` after acting on `stop` (`BoardFacts.stop`): only
 * when no one added it again since (`events`, read again just before), so a stop added while the
 * advance ran is never dropped unread. An `"unknown"` stop stopped the board, which a later stop
 * would only repeat.
 */
export function mayRemoveStop(events: readonly ListedEvent[], stop: number | "unknown"): boolean {
  if (stop === "unknown") return true;
  const newest = added(events, PLAN_LABELS.stop.name)[0];
  return newest === undefined || newest.id <= stop;
}

/**
 * The build failures the advance files (q2): a lost sandbox, an error, no report. A `gate`
 * failure files nothing here: whose fault it is depends on the base's CI, which t06 reads and
 * files as `main:red` from its own step. Every other failure is the task's own, which its fix
 * rounds, its retry and a re-plan handle.
 */
export const ADVANCE_FILED_WHY: ReadonlySet<FileableBuildWhy> = new Set<FileableBuildWhy>([
  "sandbox-lost",
  "error",
  "no-report",
]);

/** The task states the scheduler gives up in: nothing more runs until a writer acts. */
const GIVEN_UP: ReadonlySet<TaskStatus["state"]> = new Set<TaskStatus["state"]>([
  "failed",
  "needs-person",
]);

/**
 * The reports an advance files (§12), one per task that this advance moved into `failed` or
 * `needs-person` because its run failed: the task was building or fixing in `before`, the status
 * the advance read, its run's outcome (`tasks`) is a failure whose recorded reason q2 names
 * (`ADVANCE_FILED_WHY`), and it has given up in `after`, the status `nextActions()` returned.
 * An attempt the scheduler retries (the task goes back to `waiting`, or a round back to review)
 * files nothing, nor does a task that was already given up, a failure that recorded no reason,
 * or a move into `needs-person` that no run's failure caused (a pull request closed, someone
 * else's commit). Each report names the board revision (`board`) and the run that failed, named
 * as the status named it before the advance (`currentRunId()`). Pure: the filing step files them
 * (`fileReport()`).
 */
export function failureReports(input: {
  repo: string;
  issue: number;
  board: string;
  before: BuildStatus | null;
  after: BuildStatus;
  tasks: Readonly<Record<string, TaskFacts>>;
}): BuildReport[] {
  const reports: BuildReport[] = [];
  for (const task of input.after.tasks) {
    const was = input.before?.tasks.find((one) => one.id === task.id);
    if (!was || !RUNNING_STATES.includes(was.state) || !GIVEN_UP.has(task.state)) continue;
    const run = input.tasks[task.id]?.run;
    if (run?.kind !== "failed" || run.why === undefined) continue;
    if (!(ADVANCE_FILED_WHY as ReadonlySet<string>).has(run.why.kind)) continue;
    const report = buildFailureReport({
      repo: input.repo,
      issue: input.issue,
      task: task.id,
      rev: input.board,
      run: currentRunId(input.issue, input.board, was),
      why: run.why,
      base: null,
    });
    if (report?.kind === "build") reports.push(report);
  }
  return reports;
}

/** A change to the filing object's registry of boards: put a board, or remove one. */
export type RegistryChange =
  | { kind: "put"; board: BoardRecord }
  | { kind: "remove"; issue: number };

/**
 * What an advance does to its board's entry in the filing object's registry (§4), the boards the
 * sweep watches: a board that builds or stopped is put, with its revision and approved sha, so a
 * board approved before the registry existed is registered by its next advance; a board that is
 * done, or whose issue is closed (`closed`), is removed. `revision` is the number of revisions on
 * `factory/plan-<n>` at the advance's tip. Pure: the advance's registry step writes it.
 */
export function registryChange(input: {
  issue: number;
  state: BuildStatus["state"];
  closed: boolean;
  revision: number;
  approved: string;
}): RegistryChange {
  if (input.closed || input.state === "done") return { kind: "remove", issue: input.issue };
  return {
    kind: "put",
    board: { issue: input.issue, revision: input.revision, approved: input.approved },
  };
}

/**
 * The tasks whose base the advance reads (`TaskFacts.base`): each task whose run failed its gate
 * and recorded the commit it was based on (`RunOutcome.failed.base`, from the run's progress
 * record), with that commit. No other failure reads a base: a sandbox loss, an error or a missing
 * report says nothing about the default branch's own checks. Pure: the advance makes the reads.
 */
export function gateFailures(
  tasks: Readonly<Record<string, TaskFacts>>,
): { task: string; base: string }[] {
  const found: { task: string; base: string }[] = [];
  for (const [task, facts] of Object.entries(tasks)) {
    const run = facts.run;
    if (run.kind !== "failed" || run.why?.kind !== "gate" || run.base === undefined) continue;
    found.push({ task, base: run.base });
  }
  return found;
}

/**
 * The `BaseFacts` of a gate failure's reads: the checks on the base the run was based on, and,
 * on a red base, the default branch's current head and what its own checks say
 * (`readBaseChecks()` in `filing/checks.ts`). Pure, so it is unit-tested; the advance makes the
 * reads and reports the head read to the object (`advanceMainRead()`).
 */
export function baseFacts(input: {
  sha: string;
  state: CheckState;
  main: { head: string; state: CheckState } | null;
}): BaseFacts {
  return { sha: input.sha, state: input.state, main: input.main };
}

/**
 * The red-main read an advance reports to the filing object (`recordMain()`): the default
 * branch's current head, read by an advance, and what its own checks said. Only a read of the
 * head itself counts there, so `sha` is the head; the sweep's reads are the only ones that
 * release the hold.
 */
export function advanceMainRead(head: string, state: CheckState, now: number): MainRead {
  return { head, sha: head, state, reader: "advance", now };
}

/**
 * `BoardFacts.hold`: whether new builds and fix rounds wait, read from the filing object's
 * red-main record (`mainHeld()` in `filing/main.ts`), whatever `agents.self_filing` says: the
 * hold is the factory's own record, not a filing, and the sweep's green reads release it either
 * way. A failed read is thrown, so the step that reads it is retried, and is never read as "no
 * hold" (§8).
 */
export async function holdFact(read: () => Promise<boolean>): Promise<boolean> {
  return await read();
}
