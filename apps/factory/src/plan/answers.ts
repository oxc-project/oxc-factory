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
 */
import { z } from "zod";
import {
  MAX_ANSWER_CHARS,
  OPTION_LETTERS,
  type BoardAnswer,
  type BoardQuestion,
  type OptionLetter,
} from "./board.ts";
import { isBot } from "../webhook.ts";

/** What a box answers: one of the question's letters, or Other. */
export type Choice = OptionLetter | "other";

/** A box the edit ticked: it was unticked before, and is ticked now. */
export interface Tick {
  question: string;
  choice: Choice;
}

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

const BOX = /^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+\*\*(q\d) ([a-d]|other)\.\*\*/;

/** Each box in a status comment's text, by `qN a`: whether it is ticked. */
export function boxes(body: string): Map<string, boolean> {
  const found = new Map<string, boolean>();
  for (const line of body.split(/\r?\n/)) {
    const match = BOX.exec(line);
    if (!match) continue;
    const key = `${match[2]} ${match[3]}`;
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
    const [question, choice] = key.split(" ") as [string, Choice];
    ticks.push({ question, choice });
  }
  return ticks;
}

const QUOTED_QUESTION = /^[ \t]*>[ \t>]*(?:\*\*)?Question (q\d)\b/;

/** A comment's answer to one question: the text after the quoted question line. */
export interface QuoteAnswer {
  question: string;
  text: string;
}

/**
 * The answers in a comment that quote-replies question lines (`> Question qN: ...`): for each
 * quoted question line, the comment's own lines after it, up to the next quoted question line.
 * The rest of the quote is left out. Several questions can be answered in one comment.
 */
export function quoteAnswers(body: string): QuoteAnswer[] {
  const answers: { question: string; lines: string[] }[] = [];
  for (const line of body.split(/\r?\n/)) {
    const quoted = QUOTED_QUESTION.exec(line);
    if (quoted) {
      answers.push({ question: quoted[1]!, lines: [] });
      continue;
    }
    if (/^[ \t]*>/.test(line)) continue;
    answers.at(-1)?.lines.push(line);
  }
  return answers.map(({ question, lines }) => ({ question, text: lines.join("\n").trim() }));
}

/** Whether a comment quotes a question line, so it may answer one. */
export function hasQuoteAnswer(body: string): boolean {
  return body.split(/\r?\n/).some((line) => QUOTED_QUESTION.test(line));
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

/** Whether two questions are the same: same id, text and options. */
function sameQuestion(a: BoardQuestion, b: BoardQuestion): boolean {
  return (
    a.id === b.id &&
    a.text === b.text &&
    a.recommended === b.recommended &&
    JSON.stringify(a.options) === JSON.stringify(b.options)
  );
}

/**
 * The answers of a new plan's questions: a question the previous board asked in the very same
 * words (id, text, options and recommendation) keeps its answer and when it was asked; any other
 * starts from the recommendation, asked at `at`.
 */
export function carryAnswers(
  previous: { questions: readonly BoardQuestion[]; answers: readonly BoardAnswer[] } | null,
  questions: readonly BoardQuestion[],
  at: string,
): BoardAnswer[] {
  const fresh = recommendedAnswers(questions, at);
  if (!previous) return fresh;
  return questions.map((question, index) => {
    const before = previous.questions.find((old) => old.id === question.id);
    const answer = previous.answers.find((old) => old.question === question.id);
    return before && answer && sameQuestion(before, question) ? answer : fresh[index]!;
  });
}

/** A comment that may answer questions: its id, its author (who can push) and when it was made. */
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
 * who cannot push is read and skipped, so it never holds `readThrough` back.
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
    if (login !== undefined && !isBot(comment.user ?? undefined) && hasQuoteAnswer(body)) {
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
  /** Whether any answer changed. */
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
 * - a quote of a question the board does not ask, or one asked again since the comment was
 *   written (`asked_at`: a re-plan that changed the question), with no text, or with more than
 *   `MAX_ANSWER_CHARS`.
 * A later answer to the same question wins.
 */
export function resolveAnswers(input: {
  tip: string;
  questions: readonly BoardQuestion[];
  answers: readonly BoardAnswer[];
  edit: TickEdit | null;
  comments: readonly AnswerComment[];
}): Resolved {
  const { tip, questions, edit, comments } = input;
  const answers = input.answers.map((answer) => ({ ...answer }));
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
      for (const tick of edit.ticks) {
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
    }
  }

  for (const comment of [...comments].sort((a, b) => a.id - b.id)) {
    for (const quote of quoteAnswers(comment.body)) {
      const where = `${quote.question} (comment ${comment.id} by ${comment.author})`;
      const index = indexOf(quote.question);
      if (index === -1) {
        note(`${where}: the board asks no such question`, comment.id);
        continue;
      }
      const current = answers[index]!;
      if (!(Date.parse(comment.createdAt) > Date.parse(current.asked_at))) {
        note(`${where}: the question was asked again since; answer it again`, comment.id);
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
      answers[index] = {
        question: quote.question,
        asked_at: current.asked_at,
        kind: "other",
        option: null,
        text: quote.text,
        by: comment.author,
        at: comment.createdAt,
        comment: comment.id,
      };
      changed = true;
    }
  }
  return { answers, changed, notes };
}

const previousShape = z.object({
  questions: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      options: z.record(z.string(), z.string()),
      recommended: z.enum(OPTION_LETTERS),
    }),
  ),
  answers: z.array(z.custom<BoardAnswer>((value) => typeof value === "object" && value !== null)),
  answers_read_through: z.number().int().nonnegative(),
});

/**
 * The questions, answers and comment mark of the previous board's text, for `carryAnswers()`,
 * or null if it has none in this shape (an answer is checked with the board when approved).
 */
export function previousAnswers(text: string | null): {
  questions: BoardQuestion[];
  answers: BoardAnswer[];
  readThrough: number;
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
  };
}

/**
 * Why an approval at `tip` would leave out answers given before it, or an empty list. The status
 * comment as GitHub has it now (`live`) must tick the same boxes as the comment the factory
 * renders from the board (`expected`), and show the same revision: a box ticked there and not on
 * the board is an answer whose run has not recorded it yet, one whose trigger the queue dropped,
 * or a tick by someone who cannot push that no run has undone yet. A writer's quote-reply after
 * the board's `answers_read_through` (`quotes`) that would change an answer (`resolveAnswers()`)
 * is one no run has recorded yet; so is any quote-reply whose author was left unchecked
 * (`unchecked`). Each reason names only question ids, letters, comment ids and logins.
 */
export function pendingAnswers(input: {
  tip: string;
  questions: readonly BoardQuestion[];
  answers: readonly BoardAnswer[];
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
      edit: null,
      comments: input.quotes,
    });
    if (resolved.changed) {
      const ids = [...input.quotes].sort((a, b) => a.id - b.id).map((quote) => quote.id);
      reasons.push(`quote-replies not recorded yet (comments ${ids.join(", ")})`);
    }
  }
  if (input.unchecked) {
    reasons.push(
      `more than ${MAX_QUOTE_WRITERS} people who can push, or ${MAX_QUOTE_CHECKS} people in all, quote-replied a question since the answers were last recorded, more than one run checks`,
    );
  }
  return reasons;
}
