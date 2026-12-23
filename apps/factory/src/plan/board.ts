/**
 * A plan's board: what the planner returns (`planOutputSchema`), the checks it must pass
 * (`validatePlan()`), and `board.json`, the file the factory commits to `factory/plan-<n>`.
 * Pure, so it is unit-tested. The planner never sets who builds or merges a task; the factory
 * does, from the repository's policy.
 */
import { z } from "zod";
import { normalizePath, patternError, touchesPattern, type RepoPolicy } from "../policy.ts";
import { DRAFT_PREFIX, PLANNED_SKILLS_PREFIX, TRIAGE_FORBIDDEN_PREFIXES } from "../protected.ts";
import { changesOutsideArea } from "./count.ts";
import { parseStatus, type BuildStatus } from "./status.ts";

/** Most tasks in a plan. */
export const MAX_TASKS = 12;
/** Most file patterns in one task's area, and most paths in its `changes` list. */
export const MAX_TASK_PATTERNS = 20;
/**
 * Most files one task's area may match at the commit the planner read: the task's size proxy. An
 * ordinary task names one agent's directory or a few files (this repository's planning areas run
 * to about 30 files, `apps/factory/src/plan/` among them); a task that names a package's whole
 * `src/` (over 160 files here) is not one build's work, which is what #43's t05, the wiring task,
 * was, and it failed twice. `validatePlan()` refuses a count over it when the plan run passes the
 * counts; a board checked without them (`checkBoard()`) passes as it did before.
 */
export const MAX_TASK_FILES = 40;
/** Most questions in a plan. */
export const MAX_QUESTIONS = 5;
/** Most design questions a questions revision asks in one round. */
export const MAX_DESIGN_QUESTIONS = 3;
/**
 * Most questions rounds one direction gets: a tasks run that finds a new design question may
 * publish a second questions revision, and the third time it recommends and plans.
 */
export const MAX_QUESTION_ROUNDS = 2;
/** Most lines in a questions revision's outline. */
export const MAX_OUTLINE = 12;
/** Most characters of one outline line. */
const MAX_OUTLINE_CHARS = 300;
/** The plan's size cap, as JSON, in UTF-8 bytes. */
export const MAX_PLAN_BYTES = 64 * 1024;
/** Most errors `validatePlan()` lists, so a broken plan's comment stays readable. */
const MAX_ERRORS = 30;

/** Most characters of an Other answer; a longer one is ignored with a note. */
export const MAX_ANSWER_CHARS = 2000;

/**
 * Most characters of a re-plan's reason for one task it added, dropped or changed: the planner's
 * own words, which the status comment's Plan changes section shows on the task's line.
 */
export const MAX_CHANGE_REASON_CHARS = 160;

/** Most pieces of task feedback a board holds while it waits for its re-plan. */
export const MAX_FEEDBACK = 20;

/**
 * Most settled questions a board holds. Per q1 = a, each approval settles up to `MAX_QUESTIONS`
 * recommendations, and #237 was at six already. 16 covers a direction that settles two rounds of
 * design questions (`MAX_DESIGN_QUESTIONS` + `MAX_DESIGN_QUESTIONS`), a tasks board's five open
 * questions and one approval's five recommendations (6 + 5 + 5). The status comment shows as many
 * as the room it has left holds and links the board page for the rest (`settledLines()`), and the
 * plan step refuses a plan whose carried settled list plus its open questions pass the cap: the
 * cap is a stop with a clear error, never a silent drop.
 */
export const MAX_SETTLED = 16;

/**
 * Most characters of a pick's `value`: the value the planner picked for an open ask it could not
 * ask about. Each cap is a stop with a clear error, never a silent drop (`validatePlan()`,
 * `checkPicks()`), and the planner's schema describes it.
 */
export const MAX_PICK_VALUE_CHARS = 100;
/** Most characters of a pick's `follows`: the ask it picks for, in the direction. */
export const MAX_PICK_FOLLOWS_CHARS = 200;
/** Most characters of a pick's `reason`: why the planner picked that value. */
export const MAX_PICK_REASON_CHARS = 200;

/**
 * Most writer comments a board records an outcome for. A plan run records one entry per comment it
 * reads, up to `MAX_BOARD_COMMENTS`, and drops the oldest first, so a new comment never loses its
 * outcome: 8 would drop the outcomes of comments the planner still reads (the #261 case this
 * record exists to stop), and #237 alone had more than 10 fix comments in one round. The status
 * comment shows only the newest 8, so the cap's cost is `board.json`'s size alone.
 */
export const MAX_BOARD_COMMENTS = 100;

/**
 * Most characters of a comment record's reason: a `declined` or `not read` outcome says why in one
 * sentence, as a carry re-plan's reasons do (`MAX_CARRY_REASON_CHARS`).
 */
export const MAX_COMMENT_REASON_CHARS = 200;

/** The letters a question's options take, in order. */
export const OPTION_LETTERS = ["a", "b", "c", "d"] as const;
export type OptionLetter = (typeof OPTION_LETTERS)[number];

/** Keys under which a model labels an option object with its letter, not its text. */
const OPTION_LETTER_KEYS = ["letter", "id", "key"];
/** Keys under which a model puts an option object's text, in the order they are tried. */
const OPTION_TEXT_KEYS = ["text", "label", "option", "title", "value"];
/** Keys under which a model explains an option, in the order they are tried. */
const OPTION_DETAIL_KEYS = ["description", "detail"];

/**
 * An option as the planner returned it, made its text: a string as it is, or an object (Workers
 * AI's models send `{ "letter": "a", "text": "..." }` and the like, whatever the schema says) by
 * its first string under `OPTION_TEXT_KEYS`, followed by `: ` and its first string under
 * `OPTION_DETAIL_KEYS` when it has one. An object with no such text, or whose letter is not
 * `letter`, its place in the list, is left as it was, as is anything else, so the schema refuses
 * it as before: `recommended` names an option by its place.
 */
export function optionText(option: unknown, letter: OptionLetter | undefined): unknown {
  if (typeof option !== "object" || option === null || Array.isArray(option)) return option;
  const fields = new Map<string, unknown>(Object.entries(option));
  const first = (keys: string[]) =>
    keys.map((key) => fields.get(key)).find((value) => typeof value === "string") as
      | string
      | undefined;
  const labels = OPTION_LETTER_KEYS.map((key) => fields.get(key));
  const lettered = labels.some((value) => typeof value === "string" && /^[a-z]$/i.test(value));
  const own = labels.some((value) => typeof value === "string" && value.toLowerCase() === letter);
  if (lettered && !own) return option;
  const text = first(OPTION_TEXT_KEYS);
  if (text === undefined) return option;
  const detail = first(OPTION_DETAIL_KEYS);
  return detail === undefined ? text : `${text}: ${detail}`;
}

/** A question's options, each made its text by `optionText()`; the model sees strings. */
const planOptions = z.preprocess(
  (options) =>
    Array.isArray(options)
      ? options.map((option, index) => optionText(option, OPTION_LETTERS[index]))
      : options,
  z.array(z.string()),
);

/**
 * One task as the planner returns it. Loose on purpose, like the plan: a task that breaks a limit
 * comes back from `validatePlan()` with its errors, which the planner gets one chance to fix,
 * instead of failing the prompt step. A carry re-plan returns the same fields for the tasks it
 * changes and adds, so it shares this shape.
 */
export const planTaskOutput = z.object({
  id: z.string().describe("t01, t02, ... in order"),
  title: z.string().describe("At most 100 characters: what the task delivers"),
  depends_on: z
    .array(z.string())
    .describe("Ids of the tasks that must land before this one starts"),
  files: z
    .array(z.string())
    .describe(
      "The task's file area: 1 to 20 path patterns, relative to the repository root. A directory ends in `/`; `*` and `?` match within a segment, and `**` (a whole segment) any number of segments",
    ),
  changes: z
    .array(z.string())
    .optional()
    .describe(
      "The files this task's build will create or edit: at most 20 paths, relative to the repository root. A path that names a file at the commit, by its full path or by the relative form a brief uses (`build/builder.ts` for `apps/factory/src/build/builder.ts`), must lie in the task's area; one that names no file is a file the task creates, and is fine. Leave it out when unsure",
    ),
  brief: z
    .string()
    .describe(
      "Markdown: the problem, and what to read first. No cap of its own, but every brief shares the plan's 64 KiB of JSON, so keep briefs to what the implementer needs. The status comment does not show briefs; the board page does",
    ),
  done: z.array(z.string()).describe("1 to 8 checkable conditions, each at most 300 characters"),
  size: z.enum(["S", "M", "L"]).describe("S: under an hour; M: a few hours; L: a day or more"),
});

/**
 * The planner's outcome for one writer comment, as `planOutputSchema` and `questionsOutputSchema`
 * ask for it: what the run did with the comment, and the detail its kind holds. Loose, like the
 * rest of the plan: `checkPlan()` and `checkQuestions()` refuse an outcome that does not hold
 * together (`commentOutcomeProblem()`), so the planner gets one chance to fix it.
 */
export const commentOutcomeOutput = z.object({
  comment: z.number().describe("The id of the issue comment this outcome is about"),
  outcome: z
    .enum(["applied", "declined", "not read"])
    .describe(
      "applied when the plan does what the comment asks; declined when you read it and the plan does not; not read when you did not read it",
    ),
  tasks: z
    .array(z.string())
    .optional()
    .describe("applied: the tasks the comment changed, by id; empty when it changed none"),
  direction: z
    .boolean()
    .optional()
    .describe("applied: true when the comment changed what the plan is for, not a task"),
  reason: z
    .string()
    .optional()
    .describe(
      `declined or not read: why, at most ${MAX_COMMENT_REASON_CHARS} characters (a longer one is refused)`,
    ),
});

/** The planner's outcome for one writer comment, as the plan or questions round returned it. */
export type CommentOutcomeOutput = z.infer<typeof commentOutcomeOutput>;

/** The comment outcome field both planner outputs carry, one per writer comment the run read. */
const commentOutcomeField = z
  .array(commentOutcomeOutput)
  .optional()
  .describe(
    "One outcome per writer comment you read: what you did with it. Every comment the previous board does not record needs one: on a first plan every comment, on a re-plan every comment after the previous board's mark it has no outcome for, and every comment whose text changed since the board recorded it. Leave it out only when no comment needs one",
  );

/**
 * What the planner returns. Loose on purpose: a plan that breaks a limit comes back from
 * `validatePlan()` with every error, which the planner gets one chance to fix, instead of failing
 * the prompt step.
 */
export const planOutputSchema = z.object({
  summary: z
    .string()
    .describe(
      "Markdown, at most 600 characters (2000 is refused): the goal and the approach in a short paragraph. The task table follows it, so no task list, file list or per-task detail",
    ),
  tasks: z.array(planTaskOutput).describe(`1 to ${MAX_TASKS} tasks`),
  picks: z
    .array(
      z.object({
        id: z
          .string()
          .describe(
            "p1, p2, ...; a new pick takes an id no pick on the previous board used, and ids never restart at p1",
          ),
        task: z.string().describe("The id of the plan's task the pick is for"),
        value: z
          .string()
          .describe(
            `At most ${MAX_PICK_VALUE_CHARS} characters: the value you picked for the open ask`,
          ),
        follows: z
          .string()
          .describe(
            `At most ${MAX_PICK_FOLLOWS_CHARS} characters: the ask it follows from, in the direction`,
          ),
        reason: z
          .string()
          .describe(`At most ${MAX_PICK_REASON_CHARS} characters: why you picked this value`),
      }),
    )
    .optional()
    .describe(
      "Every value you picked for an open ask you could not ask about: a pick is answered by a quote-reply, and the plan is planned again. Ask a question when you can, and record a pick when you cannot. No count cap: the plan's 64 KiB and the status comment's budget bound them",
    ),
  questions: z
    .array(
      z.object({
        id: z.string().describe("q1, q2, ...; a new question takes an id no settled entry uses"),
        text: z.string().describe("At most 1000 characters: the decision a maintainer must make"),
        options: planOptions.describe(
          "2 to 4 options, each a plain string of at most 300 characters, not an object; the factory letters them a, b, c, d in order",
        ),
        recommended: z.enum(OPTION_LETTERS).describe("The letter of the option you recommend"),
        kind: z
          .enum(["design", "detail"])
          .optional()
          .describe(
            "design when a different option would give a different task list (different tasks, areas or dependencies), so it is asked before any task is planned; detail when the options only change how a task does its work. Absent reads as detail",
          ),
        tasks: z
          .array(z.string())
          .optional()
          .describe(
            "A detail question's tasks, by id: the tasks whose work its answer changes. A design question names none",
          ),
      }),
    )
    .describe(`At most ${MAX_QUESTIONS} questions that block the plan; empty if none`),
  out_of_scope: z
    .array(z.string())
    .describe("At most 10 items, each at most 300 characters: what the plan leaves out"),
  changes: z
    .array(
      z.object({
        id: z.string().describe("The id of a task this re-plan added, dropped or changed"),
        reason: z
          .string()
          .describe(
            `At most ${MAX_CHANGE_REASON_CHARS} characters: why this task was added, dropped or changed`,
          ),
      }),
    )
    .optional()
    .describe(
      "On a re-plan: one entry for each task you add, drop or change since the board you read, with your reason. A writer reads these lines on the status comment. Leave it out on a first plan",
    ),
  comments: commentOutcomeField,
});

export type PlanOutput = z.infer<typeof planOutputSchema>;

/**
 * What the planner returns from the questions step, before it plans any task: the plan's summary,
 * the design questions its task list depends on (`MAX_DESIGN_QUESTIONS` at most), and an outline of
 * the tasks it expects to plan once they are answered (`MAX_OUTLINE` lines at most). Loose like
 * `planOutputSchema`, so a round that breaks a limit comes back from `validateQuestions()` with
 * every error, which the planner gets one chance to fix, instead of failing the prompt step. A
 * round with no design question is valid: the run goes on to the tasks in the same conversation.
 */
export const questionsOutputSchema = z.object({
  summary: z
    .string()
    .describe(
      "Markdown, at most 600 characters (2000 is refused): the plan's goal and approach in a short paragraph, which the questions revision shows",
    ),
  questions: z
    .array(
      z.object({
        id: z.string().describe("q1, q2, ...; a new question takes an id no settled entry uses"),
        text: z.string().describe("At most 1000 characters: the decision a maintainer must make"),
        options: planOptions.describe(
          "2 to 4 options, each a plain string of at most 300 characters, not an object; the factory letters them a, b, c, d in order",
        ),
        recommended: z.enum(OPTION_LETTERS).describe("The letter of the option you recommend"),
      }),
    )
    .describe(
      `At most ${MAX_DESIGN_QUESTIONS} design questions, the ones whose answer changes the task list; empty when the plan needs none`,
    ),
  outline: z
    .array(z.string())
    .describe(
      `Up to ${MAX_OUTLINE} one-line strings of at most 300 characters: the tasks you expect to plan once the questions are answered`,
    ),
  comments: commentOutcomeField,
});

export type QuestionsOutput = z.infer<typeof questionsOutputSchema>;

/** A task on the board: the planner's, plus who builds and merges it, set by the factory. */
export interface BoardTask {
  id: string;
  title: string;
  depends_on: string[];
  files: string[];
  /**
   * The files the task's build creates or edits, as the planner named them: at most
   * `MAX_TASK_PATTERNS` paths, each of a file that exists at the commit the plan read or one the
   * build creates. The plan run checks that every one that exists lies in `files`
   * (`validatePlan()`); absent on every board planned before it was asked for.
   */
  changes?: string[];
  brief: string;
  done: string[];
  size: "S" | "M" | "L";
  /**
   * `person` when the area may touch a path the factory never pushes, `draft` when it lies within
   * `.github/`, where the factory posts the change as a diff for a person to apply (`buildBy()`).
   */
  build: "factory" | "person" | "draft";
  /** Always `person` in M1: no merge rule for planned tasks exists yet. */
  merge: "person";
}

export interface BoardQuestion {
  id: string;
  text: string;
  options: Partial<Record<OptionLetter, string>>;
  recommended: OptionLetter;
  /**
   * `design` when a different option would give a different task list (different tasks, areas or
   * dependencies), so it is asked before any task is planned; `detail` when the options change
   * only how a task does its work. Absent reads as `detail`, as on every board planned before
   * questions had a kind.
   */
  kind?: "design" | "detail";
  /**
   * A detail question's tasks, by id: the tasks whose work its answer changes. A design question
   * names none. Checked only when present, so a board planned before this field stays valid.
   */
  tasks?: string[];
}

/**
 * The answer a writer gave a pick: the text they wrote (at most `MAX_ANSWER_CHARS` characters),
 * who wrote it and when, and the comment it came on. The answer run fills it; the planner never
 * does.
 */
export interface PickAnswer {
  text: string;
  by: string;
  at: string;
  comment: number;
}

/**
 * One value the planner picked for an open ask it could not ask about: what it picked (`value`),
 * the ask it follows from in the direction (`follows`) and why that value (`reason`), each within
 * its cap (`MAX_PICK_VALUE_CHARS`, `MAX_PICK_FOLLOWS_CHARS`, `MAX_PICK_REASON_CHARS`). A pick is
 * answered by a quote-reply, and the plan is planned again. There is no cap on how many a plan
 * holds: the plan's `MAX_PLAN_BYTES` and the status comment's budget are the only bounds.
 *
 * The planner returns a pick with its own five fields; on `board.json` a pick holds the
 * `asked_at` the plan run stamps when it publishes it (as it stamps a question's answer), and the
 * writer's `answer` once the answer run fills one. `checkPicks()` holds a board's pick to both,
 * but a board published from the plan's own picks holds them before that stamp, so a pick may
 * have no `asked_at`.
 */
export interface PlanPick {
  /**
   * `p1`, `p2`, ...: a new pick takes an id no pick on the previous board used, and ids never
   * restart at `p1`.
   */
  id: string;
  /** The id of the plan's task the pick is for; an answered pick may name one the board dropped. */
  task: string;
  /** What the planner picked, at most `MAX_PICK_VALUE_CHARS` characters. */
  value: string;
  /** The ask the pick follows from, at most `MAX_PICK_FOLLOWS_CHARS` characters. */
  follows: string;
  /** Why this value, at most `MAX_PICK_REASON_CHARS` characters. */
  reason: string;
  /** When the plan run first published the pick, as a question's answer holds it. */
  asked_at?: string;
  /** The answer a writer gave it; absent while the pick is open. */
  answer?: PickAnswer;
}

/** A plan that passed `validatePlan()`, as the board holds it. */
export interface ValidPlan {
  summary: string;
  questions: BoardQuestion[];
  out_of_scope: string[];
  tasks: BoardTask[];
  /**
   * On a re-plan, the planner's reason for each task it added, dropped or changed
   * (`PlanOutput.changes`), which `boardChanges()` stores in `what_changed`. Absent on a first
   * plan, and on a plan that gave none.
   */
  changes?: ChangeReason[];
  /**
   * The values the planner picked for the open asks it could not ask about, each `PlanPick`. Absent
   * when it picked none, as every plan did before the list existed.
   */
  picks?: PlanPick[];
}

/**
 * The recorded answer to a question, one per question, in the questions' order:
 * - `recommended`: the planner's recommendation, which every question starts with;
 * - `option`: a writer ticked option `option` in the status comment;
 * - `accepted`: a writer ticked the plan box, taking the recommendation `option` for this
 *   question, with their login as `by`;
 * - `other`: a writer quote-replied the question with `text` (comment `comment`).
 * `by` and `at` name the writer and when they answered (null for `recommended`). `asked_at` is
 * when the question was first asked in these words; a quote-reply older than it is stale.
 */
export interface BoardAnswer {
  question: string;
  asked_at: string;
  kind: "recommended" | "option" | "accepted" | "other";
  option: OptionLetter | null;
  text: string | null;
  by: string | null;
  at: string | null;
  comment: number | null;
}

/**
 * One answered question, whole, on `board.json`'s `settled` list: the question as it was asked
 * and the answer a writer gave it. The entry is flat, so the answer check reads it as a question
 * with its answer (`settledAnswerErrors()`), and the website's question view shows it as it shows
 * an open one. It names no `tasks`: a settled question is asked before any task it would change,
 * so its answer is given to every task (`answersForTask()`).
 */
export interface SettledEntry {
  id: string;
  text: string;
  options: Partial<Record<OptionLetter, string>>;
  recommended: OptionLetter;
  /** The question's kind, as `BoardQuestion` holds it; absent reads as `detail`. */
  kind?: "design" | "detail";
  answer: BoardAnswer;
}

/**
 * A writer's feedback on a task: the text they wrote below a quote of its `Task tNN:` line
 * (comment `comment`, by `by` at `at`), on the board revision `revision`, whose task `task` it is
 * about. It waits on the board for the re-plan that the same run starts, which gets it with the
 * previous board; the new board starts with none. When the quote was of one done item's line
 * (`Task tNN done M:`), `item` is that item's number: the feedback is about that item alone.
 */
export interface BoardFeedback {
  task: string;
  /** The done item's number, 1 to the task's `done` length, when the quote named one. */
  item?: number;
  text: string;
  by: string;
  at: string;
  comment: number;
  revision: string;
}

/**
 * What a run did with one writer comment, on `board.json`'s `comments` list:
 * - `applied`: the plan does what the comment asks — the tasks it changed, by id (empty when it
 *   changed none), and `direction` when it changed what the plan is for rather than a task;
 * - `declined`: the run read it and the plan does not do what it asks, for `reason` (at most
 *   `MAX_COMMENT_REASON_CHARS` characters);
 * - `not read`: the run left it unread, for the factory's `reason` (the same cap).
 */
export type CommentOutcome =
  | { kind: "applied"; tasks: string[]; direction: boolean }
  | { kind: "declined"; reason: string }
  | { kind: "not read"; reason: string };

/** One writer comment as a run read it: its id, its author's login, and its body's hash. */
export interface ReadComment {
  id: number;
  by: string;
  /** SHA-256, in hex, of the body the run read. */
  sha256: string;
}

/**
 * One writer comment on `board.json`'s `comments` list: the comment as the run read it, and what
 * the run did with it. The hash is the body's, so a comment edited after the run read it no longer
 * matches its record, and the next run reads it as new.
 */
export interface BoardComment extends ReadComment {
  outcome: CommentOutcome;
}

/**
 * What a re-plan driven by task feedback changed in the board it merged into, for the renders that
 * show what changed (`mergeCarry()`): the named tasks it changed or dropped, the follow-ons it
 * changed with the planner's reason, and the tasks it added or dropped, each with its reason.
 */
export interface CarryRecord {
  /** The tasks the feedback names that the re-plan changed or dropped, by id. */
  named: string[];
  /** The tasks it changed that the feedback does not name, one hop from a named task, and why. */
  follow_ons: { id: string; reason: string }[];
  /** The tasks it added, and why. */
  adds: { id: string; reason: string }[];
  /** The tasks it dropped, and why. */
  drops: { id: string; reason: string }[];
}

/**
 * One amend of an approved board, as `board.json` records it: the `/plan` comment that asked for
 * it, its author, the amend run that published it, and what it changed. The board's `amend` list is
 * cumulative since the approval (`mergeAmend()`), so a task an earlier amend changed stays listed
 * after a later one, and the ids the list names are the ids the board has used.
 */
export interface AmendEntry {
  /** The `/plan` comment's id. */
  comment: number;
  /** The comment's author's login. */
  by: string;
  /** The amend run that published it. */
  run: string;
  /** What it changed, in the shape a re-plan's `carry` record has. */
  record: CarryRecord;
}

/**
 * The plan fields of a task that the what-changed list compares, in the order it names them. A
 * task is paired with the previous board's by its id, so an id that changed shows as one task
 * dropped and another added.
 */
export const TASK_CHANGE_FIELDS = [
  "title",
  "size",
  "files",
  "changes",
  "brief",
  "done",
  "depends_on",
] as const;
export type TaskChangeField = (typeof TASK_CHANGE_FIELDS)[number];

/**
 * What a tasks re-plan changed since the board it read, field by field, for the status comment's
 * list: `boardChanges()` works it out in the run that has both boards, and every later render
 * shows it as stored (`Board.what_changed`), so an approval or an answer run shows the same list.
 * A plain text compare of the two boards would show a whole brief as changed, which is no use.
 */
export interface BoardChanges {
  /** The board revision the re-plan read: the previous side of the compare link. */
  previous_sha: string;
  /** Whether the plan's summary changed. */
  summary: boolean;
  /** Each task that changed, by id, with the fields that differ, in `TASK_CHANGE_FIELDS` order. */
  tasks: { id: string; fields: TaskChangeField[]; reason?: string }[];
  /** The tasks the re-plan added, by id and title, in the new board's order. */
  added: { id: string; title: string; reason?: string }[];
  /** The tasks the re-plan dropped, by id and title, in the previous board's order. */
  dropped: { id: string; title: string; reason?: string }[];
  /**
   * On a carry, the dropped task ids `mergeCarry()` removed from the carried questions'
   * `tasks`, by question. A full re-plan writes its questions itself, so its question changes are
   * not this list's.
   */
  questions: { id: string; removed: string[] }[];
  /** On a carry, the follow-ons the re-plan changed, and the planner's reason for each. */
  follow_ons: { id: string; reason: string }[];
}

/**
 * A re-plan's reason for one task it added, dropped or changed: the planner's own words, at most
 * `MAX_CHANGE_REASON_CHARS`, which the status comment's Plan changes section shows and `board.json`
 * keeps on the task's row of `what_changed`.
 */
export interface ChangeReason {
  /** The task's id: one the re-plan changed, added, or dropped. */
  id: string;
  reason: string;
}

/** The direction issue a plan was made from, pinned by a hash of its title and body. */
export interface DirectionPin {
  title: string;
  /** SHA-256, in hex, of `directionText()`. */
  sha256: string;
  updated_at: string;
}

/** `board.json`. */
export interface Board extends ValidPlan {
  version: 1;
  repo: string;
  issue: number;
  direction: DirectionPin;
  /** The default branch's head the planner read. */
  base_sha: string;
  plan_run: string;
  planned_at: string;
  /**
   * `questions` on a questions revision: it asks its design questions and plans no tasks yet, so
   * `tasks` is empty and the factory plans them once they are answered. Absent on a tasks
   * revision, which is every board planned before questions had a phase.
   */
  phase?: "questions";
  /**
   * On a questions revision, 1 or 2 (`MAX_QUESTION_ROUNDS`): which round of questions this is. On
   * a tasks revision, the rounds the direction has had so far, carried from the revision it was
   * planned on (`carriedQuestionsRound()`), so the cap counts per direction, not per tasks
   * revision; absent when it has had none.
   */
  questions_round?: 1 | 2;
  /**
   * On a questions revision: up to `MAX_OUTLINE` one-line strings of the planner's outline of
   * the work the questions decide, shown as data.
   */
  outline?: string[];
  /** The answers to `questions`, which `plan: approved` approves with the tasks. */
  answers: BoardAnswer[];
  /**
   * The questions this direction has settled: each answered question whole, with its answer, out
   * of `questions` and `answers`, and outside their caps (at most `MAX_SETTLED` of them). A
   * settled question is never in `questions`, so `answers` keeps one answer per open question
   * only. Absent on a board that has settled none, as every board had before the list existed.
   */
  settled?: SettledEntry[];
  /**
   * The values the planner picked for open asks it could not ask about, each with when it was
   * asked, once the plan run has stamped it, and the answer a writer gave it (`PlanPick`, checked
   * by `checkPicks()`). There is no count cap: the plan's `MAX_PLAN_BYTES` and the status
   * comment's budget are the only bounds.
   * Absent on a board that picked none, as every board did before the list existed.
   */
  picks?: PlanPick[];
  /**
   * Whether answers were recorded after the tasks were planned, so the board waits for the
   * re-plan that the same run starts. Such a board is never approved.
   */
  replan: boolean;
  /** The highest issue comment id an answer run has read for quote-replies. */
  answers_read_through: number;
  /**
   * The issue comment id up to which every writer comment a run read has an outcome, like
   * `answers_read_through`: a comment at or below it is one a run has read, and one above it is
   * new to the next run unless `comments` records it (`commentReadMark()`). A run that gave a later
   * comment an outcome while an earlier one waits for a re-plan keeps the mark below the earlier
   * one. The `/plan` commands' own mark is `plans_read_through`, a different one. Absent on every
   * board planned before the mark existed, and unchanged by an amend, which never moves it.
   */
  comments_read_through?: number;
  /**
   * The writer comments a run read, each with what it did with them, oldest first and at most
   * `MAX_BOARD_COMMENTS` of them (the oldest dropped first): one entry per comment a run gave an
   * outcome, which may sit above `comments_read_through` when an earlier comment still waits for
   * one. Absent on every board planned before the list existed.
   */
  comments?: BoardComment[];
  /**
   * Task feedback recorded since the tasks were planned (only with `replan: true`); absent on a
   * board that has none.
   */
  feedback?: BoardFeedback[];
  /**
   * What the re-plan that merged this board changed, and why: present on a board a re-plan driven
   * by task feedback merged (`mergeCarry()`), absent on one a plan run planned.
   */
  carry?: CarryRecord;
  /**
   * The amends the board has had since it was approved, oldest first (`mergeAmend()`): the `/plan`
   * comments that changed it, with what each changed. Cumulative, so a task an earlier amend
   * changed is still listed after a later one. Absent on a board no amend has touched.
   */
  amend?: AmendEntry[];
  /**
   * The highest issue comment id an amend run has handled for a `/plan` command, like
   * `answers_read_through`: a comment at or below it is never handled again. Absent on a board no
   * amend run has read.
   */
  plans_read_through?: number;
  /**
   * What the re-plan that published this board changed since the board it read
   * (`boardChanges()`), which every later render shows. Absent on a board no re-plan published,
   * and on a re-plan whose previous board was not a tasks revision (a questions revision plans no
   * tasks to compare, and the first plan has no previous board).
   */
  what_changed?: BoardChanges;
  /**
   * Which shortcut wrote the board without a planner run: `implement` for a board the factory
   * wrote straight from the issue when a writer added `implement: run` (`implementBoard()`),
   * `bug` for one a bug hand-off wrote from the triage agent's investigation (`bugBoard()`), and
   * `bump` for one the weekly dependency upgrade's hand-off wrote (`bumpBoard()`), which the
   * plan run approves itself. Absent for a planned board. Either way its area is every path
   * (`IMPLEMENT_AREA`), and the build refuses the files an `implement: run` build refuses.
   */
  source?: "implement" | "bug" | "bump";
}

/** The board's file, alone in each revision's tree. */
export const BOARD_FILE = "board.json";
/** The approval's file, added on top of the approved board. */
export const APPROVAL_FILE = "approval.json";

/** `approval.json`. */
export interface ApprovalRecord {
  approved_sha: string;
  /** Who added `plan: approved`, from the issue's events. */
  by: string;
  /** The `labeled` event's id and time. */
  event_id: number;
  at: string;
}

/** What is hashed to pin a direction: its title and body, unambiguously joined. */
export function directionText(title: string, body: string): string {
  return JSON.stringify([title, body]);
}

export type PlanCheck = { ok: true; plan: ValidPlan } | { ok: false; errors: string[] };

const strictText = (max: number) => z.string().trim().min(1).max(max);

/** One task's shape as `validatePlan()` reads it, and as a carry re-plan's output reads it. */
export const strictTask = z.object({
  id: z.string().regex(/^t\d{2}$/, "must be t followed by two digits"),
  title: strictText(100),
  depends_on: z.array(z.string()).max(MAX_TASKS),
  files: z.array(z.string().min(1).max(200)).min(1).max(MAX_TASK_PATTERNS),
  // Optional, so a board planned before a task named its changes still validates.
  changes: z.array(z.string().min(1).max(200)).max(MAX_TASK_PATTERNS).optional(),
  brief: z.string().trim().min(1),
  done: z.array(strictText(300)).min(1).max(8),
  size: z.enum(["S", "M", "L"]),
});

/** A pick's id: `p1`, `p2`, ..., and never restarted (`PlanPick`). */
const PICK_ID = /^p\d{1,3}$/;

/**
 * One pick as `validatePlan()` reads it: the planner's fields, within their caps. `answer` is
 * declared only to be refused: a pick's answer is filled when a writer answers it, never by the
 * plan. The board's pick adds `asked_at` and `answer` (`PlanPick`), which `checkPicks()` checks.
 */
const strictPick = z.object({
  id: z.string().regex(PICK_ID, "must be p followed by digits, like p1"),
  task: z.string(),
  value: strictText(MAX_PICK_VALUE_CHARS),
  follows: strictText(MAX_PICK_FOLLOWS_CHARS),
  reason: strictText(MAX_PICK_REASON_CHARS),
  answer: z.unknown().optional(),
});

const strictPlan = z.object({
  summary: strictText(2000),
  tasks: z.array(strictTask).min(1).max(MAX_TASKS),
  // Optional, so a plan made before picks existed still validates. No count cap: the plan's
  // `MAX_PLAN_BYTES` is the only bound.
  picks: z.array(strictPick).optional(),
  questions: z
    .array(
      z.object({
        id: z.string().regex(/^q\d{1,2}$/, "must be q followed by one or two digits"),
        text: strictText(1000),
        options: z.array(strictText(300)).min(2).max(OPTION_LETTERS.length),
        recommended: z.enum(OPTION_LETTERS),
        // Optional, so a board planned before questions had a kind or tasks still validates.
        kind: z.enum(["design", "detail"]).optional(),
        tasks: z.array(z.string()).optional(),
      }),
    )
    .max(MAX_QUESTIONS),
  out_of_scope: z.array(strictText(300)).max(10),
  // Optional, so a plan made before a re-plan gave reasons still validates.
  changes: z
    .array(z.object({ id: z.string(), reason: strictText(MAX_CHANGE_REASON_CHARS) }))
    .max(MAX_TASKS * 2)
    .optional(),
});

/** A pattern's text up to its first wildcard, normalized as the bars compare paths. */
function literalPrefix(pattern: string): string {
  const normalized = normalizePath(pattern);
  const wildcard = normalized.search(/[*?]/);
  return wildcard === -1 ? normalized : normalized.slice(0, wildcard);
}

/**
 * Whether two path patterns may name a common path: the literal prefix of one, up to its first
 * wildcard, is a prefix of the other's or equal to it. Compared as text, not by segment, so
 * `docs` overlaps `docs-old/`. This over-approximates, which is the safe side.
 */
export function mayOverlap(a: string, b: string): boolean {
  const x = literalPrefix(a);
  const y = literalPrefix(b);
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * Whether a task whose area is `area` may write under `pattern`: the two may overlap
 * (`mayOverlap`), or a symbolic link at the area's literal path could reach it
 * (`touchesPattern` with `link`), since an implementer can write a link anywhere in its area.
 */
export function areaTouches(area: string, pattern: string): boolean {
  if (mayOverlap(area, pattern)) return true;
  const literal = literalPrefix(area).replace(/\/+$/, "");
  return literal !== "" && touchesPattern(literal, pattern, true);
}

/**
 * Whether the area `area` lies within the skills a planned build may write
 * (`PLANNED_SKILLS_PREFIX`): its text up to its first wildcard starts with that prefix as written,
 * case included, with no `.` or `..` segment. `.agents/skills` (no slash), `.agents/**` or
 * `.agents/skill?/` do not.
 */
function inSkills(area: string): boolean {
  return literallyWithin(area, PLANNED_SKILLS_PREFIX);
}

/**
 * Whether `area`'s text up to its first wildcard starts with `prefix` as written, case included,
 * with no `.` or `..` segment anywhere in it.
 */
function literallyWithin(area: string, prefix: string): boolean {
  const trimmed = area.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  const wildcard = trimmed.search(/[*?]/);
  const literal = wildcard === -1 ? trimmed : trimmed.slice(0, wildcard);
  return (
    literal.startsWith(prefix) &&
    !trimmed.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/**
 * Where a draft task's area lies (`DRAFT_PREFIX` in `protected.ts`): its build commits nothing,
 * and posts its change under `.github/` as a diff on the issue for a person to apply.
 */
function inDrafts(area: string): boolean {
  return literallyWithin(area, DRAFT_PREFIX);
}

/**
 * Who builds a task with these file patterns:
 * - `draft` when every one lies within `.github/` (`inDrafts()`) and none may touch the policy's
 *   `triage_forbidden`: the factory builds it in the sandbox but commits nothing, and posts the
 *   diff for a person to apply, since a workflow on a pushed branch runs with the repository's
 *   secrets;
 * - else `person` when any of them may touch a path the factory never pushes from a planned task:
 *   the floor's `TRIAGE_FORBIDDEN_PREFIXES`, but for an area within the skills under `.agents/`
 *   (`inSkills()`, as `isPlannedForbiddenPath()` allows them), or the policy's `triage_forbidden`,
 *   which can bar the skills, and drafts, too;
 * - else `factory`.
 * A task that mixes `.github/` with other paths is a person's.
 */
export function buildBy(files: readonly string[], policy: RepoPolicy): BoardTask["build"] {
  const byPolicy = (area: string) =>
    policy.triage_forbidden.some((pattern) => areaTouches(area, pattern));
  if (files.length > 0 && files.every((area) => inDrafts(area) && !byPolicy(area))) return "draft";
  const floor = (area: string) =>
    TRIAGE_FORBIDDEN_PREFIXES.some(
      (prefix) => areaTouches(area, prefix) && !(prefix === ".agents/" && inSkills(area)),
    );
  return files.some((area) => floor(area) || byPolicy(area)) ? "person" : "factory";
}

/** A root name as `nearRootName()` compares it: lowercase, without leading dots or underscores. */
function rootKey(name: string): string {
  return name.replace(/^[._]+/, "").toLowerCase();
}

/** Whether `a` becomes `b` by inserting, deleting or replacing exactly one character. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length < b.length ? a.slice(i) === b.slice(i + 1) : a.slice(i + 1) === b.slice(i);
}

/**
 * The existing root entry that `name`, which is not one, looks like a slip of. `root` lists the
 * root's names, a directory's with a trailing `/` (`.agents/`), and the result is one of them.
 * A slip is the same name but for case or a leading dot or underscore (`agents` for `.agents/`,
 * `readme.md` for `README.md`), or, for a directory (`dir`) of at least four characters, a
 * directory one inserted, deleted or replaced character apart (`script` for `scripts/`). Files
 * are not compared that way, since a new file one character from an existing one is often
 * meant (`vite.config.ts` beside `vite.config.js`, `.nvmrc` beside `.npmrc`). Null when it looks
 * like none, which is how a brand-new root entry looks.
 */
export function nearRootName(name: string, root: readonly string[], dir: boolean): string | null {
  const key = rootKey(name);
  if (key === "") return null;
  const bare = (entry: string) => rootKey(entry.replace(/\/$/, ""));
  const same = root.find((entry) => bare(entry) === key);
  if (same !== undefined) return same;
  if (!dir || key.length < 4) return null;
  return (
    root.find(
      (entry) => entry.endsWith("/") && bare(entry).length >= 4 && oneEditApart(bare(entry), key),
    ) ?? null
  );
}

/**
 * Why `pattern`'s first segment, a name at the repository's root, is likely a slip, or null: it
 * names no entry in `root` (the root's names at the commit the planner read, a directory's with a
 * trailing `/`) but looks like one (`nearRootName()`). A first segment with a wildcard is not checked. A brand-new root name that
 * looks like no existing one passes: a plan may add a top-level directory or file, and the
 * factory cannot tell that from a guess, while a near miss, such as `agents/` for `.agents/`,
 * would build in the wrong place and may even change who builds the task (`buildBy()`).
 */
export function rootError(pattern: string, root: readonly string[]): string | null {
  const [first = "", ...rest] = pattern.replace(/^(?:\.\/)+/, "").split("/");
  if (first === "" || /[*?]/.test(first)) return null;
  if (root.includes(first) || root.includes(`${first}/`)) return null;
  const dir = rest.length > 0;
  const near = nearRootName(first, root, dir);
  if (near === null) return null;
  return `starts with ${first}${dir ? "/" : ""}, which does not exist at the repository's root; did you mean ${near}? A new top-level name may not differ from an existing one only by case or a leading dot or underscore, nor a new directory from an existing one by one character`;
}

/** For each task, every task it depends on, directly or not; null if there is a cycle. */
function dependencyClosure(tasks: readonly { id: string; depends_on: string[] }[]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const closure = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const visit = (id: string): Set<string> | null => {
    const done = closure.get(id);
    if (done) return done;
    if (visiting.has(id)) return null;
    visiting.add(id);
    const all = new Set<string>();
    for (const dep of byId.get(id)?.depends_on ?? []) {
      if (!byId.has(dep)) continue;
      const sub = visit(dep);
      if (!sub) return null;
      all.add(dep);
      for (const item of sub) all.add(item);
    }
    visiting.delete(id);
    closure.set(id, all);
    return all;
  };
  for (const task of tasks) if (!visit(task.id)) return null;
  return closure;
}

/**
 * `text` cut to at most `max` UTF-16 code units, at a code point boundary, with `…` when it was
 * cut. Trimmed, as `validatePlan()` reads it.
 */
export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  let out = "";
  for (const char of trimmed) {
    if (out.length + char.length > max - 1) break;
    out += char;
  }
  return `${out.trimEnd()}…`;
}

/** `n` with commas between groups of three digits: 4,612. */
export function thousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** `value` with every object's keys sorted, so equal values serialize alike (`stableJson()`). */
export function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, inner]) => [key, sortedKeys(inner)]),
  );
}

/** `value` as JSON with every object's keys sorted: equal values give the same text. */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortedKeys(value));
}

/** The value at `path` in `input`, or undefined. */
function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let value = input;
  for (const key of path) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  return value;
}

/** A task's or a question's id, as a schema issue names an entry of its list by it. */
const TASK_OR_QUESTION_ID = /^[tq]\d{1,2}$/;

/** How a schema issue names an entry of each list the planner returns. */
const LIST_ENTRY_NAMES: Record<string, string> = {
  tasks: "task",
  questions: "question",
  settled: "settled question",
  picks: "pick",
  adds: "add",
  drops: "drop",
};

/**
 * Where a schema issue is, for the planner to find: a task, question, settled entry, add or drop by
 * its id when it has one (`t05's brief`, not `tasks.4.brief`), else by its position (`task 5`).
 */
function issueWhere(path: readonly PropertyKey[], input: unknown): string {
  const [list, index, ...rest] = path;
  if (
    typeof list === "string" &&
    LIST_ENTRY_NAMES[list] !== undefined &&
    typeof index === "number"
  ) {
    const id = valueAt(input, [list, index, "id"]);
    // A pick's id runs past two digits (`p100`), since a plan holds as many picks as it fits.
    const pattern = list === "picks" ? PICK_ID : TASK_OR_QUESTION_ID;
    const name =
      typeof id === "string" && pattern.test(id) ? id : `${LIST_ENTRY_NAMES[list]} ${index + 1}`;
    if (rest.length === 0) return name;
    const [field, item] = rest;
    return typeof item === "number"
      ? `${name}'s ${String(field)} item ${item + 1}`
      : `${name}'s ${rest.map(String).join(".")}`;
  }
  if (path.length === 0) return "the plan";
  const [field, item] = path;
  return typeof item === "number" && path.length === 2
    ? `${String(field)} item ${item + 1}`
    : path.map(String).join(".");
}

/**
 * A schema issue as the fix-plan round shows it: where, and for a length limit, the current
 * length and the limit (`t05's title is 112 characters; the limit is 100`).
 */
export function issueText(issue: z.core.$ZodIssue, input: unknown): string {
  const where = issueWhere(issue.path, input);
  const value = valueAt(input, issue.path);
  if (issue.code === "too_big" && typeof issue.maximum === "number") {
    if (typeof value === "string") {
      return `${where} is ${thousands(value.trim().length)} characters; the limit is ${thousands(issue.maximum)}`;
    }
    if (Array.isArray(value)) {
      return `${where} has ${value.length} items; the limit is ${issue.maximum}`;
    }
  }
  if (issue.code === "too_small" && typeof issue.minimum === "number") {
    if (typeof value === "string") return `${where} is empty`;
    if (Array.isArray(value)) {
      return `${where} has ${value.length} items; at least ${issue.minimum} are needed`;
    }
  }
  return `${where}: ${issue.message}`;
}

/**
 * "t03's brief is 20,112 characters", for the three longest briefs of a plan, which need not
 * have passed the schema, longest first.
 */
export function longestBriefs(input: unknown): string[] {
  const tasks = valueAt(input, ["tasks"]);
  if (!Array.isArray(tasks)) return [];
  return tasks
    .map((task: unknown, index) => {
      const id = valueAt(task, ["id"]);
      const brief = valueAt(task, ["brief"]);
      return {
        name: typeof id === "string" && /^t\d{2}$/.test(id) ? id : `task ${index + 1}`,
        length: typeof brief === "string" ? brief.length : 0,
      };
    })
    .filter((task) => task.length > 0)
    .sort((a, b) => b.length - a.length)
    .slice(0, 3)
    .map((task) => `${task.name}'s brief is ${thousands(task.length)} characters`);
}

/**
 * Checks a plan and sets each task's `build` and `merge`. Fails closed, listing every error it
 * finds (up to a cap):
 * - the shape and limits of `strictPlan`, and at most `MAX_PLAN_BYTES` of JSON;
 * - task and question ids are unique, every `depends_on` names another task, and the
 *   dependencies have no cycle;
 * - every pattern is valid by `.agents/policy.json`'s rules;
 * - with `root` (the names at the repository's root at the commit the planner read), no
 *   pattern starts with a near miss of one of them (`rootError()`);
 * - with `counts` (each task's area files at the commit the planner read, `areaCounts()`), no
 *   task's area matches more than `MAX_TASK_FILES` files: a size proxy, and a planning check like
 *   `rootError()`, so a board checked without counts (`checkBoard()`) passes as before;
 * - with `paths` (every file at the commit the planner read, `treePaths()`), no task's `changes`
 *   names a file there outside its area (`changesOutsideArea()`): the build would have to edit a
 *   file it is held not to touch, which #124's first board did. A change that names no file is a
 *   file the task creates, and a task that names none is not checked; without the tree
 *   (`checkBoard()`) nothing is resolved, so a board passes as before;
 * - a question's recommendation is one of its options;
 * - a pick (`picks`, `PlanPick`) is within its caps (`strictPick`), its id is unique, it names a
 *   task of the plan, and it carries no answer: only a writer's answer fills one. There is no cap
 *   on how many it holds, and the picks share `MAX_PLAN_BYTES` with the rest of the plan;
 * - two tasks where neither depends on the other, even indirectly, have no patterns that may
 *   overlap (`mayOverlap`), so tasks that may run at once never share a file.
 */
export function validatePlan(
  input: unknown,
  policy: RepoPolicy,
  root?: readonly string[],
  counts?: Readonly<Record<string, number>>,
  paths?: readonly string[],
): PlanCheck {
  const bytes = new TextEncoder().encode(JSON.stringify(input) ?? "").length;
  if (bytes > MAX_PLAN_BYTES) {
    const briefs = longestBriefs(input);
    return {
      ok: false,
      errors: [
        `the plan is ${thousands(bytes)} bytes of JSON, over ${thousands(MAX_PLAN_BYTES)}; cut at least ${thousands(bytes - MAX_PLAN_BYTES)} bytes${briefs.length > 0 ? `, most of them from the longest briefs: ${briefs.join("; ")}` : ""}`,
      ],
    };
  }
  const parsed = strictPlan.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.slice(0, MAX_ERRORS).map((issue) => issueText(issue, input)),
    };
  }
  const plan = parsed.data;
  const errors: string[] = [];

  const ids = new Set<string>();
  for (const task of plan.tasks) {
    if (ids.has(task.id)) errors.push(`${task.id}: the id is used twice`);
    ids.add(task.id);
  }
  for (const task of plan.tasks) {
    const seen = new Set<string>();
    for (const dep of task.depends_on) {
      if (dep === task.id) errors.push(`${task.id}: depends on itself`);
      else if (!ids.has(dep)) errors.push(`${task.id}: depends on ${dep}, which is not a task`);
      else if (seen.has(dep)) errors.push(`${task.id}: lists ${dep} twice in depends_on`);
      seen.add(dep);
    }
    for (const file of task.files) {
      const error = patternError(file);
      const slip = error === null && root !== undefined ? rootError(file, root) : null;
      if (error ?? slip) {
        errors.push(`${task.id}: the pattern ${JSON.stringify(file)} ${error ?? slip}`);
      }
    }
    const count = counts?.[task.id];
    if (count !== undefined && count > MAX_TASK_FILES) {
      errors.push(
        `${task.id}: its area matches ${thousands(count)} files at the commit the plan read, over the ${MAX_TASK_FILES}-file cap; split the task, or narrow its area`,
      );
    }
    // A file the build edits must lie in the area the build is held to. A change that names no
    // file at the commit is one the task creates, and no error.
    for (const { change, file } of changesOutsideArea(
      paths ?? [],
      task.changes ?? [],
      task.files,
    )) {
      const written = file === change ? "" : ` (written ${JSON.stringify(change)})`;
      errors.push(
        `${task.id}: its changes name ${file}${written}, which matches none of its area patterns (${task.files.map((pattern) => JSON.stringify(pattern)).join(", ")}); add the file to its area, or drop it from its changes`,
      );
    }
  }
  const pickIds = new Set<string>();
  for (const pick of plan.picks ?? []) {
    if (pickIds.has(pick.id)) errors.push(`${pick.id}: the id is used twice`);
    pickIds.add(pick.id);
    if (pick.answer !== undefined) {
      errors.push(
        `${pick.id}: carries an answer, but a pick is answered by a writer, not by the plan`,
      );
    } else if (!ids.has(pick.task)) {
      errors.push(`${pick.id}: names ${pick.task}, which is not a task`);
    }
  }
  const questionIds = new Set<string>();
  for (const question of plan.questions) {
    if (questionIds.has(question.id)) errors.push(`${question.id}: the id is used twice`);
    questionIds.add(question.id);
    if (OPTION_LETTERS.indexOf(question.recommended) >= question.options.length) {
      errors.push(`${question.id}: recommends ${question.recommended}, which is not an option`);
    }
    // A question's tasks are checked only when it names them: absent is every older board.
    for (const id of question.tasks ?? []) {
      if (!ids.has(id)) errors.push(`${question.id}: names ${id} in tasks, which is not a task`);
    }
    if (question.kind === "design" && (question.tasks?.length ?? 0) > 0) {
      errors.push(`${question.id}: is a design question, so it names no tasks`);
    }
  }
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_ERRORS) };

  const closure = dependencyClosure(plan.tasks);
  if (!closure) return { ok: false, errors: ["the tasks' dependencies have a cycle"] };
  for (const [i, a] of plan.tasks.entries()) {
    for (const b of plan.tasks.slice(i + 1)) {
      if (closure.get(a.id)!.has(b.id) || closure.get(b.id)!.has(a.id)) continue;
      const pair = a.files.flatMap((x) =>
        b.files.filter((y) => mayOverlap(x, y)).map((y) => [x, y]),
      );
      if (pair.length > 0) {
        const [x, y] = pair[0]!;
        errors.push(
          `${a.id} and ${b.id} may run at once, but their areas may overlap (${JSON.stringify(x)} and ${JSON.stringify(y)}); make one depend on the other, or split the areas`,
        );
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_ERRORS) };

  return {
    ok: true,
    plan: {
      summary: plan.summary,
      questions: plan.questions.map((question) => ({
        id: question.id,
        text: question.text,
        options: Object.fromEntries(
          question.options.map((option, index) => [OPTION_LETTERS[index]!, option]),
        ),
        recommended: question.recommended,
        ...(question.kind !== undefined ? { kind: question.kind } : {}),
        ...(question.tasks !== undefined ? { tasks: question.tasks } : {}),
      })),
      out_of_scope: plan.out_of_scope,
      ...(plan.changes === undefined ? {} : { changes: plan.changes }),
      // The planner's fields alone: an answer is refused above, so a plan carries none.
      ...(plan.picks !== undefined
        ? {
            picks: plan.picks.map(({ id, task, value, follows, reason }) => ({
              id,
              task,
              value,
              follows,
              reason,
            })),
          }
        : {}),
      tasks: plan.tasks.map((task) => ({
        ...task,
        build: buildBy(task.files, policy),
        merge: "person",
      })),
    },
  };
}

/** A questions round that passed `validateQuestions()`: what the questions revision holds. */
export interface QuestionsRevision {
  summary: string;
  /** The round's design questions, each `kind: "design"`: it is asked before any task is planned. */
  questions: BoardQuestion[];
  /** One line per task the planner expects to plan once the questions are answered. */
  outline: string[];
  /** 1 for a first round, `MAX_QUESTION_ROUNDS` at most (`questionsRoundOf()`). */
  questions_round: 1 | 2;
}

/**
 * `validateQuestions()`'s answer: the questions revision to publish, `revision: null` when the
 * round asks no design question (the run goes on to the tasks, in the same conversation), or the
 * errors the planner gets one chance to fix.
 */
export type QuestionsCheck =
  | { ok: true; revision: QuestionsRevision | null }
  | { ok: false; errors: string[] };

/**
 * Checks a questions round, the planner's turn before it plans any task, and sets the revision it
 * publishes. Fails closed, listing every error it finds (up to a cap):
 * - the shape and limits of `strictQuestionsRound`: a summary, at most `MAX_DESIGN_QUESTIONS`
 *   questions with 2 to 4 options each, and an outline of at most `MAX_OUTLINE` one-line strings;
 * - question ids are `qN` and unique, and a question's recommendation is one of its options;
 * - a round that asks a design question names the tasks it expects to plan, in its outline;
 * - the round is `previousRound` plus one (`previousRound` is the previous board's
 *   `questions_round`, `questionsRoundOf()`; null for a board that asked none), refused past
 *   `MAX_QUESTION_ROUNDS`: the planner then recommends and plans.
 * A round with no design question is not refused: it asks nothing, and the run goes on to the
 * tasks, so its summary, outline and round decide nothing there. Nor is a round whose every
 * question the previous board already settled (`settled`, `answeredInSameWords()`): a writer
 * answered each in the same words, so it asks nothing new and the run plans the tasks.
 */
export function validateQuestions(
  input: unknown,
  previousRound: number | null = null,
  settled: (question: BoardQuestion) => boolean = () => false,
): QuestionsCheck {
  const parsed = strictQuestionsRound.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.slice(0, MAX_ERRORS).map((issue) => issueText(issue, input)),
    };
  }
  const { summary, questions, outline } = parsed.data;
  if (questions.length === 0) return { ok: true, revision: null };
  const asked: BoardQuestion[] = questions.map((question) => ({
    id: question.id,
    text: question.text,
    options: Object.fromEntries(
      question.options.map((option, index) => [OPTION_LETTERS[index]!, option]),
    ),
    recommended: question.recommended,
    kind: "design",
  }));
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const question of questions) {
    if (ids.has(question.id)) errors.push(`${question.id}: the id is used twice`);
    ids.add(question.id);
    if (OPTION_LETTERS.indexOf(question.recommended) >= question.options.length) {
      errors.push(`${question.id}: recommends ${question.recommended}, which is not an option`);
    }
  }
  if (errors.length === 0 && asked.every(settled)) return { ok: true, revision: null };
  if (outline.length === 0) {
    errors.push("the outline is empty; name the tasks you expect to plan, one line each");
  }
  const round = (previousRound ?? 0) + 1;
  if (round > MAX_QUESTION_ROUNDS) {
    errors.push(
      `this direction has had its ${MAX_QUESTION_ROUNDS} rounds of design questions, so none may be asked now: return no design questions, recommend one option for each detail question, and plan the tasks on your recommendations`,
    );
  }
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_ERRORS) };
  return {
    ok: true,
    revision: {
      summary,
      questions: asked,
      outline,
      questions_round: round === 1 ? 1 : 2,
    },
  };
}

/**
 * The `questions_round` a previous board recorded, for `validateQuestions()`: the rounds of design
 * questions the direction has had, a questions revision's own round or the count a tasks revision
 * carried (`carriedQuestionsRound()`); null when it has had none (a first round is 1), as for
 * every board planned before questions had a round. Rounds count per direction: with
 * `directionSha`, a board planned for another title and body (`direction.sha256`) records none, so
 * a rewritten issue may ask again. Text that is not a board object records none.
 */
export function questionsRoundOf(
  text: string | null,
  directionSha: string | null = null,
): number | null {
  if (text === null) return null;
  let board: unknown;
  try {
    board = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof board !== "object" || board === null || Array.isArray(board)) return null;
  if (directionSha !== null && boardDirection(board) !== directionSha) return null;
  const round: unknown = (board as { questions_round?: unknown }).questions_round;
  return typeof round === "number" && Number.isInteger(round) && round > 0 ? round : null;
}

/** The `direction.sha256` of a parsed board, or undefined. */
function boardDirection(board: object): unknown {
  const direction: unknown = (board as { direction?: unknown }).direction;
  return typeof direction === "object" && direction !== null
    ? (direction as { sha256?: unknown }).sha256
    : undefined;
}

/**
 * Whether the previous board's text was planned for direction `directionSha` (its
 * `direction.sha256`), so its answers decide the same title and body. Text that is not a board
 * object was planned for none.
 */
export function plannedFor(text: string | null, directionSha: string): boolean {
  if (text === null) return false;
  let board: unknown;
  try {
    board = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof board !== "object" || board === null || Array.isArray(board)) return false;
  return boardDirection(board) === directionSha;
}

/**
 * The `questions_round` a tasks revision of direction `directionSha` planned on `previousBoard`
 * carries, so a later re-plan still counts the direction's questions rounds (`questionsRoundOf()`):
 * empty when it has had none.
 */
export function carriedQuestionsRound(
  previousBoard: string | null,
  directionSha: string,
): { questions_round?: 1 | 2 } {
  const round = questionsRoundOf(previousBoard, directionSha);
  if (round === null) return {};
  return { questions_round: round === 1 ? 1 : 2 };
}

/** The shape of one `BoardAnswer`, on the open questions' `answers` and on a settled entry. */
const answerShape = z.object({
  question: z.string(),
  asked_at: z.string().refine((at) => !Number.isNaN(Date.parse(at)), "must be a time"),
  kind: z.enum(["recommended", "option", "accepted", "other"]),
  option: z.enum(OPTION_LETTERS).nullable(),
  text: z.string().max(MAX_ANSWER_CHARS).nullable(),
  by: z.string().min(1).nullable(),
  at: z
    .string()
    .refine((at) => !Number.isNaN(Date.parse(at)), "must be a time")
    .nullable(),
  comment: z.number().int().positive().nullable(),
});

/** The shape of the answer a writer gave a pick (`PickAnswer`), as the answer run fills it. */
const pickAnswerShape = z
  .object({
    text: z.string().trim().min(1).max(MAX_ANSWER_CHARS),
    by: z.string().min(1),
    at: z.string().refine((at) => !Number.isNaN(Date.parse(at)), "must be a time"),
    comment: z.number().int().positive(),
  })
  .strict();

/**
 * One pick as a board holds it (`PlanPick`): the planner's fields, within their caps, when it was
 * asked, once the plan run has stamped it, and the answer a writer gave it, when one has. Strict,
 * so the list holds nothing the factory does not read.
 */
const strictBoardPick = z
  .object({
    id: z.string().regex(PICK_ID, "must be p followed by digits, like p1"),
    task: z.string(),
    value: strictText(MAX_PICK_VALUE_CHARS),
    follows: strictText(MAX_PICK_FOLLOWS_CHARS),
    reason: strictText(MAX_PICK_REASON_CHARS),
    // The plan run publishes the plan's own picks before it stamps them, so a board takes a pick
    // without one.
    asked_at: z
      .string()
      .refine((at) => !Number.isNaN(Date.parse(at)), "must be a time")
      .optional(),
    answer: pickAnswerShape.optional(),
  })
  .strict();

/** The shape of a `CarryRecord`: a re-plan's `carry`, and each amend entry's `record`. */
const carryRecordShape = z
  .object({
    named: z.array(z.string()),
    follow_ons: z.array(z.object({ id: z.string(), reason: z.string() }).strict()),
    adds: z.array(z.object({ id: z.string(), reason: z.string() }).strict()),
    drops: z.array(z.object({ id: z.string(), reason: z.string() }).strict()),
  })
  .strict();

/**
 * One amend of an approved board, as `board.json` records it (`AmendEntry`), read from the board's
 * text before any check: an amend's check reads the record it lists (`amendCarry()`).
 */
export const amendEntrySchema = z
  .object({
    comment: z.number().int().positive(),
    by: z.string().min(1),
    run: z.string().min(1),
    record: carryRecordShape,
  })
  .strict();

const boardMeta = z.object({
  version: z.literal(1),
  repo: z.string(),
  issue: z.number().int(),
  direction: z.object({
    title: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    updated_at: z.string(),
  }),
  base_sha: z.string().regex(/^[0-9a-f]{40}$/),
  plan_run: z.string(),
  planned_at: z.string(),
  phase: z.literal("questions").optional(),
  questions_round: z.unknown().optional(),
  outline: z.unknown().optional(),
  summary: z.unknown(),
  questions: z.array(
    z.object({
      id: z.unknown(),
      text: z.unknown(),
      options: z.record(z.string(), z.unknown()),
      recommended: z.unknown(),
      kind: z.unknown().optional(),
      tasks: z.unknown().optional(),
    }),
  ),
  out_of_scope: z.unknown(),
  tasks: z.array(z.object({ build: z.unknown(), merge: z.unknown() }).catchall(z.unknown())),
  answers: z.array(answerShape),
  // Loose here, so `checkSettled()` names each bad entry by its id or place.
  settled: z.array(z.unknown()).optional(),
  // Loose too, so `checkPicks()` names each bad pick by its id or place.
  picks: z.array(z.unknown()).optional(),
  replan: z.boolean(),
  answers_read_through: z.number().int().nonnegative(),
  comments_read_through: z.number().int().nonnegative().optional(),
  // Loose here, so `checkComments()` names each bad record by its place.
  comments: z.array(z.unknown()).optional(),
  feedback: z
    .array(
      z
        .object({
          task: z.string(),
          item: z.number().int().positive().optional(),
          text: z.string().trim().min(1).max(MAX_ANSWER_CHARS),
          by: z.string().min(1),
          at: z.string().refine((at) => !Number.isNaN(Date.parse(at)), "must be a time"),
          comment: z.number().int().positive(),
          revision: z.string().regex(/^[0-9a-f]{40}$/),
        })
        .strict(),
    )
    .max(MAX_FEEDBACK)
    .optional(),
  carry: carryRecordShape.optional(),
  amend: z.array(amendEntrySchema).optional(),
  plans_read_through: z.number().int().nonnegative().optional(),
  what_changed: z
    .object({
      previous_sha: z.string().regex(/^[0-9a-f]{40}$/),
      summary: z.boolean(),
      tasks: z.array(
        z
          .object({
            id: z.string(),
            fields: z.array(z.enum(TASK_CHANGE_FIELDS)),
            reason: z.string().optional(),
          })
          .strict(),
      ),
      added: z.array(
        z.object({ id: z.string(), title: z.string(), reason: z.string().optional() }).strict(),
      ),
      dropped: z.array(
        z.object({ id: z.string(), title: z.string(), reason: z.string().optional() }).strict(),
      ),
      questions: z.array(z.object({ id: z.string(), removed: z.array(z.string()) }).strict()),
      follow_ons: z.array(z.object({ id: z.string(), reason: z.string() }).strict()),
    })
    .strict()
    .optional(),
  source: z.enum(["implement", "bug", "bump"]).optional(),
});

type BoardMeta = z.infer<typeof boardMeta>;

/** An outline line: one line of the planner's text, at most `MAX_OUTLINE_CHARS` characters. */
const outlineLine = z
  .string()
  .trim()
  .min(1)
  .max(MAX_OUTLINE_CHARS)
  .refine((line) => !/[\r\n]/.test(line), "must be one line");

/** The shape of a questions round, as `validateQuestions()` reads it before it sets the round. */
const strictQuestionsRound = z.object({
  summary: strictText(2000),
  questions: z
    .array(
      z.object({
        id: z.string().regex(/^q\d{1,2}$/, "must be q followed by one or two digits"),
        text: strictText(1000),
        options: z.array(strictText(300)).min(2).max(OPTION_LETTERS.length),
        recommended: z.enum(OPTION_LETTERS),
      }),
    )
    .max(MAX_DESIGN_QUESTIONS),
  outline: z.array(outlineLine).max(MAX_OUTLINE),
});

/**
 * A question on a questions revision: a design question, since asking before planning is what
 * the revision is for, with its options as `board.json` letters them.
 */
const strictDesignQuestion = z.object({
  id: z.string().regex(/^q\d{1,2}$/, "must be q followed by one or two digits"),
  text: strictText(1000),
  options: z.record(z.string(), strictText(300)).refine((options) => {
    const count = Object.keys(options).length;
    return count >= 2 && count <= OPTION_LETTERS.length;
  }, `must offer 2 to ${OPTION_LETTERS.length} options`),
  recommended: z.enum(OPTION_LETTERS),
  kind: z.literal("design", 'must be "design" on a questions revision'),
  tasks: z.array(z.string()).optional(),
});

/**
 * The shape of a questions revision (`phase: "questions"`): a summary, an outline, 1 to
 * `MAX_DESIGN_QUESTIONS` design questions, no tasks, and the answered picks the carry-settled step
 * copies onto it. `tasks` is here only to be refused when it is not empty: a questions revision
 * plans none yet.
 */
const strictQuestions = z.object({
  summary: strictText(2000),
  tasks: z.array(z.unknown()),
  outline: z.array(outlineLine).min(1).max(MAX_OUTLINE),
  questions: z.array(strictDesignQuestion).min(1).max(MAX_DESIGN_QUESTIONS),
  out_of_scope: z.array(strictText(300)).max(10),
  questions_round: z.number().int(),
  // The answered picks the carry-settled step copies onto the revision, and none unanswered.
  picks: z.array(strictBoardPick).optional(),
});

/**
 * The shape of one settled entry: a question whole (its id, text, options, recommendation and
 * kind) with the answer it got. `tasks` is here only to be refused: a settled question names no
 * task, so its answer is given to every task. Strict, so the list holds nothing the factory does
 * not read.
 */
const strictSettledEntry = z
  .object({
    id: z.string().regex(/^q\d{1,2}$/, "must be q followed by one or two digits"),
    text: strictText(1000),
    options: z.record(z.string(), strictText(300)).refine((options) => {
      const count = Object.keys(options).length;
      return count >= 2 && count <= OPTION_LETTERS.length;
    }, `must offer 2 to ${OPTION_LETTERS.length} options`),
    recommended: z.enum(OPTION_LETTERS),
    kind: z.enum(["design", "detail"]).optional(),
    tasks: z.unknown().optional(),
    answer: answerShape,
  })
  .strict();

/** A board's settled list: at most `MAX_SETTLED` entries, each `strictSettledEntry`. */
const strictSettled = z.array(strictSettledEntry).max(MAX_SETTLED);

/**
 * The shape of one comment record: the comment's id, its author, its body's SHA-256, and one
 * outcome — `applied` with the tasks it changed and whether it changed the direction, or
 * `declined` or `not read` with a reason of at most `MAX_COMMENT_REASON_CHARS` characters.
 * Strict, so the list holds nothing the factory does not read.
 */
const strictComment = z
  .object({
    id: z.number().int().positive(),
    by: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    outcome: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("applied"),
          tasks: z.array(z.string().regex(/^t\d{2}$/, "must be t followed by two digits")),
          direction: z.boolean(),
        })
        .strict(),
      z
        .object({ kind: z.literal("declined"), reason: strictText(MAX_COMMENT_REASON_CHARS) })
        .strict(),
      z
        .object({ kind: z.literal("not read"), reason: strictText(MAX_COMMENT_REASON_CHARS) })
        .strict(),
    ]),
  })
  .strict();

/**
 * The one task's area on a board a shortcut wrote (`source: "implement"`, `"bug"` or `"bump"`):
 * every path (see `shortcutBoardErrors()`).
 */
export const IMPLEMENT_AREA = "**";

/** What a board a shortcut wrote is called in the checks' messages. */
const SHORTCUT_NAME: Readonly<Record<"implement" | "bug" | "bump", string>> = {
  implement: "an implement board",
  bug: "a bug board",
  bump: "a bump board",
};

/**
 * Why a board with a `source` is not the one shape `implementBoard()`, `bugBoard()` or
 * `bumpBoard()` writes: one task, `t01`, with no dependencies and `IMPLEMENT_AREA` as its whole
 * area, no questions, no answers, and no re-plan. Its area names every path, but the build
 * refuses the floor, the policy's `triage_forbidden` and every file that runs in CI or at deploy
 * (`implementForbidden()` in `src/build/area.ts`), so the factory builds it: no other board gets
 * an area this wide.
 */
export function shortcutBoardErrors(
  source: "implement" | "bug" | "bump",
  board: {
    tasks: readonly Record<string, unknown>[];
    questions: readonly unknown[];
    answers: readonly unknown[];
    replan: boolean;
  },
): string[] {
  const name = SHORTCUT_NAME[source];
  const errors: string[] = [];
  const [task] = board.tasks;
  if (board.tasks.length !== 1 || task?.id !== "t01") {
    errors.push(`${BOARD_FILE}: ${name} has exactly one task, t01`);
  } else {
    if (!Array.isArray(task.depends_on) || task.depends_on.length !== 0) {
      errors.push(`${BOARD_FILE}: t01 of ${name} depends on nothing`);
    }
    if (!Array.isArray(task.files) || task.files.length !== 1 || task.files[0] !== IMPLEMENT_AREA) {
      errors.push(`${BOARD_FILE}: t01 of ${name} has the area ["${IMPLEMENT_AREA}"]`);
    }
  }
  if (board.questions.length > 0 || board.answers.length > 0) {
    errors.push(`${BOARD_FILE}: ${name} asks no questions`);
  }
  if (board.replan) errors.push(`${BOARD_FILE}: ${name} is never re-planned`);
  return errors;
}

/**
 * Why `answer` is not a well-formed answer to `question`, or null: a `recommended` answer names
 * the recommendation and no person; an `option` answer names an offered letter and its writer; an
 * `accepted` answer names the recommendation a writer took with the plan box, and its writer, like
 * an `option` one; an `other` answer has text, its writer and comment, and no letter. The open
 * questions' answers and the settled list's answers (`settledAnswerErrors()`) share it.
 */
function answerProblem(question: BoardQuestion, answer: BoardAnswer): string | null {
  if (answer.question !== question.id) return `answers ${answer.question}, not ${question.id}`;
  const person = answer.by !== null && answer.at !== null;
  const ok =
    answer.kind === "recommended"
      ? answer.option === question.recommended &&
        answer.text === null &&
        answer.by === null &&
        answer.at === null &&
        answer.comment === null
      : answer.kind === "option" || answer.kind === "accepted"
        ? answer.option !== null &&
          question.options[answer.option] !== undefined &&
          answer.text === null &&
          answer.comment === null &&
          person
        : answer.option === null &&
          answer.text !== null &&
          answer.text.trim() !== "" &&
          answer.comment !== null &&
          person;
  return ok ? null : `not a well-formed ${answer.kind} answer to ${question.id}`;
}

/** Why `answers` are not one well-formed answer per question, in order (`answerProblem()`). */
export function answerErrors(
  questions: readonly BoardQuestion[],
  answers: readonly BoardAnswer[],
): string[] {
  if (answers.length !== questions.length) {
    return [`${BOARD_FILE}: ${answers.length} answers for ${questions.length} questions`];
  }
  const errors: string[] = [];
  for (const [index, question] of questions.entries()) {
    const problem = answerProblem(question, answers[index]!);
    if (problem !== null) errors.push(`${BOARD_FILE}: answers.${index}: ${problem}`);
  }
  return errors;
}

/**
 * Why `settled`'s answers are not well-formed for the questions they answer, one error per entry
 * that is not (`answerProblem()`, the rules `answerErrors()` applies to the open questions'), each
 * named by its place in the list: a plan step that moves an answered question onto the list checks
 * it here before it writes the board.
 */
export function settledAnswerErrors(settled: readonly SettledEntry[]): string[] {
  return settled.flatMap((entry, index) => {
    const problem = answerProblem(entry, entry.answer);
    return problem === null ? [] : [`${BOARD_FILE}: settled.${index}: ${problem}`];
  });
}

/**
 * Why `outcome`, a planner's per-comment outcome, is not one the board may record, or null:
 * - `applied` names the tasks it changed, each a task id, says `direction` when it changed what
 *   the plan is for, and gives no reason;
 * - `declined` and `not read` name no task and no direction, and give a reason of at most
 *   `MAX_COMMENT_REASON_CHARS` characters, so the status comment can list it.
 */
export function commentOutcomeProblem(outcome: CommentOutcomeOutput): string | null {
  if (outcome.outcome === "applied") {
    if (outcome.reason !== undefined) {
      return "an applied outcome gives no reason: name the tasks it changed, or direction, instead";
    }
    for (const id of outcome.tasks ?? []) {
      if (!/^t\d{2}$/.test(id)) return `it changed ${id}, which is not a task id`;
    }
    return null;
  }
  if ((outcome.tasks?.length ?? 0) > 0) {
    return `a ${outcome.outcome} outcome names no tasks`;
  }
  if (outcome.direction !== undefined) {
    return `a ${outcome.outcome} outcome says nothing of direction`;
  }
  const reason = outcome.reason?.trim() ?? "";
  if (reason === "") return `a ${outcome.outcome} outcome gives the reason`;
  if (reason.length > MAX_COMMENT_REASON_CHARS) {
    return `its reason is ${thousands(reason.length)} characters, over the ${MAX_COMMENT_REASON_CHARS}-character cap; say it in one sentence`;
  }
  return null;
}

/**
 * The comment outcomes a plan or questions round returned in its `comments` field, and the errors
 * the field's shape has: none, when the round returned none (a plan on a direction with no board
 * to read comments after).
 */
export function readCommentOutcomes(input: unknown): {
  outcomes: CommentOutcomeOutput[];
  errors: string[];
} {
  const field = valueAt(input, ["comments"]);
  if (field === undefined) return { outcomes: [], errors: [] };
  const parsed = z
    .object({ comments: z.array(commentOutcomeOutput) })
    .safeParse({ comments: field });
  if (!parsed.success) {
    return {
      outcomes: [],
      errors: parsed.error.issues
        .slice(0, MAX_ERRORS)
        .map((issue) => issueText(issue, { comments: field })),
    };
  }
  return { outcomes: parsed.data.comments, errors: [] };
}

/** The board's form of a planner's outcome: the fields its kind holds, and nothing else. */
function boardOutcome(outcome: CommentOutcomeOutput): CommentOutcome {
  if (outcome.outcome === "applied") {
    return {
      kind: "applied",
      tasks: [...(outcome.tasks ?? [])],
      direction: outcome.direction ?? false,
    };
  }
  return { kind: outcome.outcome, reason: outcome.reason?.trim() ?? "" };
}

/**
 * The records a run publishes for the comments it read: each read comment `outcomes` gives an
 * outcome, in the read order, with the author and body hash the run read. A read comment with no
 * outcome is left out here; `checkPlan()` and `checkQuestions()` refuse the plan that leaves it
 * without one, before the run publishes anything. Callers pass outcomes `commentOutcomeProblem()`
 * accepts, for the same reason.
 */
export function commentRecords(
  comments: readonly ReadComment[],
  outcomes: readonly CommentOutcomeOutput[],
): BoardComment[] {
  const byComment = new Map(outcomes.map((outcome) => [outcome.comment, outcome]));
  const records: BoardComment[] = [];
  for (const comment of comments) {
    const outcome = byComment.get(comment.id);
    if (outcome === undefined) continue;
    records.push({
      id: comment.id,
      by: comment.by,
      sha256: comment.sha256,
      outcome: boardOutcome(outcome),
    });
  }
  return records;
}

/**
 * `previous`'s comment records with `fresh`'s on top: one entry per comment id, the newer outcome
 * winning (an edited comment's new outcome replaces the one the board held), oldest first, and at
 * most `MAX_BOARD_COMMENTS` of them, the oldest dropped first so a new comment never loses its
 * outcome. A run that read comments passes the previous board's list and the records it built
 * (`commentRecords()`), and publishes the result.
 */
export function mergeComments(
  previous: readonly BoardComment[] | undefined,
  fresh: readonly BoardComment[],
): BoardComment[] {
  const byId = new Map<number, BoardComment>();
  for (const comment of previous ?? []) byId.set(comment.id, comment);
  for (const comment of fresh) byId.set(comment.id, comment);
  const all = [...byId.values()].sort((a, b) => a.id - b.id);
  return all.slice(Math.max(0, all.length - MAX_BOARD_COMMENTS));
}

/**
 * The comment mark a run that read the writers' comments leaves on the board: as far as it read
 * (`through`, past the previous mark), but never over a comment it read with no outcome among
 * `records`, the records it publishes. The mark then sits just below the first such comment above
 * the previous mark, so the next full re-plan reads it as new and gives it its outcome
 * (`commentOutcomeErrors()` in `fit.ts`), while the records of later comments stay above the mark.
 * It never moves back below `previous`. Undefined when there was no mark and the run read nothing.
 */
export function commentReadMark(input: {
  /** The previous board's `comments_read_through`. */
  previous: number | undefined;
  /** The last comment id the run read, or undefined when it read none. */
  through: number | undefined;
  /** The writer comments the run read. */
  read: readonly ReadComment[];
  /** The comment records the run publishes (`mergeComments()`). */
  records: readonly BoardComment[];
}): number | undefined {
  if (input.previous === undefined && input.through === undefined) return undefined;
  const previous = input.previous ?? 0;
  const recorded = new Set(input.records.map((record) => record.id));
  let mark = Math.max(previous, input.through ?? 0);
  // Each comment above the previous mark with no outcome pulls the mark just below it; the lowest
  // one wins, whatever order the comments come in.
  for (const comment of input.read) {
    if (comment.id > previous && comment.id <= mark && !recorded.has(comment.id)) {
      mark = comment.id - 1;
    }
  }
  return mark;
}

/** A board's comment records, checked: the errors they have, and the records to write back. */
interface CommentsCheck {
  errors: string[];
  entries: BoardComment[];
}

/** A board's settled list, checked: the errors it has, and the entries to write back. */
interface SettledCheck {
  errors: string[];
  entries: SettledEntry[];
}

/**
 * Why `settled` is not the list a board holds, and the entries it holds when it is:
 * - its shape (`strictSettledEntry`): a question whole, with 2 to 4 options and its answer;
 * - a recommendation among its options, as a question on `questions` has;
 * - at most `MAX_SETTLED` entries, and no id used twice among them;
 * - no entry naming `tasks`: a settled question names no task, so `answersForTask()` gives its
 *   answer to every task, whether it was carried from an earlier board or moved onto the list this
 *   round;
 * - no id on both `questions` and the list: a settled question is not asked again;
 * - each answer well-formed for its question (`settledAnswerErrors()`).
 * A board with no `settled` passes with none, as every board did before the list existed.
 */
function checkSettled(
  questions: readonly BoardQuestion[],
  settled: readonly unknown[] | undefined,
): SettledCheck {
  if (settled === undefined) return { errors: [], entries: [] };
  // Parsed as the board's field, so an issue's path names `settled` and the entry it is in.
  const parsed = z.object({ settled: strictSettled }).safeParse({ settled });
  if (!parsed.success) {
    return {
      errors: parsed.error.issues
        .slice(0, MAX_ERRORS)
        .map((issue) => `${BOARD_FILE}: ${issueText(issue, { settled })}`),
      entries: [],
    };
  }
  const entries: SettledEntry[] = [];
  const errors: string[] = [];
  const asked = new Set(questions.map((question) => question.id));
  const ids = new Set<string>();
  for (const [index, { tasks, ...entry }] of parsed.data.settled.entries()) {
    const at = `${BOARD_FILE}: settled.${index}`;
    if (tasks !== undefined) errors.push(`${at} names tasks, but a settled question names none`);
    if (entry.options[entry.recommended] === undefined) {
      errors.push(`${at}: ${entry.id} recommends ${entry.recommended}, which is not an option`);
    }
    if (ids.has(entry.id)) errors.push(`${at}: the id ${entry.id} is used twice`);
    ids.add(entry.id);
    if (asked.has(entry.id)) {
      errors.push(
        `${at}: ${entry.id} is also a question on this board, and a settled question is not asked again`,
      );
    }
    entries.push(entry);
  }
  errors.push(...settledAnswerErrors(entries));
  return { errors: errors.slice(0, MAX_ERRORS), entries };
}

/** A board's picks, checked: the errors it has, and the picks to write back. */
interface PicksCheck {
  errors: string[];
  picks: BoardPick[];
}

/**
 * One pick on a board: the planner's, with the `asked_at` the plan run stamps when it publishes
 * it. A board the plan run publishes from the plan's own picks holds them before that stamp, so
 * `checkBoard()` takes a pick with or without one, and keeps the picks as they are.
 */
export type BoardPick = PlanPick & { asked_at?: string };

/**
 * Why `picks` is not the list a board holds, and the picks it holds when it is:
 * - its shape (`strictBoardPick`): `p1`, `p2`, ... with the task it is for, its `value`, `follows`
 *   and `reason` within their caps (`MAX_PICK_VALUE_CHARS`, `MAX_PICK_FOLLOWS_CHARS`,
 *   `MAX_PICK_REASON_CHARS`), when it was asked (`asked_at`, which the plan run stamps: a board
 *   it published from the plan's own picks holds none), and the answer a writer gave it, when one
 *   has (`PickAnswer`, its text at most `MAX_ANSWER_CHARS` characters);
 * - no id used twice;
 * - an unanswered pick names a task of the board (`tasks`), while an answered pick may name none:
 *   a re-plan may have dropped the task its answer was given to;
 * - none unanswered at all when `unanswered` says so, as on a questions revision, which holds only
 *   the answered picks the carry-settled step copies onto it.
 * There is no cap on how many it holds: the plan's `MAX_PLAN_BYTES` and the status comment's
 * budget are the only bounds. A board with no `picks` passes with none, as every board did before
 * the list existed.
 */
function checkPicks(
  tasks: readonly string[],
  picks: readonly unknown[] | undefined,
  unanswered?: string,
): PicksCheck {
  if (picks === undefined) return { errors: [], picks: [] };
  // Parsed as the board's field, so an issue's path names `picks` and the pick it is in.
  const parsed = z.object({ picks: z.array(strictBoardPick) }).safeParse({ picks });
  if (!parsed.success) {
    return {
      errors: parsed.error.issues
        .slice(0, MAX_ERRORS)
        .map((issue) => `${BOARD_FILE}: ${issueText(issue, { picks })}`),
      picks: [],
    };
  }
  const checked: BoardPick[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  const known = new Set(tasks);
  for (const [index, pick] of parsed.data.picks.entries()) {
    const at = `${BOARD_FILE}: picks.${index}`;
    if (ids.has(pick.id)) errors.push(`${at}: the id ${pick.id} is used twice`);
    ids.add(pick.id);
    if (pick.answer === undefined) {
      if (unanswered !== undefined) errors.push(`${at}: ${unanswered}`);
      else if (!known.has(pick.task)) {
        errors.push(`${at}: names ${pick.task}, which is not a task`);
      }
    }
    checked.push(pick);
  }
  return { errors: errors.slice(0, MAX_ERRORS), picks: checked };
}

/**
 * Why `comments` is not the list a board holds, and the records it holds when it is:
 * - its shape (`strictComment`): a comment's id, author and body hash, and one outcome whose
 *   reason, when it has one, is at most `MAX_COMMENT_REASON_CHARS` characters;
 * - at most `MAX_BOARD_COMMENTS` records, oldest first, each comment once;
 * - `comments_read_through` present when the board has records: a record is a comment a run read.
 *   A record may sit above the mark: a run that gave a later comment an outcome keeps the mark
 *   below an earlier one it gave none (`commentReadMark()`).
 * A board with no `comments` passes with none, as every board did before the list existed.
 */
function checkComments(board: BoardMeta): CommentsCheck {
  const comments = board.comments;
  if (comments === undefined) return { errors: [], entries: [] };
  const parsed = z
    .object({ comments: z.array(strictComment).max(MAX_BOARD_COMMENTS) })
    .safeParse({ comments });
  if (!parsed.success) {
    return {
      errors: parsed.error.issues
        .slice(0, MAX_ERRORS)
        .map((issue) => `${BOARD_FILE}: ${issueText(issue, { comments })}`),
      entries: [],
    };
  }
  const entries = parsed.data.comments;
  const errors: string[] = [];
  const readThrough = board.comments_read_through;
  for (const [index, entry] of entries.entries()) {
    const before = entries[index - 1];
    if (before !== undefined && entry.id <= before.id) {
      errors.push(
        `${BOARD_FILE}: comments.${index} records comment ${entry.id}, after comments.${index - 1}'s ${before.id}; the list is oldest first, each comment once`,
      );
    }
    if (readThrough === undefined) {
      errors.push(
        `${BOARD_FILE}: comments.${index} records comment ${entry.id}, but comments_read_through is absent; a run records only the comments it read`,
      );
    }
  }
  return { errors: errors.slice(0, MAX_ERRORS), entries };
}

/**
 * Checks a `phase: "questions"` board, which asks design questions and plans no tasks yet: no
 * tasks, an outline of 1 to `MAX_OUTLINE` one-line strings, 1 to `MAX_DESIGN_QUESTIONS` design
 * questions with 2 to 4 lettered options and a recommendation among them, `questions_round` 1 or
 * `MAX_QUESTION_ROUNDS`, one well-formed answer per question (`answerErrors()`), a settled list
 * it may carry for the detail questions it settled (`checkSettled()`), the answered picks the
 * carry-settled step copied onto it and no unanswered one (`checkPicks()`), and no task feedback.
 * The policy decides nothing here: with no tasks planned, nothing is built or merged yet. It
 * returns the board as the branch holds it, with no tasks and its questions.
 */
function checkQuestionsRevision(board: BoardMeta): BoardCheck {
  const shape = strictQuestions.safeParse(board);
  if (!shape.success) {
    return {
      ok: false,
      errors: shape.error.issues
        .slice(0, MAX_ERRORS)
        .map((issue) => `${BOARD_FILE}: ${issueText(issue, board)}`),
    };
  }
  const { summary, outline, out_of_scope: outOfScope, questions_round: round } = shape.data;
  const errors: string[] = [];
  if (board.tasks.length > 0) {
    errors.push(
      `${BOARD_FILE}: a questions revision has no tasks, but this one has ${board.tasks.length}`,
    );
  }
  if (round !== 1 && round !== MAX_QUESTION_ROUNDS) {
    errors.push(
      `${BOARD_FILE}: questions_round is ${JSON.stringify(round)}, not 1 or ${MAX_QUESTION_ROUNDS}`,
    );
  }
  if ((board.feedback?.length ?? 0) > 0) {
    errors.push(`${BOARD_FILE}: a questions revision holds no task feedback`);
  }
  const picks = checkPicks(
    [],
    board.picks,
    "a questions revision holds only the answered picks the carry-settled step copies onto it",
  );
  errors.push(...picks.errors);
  const questions: BoardQuestion[] = shape.data.questions.map(({ tasks, ...question }) => ({
    ...question,
    ...(tasks !== undefined ? { tasks } : {}),
  }));
  for (const question of shape.data.questions) {
    if (question.options[question.recommended] === undefined) {
      errors.push(
        `${BOARD_FILE}: ${question.id} recommends ${question.recommended}, which is not an option`,
      );
    }
    if ((question.tasks?.length ?? 0) > 0) {
      errors.push(`${BOARD_FILE}: ${question.id} is a design question, so it names no tasks`);
    }
  }
  errors.push(...answerErrors(questions, board.answers));
  const settled = checkSettled(questions, board.settled);
  errors.push(...settled.errors);
  const comments = checkComments(board);
  errors.push(...comments.errors);
  if (errors.length > 0) return { ok: false, errors };
  const {
    version,
    repo,
    issue,
    direction,
    base_sha: baseSha,
    plan_run: planRun,
    planned_at: plannedAt,
    answers,
    replan,
    answers_read_through: readThrough,
  } = board;
  return {
    ok: true,
    board: {
      version,
      repo,
      issue,
      direction,
      base_sha: baseSha,
      plan_run: planRun,
      planned_at: plannedAt,
      phase: "questions",
      questions_round: round === 1 ? 1 : 2,
      summary,
      questions,
      outline,
      out_of_scope: outOfScope,
      tasks: [],
      answers,
      replan,
      answers_read_through: readThrough,
      ...(board.settled !== undefined ? { settled: settled.entries } : {}),
      ...(board.picks !== undefined ? { picks: picks.picks } : {}),
      ...(board.comments_read_through !== undefined
        ? { comments_read_through: board.comments_read_through }
        : {}),
      ...(board.comments !== undefined ? { comments: comments.entries } : {}),
    },
  };
}

/**
 * One of a board's picks as `validatePlan()` reads it, or none: the planner's fields alone. A pick
 * a writer answered is the board's own, since `validatePlan()` refuses an answer and its task may
 * have been dropped since; `checkPicks()` checks every pick the board holds.
 */
function planPick(pick: unknown): unknown[] {
  if (typeof pick !== "object" || pick === null) return [pick];
  const fields = pick as Record<string, unknown>;
  if (fields.answer !== undefined) return [];
  return [
    {
      id: fields.id,
      task: fields.task,
      value: fields.value,
      follows: fields.follows,
      reason: fields.reason,
    },
  ];
}

/**
 * A board's plan fields, as `validatePlan()` reads them: a board stores a question's options as a
 * lettered record, while `strictPlan` expects an array, so `checkBoard()` and a carry re-plan's
 * merged board both come through here. Tasks' `build` and `merge` are dropped: the check sets
 * them again from the policy. Picks are passed through too (`planPick()`), so the caps and ids a
 * board holds are checked again.
 */
export function planFields(board: PlanBoard): PlanFields {
  return {
    summary: board.summary,
    questions: board.questions.map((question) => ({
      ...question,
      options: Object.values(question.options),
    })),
    out_of_scope: board.out_of_scope,
    tasks: board.tasks.map(({ build: _build, merge: _merge, ...task }) => task),
    ...(board.picks !== undefined ? { picks: board.picks.flatMap(planPick) } : {}),
  };
}

/** A board's plan fields, in the shape `validatePlan()` reads. */
export interface PlanFields {
  summary: unknown;
  questions: PlanFieldQuestion[];
  out_of_scope: unknown;
  tasks: unknown[];
  picks?: unknown[];
}

/** One of a board's questions as `validatePlan()` reads it: its options in letter order. */
export interface PlanFieldQuestion {
  id: unknown;
  text: unknown;
  options: unknown[];
  recommended: unknown;
  kind?: unknown;
  tasks?: unknown;
}

/** What `planFields()` needs of a board: the loose shape `board.json` holds before the check. */
export interface PlanBoard {
  summary: unknown;
  questions: readonly PlanBoardQuestion[];
  out_of_scope: unknown;
  tasks: readonly PlanBoardTask[];
  /** The board's picks, as `board.json` holds them: `planPick()` reads the planner's fields. */
  picks?: readonly unknown[];
}

interface PlanBoardQuestion {
  id: unknown;
  text: unknown;
  options: Record<string, unknown>;
  recommended: unknown;
  kind?: unknown;
  tasks?: unknown;
}

interface PlanBoardTask {
  id?: unknown;
  title?: unknown;
  depends_on?: unknown;
  files?: unknown;
  changes?: unknown;
  brief?: unknown;
  done?: unknown;
  size?: unknown;
  build?: unknown;
  merge?: unknown;
}

export type BoardCheck = { ok: true; board: Board } | { ok: false; errors: string[] };

/**
 * Checks a committed `board.json`, for an approval: it parses, names `repo` and `issue`, passes
 * `validatePlan()` against `policy` (the default branch's now), and records the `build` and
 * `merge` that check sets today, so a board the policy has since changed is never approved.
 * It does not check the patterns against the repository's root (`rootError()`): that check helps
 * the planner name existing paths, at the commit it read, and decides nothing about safety (the
 * build is held to the area whether or not it exists), while the default branch may since have
 * moved, so re-checking it here would put an approved board on hold for a rename. Nor does it
 * resolve a task's `changes` against that tree (`changesOutsideArea()`), for the same reason: the
 * plan run makes that check, and the build is held to the area either way.
 * A tasks revision keeps the `questions_round` it carries, 1 or `MAX_QUESTION_ROUNDS` when it has
 * one: an answer run writes the checked board as its new revision, so the round the design
 * questions were asked in must survive it and reach the re-plan's previous board. It keeps its
 * `settled` list too, checked by `checkSettled()`, so the answered questions a plan carries stay
 * on the board, and its `picks`, checked by `checkPicks()`, so the values the planner picked and
 * the answers writers gave them stay with it. It keeps the comment records and their mark as it
 * keeps `settled`, checked by `checkComments()`, so a run that writes the checked board as its
 * next revision keeps what the last run read and what it did with each comment. It keeps the
 * `what_changed` list a re-plan stored as it is, so an approval or an answer run, which writes
 * the checked board as its next revision, shows the same list.
 */
export function checkBoard(
  text: string,
  expected: { repo: string; issue: number },
  policy: RepoPolicy,
): BoardCheck {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [`${BOARD_FILE} is not JSON: ${String(error)}`] };
  }
  const meta = boardMeta.safeParse(json);
  if (!meta.success) {
    return {
      ok: false,
      errors: meta.error.issues
        .slice(0, MAX_ERRORS)
        .map((issue) => `${BOARD_FILE}: ${issue.path.join(".") || "(root)"}: ${issue.message}`),
    };
  }
  const board = meta.data;
  if (board.repo.toLowerCase() !== expected.repo.toLowerCase() || board.issue !== expected.issue) {
    return { ok: false, errors: [`${BOARD_FILE} is for ${board.repo}#${board.issue}`] };
  }
  for (const question of board.questions) {
    const letters = Object.keys(question.options);
    if (letters.some((letter, index) => letter !== OPTION_LETTERS[index])) {
      return { ok: false, errors: [`${BOARD_FILE}: question options must be lettered a, b, ...`] };
    }
  }
  // A questions revision asks its design questions and plans no tasks yet: it has its own shape.
  if (board.phase === "questions") return checkQuestionsRevision(board);
  // A board a shortcut wrote has one shape, and the factory builds its one task whatever the
  // policy says of its area: the build refuses those paths instead (`shortcutBoardErrors()`).
  const source = board.source ?? null;
  if (source !== null) {
    const shape = shortcutBoardErrors(source, board);
    if (shape.length > 0) return { ok: false, errors: shape };
  }
  const checked = validatePlan(planFields(board), policy);
  if (!checked.ok) return checked;
  // A shortcut board's area leaves out what the build refuses (`shortcutBoardErrors()`).
  if (source !== null) for (const task of checked.plan.tasks) task.build = "factory";
  const errors: string[] = [];
  for (const [index, task] of checked.plan.tasks.entries()) {
    const recorded = board.tasks[index]!;
    if (recorded.build !== task.build || recorded.merge !== task.merge) {
      errors.push(
        `${task.id}: the board says build ${String(recorded.build)}, merge ${String(recorded.merge)}, but the policy now gives build ${task.build}, merge ${task.merge}`,
      );
    }
  }
  errors.push(...answerErrors(checked.plan.questions, board.answers));
  const settled = checkSettled(checked.plan.questions, board.settled);
  errors.push(...settled.errors);
  const picks = checkPicks(
    checked.plan.tasks.map((task) => task.id),
    board.picks,
  );
  errors.push(...picks.errors);
  const round = board.questions_round;
  const comments = checkComments(board);
  errors.push(...comments.errors);
  if (round !== undefined && round !== 1 && round !== MAX_QUESTION_ROUNDS) {
    errors.push(
      `${BOARD_FILE}: questions_round is ${JSON.stringify(round)}, not 1 or ${MAX_QUESTION_ROUNDS}`,
    );
  }
  const feedback = board.feedback ?? [];
  if (feedback.length > 0 && !board.replan) {
    errors.push(`${BOARD_FILE}: task feedback on a board that waits for no re-plan`);
  }
  for (const [index, item] of feedback.entries()) {
    const task = checked.plan.tasks.find((candidate) => candidate.id === item.task);
    if (task === undefined) {
      errors.push(`${BOARD_FILE}: feedback.${index} is about ${item.task}, which is not a task`);
    } else if (item.item !== undefined && item.item > task.done.length) {
      errors.push(
        `${BOARD_FILE}: feedback.${index} is about ${item.task} done item ${item.item}, which the task does not have`,
      );
    }
  }
  errors.push(...amendErrors(board));
  if (errors.length > 0) return { ok: false, errors };
  const {
    version,
    repo,
    issue,
    direction,
    base_sha: baseSha,
    plan_run: planRun,
    planned_at: plannedAt,
    answers,
    replan,
    answers_read_through: readThrough,
  } = board;
  return {
    ok: true,
    board: {
      version,
      repo,
      issue,
      direction,
      base_sha: baseSha,
      plan_run: planRun,
      planned_at: plannedAt,
      ...checked.plan,
      answers,
      replan,
      answers_read_through: readThrough,
      ...(board.settled !== undefined ? { settled: settled.entries } : {}),
      ...(board.picks !== undefined ? { picks: picks.picks } : {}),
      ...(round === 1 || round === 2 ? { questions_round: round } : {}),
      ...(board.comments_read_through !== undefined
        ? { comments_read_through: board.comments_read_through }
        : {}),
      ...(board.comments !== undefined ? { comments: comments.entries } : {}),
      ...(board.feedback !== undefined ? { feedback: board.feedback } : {}),
      ...(board.carry !== undefined ? { carry: board.carry } : {}),
      ...(board.amend !== undefined ? { amend: board.amend } : {}),
      ...(board.plans_read_through !== undefined
        ? { plans_read_through: board.plans_read_through }
        : {}),
      ...(board.what_changed !== undefined ? { what_changed: board.what_changed } : {}),
      ...(source === null ? {} : { source }),
    },
  };
}

/**
 * Why a board's amend record and its `/plan` mark do not hold together, or an empty list: the
 * record is cumulative since the approval, oldest first, with each comment once; every comment it
 * records is at or below `plans_read_through`, the mark an amend run advances; and every id it
 * names is a task's. The record and the mark are bookkeeping: `checkBoard()` checks them, and no
 * check compares them with another board.
 */
function amendErrors(board: BoardMeta): string[] {
  const amend = board.amend ?? [];
  const readThrough = board.plans_read_through;
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const [index, entry] of amend.entries()) {
    const before = amend[index - 1];
    if (before !== undefined && entry.comment <= before.comment) {
      errors.push(
        `${BOARD_FILE}: amend.${index} records comment ${entry.comment}, after amend.${index - 1}'s ${before.comment}; the record is cumulative, oldest first, each comment once`,
      );
    }
    if (readThrough === undefined || entry.comment > readThrough) {
      errors.push(
        `${BOARD_FILE}: amend.${index} records comment ${entry.comment}, but plans_read_through is ${readThrough === undefined ? "absent" : String(readThrough)}; an amend run marks every comment it handles`,
      );
    }
    const named = [
      ...entry.record.named,
      ...entry.record.follow_ons.map((followOn) => followOn.id),
      ...entry.record.adds.map((add) => add.id),
      ...entry.record.drops.map((drop) => drop.id),
    ];
    for (const id of named) {
      if (!/^t\d{2}$/.test(id)) ids.add(`${BOARD_FILE}: amend.${index} names ${id}, not a task id`);
    }
  }
  errors.push(...ids);
  return errors;
}

const approvalSchema = z
  .object({
    approved_sha: z.string().regex(/^[0-9a-f]{40}$/),
    by: z.string().min(1),
    event_id: z.number().int().positive(),
    at: z.string().min(1),
  })
  .strict();

/** A committed `approval.json`, or null if it is not one the factory writes. */
export function parseApproval(text: string): ApprovalRecord | null {
  try {
    const parsed = approvalSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type ApprovedBoardCheck =
  | { ok: true; board: Board; approval: ApprovalRecord; status: BuildStatus | null }
  | { ok: false; errors: string[] };

/**
 * Checks an approved board as the scheduler and the builder read it, never cached: `board.json`
 * passes `checkBoard()` against `policy` (the default branch's now) and is not waiting for a
 * re-plan, `approval.json` approves `approvedSha` (the commit whose `board.json` this is: the
 * branch's reader, `readApprovedBoard()`, checks it is unchanged since), and `status.json`, when
 * there is one yet, tracks that commit and fits the board (`parseStatus()`). Anything else fails
 * closed: nothing is built from it.
 */
export function checkApprovedBoard(
  files: { board: string; approval: string; status: string | null },
  expected: { repo: string; issue: number; approvedSha: string },
  policy: RepoPolicy,
  caps: { retries: number; fixRounds: number; conflictRounds: number },
): ApprovedBoardCheck {
  const checked = checkBoard(files.board, expected, policy);
  if (!checked.ok) return checked;
  if (checked.board.phase === "questions") {
    return {
      ok: false,
      errors: [`${BOARD_FILE}: answer the questions; the factory plans the tasks next`],
    };
  }
  if (checked.board.replan) {
    return { ok: false, errors: [`${BOARD_FILE} waits for a re-plan`] };
  }
  const approval = parseApproval(files.approval);
  if (approval === null) return { ok: false, errors: [`${APPROVAL_FILE} is not well-formed`] };
  if (approval.approved_sha !== expected.approvedSha) {
    return {
      ok: false,
      errors: [`${APPROVAL_FILE} approves ${approval.approved_sha}, not ${expected.approvedSha}`],
    };
  }
  if (files.status === null) return { ok: true, board: checked.board, approval, status: null };
  const status = parseStatus(files.status, checked.board, expected.approvedSha, caps);
  if (!status.ok) return status;
  return { ok: true, board: checked.board, approval, status: status.status };
}
