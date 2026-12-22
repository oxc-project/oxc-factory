/**
 * Answers to a plan's questions: the boxes a writer ticks in the status comment, and the
 * comments that quote-reply a question line. Pure, so it is unit-tested; the plan workflow reads
 * the comments and checks every author live.
 *
 * The status comment renders each question as a line `Question qN: ...` followed by one
 * checkbox per option, `- [x] **qN a.** ...`, and one for Other, `- [ ] **qN other.** ...`. The
 * box of the recorded answer is ticked; the planner's recommendation is recorded until a writer
 * answers. Nothing here trusts a checkbox's or a quote's text beyond the question id and letter
 * it names.
 *
 * Until the board is approved, each task has a line `Task tNN: <title>` in the status comment,
 * a paragraph of its own (the briefs are on the board page). A comment that quote-replies it gives
 * feedback on
 * that task, which is recorded on the board like an answer and makes the factory plan again.
 *
 * A value the planner picked for an open ask it could not ask about (`PlanPick`) has a line
 * `Pick pN: <value>`. A comment that quote-replies it answers that pick with its own text, which
 * the board records as the pick's answer, and the factory plans again.
 */
import { z } from "zod";
import {
  MAX_ANSWER_CHARS,
  MAX_FEEDBACK,
  OPTION_LETTERS,
  type Board,
  type BoardAnswer,
  type BoardFeedback,
  type BoardQuestion,
  type DirectionPin,
  type OptionLetter,
  type PickAnswer,
  type PlanPick,
  type SettledEntry,
} from "./board.ts";
import { isBot } from "../webhook.ts";
import { isCaptainCommand } from "../captain/webhook.ts";
import { isPlanCommand } from "./amend-command.ts";

/** What a box answers: one of the question's letters, or Other. */
export type Choice = OptionLetter | "other";

/**
 * A box the edit ticked: it was unticked before, and is ticked now. An option box answers its
 * question with `choice`; the plan box, which only a questions revision shows, takes every
 * recommendation still on for the writer who ticks it (`resolveAnswers()`).
 */
export type Tick = { kind: "option"; question: string; choice: Choice } | { kind: "plan" };

/** The marker of the board revision a status comment shows. */
export function revisionMarker(sha: string): string {
  return `<!-- oxc-factory:revision sha=${sha} -->`;
}

/** The board revision a status comment's text shows (`revisionMarker()`), or null. */
export function shownRevision(body: string): string | null {
  const matches = [...body.matchAll(/<!-- oxc-factory:revision sha=([0-9a-f]{40}) -->/g)];
  return matches.length === 1 ? matches[0]![1]! : null;
}

/** The line a question starts with in the status comment, which a quote-reply quotes. */
export function questionLine(id: string): string {
  return `Question ${id}:`;
}

/** The line a task starts with in the status comment, which a quote-reply quotes. */
export function taskLine(id: string): string {
  return `Task ${id}:`;
}

/**
 * The line a pick starts with in the status comment, which a quote-reply answers with the writer's
 * own value. A pick's id runs to three digits (`PICK_ID` in `board.ts`), since a plan holds as many
 * picks as it fits.
 */
export function pickLine(id: string): string {
  return `Pick ${id}:`;
}

const BOX = /^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+\*\*(q\d{1,2}) ([a-d]|other)\.\*\*/;

/**
 * The bold text of the plan box, as a questions revision's status comment shows it. The line
 * (`planBoxLine()`) and the reader (`PLAN_BOX`) both build from it, so the two cannot drift.
 */
export const PLAN_BOX_TEXT = "Plan the tasks with these answers.";

/** `PLAN_BOX_TEXT` as a regex matches it: its full stop is a full stop, not any character. */
const PLAN_BOX_PATTERN = PLAN_BOX_TEXT.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

const PLAN_BOX = new RegExp(
  `^[ \\t]*[-*+][ \\t]+\\[([ xX])\\][ \\t]+\\*\\*${PLAN_BOX_PATTERN}\\*\\*`,
);

/**
 * The key `boxes()` gives the plan box, beside the questions' `qN a` ones. The plan box is the
 * one box a questions revision has that is no question's: ticking it takes every recommendation
 * still on, for the writer who ticks it.
 */
export const PLAN_BOX_KEY = "plan";

/** The plan box's line in a questions revision's status comment (`PLAN_BOX` reads it back). */
export function planBoxLine(): string {
  return `- [ ] **${PLAN_BOX_TEXT}** Ticking it takes the recommendation still on for every question, as accepted by whoever ticks it; the factory records them and plans the tasks.`;
}

/** Each box in a status comment's text, by `qN a` or `PLAN_BOX_KEY`: whether it is ticked. */
export function boxes(body: string): Map<string, boolean> {
  const found = new Map<string, boolean>();
  for (const line of body.split(/\r?\n/)) {
    const option = BOX.exec(line);
    const match = option ?? PLAN_BOX.exec(line);
    if (!match) continue;
    const key = option === null ? PLAN_BOX_KEY : `${option[2]} ${option[3]}`;
    // A box listed twice is not one the factory rendered: it counts as unticked.
    found.set(key, !found.has(key) && match[1] !== " ");
  }
  return found;
}

/**
 * The boxes an edit of the status comment ticked: unticked (or absent) in `from`, ticked in
 * `to`. Unticking a box answers nothing.
 */
export function tickChanges(from: string, to: string): Tick[] {
  const before = boxes(from);
  const ticks: Tick[] = [];
  for (const [key, ticked] of boxes(to)) {
    if (!ticked || before.get(key) === true) continue;
    if (key === PLAN_BOX_KEY) {
      ticks.push({ kind: "plan" });
      continue;
    }
    const [question, choice] = key.split(" ") as [string, Choice];
    ticks.push({ kind: "option", question, choice });
  }
  return ticks;
}

const QUOTED_LINE =
  /^[ \t]*>[ \t>]*(?:\*\*)?(?:Question (q\d{1,2})\b|Task (t\d{2})\b(?: done (\d{1,2}):)?|Pick (p\d{1,3})\b)(.*)$/;

/**
 * A quoted line only a quote of the whole status comment holds, in the factory's own words: its
 * task table's header, the board's link or revision line, its approval line, or one of its
 * markers. Agent text cannot pass for one by accident: a brief's own `| Task |` table does not
 * name the factory's columns.
 */
const QUOTED_STATUS =
  /^[ \t]*>[ \t>]*(?:\|[ \t]*Task[ \t]*\|[ \t]*Title[ \t]*\|[ \t]*Depends on[ \t]*\||Board: \[?`?board\.json|Board revision: `?[0-9a-f]{40}|To approve this revision, someone who can push|<!-- oxc-factory:)/;

/** What a comment says below one quoted line: an answer to a question or pick, or task feedback. */
interface QuotedItem {
  /**
   * `done` for a quote of one done item's line, `Task tNN done M: ...`; `pick` for a pick's line,
   * `Pick pN: ...`.
   */
  kind: "question" | "task" | "done" | "pick";
  id: string;
  /** The done item's number when the quote names one (`Task tNN done M:`), else null. */
  item: number | null;
  /**
   * The rest of the quoted line, after the id: a task's title, or a done item's text, as the
   * comment showed it.
   */
  quoted: string;
  text: string;
}

/**
 * For each quoted question, task, done item or pick line (`> Question qN: ...`, `> Task tNN: ...`,
 * `> Task tNN done M: ...`, `> Pick pN: ...`) in a comment, the comment's own lines after it, up to
 * the next quoted line. The rest of the quote is left out. A comment that quotes the status
 * comment's own structure (`quotesWholeStatus()`) quotes the whole comment, not one line, and
 * answers nothing.
 */
function quotedItems(body: string): QuotedItem[] {
  if (quotesWholeStatus(body)) return [];
  const items: (Omit<QuotedItem, "text"> & { lines: string[] })[] = [];
  for (const line of body.split(/\r?\n/)) {
    const quoted = QUOTED_LINE.exec(line);
    if (quoted) {
      const quotedText = quoted[5]!.replace(/^:/, "");
      items.push(
        quoted[1] !== undefined
          ? { kind: "question", id: quoted[1], item: null, quoted: quotedText, lines: [] }
          : quoted[4] !== undefined
            ? { kind: "pick", id: quoted[4], item: null, quoted: quotedText, lines: [] }
            : quoted[3] !== undefined
              ? {
                  kind: "done",
                  id: quoted[2]!,
                  item: Number(quoted[3]),
                  quoted: quotedText,
                  lines: [],
                }
              : { kind: "task", id: quoted[2]!, item: null, quoted: quotedText, lines: [] },
      );
      continue;
    }
    if (/^[ \t]*>/.test(line)) continue;
    items.at(-1)?.lines.push(line);
  }
  return items.map(({ kind, id, item, quoted, lines }) => ({
    kind,
    id,
    item,
    quoted,
    text: lines.join("\n").trim(),
  }));
}

/**
 * Whether a comment quotes the status comment's own structure (`QUOTED_STATUS`: its task table's
 * header, the board's line, its markers), as Quote reply on the whole comment does. Its question
 * and task lines then say nothing about which one the text below answers, so none counts.
 */
export function quotesWholeStatus(body: string): boolean {
  return body.split(/\r?\n/).some((line) => QUOTED_STATUS.test(line));
}

/** A comment's answer to one question: the text after the quoted question line. */
export interface QuoteAnswer {
  question: string;
  text: string;
}

/**
 * The answers in a comment that quote-replies question lines (`> Question qN: ...`): for each
 * quoted question line, the comment's own lines after it, up to the next quoted question or task
 * line. Several questions can be answered in one comment.
 */
export function quoteAnswers(body: string): QuoteAnswer[] {
  return quotedItems(body)
    .filter((item) => item.kind === "question")
    .map((item) => ({ question: item.id, text: item.text }));
}

/** A comment's answer to one pick: the text after the quoted pick line. */
export interface QuotePick {
  pick: string;
  text: string;
}

/**
 * The answers in a comment that quote-replies pick lines (`> Pick pN: ...`): for each quoted pick
 * line, the comment's own lines after it, up to the next quoted question, task or pick line.
 * Several picks can be answered in one comment.
 */
export function quotePicks(body: string): QuotePick[] {
  return quotedItems(body)
    .filter((item) => item.kind === "pick")
    .map((item) => ({ pick: item.id, text: item.text }));
}

/** A comment's feedback on one task, or on one of its done items. */
export interface QuoteFeedback {
  task: string;
  /**
   * The done item's number when the quote names one (`> Task tNN done M: ...`): the feedback is
   * about that item alone. Absent when it is about the task as a whole.
   */
  item?: number;
  /**
   * The rest of the quoted line: the task's title as the comment showed it, or part of it, or a
   * done item's text.
   */
  title: string;
  text: string;
}

/**
 * The feedback in a comment that quote-replies task lines (`> Task tNN: ...`) or one done item's
 * line (`> Task tNN done M: ...`), as `quoteAnswers()` reads answers. Several tasks can get
 * feedback in one comment.
 */
export function quoteFeedback(body: string): QuoteFeedback[] {
  return quotedItems(body)
    .filter((item) => item.kind === "task" || item.kind === "done")
    .map((item) => ({
      task: item.id,
      ...(item.item === null ? {} : { item: item.item }),
      title: item.quoted,
      text: item.text,
    }));
}

/** The named HTML entities `titleKey()` decodes; the summary shows each as its character. */
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Text as `sameTitle()` compares it: its letters and digits only, lowercase, with its HTML
 * entities decoded as the summary shows them; null when it holds a named entity not in
 * `ENTITIES`, which could stand for a letter.
 */
function titleKey(text: string): string | null {
  let unknown = false;
  const decoded = text.replaceAll(
    /&(?:#([0-9]{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]*));/gi,
    (entity, dec?: string, hex?: string, name?: string) => {
      const code = dec !== undefined ? Number(dec) : hex !== undefined ? parseInt(hex, 16) : null;
      if (code !== null) return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      const char = ENTITIES[name!.toLowerCase()];
      if (char === undefined) unknown = true;
      return char ?? entity;
    },
  );
  return unknown ? null : decoded.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Whether a quoted line's rest (`quoted`) may show `text`, a task's title or a done item's own
 * text: empty (the quote stops at the id), or, compared by letters and digits only, so the escapes
 * and zero-width spaces the comment's rendering adds do not count, a start of it. Text with an
 * entity `titleKey()` cannot decode is not compared; the feedback's time still is.
 */
export function sameTitle(quoted: string, title: string): boolean {
  const key = titleKey(title);
  if (key === null) return true;
  return key.startsWith(titleKey(quoted) ?? "");
}

/** Whether a comment quotes a question, task or pick line, so it may answer one or give feedback. */
export function hasQuoteAnswer(body: string): boolean {
  return body.split(/\r?\n/).some((line) => QUOTED_LINE.test(line));
}

/** The answers every question starts with: the planner's recommendation, asked at `at`. */
export function recommendedAnswers(questions: readonly BoardQuestion[], at: string): BoardAnswer[] {
  return questions.map((question) => ({
    question: question.id,
    asked_at: at,
    kind: "recommended",
    option: question.recommended,
    text: null,
    by: null,
    at: null,
    comment: null,
  }));
}

/**
 * Whether every question has a writer's answer: an `option`, `accepted` or `other` one. A
 * `recommended` answer is the planner's suggestion, which no one chose. A questions revision
 * whose questions are all answered starts the tasks run (`#tasks()` in the plan workflow).
 */
export function allAnswered(answers: readonly BoardAnswer[]): boolean {
  return answers.length > 0 && answers.every((answer) => answer.kind !== "recommended");
}

/**
 * Whether two questions are asked in the same words: same id, text and options. A settled entry
 * reads as the question it asks, so a re-plan keeps an answer by it (`carry.ts`).
 */
export function sameWords(a: BoardQuestion, b: BoardQuestion): boolean {
  return (
    a.id === b.id && a.text === b.text && JSON.stringify(a.options) === JSON.stringify(b.options)
  );
}

/** A settled entry as the question it asks, for the comparisons that read a board's questions. */
function settledQuestion(entry: SettledEntry): BoardQuestion {
  return {
    id: entry.id,
    text: entry.text,
    options: entry.options,
    recommended: entry.recommended,
    ...(entry.kind === undefined ? {} : { kind: entry.kind }),
  };
}

/**
 * The question `id` was asked as on `previous`, and the answer it holds: its open question and
 * answer, or else its settled entry, whose answer a writer gave. Null when the previous board
 * asked it nowhere. An open question nobody answered comes back with no answer.
 */
function askedBefore(
  previous: {
    questions: readonly BoardQuestion[];
    answers: readonly BoardAnswer[];
    settled?: readonly SettledEntry[];
  },
  id: string,
): { question: BoardQuestion; answer: BoardAnswer | undefined } | null {
  const question = previous.questions.find((old) => old.id === id);
  if (question !== undefined) {
    return { question, answer: previous.answers.find((old) => old.question === id) };
  }
  const entry = previous.settled?.find((old) => old.id === id);
  return entry === undefined ? null : { question: settledQuestion(entry), answer: entry.answer };
}

/**
 * Whether the previous board settled `question`: it asked it as a design question in the same
 * words (id, text and options, as `carryAnswers()` carries an answer) and a writer answered it
 * (`option`, `accepted` or `other`). A detail question's answer is a patch for its tasks, never a
 * design decision. A question the previous board moved onto its settled list counts the same way:
 * its entry is the question as it was asked, with its answer. The caller passes only a board
 * planned for the same direction (`plannedFor()`). A questions round that asks only such questions
 * asks nothing new (`validateQuestions()`), so the run goes on to plan the tasks.
 */
export function answeredInSameWords(
  previous: {
    questions: readonly BoardQuestion[];
    answers: readonly BoardAnswer[];
    settled?: readonly SettledEntry[];
  } | null,
  question: BoardQuestion,
): boolean {
  if (!previous) return false;
  const before = askedBefore(previous, question.id);
  if (before === null || before.answer === undefined) return false;
  const { question: asked, answer } = before;
  return (
    asked.kind === "design" &&
    (answer.kind === "option" || answer.kind === "accepted" || answer.kind === "other") &&
    sameWords(asked, question)
  );
}

/**
 * The answers of a new plan's questions. A question the previous board asked in the same words
 * (id, text and options), open or settled, keeps when it was asked, so a quote-reply of its line
 * still counts, and a person's answer (`option` or `other`), whatever the new recommendation: only
 * a question whose id, text or options changed is asked again. A \`recommended\` answer
 * is the previous planner's suggestion, which no one chose, so it is never carried: the question
 * starts from the new plan's recommendation. Any other question is asked at `at`.
 */
export function carryAnswers(
  previous: {
    questions: readonly BoardQuestion[];
    answers: readonly BoardAnswer[];
    settled?: readonly SettledEntry[];
  } | null,
  questions: readonly BoardQuestion[],
  at: string,
): BoardAnswer[] {
  const fresh = recommendedAnswers(questions, at);
  if (!previous) return fresh;
  return questions.map((question, index) => {
    const before = askedBefore(previous, question.id);
    const answer = before?.answer;
    if (before === null || answer === undefined || !sameWords(before.question, question)) {
      return fresh[index]!;
    }
    if (answer.kind !== "recommended") return answer;
    return { ...fresh[index]!, asked_at: answer.asked_at };
  });
}

/**
 * The plan's questions as a tasks revision carries them: a question the previous board asked in
 * the same words (id, text and options) as a design question stays `kind: "design"`, so the
 * revision still shows the decision a writer answered and the round cap counts it, even when the
 * planner left the kind out. A question that names tasks of its own stays a detail question.
 */
export function carryQuestionKinds(
  previous: { questions: readonly BoardQuestion[] } | null,
  questions: readonly BoardQuestion[],
): BoardQuestion[] {
  return questions.map((question) => {
    const before = previous?.questions.find((old) => old.id === question.id);
    const design =
      before?.kind === "design" &&
      sameWords(before, question) &&
      (question.tasks?.length ?? 0) === 0;
    return design ? { ...question, kind: "design" } : { ...question };
  });
}

/**
 * A comment that may answer questions or give task feedback: its id, its author (who can push)
 * and when it was made.
 */
export interface AnswerComment {
  id: number;
  author: string;
  createdAt: string;
  body: string;
}

/** Most quote-reply authors one run finds can push; more is a sign of something unusual. */
export const MAX_QUOTE_WRITERS = 20;
/**
 * Most distinct quote-reply authors one run checks for push access. Only this bounds what
 * people who cannot push can make a run spend: each costs one check and then counts for
 * nothing, so they cannot use up `MAX_QUOTE_WRITERS`.
 */
export const MAX_QUOTE_CHECKS = 200;

/** A comment as `issues.listComments` gives it. */
export interface QuoteListedComment {
  id: number;
  user?: { login: string; type?: string } | null;
  body?: string | null;
  created_at: string;
}

/**
 * The quote-replies (`hasQuoteAnswer()`) after comment `after` whose author can push
 * (`canPush`, called once per author). Only authors who can push count toward
 * `MAX_QUOTE_WRITERS`; every checked author counts toward `MAX_QUOTE_CHECKS`. `readThrough` is
 * the last comment read in full: it stops before the first quote-reply whose author a cap left
 * unchecked, so a later run reads it again, and `unchecked` says one was. A comment by someone
 * who cannot push is read and skipped, so it never holds `readThrough` back. A `/plan` command
 * (`isPlanCommand()`) is read and skipped too, even one that quotes a line: it is an amend run's,
 * never an answer or task feedback, so `carriesOnlyFeedback()` never counts it. A captain
 * request (`isCaptainCommand()`) is read and skipped the same way, even one that quotes a line,
 * and spends no author check: the captain acts on it, never the plan run.
 */
export async function quoteReplies(
  comments: readonly QuoteListedComment[],
  after: number,
  canPush: (login: string) => Promise<boolean>,
): Promise<{ quotes: AnswerComment[]; readThrough: number; unchecked: boolean }> {
  const checked = new Map<string, boolean>();
  let writers = 0;
  const quotes: AnswerComment[] = [];
  let readThrough = after;
  for (const comment of [...comments].sort((a, b) => a.id - b.id)) {
    if (comment.id <= after) continue;
    const login = comment.user?.login;
    const body = comment.body ?? "";
    if (
      login !== undefined &&
      !isBot(comment.user ?? undefined) &&
      !isPlanCommand(body) &&
      !isCaptainCommand(body) &&
      hasQuoteAnswer(body)
    ) {
      let ok = checked.get(login);
      if (ok === undefined) {
        if (writers >= MAX_QUOTE_WRITERS || checked.size >= MAX_QUOTE_CHECKS) {
          return { quotes, readThrough, unchecked: true };
        }
        ok = await canPush(login);
        checked.set(login, ok);
        if (ok) writers++;
      }
      if (ok) quotes.push({ id: comment.id, author: login, createdAt: comment.created_at, body });
    }
    readThrough = comment.id;
  }
  return { quotes, readThrough, unchecked: false };
}

/** An edit of the status comment that ticked boxes. */
export interface TickEdit {
  /** The board revision the comment showed before the edit. */
  revision: string | null;
  sender: string;
  at: string;
  ticks: Tick[];
}

export interface Resolved {
  answers: BoardAnswer[];
  /** The board's feedback, with what the comments add. */
  feedback: BoardFeedback[];
  /**
   * The board's settled list with a reopen applied: a quote-reply of a settled question's
   * `Question qN:` line replaces that entry's answer in place, with its comment recorded. Absent
   * when the caller gave the board no settled list, which reads as no change (`answerEffect()`).
   */
  settled?: SettledEntry[];
  /**
   * The board's picks with the answers quote-replies gave them: an answered pick holds the
   * writer's text (`PlanPick.answer`), and a later answer to the same pick wins. Absent when the
   * caller gave the board no picks, which reads as no change (`answerEffect()`).
   */
  picks?: PlanPick[];
  /** Whether any answer changed or any feedback was added. */
  changed: boolean;
  /**
   * Why answers were ignored, in the factory's own words plus ids the factory checked, each with
   * the comment it is about (null for the tick edit).
   */
  notes: { comment: number | null; text: string }[];
}

/**
 * Applies a tick edit and then quote-reply comments (oldest first) to the board at `tip`.
 * Ignored, each with a note:
 * - a tick on a comment that showed another revision (stale), or of a question the board does
 *   not ask, or of a letter it does not offer;
 * - a tick of Other: Other takes text, which only a quote-reply gives;
 * - two boxes ticked for one question in one edit;
 * - the plan box ticked on a board that asks no design question (a tasks revision), which plans
 *   nothing;
 * - a quote of a question the board does not ask, or one asked again since the comment was
 *   written (`asked_at`: a re-plan that changed the question), with no text, or with more than
 *   `MAX_ANSWER_CHARS`;
 * - a quote of a task the board does not have, one whose quoted title is not the task's
 *   (`sameTitle()`: a re-plan gave the id to another task), one written before the board was
 *   planned (`plannedAt`: its task may since have changed), with no text, with more than
 *   `MAX_ANSWER_CHARS`, or past `MAX_FEEDBACK` on the board;
 * - a quote of a done item the task does not have (`Task tNN done M:`): the item's number is past
 *   the task's `done` list, its quoted text does not start that item's text now (`sameTitle()`: a
 *   quote copied from an old comment can name an item a re-plan has renumbered), or its line is
 *   written before the board was planned, has no text, is too long, or comes past `MAX_FEEDBACK`;
 * - a quote of a pick the board does not hold, one written before that pick was asked (`asked_at`,
 *   or the board's `planned_at` on a pick published before picks were stamped), with no text, or
 *   with more than `MAX_ANSWER_CHARS`.
 * A quote of a settled question's line reopens it in place (`settled`): the entry keeps the
 * question and takes the writer's `other` answer, with its comment recorded, so the run that
 * reads it plans again. A later answer to the same question wins. A quote of a pick's line records
 * the writer's text as that pick's answer (`picks`), and a later answer to the same pick wins:
 * a pick is never answered by a patch, so the run that reads it plans again. Feedback adds up:
 * each quote of a task or a done item is kept, with the revision `tip` it was given on, and the
 * re-plan gets them all.
 */
export function resolveAnswers(input: {
  tip: string;
  questions: readonly BoardQuestion[];
  answers: readonly BoardAnswer[];
  tasks: readonly { id: string; title: string; done: readonly string[] }[];
  plannedAt: string;
  feedback: readonly BoardFeedback[];
  /**
   * The board's phase: on a questions revision the plan box takes every recommendation still on,
   * as accepted by the writer who ticked it. Absent on a tasks revision, which plans already.
   */
  phase?: "questions";
  /** The board's settled list, whose entries a quote-reply of their line reopens in place. */
  settled?: readonly SettledEntry[];
  /**
   * The board's picks, whose answers a quote-reply of their line records (`PlanPick.answer`). A
   * pick with no `asked_at`, on a board published before the plan run stamped picks, counts as
   * asked at `plannedAt`.
   */
  picks?: readonly PlanPick[];
  edit: TickEdit | null;
  comments: readonly AnswerComment[];
}): Resolved {
  const { tip, questions, edit, comments } = input;
  const answers = input.answers.map((answer) => ({ ...answer }));
  const feedback = input.feedback.map((item) => ({ ...item }));
  const settled = input.settled?.map((entry) => ({ ...entry }));
  const picks = input.picks?.map((pick) => ({ ...pick }));
  const notes: Resolved["notes"] = [];
  const note = (text: string, comment: number | null = null) => notes.push({ comment, text });
  let changed = false;
  const indexOf = (id: string) => questions.findIndex((question) => question.id === id);

  if (edit) {
    if (edit.revision !== tip) {
      note(
        `The boxes ticked by ${edit.sender} were on a revision of the board that is no longer the latest (${edit.revision ?? "unknown"}); tick them again`,
      );
    } else {
      const perQuestion = new Map<string, Choice[]>();
      let plan = false;
      for (const tick of edit.ticks) {
        if (tick.kind === "plan") {
          plan = true;
          continue;
        }
        perQuestion.set(tick.question, [...(perQuestion.get(tick.question) ?? []), tick.choice]);
      }
      for (const [id, choices] of perQuestion) {
        const index = indexOf(id);
        const question = questions[index];
        if (!question) {
          note(`The board asks no question ${id}`);
          continue;
        }
        if (choices.length > 1) {
          note(`${id}: more than one box was ticked at once; tick one`);
          continue;
        }
        const choice = choices[0]!;
        if (choice === "other") {
          note(
            `${id}: Other needs text; quote-reply the line ${questionLine(id)} and write the answer below the quote`,
          );
          continue;
        }
        if (question.options[choice] === undefined) {
          note(`${id}: there is no option ${choice}`);
          continue;
        }
        const current = answers[index]!;
        if (current.kind !== "other" && current.option === choice && current.by !== null) continue;
        answers[index] = {
          question: id,
          asked_at: current.asked_at,
          kind: "option",
          option: choice,
          text: null,
          by: edit.sender,
          at: edit.at,
          comment: null,
        };
        changed = true;
      }
      // The plan box takes every recommendation the edit left on: a question the same edit
      // answered keeps its own answer.
      if (plan) {
        if (input.phase !== "questions") {
          note(
            `The plan box was ticked by ${edit.sender}, but the board asks no design question; tick a question's box, or quote-reply its line`,
          );
        } else {
          for (const [index, question] of questions.entries()) {
            const current = answers[index]!;
            if (current.kind !== "recommended") continue;
            answers[index] = {
              question: question.id,
              asked_at: current.asked_at,
              kind: "accepted",
              option: question.recommended,
              text: null,
              by: edit.sender,
              at: edit.at,
              comment: null,
            };
            changed = true;
          }
        }
      }
    }
  }

  for (const comment of [...comments].sort((a, b) => a.id - b.id)) {
    if (quotesWholeStatus(comment.body)) {
      note(
        `comment ${comment.id} by ${comment.author} quotes the whole status comment, so it answers nothing; quote only the line of the question or task`,
        comment.id,
      );
      continue;
    }
    for (const quote of quoteFeedback(comment.body)) {
      const where = `${quote.task}${quote.item === undefined ? "" : ` done ${quote.item}`} (comment ${comment.id} by ${comment.author})`;
      const task = input.tasks.find((candidate) => candidate.id === quote.task);
      if (!task) {
        note(`${where}: the board has no such task`, comment.id);
        continue;
      }
      // Recorded by an earlier run whose re-plan has not published.
      if (input.feedback.some((item) => item.comment === comment.id)) continue;
      // A task line's rest is its title; a done item's line quotes that item's own text instead.
      if (quote.item === undefined) {
        if (!sameTitle(quote.title, task.title)) {
          note(
            `${where}: the quoted title is not the task's now; quote the task again`,
            comment.id,
          );
          continue;
        }
      } else if (quote.item < 1 || quote.item > task.done.length) {
        note(
          `${where}: the task has no done item ${quote.item}; quote one of its lines again`,
          comment.id,
        );
        continue;
      } else if (!sameTitle(quote.title, task.done[quote.item - 1]!)) {
        // A quote copied from an older comment can name an item a re-plan has since renumbered.
        note(
          `${where}: the quoted done item is not that item's text now; quote the item's line again`,
          comment.id,
        );
        continue;
      }
      if (!(Date.parse(comment.createdAt) > Date.parse(input.plannedAt))) {
        note(`${where}: the board was planned again since; quote the task again`, comment.id);
        continue;
      }
      if (quote.text === "") {
        note(`${where}: no feedback below the quote`, comment.id);
        continue;
      }
      if (quote.text.length > MAX_ANSWER_CHARS) {
        note(`${where}: the feedback is over ${MAX_ANSWER_CHARS} characters`, comment.id);
        continue;
      }
      if (feedback.length >= MAX_FEEDBACK) {
        note(
          `${where}: the board already holds ${MAX_FEEDBACK} pieces of feedback; give it again once the factory has planned again`,
          comment.id,
        );
        continue;
      }
      feedback.push({
        task: quote.task,
        ...(quote.item === undefined ? {} : { item: quote.item }),
        text: quote.text,
        by: comment.author,
        at: comment.createdAt,
        comment: comment.id,
        revision: tip,
      });
      changed = true;
    }
    for (const quote of quoteAnswers(comment.body)) {
      const where = `${quote.question} (comment ${comment.id} by ${comment.author})`;
      const index = indexOf(quote.question);
      const settledIndex =
        index === -1 ? (settled?.findIndex((entry) => entry.id === quote.question) ?? -1) : -1;
      if (index === -1 && settledIndex === -1) {
        note(`${where}: the board asks no such question`, comment.id);
        continue;
      }
      // A settled question's line reopens it: its answer is replaced in place, and the run that
      // reads it plans again (`answerEffect()`).
      const entry = settledIndex === -1 ? null : settled![settledIndex]!;
      const current = entry === null ? answers[index]! : entry.answer;
      const given = entry === null ? current.asked_at : (current.at ?? current.asked_at);
      if (!(Date.parse(comment.createdAt) > Date.parse(given))) {
        note(
          entry === null
            ? `${where}: the question was asked again since; answer it again`
            : `${where}: the question's answer changed since; answer it again`,
          comment.id,
        );
        continue;
      }
      if (quote.text === "") {
        note(`${where}: no answer below the quote`, comment.id);
        continue;
      }
      if (quote.text.length > MAX_ANSWER_CHARS) {
        note(`${where}: the answer is over ${MAX_ANSWER_CHARS} characters`, comment.id);
        continue;
      }
      const reopened: BoardAnswer = {
        question: quote.question,
        asked_at: current.asked_at,
        kind: "other",
        option: null,
        text: quote.text,
        by: comment.author,
        at: comment.createdAt,
        comment: comment.id,
      };
      if (entry === null) answers[index] = reopened;
      else settled![settledIndex] = { ...entry, answer: reopened };
      changed = true;
    }
    for (const quote of quotePicks(comment.body)) {
      const where = `${quote.pick} (comment ${comment.id} by ${comment.author})`;
      const index = picks?.findIndex((pick) => pick.id === quote.pick) ?? -1;
      const pick = index === -1 ? undefined : picks![index]!;
      if (pick === undefined) {
        note(`${where}: the board holds no such pick`, comment.id);
        continue;
      }
      // A pick is asked when it was published, not when the board was planned: a carry sets a new
      // `planned_at` and keeps its picks. A pick published before the plan run stamped one counts
      // as asked at the board's `planned_at`.
      if (!(Date.parse(comment.createdAt) > Date.parse(pick.asked_at ?? input.plannedAt))) {
        note(`${where}: the pick was asked after that comment; answer it again`, comment.id);
        continue;
      }
      if (quote.text === "") {
        note(`${where}: no answer below the quote`, comment.id);
        continue;
      }
      if (quote.text.length > MAX_ANSWER_CHARS) {
        note(`${where}: the answer is over ${MAX_ANSWER_CHARS} characters`, comment.id);
        continue;
      }
      picks![index] = {
        ...pick,
        answer: {
          text: quote.text,
          by: comment.author,
          at: comment.createdAt,
          comment: comment.id,
        },
      };
      changed = true;
    }
  }
  return {
    answers,
    feedback,
    ...(settled === undefined ? {} : { settled }),
    ...(picks === undefined ? {} : { picks }),
    changed,
    notes,
  };
}

/** Whether two recorded answers say the same thing. */
function sameAnswer(a: BoardAnswer, b: BoardAnswer): boolean {
  return (
    a.question === b.question &&
    a.asked_at === b.asked_at &&
    a.kind === b.kind &&
    a.option === b.option &&
    a.text === b.text &&
    a.by === b.by &&
    a.at === b.at &&
    a.comment === b.comment
  );
}

/** Whether two settled lists hold the same questions, in the same order, with the same answers. */
function sameSettled(a: readonly SettledEntry[], b: readonly SettledEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index]!;
      return (
        entry.id === other.id &&
        entry.text === other.text &&
        JSON.stringify(entry.options) === JSON.stringify(other.options) &&
        entry.recommended === other.recommended &&
        (entry.kind ?? null) === (other.kind ?? null) &&
        sameAnswer(entry.answer, other.answer)
      );
    })
  );
}

/** Whether two picks hold the same answer: the text a writer gave, who, when, and its comment. */
function samePickAnswer(a: PickAnswer | undefined, b: PickAnswer | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.text === b.text && a.by === b.by && a.at === b.at && a.comment === b.comment;
}

/** Whether two pick lists hold the same picks, in the same order, with the same answers. */
function samePicks(a: readonly PlanPick[], b: readonly PlanPick[]): boolean {
  return (
    a.length === b.length &&
    a.every((pick, index) => {
      const other = b[index]!;
      return (
        pick.id === other.id &&
        pick.task === other.task &&
        pick.value === other.value &&
        pick.follows === other.follows &&
        pick.reason === other.reason &&
        (pick.asked_at ?? null) === (other.asked_at ?? null) &&
        samePickAnswer(pick.answer, other.answer)
      );
    })
  );
}

/**
 * What an answer run does with the answers it resolved on a tasks revision:
 * - `patch`: the run changed only option ticks on detail questions, so it records them in a
 *   revision of their own with `replan: false` — no sandbox, no planner, no `plan-started` — and
 *   the board can still be approved, its briefs as the planner wrote them;
 * - `replan`: anything else changes what is planned — an Other answer, whose free text may change
 *   the design, a tick on a carried design question, task feedback, or a mix with them — and the
 *   run plans again, as it always has.
 * A question with no `kind` is a detail question, as on every board planned before questions had
 * one. A board that already waits for a re-plan keeps waiting for it: a patch would drop the
 * feedback it holds, which `checkBoard()` refuses beside `replan: false`. A questions revision
 * never patches: its answers start the tasks run (`allAnswered()`). A reopen of a settled
 * question plans again too, even beside a detail tick that would patch on its own: the answer it
 * changed is one the tasks were planned from. An answered pick plans again for the same reason: a
 * patch would never plan the writer's value into a brief. A caller that passes no settled list or
 * no picks, as every caller did before each list, reads as no change.
 */
export function answerEffect(
  board: Pick<Board, "phase" | "replan" | "questions" | "answers" | "feedback"> & {
    settled?: readonly SettledEntry[];
    picks?: readonly PlanPick[];
  },
  resolved: Pick<Resolved, "answers" | "feedback" | "settled" | "picks">,
): "patch" | "replan" {
  if (board.phase === "questions" || board.replan) return "replan";
  if (resolved.settled !== undefined && !sameSettled(board.settled ?? [], resolved.settled)) {
    return "replan";
  }
  if (resolved.picks !== undefined && !samePicks(board.picks ?? [], resolved.picks)) {
    return "replan";
  }
  if (resolved.answers.length !== board.answers.length) return "replan";
  if (resolved.feedback.length !== (board.feedback?.length ?? 0)) return "replan";
  let changed = false;
  for (const [index, answer] of resolved.answers.entries()) {
    if (sameAnswer(board.answers[index]!, answer)) continue;
    const question = board.questions.find((candidate) => candidate.id === answer.question);
    // A question the board no longer asks, or a design question's answer, changes the tasks.
    if (question === undefined || question.kind === "design") return "replan";
    // Other takes the writer's own words, which may change the design as well as the brief.
    if (answer.kind !== "option") return "replan";
    changed = true;
  }
  return changed ? "patch" : "replan";
}

/**
 * What started the re-plan about to run: a writer's label (a `plan: run`), an answer run, or the
 * tasks run an answer run starts. Only an answer run may carry (`carriesOnlyFeedback()`).
 */
export type CarryRun = "label" | "answer" | "tasks";

/**
 * A writer's comment as the carry decision reads it: its text, when it was made, and when it was
 * last edited. `updatedAt` is optional, as the direction's comments make it; a comment without
 * one counts as edited.
 */
export interface CarryComment {
  body: string;
  createdAt: string;
  updatedAt?: string | null;
}

/**
 * Whether `time` is later than `than`. A time that does not parse counts as later, so a comment
 * the factory cannot place in time blocks a carry rather than passing for an old one.
 */
function after(time: string, than: string): boolean {
  return !(Date.parse(time) <= Date.parse(than));
}

/**
 * Whether a comment was edited and, when the factory knows, when: `updatedAt` later than
 * `createdAt`. A comment with no `updatedAt` at all counts as edited at no known time, because
 * nothing says what it said when the board was planned.
 */
function editOf(comment: CarryComment): { edited: boolean; at: string | null } {
  const updated = comment.updatedAt ?? null;
  if (updated === null) return { edited: true, at: null };
  return after(updated, comment.createdAt)
    ? { edited: true, at: updated }
    : { edited: false, at: null };
}

/**
 * Whether a comment is a quote-reply of one line of the status comment: it quotes a
 * `> Question qN:`, `> Task tNN:` or `> Pick pN:` line (`quotedItems()`), nothing of the writer's
 * own comes before the first quote, and it does not quote the whole status comment
 * (`quotesWholeStatus()`), which says nothing about the line its text is about.
 */
function isQuoteReply(body: string): boolean {
  if (quotedItems(body).length === 0) return false;
  for (const line of body.split(/\r?\n/)) {
    if (QUOTED_LINE.test(line)) return true;
    if (/^[ \t]*>/.test(line) || line.trim() === "") continue;
    return false;
  }
  return false;
}

/**
 * The carry decision: whether the re-plan about to run is driven only by task feedback, so the
 * factory may keep every task the feedback does not name, byte for byte, instead of planning the
 * whole board again. It carries only when all of these hold:
 *
 * - the run is an answer run (a `plan: run` label and the tasks run never carry), and the previous
 *   board is a tasks revision that waits for a re-plan and holds task feedback;
 * - no answer was recorded after `planned_at` except a tick on a detail question, whose options
 *   only change how a task does its work: a design or Other answer may change the task list, and
 *   a carry would never plan it;
 * - no pick on the previous board has an answer written after `planned_at`: a carry keeps the
 *   tasks byte for byte, so the writer's value would never reach a brief;
 * - the direction's pin still names the same title and hash — its `updated_at` aside, which moves
 *   with every comment and label — and `base_sha` is the head the run reads;
 * - every writer comment created or edited after `planned_at` is a quote-reply
 *   (`isQuoteReply()`), and no comment was edited after `planned_at`, which may say something
 *   else than the planner read. A comment with no edit time counts as edited. A captain command
 *   (`isCaptainCommand()`) is a command, not an amendment, and never blocks; a `/plan` command
 *   never reaches it, since `writersComments()` leaves it out.
 */
export function carriesOnlyFeedback(input: {
  /** The previous board, as the board branch has it. */
  previous: Pick<
    Board,
    | "phase"
    | "planned_at"
    | "base_sha"
    | "replan"
    | "questions"
    | "answers"
    | "feedback"
    | "picks"
    | "direction"
  >;
  /** What started the re-plan. */
  run: CarryRun;
  /** The default branch's head the run reads. */
  headSha: string;
  /** The direction's pin as the run loaded it: its title and hash, never its `updated_at`. */
  pin: Pick<DirectionPin, "title" | "sha256">;
  /** The direction's writers' comments, oldest first, with their created and edited times. */
  comments: readonly CarryComment[];
}): boolean {
  const { previous, pin } = input;
  if (input.run !== "answer") return false;
  if (previous.phase === "questions" || !previous.replan) return false;
  if ((previous.feedback?.length ?? 0) === 0) return false;
  for (const answer of previous.answers) {
    if (answer.at === null || !after(answer.at, previous.planned_at)) continue;
    const question = previous.questions.find((candidate) => candidate.id === answer.question);
    // A question the board no longer asks changes the tasks as a design answer does.
    if (answer.kind !== "option" || question === undefined || question.kind === "design") {
      return false;
    }
  }
  for (const pick of previous.picks ?? []) {
    // A pick answered after `planned_at` is a value no planner has read: a carry would keep the
    // tasks as they are and never plan it.
    if (pick.answer !== undefined && after(pick.answer.at, previous.planned_at)) return false;
  }
  if (previous.direction.sha256 !== pin.sha256 || previous.direction.title !== pin.title) {
    return false;
  }
  if (previous.base_sha !== input.headSha) return false;
  for (const comment of input.comments) {
    if (isCaptainCommand(comment.body)) continue;
    const edit = editOf(comment);
    // An edit after `planned_at` may say something else than the planner read, and an edit at no
    // known time may be one, so either blocks.
    if (edit.edited && (edit.at === null || after(edit.at, previous.planned_at))) return false;
    if (after(comment.createdAt, previous.planned_at) && !isQuoteReply(comment.body)) return false;
  }
  return true;
}

const previousShape = z.object({
  questions: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      options: z.record(z.string(), z.string()),
      recommended: z.enum(OPTION_LETTERS),
      // Carried, so a tasks revision keeps a design question's kind (`carryQuestionKinds()`).
      kind: z.enum(["design", "detail"]).optional(),
    }),
  ),
  answers: z.array(z.custom<BoardAnswer>((value) => typeof value === "object" && value !== null)),
  answers_read_through: z.number().int().nonnegative(),
  // A pick is carried whole, with the answer a writer gave it, so the re-plan can copy the answered
  // ones and the checks can read them (`PlanPick`). `asked_at` is optional, as it is on a board
  // published before the plan run stamped picks.
  picks: z
    .array(
      z.object({
        id: z.string(),
        task: z.string(),
        value: z.string(),
        follows: z.string(),
        reason: z.string(),
        asked_at: z.string().optional(),
        answer: z
          .custom<PickAnswer>((value) => typeof value === "object" && value !== null)
          .optional(),
      }),
    )
    .optional(),
  // A settled entry is a question whole with its answer. Read too, so a question the board settled
  // is seen where an open one is (`answeredInSameWords()`, `carryAnswers()`), and so a re-plan can
  // carry the list on (`carrySettled()`).
  settled: z
    .array(
      z.object({
        id: z.string(),
        text: z.string(),
        options: z.record(z.string(), z.string()),
        recommended: z.enum(OPTION_LETTERS),
        kind: z.enum(["design", "detail"]).optional(),
        answer: z.custom<BoardAnswer>((value) => typeof value === "object" && value !== null),
      }),
    )
    .optional(),
});

/**
 * The questions, answers, settled list, picks and comment mark of the previous board's text, for
 * `carryAnswers()`, `carryQuestionKinds()`, the carry of a re-plan (`carrySettled()` in
 * `carry.ts`) and the publish step's copy of the answered picks, or null if it has none in this
 * shape (an answer is checked with the board when approved). Each question keeps its kind,
 * `settled` is absent on a board that has settled none, and `picks` is absent on a board that
 * holds none: each pick comes whole, with its answer and, on a board published before the plan run
 * stamped picks, no `asked_at`.
 */
export function previousAnswers(text: string | null): {
  questions: BoardQuestion[];
  answers: BoardAnswer[];
  readThrough: number;
  settled?: SettledEntry[];
  picks?: PlanPick[];
} | null {
  if (text === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = previousShape.safeParse(json);
  if (!parsed.success) return null;
  return {
    questions: parsed.data.questions as BoardQuestion[],
    answers: parsed.data.answers,
    readThrough: parsed.data.answers_read_through,
    ...(parsed.data.settled === undefined
      ? {}
      : { settled: parsed.data.settled as SettledEntry[] }),
    ...(parsed.data.picks === undefined ? {} : { picks: parsed.data.picks as PlanPick[] }),
  };
}

/**
 * Why an approval at `tip` would leave out answers given before it, or an empty list. The status
 * comment as GitHub has it now (`live`) must tick the same boxes as the comment the factory
 * renders from the board (`expected`), and show the same revision: a box ticked there and not on
 * the board is an answer whose run has not recorded it yet, one whose trigger the queue dropped,
 * or a tick by someone who cannot push that no run has undone yet. A writer's quote-reply after
 * the board's `answers_read_through` (`quotes`) that would change an answer (`resolveAnswers()`)
 * is one no run has recorded yet, as is one that gives a task feedback the board does not hold,
 * and one that answers a pick (`picks`); so is a quote-reply that would reopen a settled question
 * (`settled`), and any quote-reply whose author was left unchecked (`unchecked`). Each reason
 * names only question and pick ids, letters, comment ids and logins.
 */
export function pendingAnswers(input: {
  tip: string;
  questions: readonly BoardQuestion[];
  answers: readonly BoardAnswer[];
  tasks: readonly { id: string; title: string; done: readonly string[] }[];
  plannedAt: string;
  feedback: readonly BoardFeedback[];
  /** The board's settled list, whose entries a quote-reply may reopen in place. */
  settled?: readonly SettledEntry[];
  /** The board's picks, whose answers a quote-reply may give. */
  picks?: readonly PlanPick[];
  expected: string;
  live: string | null;
  quotes: readonly AnswerComment[];
  unchecked: boolean;
}): string[] {
  const { tip, expected, live } = input;
  const reasons: string[] = [];
  if (live === null) {
    reasons.push("the plan's status comment is missing");
  } else {
    const shown = shownRevision(live);
    if (shown !== tip)
      reasons.push(`the status comment shows ${shown ?? "no revision"}, not ${tip}`);
    const want = boxes(expected);
    const have = boxes(live);
    const differ = new Set<string>();
    for (const key of new Set([...want.keys(), ...have.keys()])) {
      if ((want.get(key) ?? false) !== (have.get(key) ?? false)) differ.add(key.split(" ")[0]!);
    }
    for (const id of [...differ].sort()) {
      if (id === PLAN_BOX_KEY) {
        reasons.push(
          "the plan box: the status comment ticks it, which the board does not record (it is not a questions revision)",
        );
        continue;
      }
      const ticked = [...have]
        .filter(([key, on]) => on && key.startsWith(`${id} `))
        .map(([key]) => key.split(" ")[1]!);
      reasons.push(
        `${id}: the status comment ticks ${ticked.length > 0 ? ticked.join(", ") : "nothing"}, which the board does not record`,
      );
    }
  }
  if (input.quotes.length > 0) {
    const resolved = resolveAnswers({
      tip,
      questions: input.questions,
      answers: input.answers,
      tasks: input.tasks,
      plannedAt: input.plannedAt,
      feedback: input.feedback,
      ...(input.settled === undefined ? {} : { settled: input.settled }),
      ...(input.picks === undefined ? {} : { picks: input.picks }),
      edit: null,
      comments: input.quotes,
    });
    if (resolved.changed) {
      const ids = [...input.quotes].sort((a, b) => a.id - b.id).map((quote) => quote.id);
      reasons.push(`quote-replies not recorded yet (comments ${ids.join(", ")})`);
    }
    for (const pick of resolved.picks ?? []) {
      const before = input.picks?.find((candidate) => candidate.id === pick.id);
      if (samePickAnswer(before?.answer, pick.answer)) continue;
      reasons.push(`pick ${pick.id}: a quote-reply answers it, which the board does not record`);
    }
  }
  if (input.unchecked) {
    reasons.push(
      `more than ${MAX_QUOTE_WRITERS} people who can push, or ${MAX_QUOTE_CHECKS} people in all, quote-replied a question or task since the answers were last recorded, more than one run checks`,
    );
  }
  return reasons;
}
