/**
 * A re-plan driven by task feedback: what its planner returns (`carryOutputSchema`), the check it
 * must pass (`checkCarry()`), and the merge into the previous board (`mergeCarry()`). Pure, so it
 * is unit-tested. The planner returns only the tasks the feedback names and their one-hop
 * follow-ons, the tasks it adds or drops, or a declaration that the feedback needs a broader
 * change than a re-plan may make. The previous board's other tasks, its questions, its answers,
 * its settled list and its out-of-scope list land in the merged board as they were.
 *
 * A plan run composes the questions the same way, from the previous board and the new plan
 * (`carrySettled()`): the planner returns only the questions still open, and every answered
 * question the board holds rides the settled list, out of the open questions' cap. The check that
 * refuses a plan dropping an answer is here too (`droppedAnswerErrors()`).
 *
 * An amend of an approved board merges through it too (`mergeAmend()`), and its check reads the
 * approved board against the tip (`amendBoardErrors()`, `carryBoardErrors()`).
 */
import { z } from "zod";
import type { RepoPolicy } from "../policy.ts";
import {
  BOARD_FILE,
  MAX_COMMENT_REASON_CHARS,
  MAX_SETTLED,
  MAX_TASKS,
  amendEntrySchema,
  buildBy,
  commentReadMark,
  issueText,
  mayOverlap,
  mergeComments,
  planTaskOutput,
  stableJson,
  strictTask,
  thousands,
  type AmendEntry,
  type ApprovalRecord,
  type Board,
  type BoardAnswer,
  type BoardComment,
  type BoardFeedback,
  type BoardQuestion,
  type BoardTask,
  type CarryRecord,
  type DirectionPin,
  type OptionLetter,
  type ReadComment,
  type SettledEntry,
} from "./board.ts";
import { quotesWholeStatus, sameWords } from "./answers.ts";

/**
 * Most characters of any reason a carry re-plan gives: a follow-on's, an add's, a drop's, or the
 * broader change's. It is in the schema's description and checked by `checkCarry()`, never by the
 * schema, so a reason that is too long is an error the fix round can shorten instead of a parse
 * failure that ends the run. A comment record's reason shares the cap
 * (`MAX_COMMENT_REASON_CHARS`): both are one short sentence on the board.
 */
export const MAX_CARRY_REASON_CHARS = MAX_COMMENT_REASON_CHARS;
/** Most errors `checkCarry()` lists, so a broken output's comment stays readable. */
const MAX_CARRY_ERRORS = 30;

/**
 * What a carry re-plan's planner returns. Loose on purpose, like the plan: an output that breaks a
 * limit comes back from `checkCarry()` with every error, which the planner gets one chance to fix,
 * instead of failing the prompt step.
 */
export const carryOutputSchema = z.object({
  summary: z
    .string()
    .optional()
    .describe(
      "Markdown, at most 600 characters (2000 is refused): the plan's new summary, when the feedback changes it. Leave it out, or leave it empty, to keep the previous board's summary",
    ),
  tasks: z
    .array(
      planTaskOutput.extend({
        id: z.string().describe("The id of a task on the previous board that this re-plan changes"),
        by: z
          .enum(["feedback", "follow-on"])
          .describe(
            "feedback when task feedback on the previous board names this task; follow-on when it does not, and the task is one hop from a task the feedback names: it depends on it or the named task depends on it, or their areas or changes may overlap",
          ),
        reason: z
          .string()
          .optional()
          .describe(
            `A follow-on's reason, at most ${MAX_CARRY_REASON_CHARS} characters (a longer one is refused): why the feedback needs this task changed. Leave it out for a task the feedback names`,
          ),
      }),
    )
    .describe(
      "The tasks this re-plan changes, and nothing else: every field as the whole plan's tasks carry it, with `by` and a follow-on's `reason`. A task the feedback does not name and that is not one hop from one may not change at all; that is a broader change",
    ),
  adds: z
    .array(
      planTaskOutput.extend({
        id: z.string().describe("A new id, t01, t02, ... not used on the previous board"),
        reason: z
          .string()
          .describe(
            `At most ${MAX_CARRY_REASON_CHARS} characters (a longer one is refused): why the feedback needs this task added`,
          ),
      }),
    )
    .describe("The tasks this re-plan adds, each with its reason; empty if none"),
  drops: z
    .array(
      z.object({
        id: z.string().describe("The id of a task on the previous board"),
        reason: z
          .string()
          .describe(
            `At most ${MAX_CARRY_REASON_CHARS} characters (a longer one is refused): why the feedback means the task goes`,
          ),
      }),
    )
    .describe(
      "The tasks this re-plan drops, each with its reason; empty if none. Only a task the feedback names may be dropped",
    ),
  broader: z
    .object({
      reason: z
        .string()
        .describe(
          `At most ${MAX_CARRY_REASON_CHARS} characters: why the feedback needs a change this re-plan may not make, such as a task no feedback names`,
        ),
    })
    .optional()
    .describe(
      "When the feedback needs a broader change than a re-plan may make, return this alone, with one short reason, and change nothing. A maintainer then plans the whole board again",
    ),
});

export type CarryOutput = z.infer<typeof carryOutputSchema>;

/** A task as a carry re-plan returns it: a plan task's fields, without `build` and `merge`. */
export type CarryTask = Omit<BoardTask, "build" | "merge">;

/** One task the output changes, and how it may change. */
export interface CarryChange {
  /** The task as it should now read. */
  task: CarryTask;
  /** `feedback` when the feedback names the task, `follow-on` when it is one hop from a named one. */
  by: "feedback" | "follow-on";
  /** The follow-on's reason, at most `MAX_CARRY_REASON_CHARS` characters; null for a named task. */
  reason: string | null;
}

/** A checked carry re-plan's output: what `mergeCarry()` applies to the previous board. */
export interface CarryPlan {
  /** The new summary, or null to keep the previous board's. */
  summary: string | null;
  /** The tasks the output changes. */
  changes: CarryChange[];
  /** The tasks the output adds, each with its reason. */
  adds: { task: CarryTask; reason: string }[];
  /** The tasks the output drops, each with its reason. */
  drops: { id: string; reason: string }[];
  /**
   * Set when the output declares that the feedback needs a broader change than a re-plan may
   * make, with its reason: the run then comments instead of merging anything.
   */
  broader: { reason: string } | null;
}

export type CarryCheck = { ok: true; carry: CarryPlan } | { ok: false; errors: string[] };

/** The shape `checkCarry()` reads, stricter than the schema the planner answers. */
const strictReason = z.string().trim().min(1);

const strictChange = strictTask.extend({
  by: z.enum(["feedback", "follow-on"]),
  reason: strictReason.optional(),
});

const strictAdd = strictTask.extend({ reason: strictReason });

const strictDrop = z.object({
  id: z.string().regex(/^t\d{2}$/, "must be t followed by two digits"),
  reason: strictReason,
});

const strictCarry = z.object({
  summary: z.string().trim().max(2000).optional(),
  tasks: z.array(strictChange).max(MAX_TASKS),
  adds: z.array(strictAdd).max(MAX_TASKS),
  drops: z.array(strictDrop).max(MAX_TASKS),
  broader: z.object({ reason: strictReason }).optional(),
});

/** A task's area and its changes, as `mayOverlap()` compares them: the paths it may write. */
function patterns(task: CarryTask | BoardTask): string[] {
  return [...task.files, ...(task.changes ?? [])];
}

/** Whether `task` and `named` are one hop apart: a dependency either way, or a shared path. */
function oneHop(task: BoardTask, named: BoardTask): boolean {
  if (task.depends_on.includes(named.id) || named.depends_on.includes(task.id)) return true;
  const mine = patterns(task);
  const theirs = patterns(named);
  return mine.some((a) => theirs.some((b) => mayOverlap(a, b)));
}

/**
 * The tasks one hop from the tasks the feedback names, on the previous board alone: an unnamed task
 * is in reach when it depends on a named task, or a named task depends on it, or its area or
 * `changes` may overlap a named task's area or `changes` (`mayOverlap()`, the plan's own rule for
 * paths). One hop only, and never worked out from what the planner returns, so a widened area
 * cannot make every task a follow-on. The named tasks themselves are not in reach.
 */
export function followOnReach(previous: Board, named: readonly string[]): Set<string> {
  const names = new Set(named);
  const targets = previous.tasks.filter((task) => names.has(task.id));
  const reach = new Set<string>();
  for (const task of previous.tasks) {
    if (names.has(task.id)) continue;
    if (targets.some((target) => oneHop(task, target))) reach.add(task.id);
  }
  return reach;
}

/**
 * Why a reason is over `MAX_CARRY_REASON_CHARS`, or null: `what` names whose reason it is (`t03's
 * follow-on reason`). Worded like the file cap's, so the fix round knows what to shorten.
 */
function reasonLengthError(what: string, reason: string): string | null {
  if (reason.length <= MAX_CARRY_REASON_CHARS) return null;
  return `${what} is ${thousands(reason.length)} characters, over the ${MAX_CARRY_REASON_CHARS}-character cap; say it in one sentence`;
}

/** `task` as the board holds it: the output's task without the fields only the output has. */
function carryTask(task: CarryTask): CarryTask {
  return {
    id: task.id,
    title: task.title,
    depends_on: task.depends_on,
    files: task.files,
    ...(task.changes !== undefined ? { changes: task.changes } : {}),
    brief: task.brief,
    done: task.done,
    size: task.size,
  };
}

/**
 * The fields of a changed task other than `done`, and its `done` items the feedback does not
 * name, as `itemChangeError()` compares them with the previous board's task.
 */
function itemOnlyProblem(
  before: BoardTask,
  change: CarryTask,
  items: ReadonlySet<number>,
): boolean {
  const changes = change.changes ?? [];
  const was = before.changes ?? [];
  return (
    change.title !== before.title ||
    JSON.stringify(change.depends_on) !== JSON.stringify(before.depends_on) ||
    JSON.stringify(change.files) !== JSON.stringify(before.files) ||
    JSON.stringify(changes) !== JSON.stringify(was) ||
    change.brief !== before.brief ||
    change.size !== before.size ||
    change.done.length !== before.done.length ||
    change.done.some((text, index) => !items.has(index + 1) && text !== before.done[index])
  );
}

/**
 * Checks a carry re-plan's output against the board its feedback was written on. Fails closed,
 * listing every error it finds (up to a cap):
 * - the shape and limits of `strictCarry`, which shares a task's shape with `validatePlan()`;
 * - every reason is at most `MAX_CARRY_REASON_CHARS` characters: checked here, not in the shape,
 *   so a long one reaches the fix round;
 * - a changed task is on the previous board, and either the feedback names it or it is one hop
 *   from a task the feedback names as a whole (`followOnReach()`) and listed as a follow-on with
 *   its reason. An unnamed task outside the reach may change nothing at all, whatever reason the
 *   output gives: that is a broader change, which the error says needs `plan: run`;
 * - a task whose feedback quotes only done items (`Task tNN done M:`) may change only those items:
 *   every other field, and every other item, stays as the previous board has it;
 * - only a task the feedback names as a whole may be dropped: a follow-on may change, never drop,
 *   and a done item is changed in its task, never dropped;
 * - an added task has a new id and a reason;
 * - the output either declares a broader change alone, with its reason, or changes something: it
 *   may not do both, and an output that does neither changes nothing.
 */
export function checkCarry(
  input: unknown,
  previous: Board,
  feedback: readonly BoardFeedback[],
): CarryCheck {
  const parsed = strictCarry.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues
        .slice(0, MAX_CARRY_ERRORS)
        .map((issue) => issueText(issue, input)),
    };
  }
  const { summary, tasks: changes, adds, drops, broader } = parsed.data;
  const errors: string[] = [];
  const onBoard = new Map(previous.tasks.map((task) => [task.id, task]));
  const named = new Set(feedback.map((item) => item.task));
  // The tasks the feedback names as a whole, and each task's done items its feedback names.
  const whole = new Set(
    feedback.filter((item) => item.item === undefined).map((item) => item.task),
  );
  const items = new Map<string, Set<number>>();
  for (const item of feedback) {
    if (item.item === undefined) continue;
    const set = items.get(item.task) ?? new Set<number>();
    set.add(item.item);
    items.set(item.task, set);
  }
  // Only a task the feedback names as a whole puts its neighbours in reach: a quote of a done item
  // names one item of a task, not a change broad enough to reach another task.
  const reach = followOnReach(previous, [...whole]);

  const changed = new Set<string>();
  for (const change of changes) {
    const id = change.id;
    if (!onBoard.has(id)) {
      errors.push(
        `${id}: is not a task on the previous board, so this re-plan cannot change it; a new task goes in adds`,
      );
      continue;
    }
    if (changed.has(id)) errors.push(`${id}: is changed twice`);
    changed.add(id);
    const length =
      change.reason === undefined ? null : reasonLengthError(`${id}'s reason`, change.reason);
    if (length !== null) errors.push(length);
    if (named.has(id)) {
      if (whole.has(id)) continue;
      const allowed = items.get(id) ?? new Set<number>();
      const before = onBoard.get(id)!;
      if (itemOnlyProblem(before, change, allowed)) {
        const which = [...allowed].sort((a, b) => a - b).join(", ");
        errors.push(
          `${id}: the feedback on it names only done item${allowed.size === 1 ? "" : "s"} ${which}, so this re-plan may change only ${allowed.size === 1 ? "that item" : "those items"}; every other field and done item stays as it was, and a change beyond that needs plan: run on the issue`,
        );
      }
      continue;
    }
    if (!reach.has(id)) {
      errors.push(
        `${id}: is not named by any task feedback on the previous board and is not one hop from a task the feedback names as a whole, so a re-plan driven by feedback cannot change it; that is a broader change, which needs plan: run on the issue, whatever reason the output gives`,
      );
      continue;
    }
    if (change.by !== "follow-on") {
      errors.push(
        `${id}: is one hop from a task the feedback names, but is not marked as a follow-on; give it \`by: "follow-on"\` and say why the feedback needs it changed`,
      );
      continue;
    }
    if (change.reason === undefined) {
      errors.push(
        `${id}: is a follow-on without its reason; say in one sentence why the feedback needs it changed`,
      );
    }
  }

  const dropped = new Set<string>();
  for (const drop of drops) {
    const id = drop.id;
    if (!onBoard.has(id)) {
      errors.push(`${id}: is not a task on the previous board, so this re-plan cannot drop it`);
    }
    if (dropped.has(id)) errors.push(`${id}: is dropped twice`);
    dropped.add(id);
    if (!named.has(id)) {
      errors.push(
        `${id}: is dropped, but no task feedback on the previous board names it; only a task the feedback names may be dropped, so this is a broader change, which needs plan: run on the issue`,
      );
    } else if (!whole.has(id)) {
      errors.push(
        `${id}: is dropped, but the feedback on it names only a done item; a done item is changed in its task, never dropped, so this is a broader change, which needs plan: run on the issue`,
      );
    }
    if (changed.has(id)) {
      errors.push(`${id}: is both changed and dropped; keep it changed, or drop it`);
    }
    const length = reasonLengthError(`${id}'s drop reason`, drop.reason);
    if (length !== null) errors.push(length);
  }

  const added = new Set<string>();
  for (const add of adds) {
    const id = add.id;
    if (onBoard.has(id)) {
      errors.push(
        `${id}: is already a task on the previous board; an added task needs an id no task has`,
      );
    }
    if (added.has(id)) errors.push(`${id}: is added twice`);
    added.add(id);
    const length = reasonLengthError(`${id}'s add reason`, add.reason);
    if (length !== null) errors.push(length);
  }

  // An empty summary is the planner leaving it out: the previous board's stays.
  const newSummary = summary === undefined || summary === "" ? null : summary;
  const changesSomething =
    newSummary !== null || changes.length > 0 || adds.length > 0 || drops.length > 0;
  if (broader !== undefined) {
    if (changesSomething) {
      errors.push(
        "the output declares a broader change and also changes tasks; return the broader change alone, with its reason, and let a maintainer plan the whole board again",
      );
    }
    const length = reasonLengthError("the broader change's reason", broader.reason);
    if (length !== null) errors.push(length);
  } else if (!changesSomething) {
    errors.push(
      "the output changes nothing: change the tasks the feedback names, add the tasks the feedback needs, or declare the broader change it needs, with its reason",
    );
  }
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_CARRY_ERRORS) };

  return {
    ok: true,
    carry: {
      summary: newSummary,
      changes: changes.map((change) => ({
        task: carryTask(change),
        by: change.by,
        reason: change.reason ?? null,
      })),
      adds: adds.map((add) => ({ task: carryTask(add), reason: add.reason })),
      drops: drops.map((drop) => ({ id: drop.id, reason: drop.reason })),
      broader: broader === undefined ? null : { reason: broader.reason },
    },
  };
}

/**
 * The carry record the merged board holds: the named tasks the re-plan changed or dropped, the
 * follow-ons it changed with their reasons, and the tasks it added or dropped with theirs, in the
 * output's order. `named` is the id of each task the feedback or the `/plan` comment names: a
 * re-plan passes its feedback's tasks, an amend the one task its comment names.
 */
export function carryRecord(carry: CarryPlan, named: readonly string[]): CarryRecord {
  const names = new Set(named);
  const touched = [
    ...carry.changes.filter((change) => names.has(change.task.id)).map((change) => change.task.id),
    ...carry.drops.filter((drop) => names.has(drop.id)).map((drop) => drop.id),
  ];
  return {
    named: [...new Set(touched)],
    // A change the feedback does not name is a follow-on, which `checkCarry()` refuses without a
    // reason.
    follow_ons: carry.changes
      .filter((change) => !names.has(change.task.id))
      .map((change) => ({ id: change.task.id, reason: change.reason ?? "" })),
    adds: carry.adds.map((add) => ({ id: add.task.id, reason: add.reason })),
    drops: carry.drops.map((drop) => ({ id: drop.id, reason: drop.reason })),
  };
}

/**
 * The comment records a carry publishes: each feedback comment, `applied` with the tasks the carry
 * record names, and the author and body hash `read` holds for it — the comments the run read, or
 * the previous board's records when the run's own list is not at hand. A comment `read` does not
 * hold records nothing: without its body's hash the board cannot say that the comment it read is
 * the one the carry applied, so a board from before the list existed records none of them.
 */
export function appliedCommentRecords(
  feedback: readonly BoardFeedback[],
  read: readonly ReadComment[],
  record: CarryRecord,
): BoardComment[] {
  const known = new Map(read.map((comment) => [comment.id, comment]));
  const records: BoardComment[] = [];
  const seen = new Set<number>();
  for (const item of feedback) {
    if (seen.has(item.comment)) continue;
    seen.add(item.comment);
    const comment = known.get(item.comment);
    if (comment === undefined) continue;
    records.push({
      id: comment.id,
      by: comment.by,
      sha256: comment.sha256,
      outcome: { kind: "applied", tasks: [...record.named], direction: false },
    });
  }
  return records;
}

/**
 * The comment mark the merged board holds: the highest of the previous board's, the run's read
 * point and the feedback's own comments, but never over a comment the run read that the merged
 * record gives no outcome (`commentReadMark()`). A carry run reads the quote-replies its feedback
 * comes from, so the mark moves past them; a plain comment the carry did not plan stays above it,
 * and the next full re-plan gives it its outcome. An amend passes neither a read point nor
 * feedback, so the mark stays as it was, and undefined when the previous board had none.
 */
function commentMark(
  previous: number | undefined,
  read: CommentRead | undefined,
  feedback: readonly BoardFeedback[],
  records: readonly BoardComment[],
): number | undefined {
  const marks = [read?.read_through, ...feedback.map((item) => item.comment)].filter(
    (id): id is number => id !== undefined,
  );
  return commentReadMark({
    previous,
    through: marks.length === 0 ? undefined : Math.max(...marks),
    read: read?.comments ?? [],
    records,
  });
}

/**
 * What a carry re-plan merged into the previous board: the run that merged it, the policy, and
 * what the run read of the issue's comments.
 */
export interface CarryMergeInput {
  /** The board the feedback was written on. */
  previous: Board;
  /** The task feedback the re-plan was driven by, which the carry record names. */
  feedback: readonly BoardFeedback[];
  /** The checked output of the re-plan (`checkCarry()`). */
  carry: CarryPlan;
  /** The repository's policy now, which gives every changed and added task its `build`. */
  policy: RepoPolicy;
  /** The new run's mark, the commit it planned on, and the direction pin it planned for. */
  run: { plan_run: string; planned_at: string; base_sha: string; direction: DirectionPin };

  /**
   * What this run read of the issue's comments: the last comment id it read, which the board's
   * `comments_read_through` becomes, and the comments it read, whose authors and body hashes the
   * feedback's records take. Absent on a run that read none, and on an amend, which never moves
   * the comment mark.
   */
  comments?: CommentRead;
}

/** What a run read of the issue's writer comments (`CarryMergeInput.comments`). */
export interface CommentRead {
  /** The last issue comment id the run read, in full. */
  read_through: number;
  /** The comments the run read, each with its author and body hash. */
  comments?: readonly ReadComment[];
}

/** `task` as the board holds it, with who builds it from `policy` as a plan run sets it. */
function built(task: CarryTask, policy: RepoPolicy): BoardTask {
  return { ...carryTask(task), build: buildBy(task.files, policy), merge: "person" };
}

/**
 * The board a carry re-plan publishes: the previous board with the output's changes, adds and
 * drops applied, and everything the feedback does not touch as it was. The previous board's
 * questions, answers and `out_of_scope` land in it as they were; so do its other tasks, with the
 * `build` and `merge` they recorded. A changed or added task takes both from `buildBy()` as a plan
 * run sets them, since the board is published as it is and a wrong value would make a board that
 * can never be approved. A dropped task's id leaves the carried questions' `tasks`, so
 * `validatePlan()` does not refuse a question that names a task now gone; the same drop takes the
 * picks that name it, while the other picks land as they were, each with its `asked_at` and the
 * answer a writer gave it, since a carry never re-decides a pick. The summary is the
 * previous board's unless the output gave one. The merged board takes the new run's `plan_run`,
 * `planned_at`, `base_sha` and direction pin, and the previous board's `answers_read_through` and
 * `questions_round` and its `settled` questions; it waits for no re-plan and starts with no
 * feedback. It also holds the carry record (`carryRecord()`), for the renders that show what
 * changed, and the comment record: the previous board's records with one `applied` entry per
 * feedback comment (`appliedCommentRecords()`), and `comments_read_through` moved to the run's
 * read point, but never over a comment it read and gave no outcome (`commentMark()`).
 *
 * A declaration of a broader change merges nothing: the run comments instead.
 */
export function mergeCarry(input: CarryMergeInput): Board {
  const { previous, feedback, carry, policy, run } = input;
  const dropped = new Set(carry.drops.map((drop) => drop.id));
  const changed = new Map(carry.changes.map((change) => [change.task.id, change.task]));
  const tasks: BoardTask[] = [];
  for (const task of previous.tasks) {
    if (dropped.has(task.id)) continue;
    const change = changed.get(task.id);
    tasks.push(change === undefined ? task : built(change, policy));
  }
  for (const add of carry.adds) tasks.push(built(add.task, policy));
  const questions = previous.questions.map((question) => {
    if (question.tasks === undefined) return question;
    const kept = question.tasks.filter((id) => !dropped.has(id));
    return kept.length === question.tasks.length ? question : { ...question, tasks: kept };
  });
  // A pick names a task, so a dropped task's picks go with it, as its id leaves a question's
  // `tasks`: no pick on the merged board names a task the board no longer holds. Every other pick
  // lands as it was, `asked_at` and the answer a writer gave it included.
  const picks = (previous.picks ?? []).filter((pick) => !dropped.has(pick.task));
  const record = carryRecord(
    carry,
    feedback.map((item) => item.task),
  );
  const comments = mergeComments(
    previous.comments,
    appliedCommentRecords(feedback, input.comments?.comments ?? previous.comments ?? [], record),
  );
  const mark = commentMark(previous.comments_read_through, input.comments, feedback, comments);
  return {
    version: 1,
    repo: previous.repo,
    issue: previous.issue,
    direction: run.direction,
    base_sha: run.base_sha,
    plan_run: run.plan_run,
    planned_at: run.planned_at,
    summary: carry.summary ?? previous.summary,
    questions,
    out_of_scope: previous.out_of_scope,
    tasks,
    answers: previous.answers,
    ...(picks.length === 0 ? {} : { picks }),
    // A settled question keeps its answer as it was: a re-plan driven by feedback never asks one
    // again.
    ...(previous.settled === undefined ? {} : { settled: previous.settled }),
    replan: false,
    answers_read_through: previous.answers_read_through,
    ...(previous.questions_round !== undefined
      ? { questions_round: previous.questions_round }
      : {}),
    carry: record,
    // The comment record moves with the run that read the comments: the feedback's own
    // quote-replies sit above the previous mark, so it moves past them.
    ...(mark === undefined ? {} : { comments_read_through: mark }),
    ...(comments.length === 0 ? {} : { comments }),
  };
}

/**
 * A comment that may ask for a question to be asked again: its text, and when it was written. The
 * interface names no author, so the caller passes only comments by people who can push, and never
 * the factory's own status comment, which names every `qN` and would reopen every answer at once.
 * A plain comment counts, not only a quote-reply: a quote-reply of the question's own line answers
 * it instead (`resolveAnswers()`), so it lands at the answer's time and never authorises a reword
 * of the answer it gave. A comment that quotes the whole status comment (`quotesWholeStatus()`)
 * counts for nothing either, since its quote names every question: a writer who quote-replies the
 * whole status comment reopens none of them.
 */
export interface WriterComment {
  body: string;
  createdAt: string;
}

/** The previous board's questions, answers and settled list, and the new plan's questions. */
export interface QuestionCarryInput {
  /** The board the new plan is planned on. */
  previous: {
    questions: readonly BoardQuestion[];
    answers: readonly BoardAnswer[];
    settled?: readonly SettledEntry[];
  };
  /** The new plan's questions, as the planner asked them: the ones still open. */
  questions: readonly BoardQuestion[];
  /** The comments by people who can push, which may ask for a question to be asked again. */
  comments: readonly WriterComment[];
  /**
   * `approval.json`'s record when the previous board was approved: its recommendations became
   * accepted answers then, and ride the settled list. Absent when the board was not approved.
   */
  approval?: ApprovalRecord | null;
}

/** What a re-plan carries of the questions: the revision's open questions and its settled list. */
export interface CarriedQuestions {
  questions: BoardQuestion[];
  settled: SettledEntry[];
}

/**
 * Whether `body` names the question `id` as a whole word: `q1` never matches `q10`, and a quote of
 * its `Question q1:` line, a box's `q1 a.` or the writer's own `q1` all count.
 */
function namesQuestion(body: string, id: string): boolean {
  return body.split(/[^\p{L}\p{N}_]+/u).includes(id);
}

/**
 * Whether a writer asked for the question `id` to be asked again: a comment by someone who can
 * push, written strictly after `answer` was given, that names `id` as a whole word. The answer's
 * own comment lands at its time, so it never counts for itself; a comment the factory cannot place
 * in time does not count either, since dropping an answer needs a comment it can read. A comment
 * that quotes the whole status comment (`quotesWholeStatus()`) is skipped, as `answers.ts` skips
 * it for answers: its quote names every question, so counting it would reopen every answer at once.
 */
function reopenedBy(answer: BoardAnswer, id: string, comments: readonly WriterComment[]): boolean {
  const given = Date.parse(answer.at ?? answer.asked_at);
  return comments.some(
    (comment) =>
      !quotesWholeStatus(comment.body) &&
      Date.parse(comment.createdAt) > given &&
      namesQuestion(comment.body, id),
  );
}

/**
 * The answer a re-plan carries for `answer`: a writer's answer as it is, and a `recommended` one
 * only when the previous board was approved, as the `accepted` answer the approval gave it, by the
 * approver and at the approval time. Null when the answer may go: a recommendation no approval
 * settled, or no answer at all.
 */
function carriedAnswer(
  answer: BoardAnswer | undefined,
  approval: ApprovalRecord | null,
): BoardAnswer | null {
  if (answer === undefined) return null;
  if (answer.kind !== "recommended") return answer;
  if (approval === null) return null;
  return { ...answer, kind: "accepted", by: approval.by, at: approval.at };
}

/** A question and its answer as a settled entry: a settled question names no `tasks`. */
function settledEntry(question: BoardQuestion, answer: BoardAnswer): SettledEntry {
  return {
    id: question.id,
    text: question.text,
    options: question.options,
    recommended: question.recommended,
    ...(question.kind === undefined ? {} : { kind: question.kind }),
    answer,
  };
}

/** The smallest `qN` the previous board's questions, its settled list and the plan's do not use. */
function nextFreeId(input: QuestionCarryInput): string {
  const used = new Set<string>([
    ...input.previous.questions.map((question) => question.id),
    ...(input.previous.settled ?? []).map((entry) => entry.id),
    ...input.questions.map((question) => question.id),
  ]);
  for (let n = 1; ; n++) if (!used.has(`q${n}`)) return `q${n}`;
}

/** The carried questions, and the reasons the plan may not keep its answers as it asks them. */
interface QuestionCarry extends CarriedQuestions {
  errors: string[];
}

/**
 * What the new plan's questions and the previous board's answers make of a revision:
 * - an answered question the new plan does not re-ask moves onto the settled list, its answer
 *   with it, and out of `questions`, so the five open questions' cap counts only what is still
 *   open (#237 asked a sixth on a board that held five answered ones);
 * - an answered question the new plan re-asks in the same words moves onto the settled list too,
 *   answer and all, and out of `questions`, so a settled question stays settled and an answer is
 *   never asked again, whatever the planner returned;
 * - an answered question the new plan re-asks in other words drops its answer only when a writer's
 *   comment after the answer names it (`reopenedBy()`): then the settled entry goes and the new
 *   question is asked open. Without such a comment the answer stays, and `errors` refuses the
 *   reword, naming the next free id so the planner renames instead of colliding;
 * - a `recommended` answer no approval settled may always go: nobody chose it.
 * Every entry the carry writes names no `tasks`, one moved onto the list this round as much as one
 * carried from before: task ids do not survive a re-plan's renumbering, so `answersForTask()`
 * gives a settled question's answer to every task.
 */
function carryQuestions(input: QuestionCarryInput): QuestionCarry {
  const approval = input.approval ?? null;
  const comments = input.comments;
  const asked = new Map(input.questions.map((question) => [question.id, question]));
  const answers = new Map(input.previous.answers.map((answer) => [answer.question, answer]));
  const settled: SettledEntry[] = [];
  const held = new Set<string>();
  const answered: { question: BoardQuestion; answer: BoardAnswer }[] = [];

  // The settled entries stand, but for one a writer reopened with a reword: that one goes, and the
  // new question is asked open.
  for (const entry of input.previous.settled ?? []) {
    answered.push({ question: entry, answer: entry.answer });
    const question = asked.get(entry.id);
    if (question !== undefined && !sameWords(entry, question)) {
      if (reopenedBy(entry.answer, entry.id, comments)) continue;
      // The answer stands; `errors` refuses the reword.
    }
    settled.push(settledEntry(entry, entry.answer));
    held.add(entry.id);
  }

  // The previous board's open questions: an answer moves onto the settled list, whether the new plan
  // re-asks the question in the same words or does not re-ask it at all, so `questions` holds only
  // questions still open. Only a reword a writer's comment asked for reopens it (`reopenedBy()`):
  // then it is asked open, without its answer, and `errors` refuses every other reword.
  for (const question of input.previous.questions) {
    if (held.has(question.id)) continue;
    const answer = carriedAnswer(answers.get(question.id), approval);
    if (answer === null) continue;
    answered.push({ question, answer });
    const now = asked.get(question.id);
    if (now !== undefined && !sameWords(question, now)) {
      if (reopenedBy(answer, question.id, comments)) continue;
      // The answer stands; `errors` refuses the reword.
    }
    settled.push(settledEntry(question, answer));
    held.add(question.id);
  }

  const errors: string[] = [];
  for (const { question, answer } of answered) {
    const now = asked.get(question.id);
    if (now === undefined || sameWords(question, now)) continue;
    if (reopenedBy(answer, question.id, comments)) continue;
    errors.push(
      `${question.id}: is answered, but the re-plan asks it in other words, so its answer would go; keep the question as it was, or ask the new question as ${nextFreeId(input)} — unless a comment by someone who can push, after the answer, names ${question.id}`,
    );
  }
  if (settled.length > MAX_SETTLED) {
    errors.push(
      `${settled.length} questions would be settled, and a board holds ${MAX_SETTLED} at most; this direction has settled as many as it may, so a person must plan it again`,
    );
  }
  return {
    questions: input.questions.filter((question) => !held.has(question.id)),
    settled,
    errors,
  };
}

/**
 * The new revision's questions and settled list, as the plan step composes them (`input`): the
 * open questions are the plan's, less the ones the carry settled, and the settled list is the
 * previous board's answered questions, each whole with its answer, in the order the board held
 * them.
 */
export function carrySettled(input: QuestionCarryInput): CarriedQuestions {
  const { questions, settled } = carryQuestions(input);
  return { questions, settled };
}

/**
 * A board's questions and tasks, as `carryBoardErrors()` compares them: what a re-plan or an amend
 * must keep. A `Board` and a plan's `ValidPlan` are both this shape.
 */
export interface CarryBoardPlan {
  questions: CarryBoardQuestion[];
  tasks: CarryBoardTask[];
}

/** A question, as `carryBoardErrors()` compares it. */
export interface CarryBoardQuestion {
  id: string;
  text: string;
  options: Partial<Record<OptionLetter, string>>;
  recommended: string;
  kind?: string;
  tasks?: string[];
}

/** A task, as `carryBoardErrors()` compares it: its plan fields, and the builder it records. */
export interface CarryBoardTask {
  id: string;
  title: string;
  depends_on: string[];
  files: string[];
  changes?: string[];
  brief: string;
  done: string[];
  size: "S" | "M" | "L";
  build: string;
  merge: string;
}

/**
 * What `carryBoardErrors()` reads: the board to compare against, the tasks the feedback or the
 * `/plan` comment names, and what the merge records it changed.
 */
export interface CarryCheckInput {
  /**
   * The board to compare against: the re-plan's previous board, or an amend's approved board.
   */
  previous: CarryBoardPlan;
  /**
   * The tasks the feedback names, by id. A re-plan passes its feedback; an amend passes none, and
   * its record's `named` ids stand in for them.
   */
  feedback?: readonly { task: string }[];
  /** What the merge records it changed, which lets those tasks differ from the previous board's. */
  record: CarryRecord;
}

/** A question's fields, as `carryBoardErrors()` compares them: the words and options it asks. */
function questionFieldsOf(question: CarryBoardQuestion): string {
  return JSON.stringify([
    question.id,
    question.text,
    Object.entries(question.options).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    question.recommended,
    question.kind ?? null,
    question.tasks ?? null,
  ]);
}

/**
 * A task's fields, as `carryBoardErrors()` compares them: the plan's own, and the `build` and
 * `merge` the board records, so a task nobody touched keeps the builder it was published with.
 */
function planFieldsOf(task: CarryBoardTask): string {
  return JSON.stringify([
    task.title,
    task.depends_on,
    task.files,
    task.changes ?? null,
    task.brief,
    task.done,
    task.size,
    task.build,
    task.merge,
  ]);
}

/**
 * Why `plan`'s questions are not the ones `previous` keeps when a re-plan may not change them, or
 * an empty list: a dropped question, or a reworded one. `gone` is the set of task ids the re-plan
 * drops, which leave a question's `tasks` as `mergeCarry()` leaves them, so that change alone is
 * no reword. The comparison reads every field a question asks (`questionFieldsOf()`), the one
 * `carryBoardErrors()` has always used.
 */
function questionErrors(
  previous: readonly CarryBoardQuestion[],
  plan: readonly CarryBoardQuestion[],
  gone: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  for (const question of previous) {
    const after = plan.find((item) => item.id === question.id);
    if (after === undefined) {
      errors.push(
        `${question.id}: is a question on the previous board, but the re-plan drops it; a re-plan driven by feedback keeps the questions and answers it had, so an answered question is never lost`,
      );
      continue;
    }
    // A dropped task's id leaves the question's `tasks`, as `mergeCarry()` leaves it: any other
    // change to the question is one the feedback does not allow.
    const kept =
      question.tasks === undefined
        ? question
        : { ...question, tasks: question.tasks.filter((id) => !gone.has(id)) };
    if (questionFieldsOf(after) !== questionFieldsOf(kept)) {
      errors.push(
        `${question.id}: is reworded, but a re-plan driven by feedback keeps the previous board's questions and answers as they are`,
      );
    }
  }
  return errors;
}

/**
 * Why a merged board is not the re-plan its feedback allows, or an empty list: every task the
 * feedback does not name keeps the plan fields and builder it had, and only a named task may go;
 * the previous board's questions stay as they were, but for a dropped task's id leaving their
 * `tasks`, so an answered question is never dropped. Worded like the file cap's, so the fix round
 * knows what to hand back.
 *
 * An amend's check (`amendBoardErrors()`) reads it too, with the approved board as the previous
 * one and the record its amends have listed since: an untouched task is one no amend names, and a
 * task an earlier amend changed stays allowed to differ.
 */
export function carryBoardErrors(input: CarryCheckInput & { plan: CarryBoardPlan }): string[] {
  const { previous, feedback, record, plan } = input;
  // A task the record names, or lists as dropped, is one the merge was allowed to touch.
  const named = new Set([
    ...(feedback ?? []).map((item) => item.task),
    ...record.named,
    ...record.drops.map((drop) => drop.id),
  ]);
  const followOns = new Set(record.follow_ons.map((followOn) => followOn.id));
  const added = new Set(record.adds.map((add) => add.id));
  const merged = new Map(plan.tasks.map((task) => [task.id, task]));
  const errors: string[] = [];
  for (const task of previous.tasks) {
    const after = merged.get(task.id);
    if (after === undefined) {
      if (!named.has(task.id)) {
        errors.push(
          `${task.id}: is dropped, but no task feedback on the previous board names it; a re-plan driven by feedback drops only a task the feedback names, so this is a broader change, which needs plan: run on the issue`,
        );
      }
      continue;
    }
    if (planFieldsOf(task) === planFieldsOf(after)) continue;
    if (named.has(task.id) || followOns.has(task.id)) continue;
    errors.push(
      `${task.id}: changes, but no task feedback on the previous board names it and the carry record lists no follow-on for it; a re-plan driven by feedback changes only a task its feedback names or one hop from one, and a broader change needs plan: run`,
    );
  }
  for (const task of plan.tasks) {
    if (previous.tasks.some((before) => before.id === task.id)) continue;
    if (!added.has(task.id)) {
      errors.push(
        `${task.id}: is added, but the carry record lists no add for it; a re-plan driven by feedback adds only a task it gave a reason for`,
      );
    }
  }
  const gone = new Set(
    previous.tasks.filter((task) => !merged.has(task.id)).map((task) => task.id),
  );
  errors.push(...questionErrors(previous.questions, plan.questions, gone));
  return errors;
}

/**
 * A committed `board.json`'s text, as an amend's check reads it: the plan fields
 * `carryBoardErrors()` compares, its answers and direction pin as JSON text with sorted keys, and
 * its amend record. It needs no policy, so the approval's reader checks an amend without one.
 */
export interface CarryBoardView {
  /** The board's questions and tasks, as `carryBoardErrors()` compares them. */
  plan: CarryBoardPlan;
  /** Its `answers`, as JSON: an amend keeps the answers the board was approved with. */
  answers: string;
  /** Its `direction` pin, as JSON: an amend keeps the pin its approval was given for. */
  direction: string;
  /** Its amend record, cumulative since the approval, oldest first. */
  amend: AmendEntry[];
}

const boardViewSchema = z.object({
  questions: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      options: z.record(z.string(), z.string()),
      recommended: z.string(),
      kind: z.string().optional(),
      tasks: z.array(z.string()).optional(),
    }),
  ),
  tasks: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      depends_on: z.array(z.string()),
      files: z.array(z.string()),
      changes: z.array(z.string()).optional(),
      brief: z.string(),
      done: z.array(z.string()),
      size: z.enum(["S", "M", "L"]),
      build: z.string(),
      merge: z.string(),
    }),
  ),
  answers: z.unknown(),
  direction: z.unknown(),
  amend: z.array(amendEntrySchema).optional(),
});

/**
 * A committed `board.json`'s text as `CarryBoardView`, or null when it is not a board. Loose on
 * purpose: it reads the fields an amend's check compares and nothing else, so the check needs no
 * policy and no run, and a board that fails `checkBoard()` is refused there, not here.
 */
export function carryBoardView(text: string): CarryBoardView | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = boardViewSchema.safeParse(json);
  if (!parsed.success) return null;
  const { questions, tasks, answers, direction, amend } = parsed.data;
  return {
    plan: { questions, tasks },
    answers: stableJson(answers),
    direction: stableJson(direction),
    amend: amend ?? [],
  };
}

/**
 * The ids an approved board's amend record lists, as one carry record: every task the amends since
 * the approval changed, added or dropped, with the reason the first amend that named it gave. The
 * record is cumulative, so a task an earlier amend changed is still allowed to differ from the
 * approved board after a later one, and the ids it lists are the ids the board has used.
 */
export function amendCarry(entries: readonly AmendEntry[]): CarryRecord {
  const named: string[] = [];
  const followOns = new Map<string, string>();
  const adds = new Map<string, string>();
  const drops = new Map<string, string>();
  for (const entry of entries) {
    for (const id of entry.record.named) if (!named.includes(id)) named.push(id);
    for (const followOn of entry.record.follow_ons) {
      if (!followOns.has(followOn.id)) followOns.set(followOn.id, followOn.reason);
    }
    for (const add of entry.record.adds) if (!adds.has(add.id)) adds.set(add.id, add.reason);
    for (const drop of entry.record.drops) {
      if (!drops.has(drop.id)) drops.set(drop.id, drop.reason);
    }
  }
  const listed = (ids: ReadonlyMap<string, string>) =>
    [...ids].map(([id, reason]) => ({ id, reason }));
  return { named, follow_ons: listed(followOns), adds: listed(adds), drops: listed(drops) };
}

/**
 * Why `tip`, the `board.json` text at an approved board branch's tip, is not the approved board
 * `approved` plus the amends the tip's own record lists, or an empty list: its questions, its
 * answers and its direction pin are as they were approved, and every task the cumulative record
 * does not name keeps the plan fields and builder it was approved with (`carryBoardErrors()`, with
 * the approved board as the previous one). The summary, the amend record and the `/plan` mark may
 * change; a task an earlier amend changed stays listed, so a second amend does not make the first
 * one's task look changed.
 */
export function amendBoardErrors(approved: string, tip: string): string[] {
  const before = carryBoardView(approved);
  const after = carryBoardView(tip);
  if (before === null || after === null) return [`${BOARD_FILE} is not a board`];
  const errors = carryBoardErrors({
    previous: before.plan,
    record: amendCarry(after.amend),
    plan: after.plan,
  });
  if (after.direction !== before.direction) {
    errors.push("the direction pin changed: an amend keeps the pin its approval was given for");
  }
  if (after.answers !== before.answers) {
    errors.push("the answers changed: an amend keeps the answers the board was approved with");
  }
  return errors;
}

/** What one amend changed, as the run that published it read the `/plan` comment. */
export interface AmendInput {
  /** The `/plan` comment's id. */
  comment: number;
  /** Its author's login. */
  by: string;
  /** The amend run that published it. */
  run: string;
  /** The task the comment names: the edited or the dropped one; null for an add. */
  task: string | null;
  /** The checked output of the amend's planner turn (`checkCarry()`), or a drop made in code. */
  carry: CarryPlan;
  /** The highest `/plan` comment id handled once this amend is published. */
  readThrough: number;
}

/**
 * The board an amend publishes: the previous board with the checked output's changed tasks, its
 * add or its drop applied (`mergeCarry()`), and everything else as it was. It keeps the previous
 * board's `direction`, `base_sha`, `plan_run` and `planned_at`, so the direction pin its approval
 * was given for stands, and the previous board's `carry` record, which is the last re-plan's. Its
 * own record goes on the cumulative `amend` list, after the earlier amends', with the comment, its
 * author and the run, and `plans_read_through` advances to `readThrough`. It keeps the previous
 * board's `comments` and `comments_read_through` as they were: `mergeCarry()` gets no feedback and
 * no read point, so an amend never moves the comment mark, which belongs to the plan runs. `task`
 * names the task the comment names, so the record lists it; an add names none, so it changes no
 * other task.
 */
export function mergeAmend(input: {
  previous: Board;
  policy: RepoPolicy;
  amend: AmendInput;
}): Board {
  const { previous, policy, amend } = input;
  const merged = mergeCarry({
    previous,
    feedback: [],
    carry: amend.carry,
    policy,
    // The previous board's own mark and pin: an amend never takes a run's.
    run: {
      plan_run: previous.plan_run,
      planned_at: previous.planned_at,
      base_sha: previous.base_sha,
      direction: previous.direction,
    },
  });
  const amended: Board = {
    ...merged,
    amend: [
      ...(previous.amend ?? []),
      {
        comment: amend.comment,
        by: amend.by,
        run: amend.run,
        record: carryRecord(amend.carry, amend.task === null ? [] : [amend.task]),
      },
    ],
    plans_read_through: amend.readThrough,
  };
  if (previous.carry === undefined) delete amended.carry;
  else amended.carry = previous.carry;
  // The board's own kind and the last re-plan's what-changed list stand too: an implement, bug or
  // bump board keeps the `source` its checks read, and an amend is no re-plan.
  if (previous.source !== undefined) amended.source = previous.source;
  if (previous.what_changed !== undefined) amended.what_changed = previous.what_changed;
  return amended;
}

/**
 * Why the plan drops an answer it may not, or an empty list: an answered question — a writer's
 * answer, or a `recommended` one the approval record settled — whose answer the new plan would
 * lose by asking the question in other words without a comment by someone who can push, written
 * after the answer, that names it. A `recommended` answer with no approval record may always go,
 * and a settled list the carry would grow past `MAX_SETTLED` is refused too, never silently cut.
 * The check is the carry's own error list (`carryQuestions()`), so a plan it passes is one
 * `carrySettled()` keeps every answer of; it runs whether or not the issue's title and body
 * changed, since a rewritten direction loses an answer just the same.
 */
export function droppedAnswerErrors(input: QuestionCarryInput): string[] {
  return carryQuestions(input).errors;
}
