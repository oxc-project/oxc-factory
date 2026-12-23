/**
 * The hold a writer's comment puts on an approved board's tasks (#256 Part C): a comment created
 * after the board's approval that quote-replies a `Task tNN:` line, or that has a line which is
 * exactly `Hold: tNN tNN …`, holds those tasks and every task that depends on them — a task that
 * already merged holds the tasks built on it (q4's answer (a)) — until a re-plan, a `/plan edit`,
 * a writer's `/fix`, the task's merge or the comment's deletion lifts it (`HOLD_LIFTS` in
 * `status.ts`). A `tNN` in prose holds nothing: only a quote-reply of the task's own line, or the
 * `Hold:` line alone, names a task.
 *
 * Pure, so it is unit-tested. The advance reads the issue's comments live and the author of each
 * one's write access (`commentHolds()` in `advance.ts`), records the holds in `status.json`
 * (`TaskStatus.held`), and the scheduler reads them there.
 */
import { CAPTAIN_COMMAND } from "../captain/webhook.ts";
import { FIX_COMMAND } from "../fix-command.ts";
import { MERGE_COMMAND } from "../rebase/webhook.ts";
import { REVIEW_COMMAND } from "../review/webhook.ts";
import { TRIAGE_COMMAND } from "../triage/webhook.ts";
import { PLAN_COMMAND } from "./amend-command.ts";
import { quoteFeedback } from "./answers.ts";
import type { BuildStatus, HoldStatus, TaskStatus } from "./status.ts";

/**
 * The line that holds tasks: `Hold: t02 t03`, the whole line of a comment, with one or more task
 * ids after it. Leading and trailing whitespace is the comment's own, and does not count.
 */
const HOLD_LINE = /^Hold:((?: t\d{2})+)$/;

/** The commands a person can write to the factory, whose comments never hold a task. */
const COMMANDS = [
  PLAN_COMMAND,
  FIX_COMMAND,
  MERGE_COMMAND,
  REVIEW_COMMAND,
  TRIAGE_COMMAND,
  CAPTAIN_COMMAND,
];

/**
 * Whether a comment is a command: its first word is one of the texts a person writes to the
 * factory (`src/commands.ts`). A command changes a board or starts a run of its own, and the
 * factory reads it there, so it holds nothing.
 */
export function isCommandComment(body: string): boolean {
  const first = body.trimStart().split(/\s/, 1)[0]?.toLowerCase() ?? "";
  return COMMANDS.some((command) => command.toLowerCase() === first);
}

/** The task ids of a comment's `Hold:` lines: none when it has no such line. */
function holdLineTasks(body: string): string[] {
  const ids: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const match = HOLD_LINE.exec(line.trim());
    if (match) ids.push(...match[1]!.split(" ").slice(1));
  }
  return ids;
}

/** Whether a comment has a line that is exactly `Hold: tNN tNN …`, which holds on its own. */
export function hasHoldLine(body: string): boolean {
  return holdLineTasks(body).length > 0;
}

/**
 * The task ids a comment names as held: the tasks whose line it quote-replies (`> Task tNN: …`,
 * read as `quoteFeedback()` reads task feedback), and each task of a line that is exactly
 * `Hold: tNN tNN …`. A comment that quotes the whole status comment names none. A `tNN` written
 * in prose, or on a line with anything else beside it, names none. Sorted, and each id once.
 */
export function heldBy(body: string): string[] {
  const ids = new Set<string>(holdLineTasks(body));
  // A quote of one done item (`> Task tNN done M: …`) is feedback on that item, not a hold.
  for (const feedback of quoteFeedback(body))
    if (feedback.item === undefined) ids.add(feedback.task);
  return [...ids].sort();
}

/** The task ids of a board a hold binds: a task the board no longer has binds nothing. */
export function heldTasks(
  named: readonly string[],
  tasks: readonly { id: string; depends_on: readonly string[] }[],
): string[] {
  const held = new Set(named);
  // A task that depends on a held task holds too, and so does one that depends on that one: the
  // hold reaches down the board until nothing new joins it.
  for (let grew = true; grew;) {
    grew = false;
    for (const task of tasks) {
      if (held.has(task.id) || !task.depends_on.some((id) => held.has(id))) continue;
      held.add(task.id);
      grew = true;
    }
  }
  return tasks.filter((task) => held.has(task.id)).map((task) => task.id);
}

/**
 * A live comment that holds tasks, as the advance read it: its id, the login of the writer whose
 * comment it is (whose write access the advance checked live), and the task ids it names
 * (`heldBy()`).
 */
export interface HoldComment {
  id: number;
  author: string;
  tasks: string[];
}

/** What one advance read of the issue's holds is: the board, the comments, and the status before. */
export interface HoldRead {
  /** The board's tasks: what a comment names, and what depends on it. */
  tasks: readonly { id: string; depends_on: readonly string[] }[];
  /** The live comments that hold tasks: the newest comment naming a task holds it. */
  comments: readonly HoldComment[];
  /** The status before this advance, whose records the read keeps, lifts or leaves alone. */
  previous: readonly TaskStatus[];
  /** The ids of the comments the issue still has: one that is not here was deleted. */
  live: ReadonlySet<number>;
}

/**
 * The `held` record each task of `read.tasks` has after this advance, keyed by task id:
 * - a live comment that names the task, or one it depends on, holds it: the newest such comment,
 *   with `outcome` null, unless this task's record names that comment, or a newer one, with a
 *   lift: a `/fix`, a `/plan edit`, a re-plan or a merge that lifted it stays lifted while the
 *   comments are still there, and only a newer comment holds the task again;
 * - a task with no such comment keeps the record it had, `outcome` and all, so a lift stays
 *   recorded; a record whose comment the issue no longer has is lifted, `outcome: "deleted"`,
 *   since the deletion of the comment that held it holds nothing any more. A record whose comment
 *   is still there holds: only the deletion of the comment, and not an edit of it, lifts a hold.
 * A task with neither gets no record.
 */
export function holdRecords(read: HoldRead): Map<string, HoldStatus> {
  const now = new Map<string, HoldStatus>();
  for (const comment of read.comments) {
    for (const id of heldTasks(comment.tasks, read.tasks)) {
      const before = read.previous.find((status) => status.id === id)?.held;
      // A lift other than a deletion covers the comment it names and every older one, so only a
      // newer comment holds the task again.
      if (
        before !== undefined &&
        before.outcome !== null &&
        before.outcome !== "deleted" &&
        comment.id <= before.comment
      )
        continue;
      const holding = now.get(id);
      if (holding !== undefined && holding.comment > comment.id) continue;
      now.set(id, { comment: comment.id, author: comment.author, outcome: null });
    }
  }
  const records = new Map<string, HoldStatus>();
  for (const task of read.tasks) {
    const holding = now.get(task.id);
    if (holding !== undefined) {
      records.set(task.id, holding);
      continue;
    }
    const before = read.previous.find((status) => status.id === task.id)?.held;
    if (before === undefined) continue;
    if (before.outcome !== null) {
      records.set(task.id, before);
      continue;
    }
    records.set(
      task.id,
      read.live.has(before.comment) ? before : { ...before, outcome: "deleted" },
    );
  }
  return records;
}

/** Whether two `held` records say the same thing. */
function sameHold(a: HoldStatus, b: HoldStatus): boolean {
  return a.comment === b.comment && a.author === b.author && a.outcome === b.outcome;
}

/**
 * `status` with the `held` records of `records`, and whether any task's record changed: a task a
 * hold names gains one, one no hold names loses it, and every other task keeps its entry as it
 * was. The advance writes `status.json` when the records changed, even when nothing else did.
 */
export function withHolds(
  status: BuildStatus,
  records: ReadonlyMap<string, HoldStatus>,
): { status: BuildStatus; changed: boolean } {
  let changed = false;
  const tasks = status.tasks.map((task) => {
    const held = records.get(task.id);
    if (held === undefined) {
      if (task.held === undefined) return task;
      changed = true;
      const next = { ...task };
      delete next.held;
      return next;
    }
    if (task.held !== undefined && sameHold(task.held, held)) return task;
    changed = true;
    return { ...task, held };
  });
  return { status: changed ? { ...status, tasks } : status, changed };
}
