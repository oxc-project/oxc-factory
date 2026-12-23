/**
 * What the plan agent posts on the direction issue. Rendered from the board every time, never
 * parsed back. Agent text reaches GitHub only through `src/markdown.ts`.
 */
import { z } from "zod";
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import { fence, inlineCode, neutralize } from "../markdown.ts";
import {
  NOTICE_SCHEMA_ISSUES,
  limitText,
  readSchemaIssues,
  type SchemaIssue,
} from "../schema-issues.ts";
import { PLAN_COMMAND, amendRefusalBody, type AmendRefusal } from "./amend-command.ts";
import { pickLine, planBoxLine, questionLine, revisionMarker, taskLine } from "./answers.ts";
import {
  BOARD_FILE,
  TASK_CHANGE_FIELDS,
  clip,
  planOutputSchema,
  questionsOutputSchema,
  type AmendEntry,
  type Board,
  type BoardAnswer,
  type BoardChanges,
  type BoardComment,
  type ChangeReason,
  type CommentOutcome,
  type PickAnswer,
  type PlanPick,
  type ReadComment,
  type SettledEntry,
  type TaskChangeField,
} from "./board.ts";
import type { ReplanCheck } from "./advance.ts";
import { carryOutputSchema } from "./carry.ts";
import { parseTurnFailure, type TurnFailure } from "../turn-error.ts";
import { runPath, websiteLink } from "../status/links.ts";
import type { Notice } from "./schedule.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "./status.ts";
import {
  IMPLEMENT_LABEL,
  PLAN_LABELS,
  doneLabel,
  statusMarker,
  statusRevisionMarker,
} from "./webhook.ts";

export { statusMarker };

/**
 * The status comment's longest render in UTF-8 bytes, with `COMMENT_MARGIN`: half of GitHub's
 * limit, under the 33 KB comment whose ticks GitHub's UI did not save (#89; the size at which it
 * stops is not known). Counted in bytes, so text in a script of several bytes a character stays
 * under it too; a comment's bytes are never fewer than its UTF-16 code units.
 */
export const MAX_STATUS_BYTES = 32_768;

/**
 * What the worst-case renders leave out: the close-out section, the stopped board's text, the
 * markers and notes the scheduler adds, and the escapes `neutralize()` puts into agent text.
 */
export const COMMENT_MARGIN = 4_096;

/**
 * The status comment's budget, in UTF-8 bytes. The renderer cuts the done item lines to the room
 * it leaves (`doneItemLines()`), then shows as many settled questions and answered picks as fit
 * in what is left (`settledLines()`, `pickLines()`), and `fit.ts` checks the longest render
 * against the same number (`worstStatusBytes()`).
 */
export const STATUS_BUDGET = MAX_STATUS_BYTES - COMMENT_MARGIN;

/** `text` in UTF-8 bytes. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Marks a run's own short comment, so a retried step updates it instead of posting again. */
export function runMarker(runId: string): string {
  return `<!-- oxc-factory:plan run=${runId} -->`;
}

/** The run marker a comment's body starts with, and the run id it names. */
const RUN_MARKER = /^<!-- oxc-factory:plan run=(\S+) -->/;

/**
 * Whether `body` is the scheduler's on-hold comment (`renderProblem()` wrote it, under
 * `problemMarker()`), which the factory stopped writing: the owner minimizes it
 * (`MINIMIZE_TESTS` in `status/minimize.ts`).
 */
export function isProblemComment(body: string): boolean {
  return /<!-- oxc-factory:plan scheduler issue=\d+ -->/.test(body);
}

/**
 * Whether `body` is one of the run-note comments the factory stopped writing: an answer run's
 * notes (`runMarker(`${runId}-answers`)`) or its tasks-not-started note.
 */
export function isRunNoteComment(body: string): boolean {
  const id = RUN_MARKER.exec(body)?.[1];
  return id !== undefined && (id.endsWith("-answers") || id.endsWith("-tasks-not-started"));
}

/**
 * Whether `body` is a failure notice the factory posted in a run's own comment, before the status
 * comment and a short ask carried it: the run marker, then "This plan run failed" or "This amend
 * run failed".
 */
export function isFailureNoticeComment(body: string): boolean {
  return /^<!-- oxc-factory:plan run=\S+ -->\nThis (plan|amend) run failed/.test(body);
}

/** An approval, as the factory recorded it: the login comes from the issue's events. */
export interface RecordedApproval {
  by: string;
  sha: string;
  /** The approval commit on the board branch. */
  commit: string;
  /** When `plan: approved` was added. */
  at: string;
}

/**
 * `<` as an entity, so agent text cannot open or close the HTML around it (`</details>`,
 * `<summary>`) and restructure the comment. A `<` inside an inline code span is kept, since
 * GitHub shows a code span's text as written (an entity there would show as `&lt;`, #176): once
 * every `<` outside the spans is escaped, no HTML tag or autolink can form to outrank one.
 *
 * Spans are kept only where they are certain, in a paragraph (lines between blank lines) with:
 *
 * - no `[` or `]`, which could start a link whose destination holds a backtick;
 * - no table, where a `|` ends the cell even inside backticks;
 * - no bare `\r`, which Markdown reads as a line break;
 * - no backtick inside a bare address (`https://`, `www.`), which GitHub links up to a space;
 * - every backtick run closed on its own line. A span can run across lines in Markdown, and a line
 *   that starts a block (`> `, `- `) can end a paragraph early, so a run left open on one line
 *   makes the pairing on later lines depend on where Markdown's paragraph starts.
 *
 * Any other paragraph keeps no span, and every `<` in it is escaped. `lt` replaces an escaped `<`:
 * the entity, or nothing where the text must not grow (`cutShown()`).
 */
export function noHtml(text: string, lt = "&lt;"): string {
  return text
    .split(/(\n[ \t]*\n)/)
    .map((part, index) => (index % 2 === 1 ? part : paragraphNoHtml(part, lt)))
    .join("");
}

/** A line that may be the `|---|---|` under a table's header, in a quote or a list item too. */
const TABLE_RULE = /^[\s>|:*+\d.)]*-[\s>|:*+\d.)-]*$/;

/** `noHtml()` of one paragraph. */
function paragraphNoHtml(paragraph: string, lt: string): string {
  const lines = paragraph.split("\n");
  const spans = lines.map(lineSpans);
  // A bracket may start a link whose destination or title holds a backtick, which then opens no
  // span (`[x](y\`z)`), so a paragraph with one keeps no span either.
  const certain =
    !/[[\]]/.test(paragraph) &&
    !/\r(?!\n)/.test(paragraph) &&
    !(paragraph.includes("|") && lines.some((line) => TABLE_RULE.test(line))) &&
    spans.every((line) => line !== null);
  return lines
    .map((line, index) => {
      const kept = certain ? spans[index]! : [];
      let out = "";
      for (let i = 0; i < line.length; i++) {
        const inSpan = kept.some(([start, end]) => i > start && i < end);
        out += line[i] === "<" && !inSpan ? lt : line[i];
      }
      return out;
    })
    .join("\n");
}

/**
 * The inline code spans of one line, as `[opening run's start, closing run's end)`, or null when
 * a backtick run on it closes nothing there, a backslash escapes one, or a bare address holds one. A span opens at a run and
 * closes at the next run of the same length.
 */
function lineSpans(line: string): [number, number][] | null {
  const spans: [number, number][] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    // An escaped backtick is text, and what follows it is left uncertain.
    if (escapedAt(line, i)) return null;
    // GitHub links a bare address up to the next space, and a backtick in it opens no span.
    const word = line
      .slice(spans.at(-1)?.[1] ?? 0, i)
      .split(/[ \t\r\n\f\v]/)
      .at(-1)!;
    if (/:\/\/|www\./i.test(word)) return null;
    let ticks = 0;
    while (line[i + ticks] === "`") ticks++;
    let close = -1;
    for (let j = i + ticks; j < line.length;) {
      if (line[j] !== "`") {
        j++;
        continue;
      }
      let run = j;
      while (line[run] === "`") run++;
      if (run - j === ticks) {
        close = run;
        break;
      }
      j = run;
    }
    if (close === -1) return null;
    spans.push([i, close]);
    i = close;
  }
  return spans;
}

/** Whether the character at `i` follows an odd number of backslashes, which escape it. */
function escapedAt(text: string, i: number): boolean {
  let slashes = 0;
  while (i - slashes - 1 >= 0 && text[i - slashes - 1] === "\\") slashes++;
  return slashes % 2 === 1;
}

/** Agent text in a table cell: one line, neutralized, its pipes and `<` escaped. */
function cell(text: string): string {
  return noHtml(neutralize(text.replaceAll(/\s+/g, " ").trim()).replaceAll("|", "\\|"));
}

/**
 * Agent prose on its own lines, in a comment. Prose with a fence-like line is shown as a code
 * block it cannot close, since an unclosed fence would turn the factory's own lines below it,
 * the board's SHA and how to approve it included, into code.
 */
function prose(text: string): string {
  const trimmed = text.trim();
  if (/^[ \t]*(```|~~~)/m.test(trimmed)) return fence(trimmed);
  return noHtml(neutralize(trimmed, { comment: true, startsLine: true }));
}

/** Agent text after a list marker or a label on the same line, its `<` escaped. */
export function inline(text: string): string {
  return noHtml(neutralize(text.replaceAll(/\s+/g, " ").trim(), { comment: true }));
}

function commitLink(repo: string, sha: string): string {
  return `[\`${sha.slice(0, 12)}\`](https://github.com/${repo}/commit/${sha})`;
}

/**
 * Most rows the what-changed list shows. `fit.ts`'s `worstStatusBytes()` bounds the section by
 * the plan's own limits, since `statusSizeErrors()` never sees the previous board: `MAX_TASKS`
 * tasks with every field changed and a follow-on's reason each, `MAX_TASKS` added and
 * `MAX_TASKS` dropped, and `MAX_QUESTIONS` questions is the longest list a re-plan can store.
 * The cap keeps even a longer list, which no factory check writes, inside `STATUS_BUDGET`; the
 * compare link shows the rows it leaves out.
 */
export const MAX_CHANGED_ROWS = 40;

/**
 * The previous board's tasks, by id, or null when its text holds no task objects a board holds:
 * what `boardChanges()` compares the new board's tasks with.
 */
function previousTasks(tasks: unknown): Map<string, Record<string, unknown>> | null {
  if (!Array.isArray(tasks)) return null;
  const byId = new Map<string, Record<string, unknown>>();
  for (const task of tasks) {
    if (typeof task !== "object" || task === null || Array.isArray(task)) return null;
    const id: unknown = (task as { id?: unknown }).id;
    if (typeof id !== "string") return null;
    byId.set(id, task as Record<string, unknown>);
  }
  return byId;
}

/** A task's `field` as `boardChanges()` compares it: its JSON, an absent one as null. */
function fieldText(task: object, field: TaskChangeField): string {
  return JSON.stringify((task as Record<string, unknown>)[field] ?? null);
}

/**
 * The dropped ids the previous board's questions named, once each, by question: what
 * `mergeCarry()` removes from a carried question's `tasks` when the task it names goes.
 */
function questionRemovals(
  questions: unknown,
  dropped: ReadonlySet<string>,
): { id: string; removed: string[] }[] {
  if (!Array.isArray(questions)) return [];
  const removals: { id: string; removed: string[] }[] = [];
  for (const question of questions) {
    if (typeof question !== "object" || question === null) continue;
    const id: unknown = (question as { id?: unknown }).id;
    const tasks: unknown = (question as { tasks?: unknown }).tasks;
    if (typeof id !== "string" || !Array.isArray(tasks)) continue;
    // Once each: the merge removes every occurrence of a dropped id, and the size bound counts
    // a question's row by the previous board's tasks, not by how often it named one.
    const removed = [
      ...new Set(
        tasks.filter((task): task is string => typeof task === "string" && dropped.has(task)),
      ),
    ];
    if (removed.length > 0) removals.push({ id, removed });
  }
  return removals;
}

/**
 * What a tasks re-plan changed since the board it read (`previousText`, at `previousSha`), field
 * by field, or null when there is nothing to compare: no previous board or tip, a previous board
 * that is not a board object or is a questions revision (it plans no tasks), or a questions
 * revision published now. A task is paired with the previous board's by its id, and the fields
 * compared are `TASK_CHANGE_FIELDS`; a plain text compare of the two boards would show a whole
 * brief as changed. A carry's follow-on reasons, and the ids its merge removed from carried
 * questions' `tasks`, come from the record `mergeCarry()` stored (`next.carry`).
 */
export function boardChanges(
  previousText: string | null,
  previousSha: string | null,
  next: Board,
  /** The planner's own reasons for the tasks it changed, added or dropped, on a full re-plan. */
  planned?: readonly ChangeReason[],
): BoardChanges | null {
  if (previousText === null || previousSha === null) return null;
  if (next.phase === "questions") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(previousText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const previous = parsed as {
    phase?: unknown;
    summary?: unknown;
    tasks?: unknown;
    questions?: unknown;
  };
  if (previous.phase === "questions") return null;
  const before = previousTasks(previous.tasks);
  if (before === null) return null;
  const after = new Map(next.tasks.map((task) => [task.id, task]));
  // The reasons: a carry's own record (`carry.follow_ons`, `carry.adds`, `carry.drops`), then the
  // planner's list, which is the only one a full re-plan has.
  const reasons = new Map<string, string>();
  for (const entry of next.carry?.follow_ons ?? []) reasons.set(entry.id, entry.reason);
  for (const entry of next.carry?.adds ?? []) reasons.set(entry.id, entry.reason);
  for (const entry of next.carry?.drops ?? []) reasons.set(entry.id, entry.reason);
  for (const entry of planned ?? []) reasons.set(entry.id, entry.reason);
  const reasonOf = (id: string): { reason?: string } => {
    const reason = reasons.get(id);
    return reason === undefined ? {} : { reason };
  };
  const tasks: { id: string; fields: TaskChangeField[] }[] = [];
  for (const task of next.tasks) {
    const was = before.get(task.id);
    if (was === undefined) continue;
    const fields = TASK_CHANGE_FIELDS.filter(
      (field) => fieldText(task, field) !== fieldText(was, field),
    );
    if (fields.length > 0) tasks.push({ id: task.id, fields, ...reasonOf(task.id) });
  }
  const added = next.tasks
    .filter((task) => !before.has(task.id))
    .map((task) => ({ id: task.id, title: task.title, ...reasonOf(task.id) }));
  const dropped = [...before]
    .filter(([id]) => !after.has(id))
    .map(([id, task]) => ({
      id,
      title: typeof task.title === "string" ? task.title : "",
      ...reasonOf(id),
    }));
  const gone = new Set(dropped.map((task) => task.id));
  return {
    previous_sha: previousSha,
    summary: previous.summary !== next.summary,
    tasks,
    added,
    dropped,
    questions: next.carry === undefined ? [] : questionRemovals(previous.questions, gone),
    follow_ons: (next.carry?.follow_ons ?? []).map((followOn) => ({
      id: followOn.id,
      reason: followOn.reason,
    })),
  };
}

/**
 * Most characters of an Other answer or a piece of task feedback the status comment shows, as
 * shown (escaped); `board.json` keeps the whole text, and a longer one links to the comment it
 * came from. Shown whole, `MAX_QUESTIONS` answers and `MAX_FEEDBACK` pieces of `MAX_ANSWER_CHARS`
 * each would take more than the status comment's budget (`STATUS_BUDGET` in `fit.ts`), which they
 * share with the summary, the task titles, the questions and the out-of-scope list.
 */
export const SHOWN_TEXT_CHARS = 300;

/**
 * A writer's `text` from comment `comment`, escaped (`inline()`), then cut to `SHOWN_TEXT_CHARS`
 * with `…` and a link to the comment. Cut after escaping, so the cut bounds what is shown
 * whatever the text holds; a `&lt;` the cut splits is dropped whole.
 */
function writerText(board: Board, text: string, comment: number | null): string {
  const shown = inline(text);
  if (shown.length <= SHOWN_TEXT_CHARS) return shown;
  const cut = cutShown(shown, SHOWN_TEXT_CHARS);
  if (comment === null) return cut;
  return `${cut} ([all of it](https://github.com/${board.repo}/issues/${board.issue}#issuecomment-${comment}))`;
}

/**
 * Escaped text cut to `max` characters with `…`. A `&lt;` or a `\|` the cut splits is dropped
 * whole, so the cut never leaves half an escape; and a code span the cut opens but no longer
 * closes no longer keeps its `<` (`noHtml()`), which is dropped, so the text never grows.
 */
function cutShown(shown: string, max: number): string {
  if (shown.length <= max) return shown;
  const cut = clip(shown, max)
    .slice(0, -1)
    .replace(/&(?:lt?)?$|\\$/, "");
  return `${noHtml(cut, "")}…`;
}

/**
 * Most characters of a task's reason the state cell shows, as shown (escaped); the board page
 * and `status.json` keep it whole.
 */
export const SHOWN_REASON_CHARS = 200;

/** Who gave an answer, for the ticked box's line. */
function answeredBy(answer: BoardAnswer): string {
  if (answer.by === null) return "";
  return ` (answered by ${inlineCode(answer.by)}${answer.at ? ` at ${answer.at}` : ""})`;
}

/**
 * The questions of an approved board, one line each: the question and the answer approved with
 * it, and who gave it. No boxes: nothing records an answer on an approved board, so a tick there
 * would only be undone.
 */
function answeredLines(board: Board): string[] {
  const lines: string[] = [];
  for (const [index, question] of board.questions.entries()) {
    const answer = board.answers[index];
    const chosen =
      answer?.kind === "other" && answer.text !== null
        ? `Other: ${writerText(board, answer.text, answer.comment)}`
        : answer && answer.kind !== "other" && answer.option !== null
          ? `**${answer.option}.** ${inline(question.options[answer.option] ?? "")}`
          : "_no answer_";
    const by =
      answer?.kind === "recommended" ? " (the recommendation)" : answer ? answeredBy(answer) : "";
    lines.push(`- **${question.id}** ${inline(question.text)} → ${chosen}${by}`);
  }
  lines.push("");
  return lines;
}

/**
 * Most bytes of a settled question's text, and of its answer, the status comment shows, each
 * escaped (`inline()`); `board.json` and the board page keep both whole. A short bound keeps each
 * line short, so the section shows many of them in the room the rest of the comment leaves
 * (`settledLines()`).
 */
export const SHOWN_SETTLED_BYTES = 64;

/**
 * One settled question's line: it starts with `Question qN:` as `questionLine()` writes it, so a
 * quote-reply of it reopens the question (`answers.ts`), then its answer as `answeredLines()`
 * shows one, who gave it and when, and the comment that gave it where there is one. Both texts
 * are cut to `SHOWN_SETTLED_BYTES`.
 */
function settledLine(repo: string, issue: number, entry: SettledEntry): string {
  const answer = entry.answer;
  const chosen =
    answer.kind === "other" && answer.text !== null
      ? `Other: ${cutInline(answer.text, SHOWN_SETTLED_BYTES)}`
      : answer.option !== null
        ? `**${answer.option}.** ${cutInline(entry.options[answer.option] ?? "", SHOWN_SETTLED_BYTES)}`
        : "_no answer_";
  const by = answer.kind === "recommended" ? " (the recommendation)" : answeredBy(answer);
  const comment =
    answer.comment === null
      ? ""
      : ` ([comment](https://github.com/${repo}/issues/${issue}#issuecomment-${answer.comment}))`;
  return `${questionLine(entry.id)} ${cutInline(entry.text, SHOWN_SETTLED_BYTES)} → ${chosen}${by}${comment}`;
}

/**
 * The settled section's last line when it leaves entries out: how many, and where every settled
 * answer is (`url`, the board page when there is one, else `board.json`; `briefsUrl()`). Fixed
 * text but for the count and the link.
 */
function settledMoreLine(
  shown: number,
  more: number,
  where: { url: string; page: boolean },
): string {
  const place = where.page ? `the [board page](${where.url})` : `[\`${BOARD_FILE}\`](${where.url})`;
  const count = shown === 0 ? `The ${more}` : `${more} more`;
  const noun =
    more === 1
      ? "settled question, with its answer, is"
      : "settled questions, with their answers, are";
  return `${count} ${noun} on ${place}.`;
}

/**
 * The questions this direction settled, for every render, in the `room` UTF-8 bytes the rest of
 * the comment leaves them (`renderStatus()`), as done item lines take theirs (`doneItemLines()`).
 * Newest first: the settled list grows at its end as rounds settle questions (`carrySettled()`),
 * so its last entries are the ones a writer last decided, and the likeliest to be revisited. When
 * they do not all fit, the section keeps the newest ones that do, whole, and ends with one line
 * that says how many more are settled and links where they all are (`settledMoreLine()`). The
 * heading, its note and that line are the section's floor, shown whatever the room: with room 0
 * the section is its floor, which is all `fit.ts`'s bound has to count. No boxes: nothing records
 * an answer on a settled question, so a tick there would only be undone. The whole question and
 * answer stay in `board.json` and on the board page.
 */
function settledLines(
  board: { repo: string; issue: number; settled?: readonly SettledEntry[] },
  where: { url: string; page: boolean },
  room = Number.POSITIVE_INFINITY,
): string[] {
  const entries = [...(board.settled ?? [])].reverse();
  if (entries.length === 0) return [];
  const lines = entries.map((entry) => settledLine(board.repo, board.issue, entry));
  const section = (count: number): string[] => [
    "#### Settled",
    "",
    "Questions an earlier round settled, newest first: the direction follows these answers, and they are not asked again. To reopen one, quote-reply its line.",
    "",
    ...lines.slice(0, count),
    ...(count === lines.length
      ? []
      : [...(count === 0 ? [] : [""]), settledMoreLine(count, lines.length - count, where)]),
    "",
  ];
  let count = lines.length;
  while (count > 0 && utf8Bytes(section(count).join("\n")) > room) count--;
  return section(count);
}

/**
 * The picks section's note: what a pick is, and how a writer answers one (`pickLine()`). The
 * factory records the answer and plans again, never patches the tasks: a pick's answer is a value
 * the plan's tasks are planned from (`answerEffect()` in `answers.ts`).
 */
const PICK_NOTE =
  "Values the planner picked for an open ask it could not ask about. To answer one, someone who can push quote-replies its line `Pick pN:` and writes the value below the quote; the factory records it and plans again, never a patch.";

/**
 * A pick's field `text` at its worst, as `fit.ts`'s bound counts it (`worstPick()`): the text
 * itself, then `<` repeated to `cap` characters. A `<` takes the most bytes a character can take
 * once the comment escapes it (`&lt;`, four), and escaping the text then padding it never renders
 * shorter than escaping the text alone, so a field that escapes (`<`) or takes several bytes a
 * character (a CJK character, an emoji) renders no larger than this, and neither does one at its
 * cap. `fit.ts` fills a pick's fields with it, so the bound covers the text the plan actually
 * holds, never ASCII filler alone.
 */
export function worstPickField(text: string, cap: number): string {
  return `${text}${"<".repeat(Math.max(0, cap - text.length))}`;
}

/**
 * The UTF-8 bytes a pick's field `text` takes in the status comment at its worst
 * (`worstPickField()`), escaped as `openPickLine()` escapes it: what `fit.ts`'s `planParts()`
 * counts for a pick, so the advice names the bytes the bound does.
 */
export function worstPickFieldBytes(text: string, cap: number): number {
  return utf8Bytes(inline(worstPickField(text, cap)));
}

/**
 * One open pick's line: `Pick p1: <task> — <value> (from <follows>): <reason>`, which a writer
 * quote-replies to answer it (`pickLine()`, `answers.ts`). Each part is escaped as the comment's
 * helpers escape it, and shown whole: `fit.ts`'s bound counts every open pick's line, each field
 * at its cap and escaped (`worstPickField()`, `worstStatusBytes()`), so a plan whose open picks
 * would not fit the comment is refused before it is published.
 */
function openPickLine(pick: PlanPick): string {
  return `${pickLine(inline(pick.id))} ${cell(pick.task)} — ${inline(pick.value)} (from ${inline(pick.follows)}): ${inline(pick.reason)}`;
}

/**
 * One answered pick's line: the pick, then the answer a writer gave it (`PickAnswer`), who gave it
 * and when, and the comment it came on. Its text is cut as a writer's is (`writerText()`), and the
 * comment is always linked, so the whole answer is one click away.
 */
function answeredPickLine(board: Board, pick: PlanPick & { answer: PickAnswer }): string {
  const answer = pick.answer;
  const comment = `([comment](https://github.com/${board.repo}/issues/${board.issue}#issuecomment-${answer.comment}))`;
  return `- ${pickLine(inline(pick.id))} ${cell(pick.task)} — ${inline(pick.value)}: answered by ${inlineCode(answer.by)} at ${answer.at}: ${writerText(board, answer.text, null)} ${comment}`;
}

/**
 * The answered picks' last line when the section leaves some out: how many, and where every
 * answered pick is (`where`, the board page when there is one, else `board.json`; `briefsUrl()`),
 * as `settledMoreLine()` says it for the settled questions. Fixed text but for the count and the
 * link.
 */
function answeredMoreLine(
  shown: number,
  more: number,
  where: { url: string; page: boolean },
): string {
  const place = where.page ? `the [board page](${where.url})` : `[\`${BOARD_FILE}\`](${where.url})`;
  const count = shown === 0 ? `The ${more}` : `${more} more`;
  const noun =
    more === 1 ? "answered pick, with its answer, is" : "answered picks, with their answers, are";
  return `${count} ${noun} on ${place}.`;
}

/**
 * The line that says a pick's answer was recorded after the board was planned, so the re-plan the
 * answer run started is coming: one line, only for an answer written after `planned_at`
 * (`pickLines()`). The Questions section says the same for an Other answer, and the task feedback
 * section for a piece of feedback; a refused re-plan's note replaces each of them
 * (`StatusInput.refusal`).
 */
function planningAgainLine(ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  return [
    ids.length === 1
      ? "A pick's answer was recorded after these tasks were planned; the factory is planning again."
      : "Answers to picks were recorded after these tasks were planned; the factory is planning again.",
    "",
  ];
}

/**
 * The picks the board holds, for every render, in the `room` UTF-8 bytes the rest of the comment
 * leaves them (`renderStatus()`), as `settledLines()` shows the settled answers. An open pick is
 * one line a writer quote-replies to answer it (`openPickLine()`), and every one shows whole: a
 * plan's picks have no count cap, and `fit.ts`'s bound counts each open line, every field at its
 * cap (`worstStatusBytes()`), so a plan whose open picks would not fit the comment is refused
 * before it is published. A pick a writer answered leaves the open list: the answered picks show
 * their answers (`answeredPickLine()`) newest first, as many as fit whole, then one line that says
 * how many more are answered and links where they all are (`answeredMoreLine()`). The heading, the
 * note and that line are the section's floor, and all `fit.ts`'s bound counts of the answered
 * picks: they render in the room the rest of the comment leaves, so answered picks never stop a
 * re-plan from fitting `STATUS_BUDGET`. A questions revision holds only the answered picks the
 * carry-settled step copied onto it, so it shows no open pick and no note, whatever its board
 * holds. The whole picks stay in `board.json` and on the board page.
 */
function pickLines(
  board: Board,
  where: { url: string; page: boolean },
  room = Number.POSITIVE_INFINITY,
  planningAgain = true,
): string[] {
  const picks = board.picks ?? [];
  // A questions revision asks before it plans: it holds only the answered picks the carry-settled
  // step copied onto it, and shows no open one.
  const open = board.phase === "questions" ? [] : picks.filter((pick) => pick.answer === undefined);
  const answered = picks
    .filter((pick): pick is PlanPick & { answer: PickAnswer } => pick.answer !== undefined)
    .sort((a, b) => Date.parse(b.answer.at) - Date.parse(a.answer.at));
  if (open.length === 0 && answered.length === 0) return [];
  // An answer written after the board was planned is one the answer run just recorded, and a
  // re-plan is coming. A refused re-plan's note says so instead (`StatusInput.refusal`).
  const planned = Date.parse(board.planned_at);
  const again = answered
    .filter((pick) => Date.parse(pick.answer.at) > planned)
    .map((pick) => pick.id);
  const lines = answered.map((pick) => answeredPickLine(board, pick));
  const section = (count: number): string[] => [
    "#### Picks",
    "",
    ...(open.length === 0 ? [] : [PICK_NOTE, ""]),
    ...open.flatMap((pick) => [openPickLine(pick), ""]),
    ...(answered.length === 0
      ? []
      : [
          "##### Answered picks",
          "",
          ...(planningAgain ? planningAgainLine(again) : []),
          ...lines.slice(0, count),
          ...(count === lines.length
            ? []
            : [...(count === 0 ? [] : [""]), answeredMoreLine(count, lines.length - count, where)]),
          "",
        ]),
  ];
  let count = lines.length;
  // A plan's picks have no count cap, so the section is cut by halving, not by one line at a time:
  // a board that carries hundreds of answered picks still renders in a step or two.
  if (answered.length > 0 && utf8Bytes(section(count).join("\n")) > room) {
    let low = 0;
    let high = lines.length;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (utf8Bytes(section(mid).join("\n")) <= room) low = mid;
      else high = mid;
    }
    // The count line's own words change with the count, so a halving step can land one line too
    // far: step down until the section fits, and never below its floor.
    count = low;
    while (count > 0 && utf8Bytes(section(count).join("\n")) > room) count--;
  }
  return section(count);
}

/**
 * One done item's line start in the status comment, which a quote-reply quotes to give feedback on
 * that item alone: `Task tNN done M:`. `quotedItems()` reads it back.
 */
export function doneItemLine(id: string, item: number): string {
  return `Task ${id} done ${item}:`;
}

/**
 * `raw` escaped (`escape()`), cut to at most `max` UTF-8 bytes with `…` when it was cut; empty when
 * not even the ellipsis fits. The cut runs on the raw text and the result is escaped after it, so
 * a cut that lands inside a code span loses the closing run, and `escape()` then escapes the `<`
 * the span kept: the cut shows neither half a span nor an HTML tag the span held. The longest cut
 * whose escaped form fits is kept, since escaping a longer prefix can take fewer bytes than a
 * shorter one (a `<` a code span keeps is one byte, `&lt;` outside one four).
 */
function cutEscaped(raw: string, max: number, escape: (text: string) => string): string {
  const whole = escape(raw);
  if (utf8Bytes(whole) <= max) return whole;
  if (max <= 3) return "";
  let best = "";
  let prefix = "";
  let solid = 0;
  for (const char of raw) {
    // `cell()` and `inline()` collapse each run of whitespace to one character and trim the ends,
    // and take nothing else away, so a prefix that already holds more than the room in characters
    // that are not whitespace can never fit: the loop stops there, however long the text is.
    if (solid > max - 3) break;
    prefix += char;
    if (!/\s/.test(char)) solid++;
    const shown = escape(prefix);
    if (utf8Bytes(shown) <= max - 3) best = shown;
  }
  return best === "" ? "" : `${best}…`;
}

/** `cutEscaped()` in a table cell: `raw` as `cell()` escapes it. */
function cutBytes(raw: string, max: number): string {
  return cutEscaped(raw, max, cell);
}

/** `cutEscaped()` in a line of the comment's prose: `raw` as `inline()` escapes it. */
function cutInline(raw: string, max: number): string {
  return cutEscaped(raw, max, inline);
}

/**
 * Each task's done item lines, in the board's order, one per item, their text cut so that all of
 * them fit `room` UTF-8 bytes in the comment. The room is shared between the lines that are still
 * to come, so a short item leaves more for the others; when it runs out, a line keeps its id
 * alone, `Task tNN done M:`, with nothing after it. A line costs one byte for the space before
 * its text, as well as the text itself.
 */
function doneItemLines(board: Board, room: number): Map<string, string[]> {
  const items = board.tasks.flatMap((task) =>
    task.done.map((text, index) => ({ id: task.id, item: index + 1, text })),
  );
  const lines = new Map<string, string[]>();
  let remaining = room;
  let left = items.length;
  for (const { id, item, text } of items) {
    const prefix = doneItemLine(cell(id), item);
    const shown = cell(text);
    const full = 1 + utf8Bytes(shown);
    const share = left > 0 ? Math.floor(remaining / left) : 0;
    let line: string;
    if (full <= share) {
      line = `${prefix} ${shown}`;
      remaining -= full;
    } else {
      const cut = share > 1 ? cutBytes(text, share - 1) : "";
      line = cut === "" ? prefix : `${prefix} ${cut}`;
      if (cut !== "") remaining -= 1 + utf8Bytes(cut);
    }
    left--;
    const task = lines.get(id);
    if (task) task.push(line);
    else lines.set(id, [line]);
  }
  return lines;
}

/** Collapsed how-to text: a `<details>` block, its markdown kept apart from the tags. */
function collapsed(summary: string, body: readonly string[]): string[] {
  return ["<details>", `<summary>${summary}</summary>`, "", ...body, "</details>", ""];
}

/**
 * The questions, each as a `Question qN:` line a quote-reply can quote, then one task-list box
 * per option and one for Other, the recorded answer's ticked (`answers.ts` parses them back).
 */
function questionLines(board: Board): string[] {
  const lines: string[] = [];
  for (const [index, question] of board.questions.entries()) {
    const answer = board.answers[index];
    lines.push(`${questionLine(question.id)} ${inline(question.text)}`, "");
    for (const [letter, option] of Object.entries(question.options)) {
      const ticked = answer?.kind !== "other" && answer?.option === letter;
      const recommended = letter === question.recommended ? " (recommended)" : "";
      const by = ticked && answer ? answeredBy(answer) : "";
      lines.push(
        `- [${ticked ? "x" : " "}] **${question.id} ${letter}.** ${inline(option)}${recommended}${by}`,
      );
    }
    if (answer?.kind === "other" && answer.text !== null) {
      lines.push(
        `- [x] **${question.id} other.** Other${answeredBy(answer)}: ${writerText(board, answer.text, answer.comment)}`,
      );
    } else {
      lines.push(
        `- [ ] **${question.id} other.** Other: quote-reply the line \`${questionLine(question.id)}\` and write the answer below the quote`,
      );
    }
    lines.push("");
  }
  return lines;
}

/**
 * A task's state cell: the state, its pull request, why it needs a person, its drafted diff, a
 * writer's `/fix` waiting for a free slot (`TaskStatus.fix_request`, a fixed phrase linking the
 * comment), how a task waits for its brief to be confirmed (the fixed command, so the cell never
 * reads as a close-out tick and carries no box), and its run's page. The builds comment and the
 * per-task progress comment are gone, so the cell never links one: the run page says where the
 * task's build is (`Building rows` in `status/render.ts`). A task the default branch already
 * covers merged with no pull request (`TaskStatus.covered_by`), and says so.
 */
function stateCell(
  repo: string,
  task: TaskStatus,
  run: string | null,
  draft: string | null,
): string {
  const covered = task.state === "merged" && task.covered_by !== undefined;
  const pr = task.pr === null ? "" : ` [#${task.pr}](https://github.com/${repo}/pull/${task.pr})`;
  const attempt = task.attempt > 1 ? ` (attempt ${task.attempt})` : "";
  const reason = task.reason === null ? "" : `: ${cutShown(cell(task.reason), SHOWN_REASON_CHARS)}`;
  const diff = task.state === "drafted" && draft !== null ? ` · [diff](${draft})` : "";
  const link = run === null ? "" : ` · [run](${run})`;
  const request = task.fix_request;
  const waiting =
    request === undefined
      ? ""
      : ` · [/fix](https://github.com/${repo}/pull/${request.pr}#issuecomment-${request.comment}) waits for a free slot`;
  // The mark that the default branch changed a file in its area since the board was planned, with
  // the merge that marked it; a compare that cannot tell names no pull request.
  const stale =
    task.stale === undefined
      ? ""
      : task.stale.pr === null
        ? " · stale: the default branch changed too much to tell which of its files"
        : ` · stale: [#${task.stale.pr}](https://github.com/${repo}/pull/${task.stale.pr}) merged files in its area`;
  const state = covered ? "merged with no pull request" : task.state;
  // A task an amend added or edited waits for a writer's confirm: the cell names the command, so a
  // reader knows how to start it, and shows no box, so it never reads as a close-out tick.
  const confirm =
    task.state === "needs-confirm"
      ? ` · comment \`${PLAN_COMMAND} confirm ${task.id}\` to confirm its brief`
      : "";
  return `${state}${attempt}${pr}${reason}${diff}${waiting}${confirm}${stale}${link}`;
}

/**
 * Links the status comment adds: the website's board page (`websiteUrl()` of `WEBSITE_URL`,
 * else null), each task's current run id, whose run page its cell links (`plan/workflow.ts` reads
 * them from the status owner's state), and each draft task's draft comment (`draftComments()`).
 */
export interface StatusLinks {
  website: string | null;
  /** Each task's run id, whose page on the website its cell links. Absent where no run shows. */
  runs?: ReadonlyMap<string, string>;
  /**
   * The builds comment or per-task progress comment a task's cell used to link, by comment id. The
   * cell links the run page now and never shows it; it stays for a caller that still passes one.
   */
  progress?: ReadonlyMap<string, number>;
  /** Absent where no draft can show (a board not yet approved). */
  drafts?: ReadonlyMap<string, number>;
}

/**
 * Where the status comment sends a reader for the briefs, which it does not show (they made the
 * comment too long for GitHub to save a tick, #89), and for the settled answers it has no room
 * for (`settledLines()`): the website's board page when there is one, else `board.json` at the
 * revision shown.
 */
function briefsUrl(
  repo: string,
  board: Board,
  sha: string,
  links: StatusLinks | null,
): { url: string; page: boolean } {
  if (links?.website) return { url: `${links.website}/plans/${board.issue}`, page: true };
  return { url: `https://github.com/${repo}/blob/${sha}/${BOARD_FILE}`, page: false };
}

/**
 * An outline line as the status comment shows it: one neutralized line of the planner's text,
 * under a bullet of the factory's. A line that would open with a box is escaped, so the outline
 * stays data: no box a writer could tick, and, under the bullet, no `Task tNN:` line a
 * quote-reply could take for task feedback.
 */
function outlineItem(line: string): string {
  const shown = inline(line);
  return `- ${shown.startsWith("[") ? `\\${shown}` : shown}`;
}

/**
 * Where the board is and which revision the comment shows: the last lines of a status comment,
 * and the line `QUOTED_STATUS` knows a quote of the whole comment by.
 */
function boardLines(
  repo: string,
  board: Board,
  sha: string,
  branch: string,
  links: StatusLinks | null,
): string[] {
  const boardLink = `[\`${BOARD_FILE}\`](https://github.com/${repo}/blob/${sha}/${BOARD_FILE})`;
  const page = links?.website ? ` [Board page](${links.website}/plans/${board.issue}).` : "";
  return [`Board: ${boardLink} at ${commitLink(repo, sha)} on \`${branch}\`.${page}`, ""];
}

/**
 * The status comment's body for a questions revision: the outline of the tasks the questions
 * decide, shown as data, then the questions with their boxes (`questionLines()`), the plan box
 * (`planBoxLine()`), and how a writer answers them. A questions revision plans no task yet, so
 * its comment shows no task table, no `Task tNN:` line and no approval instructions: the
 * factory records each answer and plans the tasks once every design question has a writer's
 * answer.
 */
function questionsRevisionLines(
  repo: string,
  board: Board,
  sha: string,
  branch: string,
  links: StatusLinks | null,
  settled: readonly string[],
  picks: readonly string[],
): string[] {
  const lines: string[] = [];
  const outline = board.outline ?? [];
  if (outline.length > 0) {
    lines.push("#### Outline", "", ...outline.map(outlineItem), "");
  }
  lines.push("#### Questions", "", ...questionLines(board));
  // The plan box: a writer takes every recommendation still on, and the tasks run starts.
  lines.push(planBoxLine(), "");
  lines.push(
    ...collapsed("How to answer", [
      "Someone who can push ticks a box. For Other, they quote-reply the line `Question qN:` and write the answer below the quote; one comment can answer several questions. Ticks by anyone else are undone. The factory records each answer, and plans the tasks once every design question has a writer's answer. A settled question is reopened by quote-replying its line.",
    ]),
  );
  lines.push(...settled);
  lines.push(...picks);
  lines.push(...boardLines(repo, board, sha, branch, links));
  lines.push(`Board revision: \`${sha}\`.`);
  return lines;
}

/** Hours, to one decimal. */
function hours(ms: number): string {
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

/** The build's state, under the approval: the board's state, its budget, and how to stop it. */
function buildLines(board: Board, build: { status: BuildStatus; tip: string }): string[] {
  const { status } = build;
  const merged = status.tasks.filter((task) => task.state === "merged").length;
  // The tasks the default branch already covers merged with no pull request: the count names them
  // apart from the ones a pull request merged.
  const covered = status.tasks.filter(
    (task) => task.state === "merged" && task.covered_by !== undefined,
  ).length;
  const state =
    status.state === "stopped"
      ? `**Stopped** (${status.stopped === "budget" ? "its sandbox time is spent" : "a writer added `plan: stop`"})`
      : status.state === "done"
        ? "**Done**: every task is merged"
        : "**Building**";
  const lines = [
    `${state}. ${merged} of ${status.tasks.length} tasks merged${covered === 0 ? "" : `, ${covered} of them already on the default branch, with no pull request`}; sandbox time ${hours(status.sandbox_ms)} of ${hours(status.budget_ms)}.`,
    "",
  ];
  if (status.state === "building") {
    lines.push(
      ...collapsed("How to stop or resume", [
        `To stop new work, someone who can push adds \`${PLAN_LABELS.stop.name}\`. Running attempts finish, and open pull requests stay open. Adding \`${PLAN_LABELS.approved.name}\` again resumes, and gives each failed task one more attempt.`,
      ]),
    );
  } else if (status.state === "stopped") {
    // A stopped board waits for a writer: the one step that resumes it stays in view.
    lines.push(
      "> [!WARNING]",
      `> To resume, someone who can push adds \`${PLAN_LABELS.approved.name}\` again (remove it first if it is still there); each failed task gets one more attempt${status.stopped === "budget" ? ", and the board one more budget" : ""}.`,
      "",
    );
  }
  // A person's task shows its box once its dependencies are merged, a draft once it is drafted,
  // and a task whose already-done claim failed while it needs a person: the only boxes the
  // scheduler honors (`nextActions()`). A task waiting for its confirm has no box: its state cell
  // says which `/plan confirm` starts it.
  const boxes = board.tasks.filter((task, index) => {
    const state = status.tasks[index];
    if (state?.state === "drafted") return true;
    if (state?.state === "needs-person") return state.already_done_claim === true;
    if (state?.state !== "person-builds") return false;
    return task.depends_on.every(
      (dep) => status.tasks.find((other) => other.id === dep)?.state === "merged",
    );
  });
  // Whether the task's box is the claim that its work is already on the default branch, rather than
  // a person's pull request to merge.
  const claim = (id: string): boolean =>
    status.tasks.find((task) => task.id === id)?.already_done_claim === true;
  if (boxes.length > 0) {
    lines.push(
      "#### Close out",
      "",
      `When a person's pull request for one of these tasks (or for its drafted diff) is merged by someone who can push, a body line of \`Builds #${board.issue} t<NN>\` closes that task out with no tick. Otherwise someone who can push ticks its box. Other ticks, and ticks on an older version of this comment, are undone.`,
      "",
      ...(boxes.some((task) => claim(task.id))
        ? [
            "A task that says it is already on the default branch is ticked once someone who can push has checked that its work is there.",
            "",
          ]
        : []),
      ...boxes.map((task) =>
        claim(task.id)
          ? `- [ ] ${doneLabel(task.id)} already on the default branch`
          : `- [ ] ${doneLabel(task.id)} My pull request for ${cell(task.id)} is merged`,
      ),
      "",
    );
  }
  return lines;
}

/**
 * A refused re-plan's note in the status comment: the planner declared that the task feedback
 * needs a broader change than a re-plan driven by feedback may make, so the board stands. `reason`
 * is the planner's own text, shown as data; `url` links the refusal comment, which says what a
 * writer can do.
 */
export interface RefusalNote {
  reason: string;
  url?: string | null;
}

/**
 * The note that replaces the status comment's "the factory is planning again" lines once a
 * re-plan was refused: the factory's own words, then the planner's reason in a code block, where
 * nothing notifies or closes and no line is the factory's prose.
 */
function refusalLines(refusal: RefusalNote): string[] {
  const link = refusal.url ? ` See [the refusal comment](${refusal.url}).` : "";
  return [
    `The re-plan was refused: the task feedback needs a broader change than a re-plan driven by feedback may make, so this board stands.${link}`,
    "",
    "The planner's reason:",
    "",
    fence(refusal.reason.trim() || "(none given)"),
    "",
  ];
}

/**
 * The what-changed section: what the re-plan changed, field by field, against the board at
 * `changes.previous_sha`, with a compare link between that revision and this one (`sha`). Every
 * line of agent text goes through `cell()` or `inline()`, so it stays data. At most
 * `MAX_CHANGED_ROWS` rows, which keeps a stored list inside `STATUS_BUDGET` (`fit.ts` bounds it
 * there); a longer list leaves its other rows to the compare link.
 */
function changeLines(repo: string, sha: string, changes: BoardChanges): string[] {
  const reasons = new Map(changes.follow_ons.map((followOn) => [followOn.id, followOn.reason]));
  const rows: string[] = [];
  if (changes.summary) rows.push("The summary changed.");
  for (const task of changes.tasks) {
    const fields = task.fields.map((field) => cell(field)).join(", ");
    const reason = reasons.get(task.id);
    rows.push(
      `${cell(task.id)}: ${fields}.${reason === undefined ? "" : ` Follow-on: ${inline(reason)}`}`,
    );
  }
  // A follow-on whose fields the re-plan left as they were still has its reason to show.
  const changed = new Set(changes.tasks.map((task) => task.id));
  for (const followOn of changes.follow_ons) {
    if (changed.has(followOn.id)) continue;
    rows.push(`${cell(followOn.id)} follow-on: ${inline(followOn.reason)}`);
  }
  for (const task of changes.added) rows.push(`${cell(task.id)} added: ${cell(task.title)}`);
  for (const task of changes.dropped) rows.push(`${cell(task.id)} dropped: ${cell(task.title)}`);
  for (const question of changes.questions) {
    rows.push(`${cell(question.id)} no longer names ${question.removed.map(cell).join(", ")}`);
  }
  const shown = rows.slice(0, MAX_CHANGED_ROWS);
  if (rows.length > shown.length) shown.push("…and more, which the compare link shows.");
  return [
    "#### What changed",
    "",
    `This revision compared with the board at ${commitLink(repo, changes.previous_sha)} ([compare](https://github.com/${repo}/compare/${changes.previous_sha}...${sha})).`,
    "",
    ...(shown.length === 0
      ? ["- Nothing changed in the summary or the tasks."]
      : shown.map((row) => `- ${row}`)),
    "",
  ];
}

/**
 * Most amends the status comment lists, the newest; a line before them counts the earlier ones,
 * which `board.json` keeps (its record is cumulative since the approval). `fit.ts` charges this
 * many at their longest (`worstStatusBytes()`), so the record's length never grows the comment.
 */
export const MAX_SHOWN_AMENDS = 3;

/**
 * Most task ids one amend line names; the rest are counted. An edit can reach every task of a
 * board as a follow-on, so the line's length is bounded here, not by the board.
 */
export const MAX_AMEND_IDS = 4;

/** A task id as an amend line names it: only an id the board could hold, so no other text passes. */
const AMEND_TASK_ID = /^t\d{2}$/;

/** A run id the amend line may put in a URL: a Workflow instance id's characters. */
const RUN_ID = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * What one amend changed, as its line says it: the tasks it dropped, changed, changed as a
 * follow-on and added, each by id, at most `MAX_AMEND_IDS`, the rest counted. Never a reason: a
 * drop's is the factory's, but an edit's comes from the planner, and the board page shows it.
 */
function amendChanges(entry: AmendEntry): string {
  const { record } = entry;
  const dropped = new Set(record.drops.map((drop) => drop.id));
  const groups: [string, string[]][] = [
    ["dropped", record.drops.map((drop) => drop.id)],
    ["changed", record.named.filter((id) => !dropped.has(id))],
    ["changed as a follow-on", record.follow_ons.map((followOn) => followOn.id)],
    ["added", record.adds.map((add) => add.id)],
  ];
  let left = MAX_AMEND_IDS;
  let hidden = 0;
  const parts: string[] = [];
  for (const [verb, ids] of groups) {
    const valid = ids.filter((id) => AMEND_TASK_ID.test(id));
    const shown = valid.slice(0, left);
    hidden += valid.length - shown.length;
    left -= shown.length;
    if (shown.length > 0) parts.push(`${verb} ${shown.map((id) => `\`${id}\``).join(", ")}`);
  }
  if (hidden > 0) parts.push(`and ${hidden} more`);
  return parts.length > 0 ? parts.join("; ") : "changed nothing";
}

/**
 * One amend's line: the `/plan` comment it came from, its author, what it changed and the amend
 * run, linked to the website's run page when there is one. Only the factory's own record: ids,
 * a login in a code span and a run id, never the comment's words.
 */
function amendLine(entry: AmendEntry, website: string | null): string {
  // The comment is on this issue, so its anchor alone links it, and the line stays short.
  const comment = `[Comment](#issuecomment-${entry.comment})`;
  const run =
    website && RUN_ID.test(entry.run)
      ? `[run](${website}/agents/plan/runs/${entry.run})`
      : `run ${inlineCode(entry.run)}`;
  return `- ${comment} by ${inlineCode(entry.by)}: ${amendChanges(entry)} (${run}).`;
}

/**
 * The amends section of an approved board's status comment: what each `/plan` command changed
 * since the approval, newest last, at most `MAX_SHOWN_AMENDS` of them. Empty for a board no
 * amend has touched.
 */
function amendLines(board: Board, links: StatusLinks | null): string[] {
  const amends = board.amend ?? [];
  if (amends.length === 0) return [];
  const shown = amends.slice(-MAX_SHOWN_AMENDS);
  const earlier = amends.length - shown.length;
  return [
    "#### Amends",
    "",
    `Changed since the approval by writers' \`${PLAN_COMMAND}\` commands, newest last.${earlier > 0 ? ` ${earlier} earlier ${earlier === 1 ? "amend is" : "amends are"} in \`${BOARD_FILE}\`.` : ""}`,
    "",
    ...shown.map((entry) => amendLine(entry, links?.website ?? null)),
    "",
  ];
}

/**
 * Most recorded comments the status comment lists, the newest. `board.json` keeps up to
 * `MAX_BOARD_COMMENTS` records, and a line after the list counts the ones the comment leaves out,
 * so the record's length never grows the comment: `fit.ts` charges this many lines at their
 * longest (`worstStatusBytes()`).
 */
export const MAX_SHOWN_COMMENTS = 8;

/**
 * Most writer comments the status comment shows as `not read yet`, the newest. The issue's
 * comments are unbounded, so these lines are capped like the record's, and a line counts the rest;
 * `fit.ts` charges them at their longest.
 */
export const MAX_SHOWN_UNREAD = 3;

/**
 * Most UTF-8 bytes of a comment record's reason one line shows, after `inline()` escaped it: the
 * planner's reason is at most `MAX_COMMENT_REASON_CHARS` characters, so a reason of plain text
 * shows whole and a line stays as compact as a task feedback line. A reason of characters that
 * escape to several bytes is cut with `…`, and `board.json` holds it whole.
 */
export const MAX_SHOWN_REASON_BYTES = 200;

/** One writer comment the status comment shows as `not read yet`: its id and its author's login. */
export interface UnreadComment {
  id: number;
  by: string;
}

/**
 * The writer comments among `comments` that no record on `board` gives an outcome for, oldest
 * first: a comment whose id no record names and that sits above the board's mark
 * (`comments_read_through`), and an edited comment, whose body hash no longer matches its record —
 * it counts as new again, as it does for the planner (`commentOutcomeErrors()` in `fit.ts`).
 * `comments` are the comments a run would read (`writersComments()` in `direction.ts`): a bot's,
 * a `/plan` command, a captain request and a person who cannot push are already left out there, so
 * the status comment shows no unread line for them.
 */
export function unreadComments(comments: readonly ReadComment[], board: Board): UnreadComment[] {
  const mark = board.comments_read_through ?? 0;
  const recorded = new Map((board.comments ?? []).map((record) => [record.id, record.sha256]));
  return comments
    .filter((comment) => {
      const known = recorded.get(comment.id);
      if (known === comment.sha256) return false;
      return known !== undefined || comment.id > mark;
    })
    .sort((a, b) => a.id - b.id)
    .map((comment) => ({ id: comment.id, by: comment.by }));
}

/**
 * `shown`, agent text already escaped, cut to `max` UTF-8 bytes at a character's boundary, with
 * `…`: the line's length is bounded in bytes, so a reason of several bytes a character, or of
 * `<`s (`&lt;`, four bytes each), never outgrows what `fit.ts` charges for it. A half-cut
 * `&lt;` is dropped, and a code span the cut leaves open no longer keeps its `<` (`noHtml()`),
 * so the cut never grows the text.
 */
function cutReason(shown: string, max: number): string {
  if (utf8Bytes(shown) <= max) return shown;
  const room = max - utf8Bytes("…");
  let cut = "";
  let used = 0;
  for (const char of shown) {
    const size = utf8Bytes(char);
    if (used + size > room) break;
    cut += char;
    used += size;
  }
  return `${noHtml(cut.replace(/&[a-z]*$/, ""), "")}…`;
}

/**
 * What a comment's line says the factory did with it, in the planner's own words
 * (`outcomeTag()` in `prompt.ts`): `applied` with the tasks it changed or the direction, and
 * `declined` or `not read` with its reason, cut to `MAX_SHOWN_REASON_BYTES`.
 */
function outcomeText(outcome: CommentOutcome): string {
  if (outcome.kind === "applied") {
    const parts = [
      ...(outcome.direction ? ["the direction"] : []),
      ...outcome.tasks.map((id) => cell(id)),
    ];
    return `applied (${parts.length === 0 ? "no change" : parts.join(", ")})`;
  }
  return `${outcome.kind} (${cutReason(inline(outcome.reason), MAX_SHOWN_REASON_BYTES)})`;
}

/**
 * One comment's line in the writer comments section: what the factory did with it, in the
 * planner's own words (`outcomeTag()` in `prompt.ts`).
 */
function commentLine(record: BoardComment): string {
  return `- [Comment](#issuecomment-${record.id}) by ${inlineCode(record.by)}: ${outcomeText(record.outcome)}.`;
}

/** One `not read yet` line: a writer comment above the board's mark that no run has read. */
function unreadLine(comment: UnreadComment): string {
  return `- [Comment](#issuecomment-${comment.id}) by ${inlineCode(comment.by)}: not read yet.`;
}

/**
 * A line counting the comment lines the room does not hold: `All` of them when the section shows
 * none, and `N more` otherwise, so a reader knows the record is there and where it is.
 */
function countLine(count: number, shown: number, rest: string): string {
  const noun = count === 1 ? "comment is" : "comments are";
  return shown === 0 ? `- All ${count} ${noun} ${rest}.` : `- ${count} more ${noun} ${rest}.`;
}

/**
 * The writer comments section of the status comment: what the factory did with the comments a run
 * read, one line each with a link to the comment, the newest `MAX_SHOWN_COMMENTS` of them, then a
 * line counting the earlier ones; and, when the step that renders the comment read the issue's
 * comments, each writer comment above the board's mark as `not read yet` (`unreadComments()`),
 * newest last, at most `MAX_SHOWN_UNREAD` of them and a line counting the rest. The lines take
 * the room the rest of the comment leaves (`room`, in bytes), the newest first, as the settled
 * answers and the picks take theirs (`renderStatus()`); the heading and the count lines are the
 * section's floor, which the comment always shows. Only the factory's own record: an id, a login
 * in a code span, an outcome and a reason cut short.
 */
function commentLines(board: Board, unread: readonly UnreadComment[], room: number): string[] {
  const records = (board.comments ?? []).map((record) => commentLine(record));
  const unseen = unread.map((comment) => unreadLine(comment));
  if (records.length === 0 && unseen.length === 0) return [];
  // The section's floor, which `room` holds too: its heading and the two count lines, each in the
  // form a shown line makes it take (`countLine()`), so the lines below never grow the section
  // past the room the renderer measured for it.
  const floor = [
    "#### Writer comments",
    "",
    ...(records.length === 0 ? [] : [countLine(records.length, 1, `in \`${BOARD_FILE}\``)]),
    ...(unseen.length === 0 ? [] : [countLine(unseen.length, 1, "not read yet")]),
    "",
  ];
  let left = room - utf8Bytes(floor.join("\n"));
  // The newest lines first, each shown while the room holds it; a line the room does not hold is
  // counted instead, so the section never grows the comment past `STATUS_BUDGET`.
  const shown = (lines: readonly string[], most: number): string[] => {
    const kept: string[] = [];
    for (const line of lines.slice(-most).reverse()) {
      const bytes = utf8Bytes(line) + 1;
      if (bytes > left) break;
      left -= bytes;
      kept.unshift(line);
    }
    return kept;
  };
  const shownRecords = shown(records, MAX_SHOWN_COMMENTS);
  // Every record shown: the floor's count line for them is not, so its room goes to the unread.
  if (records.length > 0 && shownRecords.length === records.length) {
    left += utf8Bytes(countLine(records.length, 1, `in \`${BOARD_FILE}\``)) + 1;
  }
  const shownUnread = shown(unseen, MAX_SHOWN_UNREAD);
  const earlier = records.length - shownRecords.length;
  const more = unseen.length - shownUnread.length;
  return [
    "#### Writer comments",
    "",
    ...shownRecords,
    ...(earlier === 0 ? [] : [countLine(earlier, shownRecords.length, `in \`${BOARD_FILE}\``)]),
    ...shownUnread,
    ...(more === 0 ? [] : [countLine(more, shownUnread.length, "not read yet")]),
    "",
  ];
}

/**
 * The status comment: the board at `sha`, with how to approve it, or the approval, and once the
 * scheduler tracks the approved board, its build status (`build`: `status.json` at the board
 * branch's tip `tip`). A questions revision, which plans no task yet, shows its outline and its
 * questions instead (`questionsRevisionLines()`). `repo` and `sha` come from the factory, not
 * the agent.
 */
export function renderStatus(input: StatusInput): string {
  const where = briefsUrl(input.repo, input.board, input.sha, input.links ?? null);
  const planningAgain = input.refusal === undefined || input.refusal === null;
  // The settled, picks and writer comments sections take the room the rest of the comment leaves,
  // done item lines included: a render with each at its floor measures that room, and each then
  // shows as many of its entries as fit (`settledLines()`, `pickLines()`, `commentLines()`).
  // The settled questions come first, so their floor is measured with the others at theirs; the
  // answered picks show in the room the settled section leaves, and the writer comments last.
  const unread = input.unread ?? [];
  const settledFloor = settledLines(input.board, where, 0);
  const picksFloor = pickLines(input.board, where, 0, planningAgain);
  // The writer comments section comes last: it shows what the rest of the comment leaves, the
  // newest lines first, so a board at the planner's caps shows the count lines alone.
  const commentsFloor = commentLines(input.board, unread, 0);
  const atFloor = statusBody(input, {
    settledFloor,
    settled: settledFloor,
    picksFloor,
    picks: picksFloor,
    commentsFloor,
    comments: commentsFloor,
  });
  if (settledFloor.length === 0 && picksFloor.length === 0 && commentsFloor.length === 0) {
    return atFloor;
  }
  const room = STATUS_BUDGET - utf8Bytes(atFloor) + utf8Bytes(settledFloor.join("\n"));
  const settled = settledLines(input.board, where, room);
  const withSettled = statusBody(input, {
    settledFloor,
    settled,
    picksFloor,
    picks: picksFloor,
    commentsFloor,
    comments: commentsFloor,
  });
  const picksRoom = STATUS_BUDGET - utf8Bytes(withSettled) + utf8Bytes(picksFloor.join("\n"));
  const picks = pickLines(input.board, where, picksRoom, planningAgain);
  // The writer comments take the room the rest leaves, done item lines included: the render with
  // the settled and picks sections in place and the section at its floor measures it. The done
  // item lines in the final render get the same room as here, the section's growth given back to
  // them (`sectionGrowth()`), so the section never pushes the comment past its budget nor cuts them.
  const withPicks = statusBody(input, {
    settledFloor,
    settled,
    picksFloor,
    picks,
    commentsFloor,
    comments: commentsFloor,
  });
  const commentsRoom = STATUS_BUDGET - utf8Bytes(withPicks) + utf8Bytes(commentsFloor.join("\n"));
  return statusBody(input, {
    settledFloor,
    settled,
    picksFloor,
    picks,
    commentsFloor,
    comments: commentLines(input.board, unread, commentsRoom),
  });
}

/**
 * The settled, picks and writer comments sections `renderStatus()` renders, each at its floor and
 * as rendered in the room the rest of the comment leaves: the settled section, then the picks as
 * the board holds them, then the writer comments. The done item lines are cut to the room the
 * comment leaves with every section at its floor (`statusBody()`), so they never give way to a
 * settled question, an answered pick or a writer comment.
 */
interface StatusSections {
  settledFloor: readonly string[];
  settled: readonly string[];
  picksFloor: readonly string[];
  picks: readonly string[];
  /** The writer comments section at its floor: its heading and count lines. */
  commentsFloor: readonly string[];
  /** The writer comments section, at its floor and then in the room the rest leaves. */
  comments: readonly string[];
}

/**
 * The room the settled, picks and writer comments sections took past their floors, in bytes: the
 * room the done item lines leave them, which `statusBody()` gives back to the lines it cuts.
 */
function sectionGrowth(sections: StatusSections): number {
  const growth = (shown: readonly string[], floor: readonly string[]): number =>
    utf8Bytes(shown.join("\n")) - utf8Bytes(floor.join("\n"));
  return (
    growth(sections.settled, sections.settledFloor) +
    growth(sections.picks, sections.picksFloor) +
    growth(sections.comments, sections.commentsFloor)
  );
}

/** What `renderStatus()` renders: the board, the approval, and the build the scheduler tracks. */
export interface StatusInput {
  repo: string;
  board: Board;
  sha: string;
  branch: string;
  approval: RecordedApproval | null;
  build?: { status: BuildStatus; tip: string } | null;
  links?: StatusLinks | null;
  /** A refused re-plan's note, which replaces the "the factory is planning again" lines. */
  refusal?: RefusalNote | null;
  /**
   * The writer comments above the board's mark that no record gives an outcome for, newest last,
   * which the comment shows as `not read yet` (`unreadComments()`). Absent when the step that
   * renders it read no comment.
   */
  unread?: readonly UnreadComment[] | null;
}

/**
 * `renderStatus()`'s comment with `sections` as its settled and picks sections
 * (`settledLines()`, `pickLines()`). The done item lines take the room the comment leaves with
 * both sections at their floor, so they never give way to a settled question or an answered pick:
 * the plan's own items come first, and the board page shows every settled answer and every
 * answered pick.
 */
function statusBody(input: StatusInput, sections: StatusSections): string {
  const { repo, board, sha, branch, approval } = input;
  const build = input.build ?? null;
  const links = input.links ?? null;
  const refusal = input.refusal ?? null;
  const lines = [statusMarker(board.issue), revisionMarker(sha)];
  if (build) lines.push(statusRevisionMarker(build.tip));
  lines.push("### Plan", "", prose(board.summary), "");
  // A questions revision asks before it plans: there are no tasks to show or to approve yet.
  if (board.phase === "questions") {
    lines.push(
      ...questionsRevisionLines(repo, board, sha, branch, links, sections.settled, sections.picks),
    );
    return lines.join("\n");
  }
  const briefs = briefsUrl(repo, board, sha, links);
  lines.push(
    build
      ? "| Task | Title | Depends on | Size | Build | Merge | State |"
      : "| Task | Title | Depends on | Size | Build | Merge |",
    build ? "| --- | --- | --- | --- | --- | --- | --- |" : "| --- | --- | --- | --- | --- | --- |",
  );
  for (const [index, task] of board.tasks.entries()) {
    const deps = task.depends_on.length > 0 ? task.depends_on.map(cell).join(", ") : "-";
    const status = build?.status.tasks[index];
    // The task's run page, where the run shows what it is doing: never a comment the factory no
    // longer writes.
    const runId = links?.runs?.get(task.id);
    const page =
      runId === undefined ? null : websiteLink(links?.website ?? null, runPath("build", runId));
    const run = page;
    const drafted = links?.drafts?.get(task.id);
    const draft =
      drafted === undefined
        ? null
        : `https://github.com/${repo}/issues/${board.issue}#issuecomment-${drafted}`;
    const state = status ? ` ${stateCell(repo, status, run, draft)} |` : "";
    const id = cell(task.id);
    const anchor = briefs.page ? `#${encodeURIComponent(task.id)}` : "";
    lines.push(
      `| [${id}](${briefs.url}${anchor}) | ${cell(task.title)} | ${deps} | ${task.size} | ${task.build} | ${task.merge} |${state}`,
    );
  }
  // Each task's id links to its brief; the board line at the end links the board once more.
  lines.push("");
  lines.push(...sections.comments);
  if (board.what_changed !== undefined) {
    lines.push(...changeLines(repo, sha, board.what_changed));
  }
  // Only an approved board is amended; one waiting for approval never shows a record.
  if (approval) lines.push(...amendLines(board, links));
  const feedback = board.feedback ?? [];
  if (feedback.length > 0) {
    lines.push(
      "#### Task feedback",
      "",
      ...feedback.map(
        (item) =>
          `- ${cell(item.task)} (from ${inlineCode(item.by)} at ${item.at}): ${writerText(board, item.text, item.comment)}`,
      ),
      "",
      ...(refusal
        ? refusalLines(refusal)
        : [
            "Feedback was recorded after these tasks were planned; the factory is planning again.",
            "",
          ]),
    );
  }
  if (board.questions.length > 0) {
    lines.push("#### Questions", "");
    if (approval) {
      lines.push(...answeredLines(board));
    } else {
      lines.push(...questionLines(board));
      if (board.replan) {
        if (feedback.length === 0) {
          lines.push(
            ...(refusal
              ? refusalLines(refusal)
              : [
                  "Answers were recorded after these tasks were planned; the factory is planning again.",
                  "",
                ]),
          );
        }
      } else {
        // A detail question's option tick is a patch: recorded without planning again
        // (`answerEffect()`). Other, a design question's answer and task feedback still plan again.
        const again = board.questions.some((question) => question.kind === "design")
          ? "an Other answer, a design question's answer, a pick's answer or task feedback"
          : "an Other answer, a pick's answer or task feedback";
        lines.push(
          ...collapsed("How to answer", [
            `Each question starts with the planner's recommendation ticked. To answer, someone who can push ticks another box. For Other, they quote-reply the line \`Question qN:\` and write the answer below the quote; one comment can answer several questions. A tick on a detail question's option is recorded without planning again; the factory plans again for ${again}. Ticks by anyone else are undone. \`${PLAN_LABELS.approved.name}\` approves the ticked answers with the tasks once each is recorded. A settled question is reopened by quote-replying its line.`,
          ]),
        );
      }
    }
  }
  lines.push(...sections.settled);
  lines.push(...sections.picks);
  if (board.out_of_scope.length > 0) {
    lines.push(
      "#### Out of scope",
      "",
      ...board.out_of_scope.map((item) => `- ${inline(item)}`),
      "",
    );
  }
  lines.push(...boardLines(repo, board, sha, branch, links));
  if (approval) {
    const recorded = `**Approved** by ${inlineCode(approval.by)} at ${commitLink(repo, approval.sha)} (\`${board.source === "implement" ? IMPLEMENT_LABEL.name : PLAN_LABELS.approved.name}\` added ${approval.at}, recorded in ${commitLink(repo, approval.commit)}).`;
    if (build) {
      lines.push(recorded, "", ...buildLines(board, build));
    } else {
      lines.push(`${recorded} Nothing is built yet.`);
    }
  } else {
    lines.push(
      `Board revision: \`${sha}\`.`,
      "",
      `To approve this revision, someone who can push adds the \`${PLAN_LABELS.approved.name}\` label.`,
      "",
    );
    // `taskLine()` and `doneItemLine()`, which a quote-reply of the line quotes to give feedback
    // on the task, or on one of its done items alone. Each on its own paragraph; a task line ends
    // with the title, which `sameTitle()` compares. Collapsed, with the rest of how to change the
    // plan: a writer opens it to quote a line.
    const tail = `To change more than a task, comment what should change, then add \`${PLAN_LABELS.run.name}\`. \`${PLAN_LABELS.approved.name}\` approves the newest revision from before the label was added. It is refused if there is a newer revision, or a plan run is going on.`;
    const change = (done: (id: string, item: number) => string): string[] => [
      ...(board.replan
        ? []
        : [
            `To change a task, someone who can push quote-replies its line \`Task tNN:\` below (select the line, then Quote reply) and writes the change below the quote. One comment can cover several tasks. For one of a task's done items, they quote-reply that item's own line \`Task tNN done M:\`: the re-plan may then change only that item. The factory records it and plans again; no label is needed.`,
            "",
          ]),
      ...board.tasks.flatMap((task) => [
        `${taskLine(cell(task.id))} ${cell(task.title)}`,
        "",
        ...task.done.flatMap((_, index) => [done(task.id, index + 1), ""]),
      ]),
      tail,
    ];
    // The done item lines are cut to the room the rest of the comment leaves, so a board at the
    // planner's caps still fits `STATUS_BUDGET`; the prefix-only render, with the settled and
    // picks sections at their floor, measures that room.
    const base = [
      ...lines,
      ...collapsed(
        "How to change the plan",
        change((id, item) => doneItemLine(cell(id), item)),
      ),
    ].join("\n");
    const extra = sectionGrowth(sections);
    const shown = doneItemLines(board, STATUS_BUDGET - utf8Bytes(base) + extra);
    lines.push(
      ...collapsed(
        "How to change the plan",
        change((id, item) => shown.get(id)![item - 1]!),
      ),
    );
  }
  return lines.join("\n");
}

/**
 * What the factory read from a failure, never its text: a GitHub API call's HTTP status, a
 * sandbox command's exit code, or, in the planner's steps, why its turn failed (`failureDetail()`).
 */
export type FailureDetail =
  | { kind: "github"; status: number }
  | { kind: "exit"; code: number }
  | { kind: "planner"; cause: PlannerCause };

/**
 * Why the planner's turn failed: the class of the Workflow's own `ThinkPrompt*Error`, or the
 * agent's classification of the error the turn ended with (`TurnFailure`).
 */
export type PlannerCause =
  | TurnFailure
  | {
      kind: "schema";
      /** The failing fields the notice names, at most `NOTICE_SCHEMA_ISSUES`, each masked. */
      issues: readonly SchemaIssue[];
      /** How many issues the notice does not name. */
      more: number;
    }
  | { kind: "aborted" }
  | { kind: "skipped" };

/**
 * The steps whose prompt is the planner's own turn, so that a failure in one is the planner's:
 * the plan and its fix turns, the questions round and its fix turns, and the carry re-plan and
 * its fix turns. Their errors carry the planner's own text, never the factory's. The names a turn
 * runs under beside its base one (an ask, a later fix turn) are read as that turn
 * (`plannerStepOf()`). An amend's turn is not here: its name starts with the drain's own prefix
 * (`amend-drain-<comment>-amend`), so its failures are the run's, and nothing is filed for them.
 */
export const PLANNER_STEPS: ReadonlySet<string> = new Set([
  "plan",
  "fix-plan",
  "questions",
  "fix-questions",
  "carry",
  "fix-carry",
]);

/** An ask's suffix: `plan-ask-1` is the plan's first ask. */
const ASK_SUFFIX = /-ask-\d+$/;

/** A later turn's suffix: `fix-plan-2` is the plan's second fix turn. */
const TURN_SUFFIX = /-[2-9]$/;

/**
 * The planner turn the step `step` belongs to, or null when it is no planner turn's: the base
 * name (`PLANNER_STEPS`), with an ask's number (`plan-ask-1`) and a later turn's number
 * (`fix-plan-2`, `fix-questions-3`) taken off. A failure on one of those names is explained, and
 * filed, as the turn's own.
 */
export function plannerStepOf(step: string): string | null {
  const base = step.replace(ASK_SUFFIX, "").replace(TURN_SUFFIX, "");
  return PLANNER_STEPS.has(base) ? base : null;
}

/**
 * The `ThinkPrompt*Error` classes the planner's step can throw, by name, that say why: the
 * validation error's Zod cause is read (`schemaCause()`), the others' class is the whole story.
 */
const PROMPT_ERRORS: Record<string, (error: object, step: string) => PlannerCause> = {
  ThinkPromptValidationError: schemaCause,
  ThinkPromptAbortedError: () => ({ kind: "aborted" }),
  ThinkPromptSkippedError: () => ({ kind: "skipped" }),
};

/** Where and why a run failed, in the factory's own words (`failureSummary()`). */
export interface FailureCause {
  /** The step whose failure ended the run (`rejectedStep()`), a literal of the factory's. */
  step: string | null;
  /** Whether the error says it timed out. */
  timedOut: boolean;
  detail?: FailureDetail | null;
}

/** The plan workflow's one step that runs sandbox commands. */
const SANDBOX_STEPS = new Set(["prepare"]);

/** The steps that check a plan turn's output: the base turn's, and each fix turn's own. */
const PLAN_CHECK_STEPS = /^validate-(?:plan|fixed-plan(?:-\d+)?)$/;

/**
 * What a failure in step `step` carries, or null:
 * - in the planner's own steps (`PLANNER_STEPS`), why its turn failed (`plannerDetail()`), from
 *   the error's class, its Zod cause and `turn`, the agent's record for the run;
 * - in any other step, an Octokit `RequestError`'s (`name` `HttpError`, with the
 *   `request` it made) numeric `status`, an integer from 100 to 599;
 * - in a step that runs sandbox commands, a command's exit code, an integer from 0 to 255, from
 *   the first line of the sandbox's own error, `<command> failed with exit code <n>`, where
 *   `<command>` is the factory's name for it (`#assertOk()` in `sandbox-agent.ts`). That error
 *   reaches the Workflow over RPC as its message alone, so the code is read from that line;
 *   nothing else of the message is used, and the command and its output are not.
 */
export function failureDetail(
  error: unknown,
  step: string | null,
  turn: unknown = null,
): FailureDetail | null {
  if (typeof error !== "object" || error === null) return null;
  if (step !== null && plannerStepOf(step) !== null) return plannerDetail(error, step, turn);
  const { name, request, status, message } = error as {
    name?: unknown;
    request?: unknown;
    status?: unknown;
    message?: unknown;
  };
  if (
    name === "HttpError" &&
    typeof request === "object" &&
    request !== null &&
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
  ) {
    return { kind: "github", status };
  }
  if (step === null || !SANDBOX_STEPS.has(step) || typeof message !== "string") return null;
  const first = message.split("\n", 1)[0]!;
  const match = /^[a-z][a-z -]{0,40} failed with exit code (\d{1,3})$/.exec(first);
  if (!match) return null;
  const code = Number(match[1]);
  return Number.isInteger(code) && code <= 255 ? { kind: "exit", code } : null;
}

/**
 * Why the planner's step failed: a `ThinkPrompt*Error` subclass's name, or, for the base class
 * (the turn ended in an error), `turn`, the classification the agent recorded for the run
 * (`SandboxAgent.turnFailure()`), checked again here. "other" is no detail.
 */
function plannerDetail(error: object, step: string, turn: unknown): FailureDetail | null {
  const { name } = error as { name?: unknown };
  if (typeof name !== "string") return null;
  const own = Object.hasOwn(PROMPT_ERRORS, name) ? PROMPT_ERRORS[name] : undefined;
  if (own) return { kind: "planner", cause: own(error, step) };
  if (name !== "ThinkPromptError") return null;
  const cause = parseTurnFailure(turn);
  return cause === null || cause.kind === "other" ? null : { kind: "planner", cause };
}

/**
 * Why a planner turn's output failed its schema, from the Zod error
 * `ThinkPromptValidationError` carries as its `cause`: up to `NOTICE_SCHEMA_ISSUES` failing
 * fields, each with its code, the type Zod expected, the values the schema allows or the limit
 * the value passed, and how many more issues there are. An error with no readable issues keeps
 * the phrase alone.
 */
function schemaCause(error: object, step: string): PlannerCause {
  const { cause } = error as { cause?: unknown };
  const { named, more } = readSchemaIssues(cause, stepSchema(step), NOTICE_SCHEMA_ISSUES);
  return { kind: "schema", issues: named, more };
}

/**
 * The output schema of the step whose output failed, whose keys mask the paths named: the schema
 * of the turn it belongs to, an ask's and a later fix turn's read as their turn's.
 */
function stepSchema(step: string): z.ZodType | null {
  const turn = plannerStepOf(step) ?? step;
  if (turn === "plan" || turn === "fix-plan") return planOutputSchema;
  if (turn === "questions" || turn === "fix-questions") return questionsOutputSchema;
  // A carry re-plan answers the carry schema, so a broken one names its paths the same way.
  if (turn === "carry" || turn === "fix-carry") return carryOutputSchema;
  return null;
}

/** The planner's failure as the notice shows it, a fixed phrase per kind, or "". */
function plannerText(cause: PlannerCause): string {
  switch (cause.kind) {
    case "model-http":
      return Number.isInteger(cause.status) ? `the model API returned ${cause.status}` : "";
    case "model":
      return "the model API call failed";
    case "context-overflow":
      return "the conversation outgrew the model's context window";
    case "no-output":
      return "the model ended its turn without returning the plan";
    case "output-too-large":
      return "the plan was too large to return";
    case "interrupted":
      return "the turn was interrupted and could not resume";
    case "stalled":
      return "the model's stream stalled";
    case "schema": {
      const named = cause.issues.map(schemaIssueText).join("; ");
      if (named === "") return "the plan did not match its schema";
      const more = cause.more > 0 ? `; and ${cause.more} more` : "";
      return `the plan did not match its schema: ${named}${more}`;
    }
    case "aborted":
      return "the turn was aborted";
    case "skipped":
      return "the turn was skipped";
    default:
      return "";
  }
}

/**
 * One failing field as the notice names it: the path and Zod's code as code, and from the
 * schema alone the type Zod expected, the values it allows or the limit the value passed.
 */
function schemaIssueText(issue: SchemaIssue): string {
  const details: string[] = [];
  if (issue.expected !== undefined) details.push(`expected ${inlineCode(issue.expected)}`);
  if (issue.values !== undefined) {
    details.push(`one of ${issue.values.map((value) => inlineCode(value)).join(", ")}`);
  }
  details.push(...limitText(issue));
  const detail = details.length === 0 ? "" : `: ${details.join("; ")}`;
  return `${inlineCode(issue.path)}${detail}, ${inlineCode(issue.code)}`;
}

/** A failure's detail as the notice shows it, or "". */
function detailText(detail: FailureDetail | null | undefined): string {
  if (!detail) return "";
  if (detail.kind === "github") {
    return Number.isInteger(detail.status) ? ` (GitHub API returned ${detail.status})` : "";
  }
  if (detail.kind === "planner") {
    const text = plannerText(detail.cause);
    return text === "" ? "" : ` (${text})`;
  }
  return Number.isInteger(detail.code) ? ` (a sandbox command exited ${detail.code})` : "";
}

/**
 * Why a run failed, from a fixed set of the factory's own phrases chosen by the step it failed
 * in: never the error's text, which may hold agent output or a service's response.
 */
export function failureSummary(cause: FailureCause): string {
  const { step, timedOut } = cause;
  const late = timedOut ? " (it timed out)" : "";
  if (step !== null && plannerStepOf(step) !== null) {
    return timedOut ? "the planner timed out" : "the planner did not finish";
  }
  if (step === "prepare") return `the sandbox could not be prepared${late}`;
  if (step === "read-skills") return `the plan skills could not be read${late}`;
  if (step === "read-policy" || step === "read-root") {
    return `the repository could not be read through the GitHub API${late}`;
  }
  if (step?.startsWith("load-")) return `the issue or its board could not be read${late}`;
  if (step !== null && PLAN_CHECK_STEPS.test(step)) return `the plan could not be checked${late}`;
  if (
    step === "publish-board" ||
    step === "record-answers" ||
    step === "remove-run-label" ||
    step === "labels" ||
    step?.startsWith("status") ||
    step === "comment" ||
    step === "answer-notes" ||
    step?.startsWith("amend-")
  ) {
    return `writing to GitHub failed${late}`;
  }
  return `the run stopped unexpectedly${late}`;
}

/** Where and why, as a sentence's start: "This plan run failed at step `prepare`: ...". */
function failedAt(subject: string, cause: FailureCause | null): string {
  if (cause === null || cause.step === null) return `${subject} failed`;
  return `${subject} failed at step ${inlineCode(cause.step)}: ${failureSummary(cause)}${detailText(cause.detail)}`;
}

/** The status comment of a run that failed. */
export function renderStatusFailed(
  issue: number,
  runId: string,
  cause: FailureCause | null = null,
): string {
  return [
    statusMarker(issue),
    "### Plan",
    "",
    `${failedAt("The last plan run", cause)}. See the run log (\`${runId}\`). Add \`${PLAN_LABELS.run.name}\` to try again.`,
  ].join("\n");
}

/**
 * Where a failed plan, answer or amend run says it failed, and what it says. An amend run says it
 * in its own comment, always. Otherwise the status comment keeps
 * what it shows whenever it shows something worth keeping: the build status, when the run's
 * reconcile step (which runs first) rendered it (`statusRendered`), or a board that can still be
 * answered or approved (`board: "shown"`: the tip's, unless it waits for a re-plan, or the
 * approved one). The notice then goes in the run's own comment, as it does when the comment
 * could not be read (`"unknown"`). Otherwise (no board yet, a board that waits for a re-plan,
 * or a run that committed a revision and failed before showing it) it replaces the status
 * comment.
 */
export function failureNotice(input: {
  issue: number;
  runId: string;
  statusRendered: boolean;
  board: "shown" | "not-shown" | "unknown";
  cause?: FailureCause | null;
  /**
   * An amend run's failure (a writer's `/plan` command): it never replaces the status comment,
   * which shows the approved board an amend changes, and says how the command is retried.
   */
  amend?: boolean;
}): { marker: string; body: string } {
  const { issue, runId, statusRendered, board } = input;
  const cause = input.cause ?? null;
  if (input.amend) {
    return {
      marker: runMarker(runId),
      body: renderAsk(
        runMarker(runId),
        `Needs a writer: ${failedAt("this amend run", cause)}. See the run log (\`${runId}\`). The status comment shows the board as it stands. A \`${PLAN_COMMAND}\` comment the factory has not answered is handled by the issue's next plan run.`,
      ),
    };
  }
  if (!statusRendered && board === "not-shown") {
    return { marker: statusMarker(issue), body: renderStatusFailed(issue, runId, cause) };
  }
  const kept = statusRendered
    ? "The build status above is unchanged."
    : board === "shown"
      ? "The status comment shows the current board."
      : "The status comment was left as it is.";
  // A run's own comment is a short ask now: the run-note comments stopped (t03).
  return {
    marker: runMarker(runId),
    body: renderAsk(runMarker(runId), failureAsk(runId, cause, kept)),
  };
}

/**
 * The short ask a failed plan, answer or tasks run posts when the status comment still shows a
 * usable board: what failed, where its log is, and what a writer can do. The factory's own words,
 * never the error's text.
 */
function failureAsk(runId: string, cause: FailureCause | null, kept: string): string {
  return `Needs a writer: ${failedAt("this plan run", cause)}. See the run log (\`${runId}\`). ${kept} Add \`${PLAN_LABELS.run.name}\` to try again.`;
}

/**
 * A short ask that needs a writer: the run marker, GitHub's alert, and the factory's own words,
 * quoted so the alert renders. It posts as a new comment, so it notifies, and `askKind()` in
 * `plan/asks.ts` reads its first words. A run that writes the status comment after its
 * ask says the same in the Now line.
 */
export function renderAsk(marker: string, text: string): string {
  return [marker, IMPORTANT, ...text.split("\n").map((line) => `> ${line}`)].join("\n");
}

/**
 * The short ask a board on hold posts, in place of the on-hold comment the factory stopped
 * writing: what it cannot build, one line for each check that failed, and, when the board's last re-plan recorded reasons, one line for
 * each of them (`what_changed`), which the status comment cannot show while `writeStatus()` writes
 * no status beside a failing board. The planner's reasons are data, escaped.
 */
export function onHoldAsk(input: {
  reason: string;
  /** The checks that failed (`checkPlan()`'s errors): they may quote the board, so they are escaped. */
  details: readonly string[];
  reasons: readonly string[];
}): string {
  const lines = [
    `Needs a writer: the factory cannot build this plan: ${inline(input.reason)}. Nothing starts for it until it passes the checks again; running attempts finish, and open pull requests stay open. To change the plan, add \`${PLAN_LABELS.stop.name}\` and then \`${PLAN_LABELS.run.name}\`.`,
  ];
  for (const line of [...input.details, ...input.reasons]) lines.push(`- ${inline(line)}`);
  return lines.join("\n");
}

/** How many times a plan failed its checks, in the comment's words: "twice" for two. */
function times(count: number): string {
  return count === 2 ? "twice" : `${count} times`;
}

/**
 * The asks a writer must act on start with GitHub's `[!IMPORTANT]` alert, which renders as a
 * callout, then the factory's first words (`askKind()` reads them).
 */
const IMPORTANT = "> [!IMPORTANT]";

/** The short comment of a run that published a board: an ask to approve it. */
export function renderPlanReady(runId: string, repo: string, sha: string, statusUrl: string) {
  return [
    runMarker(runId),
    IMPORTANT,
    `> **Plan ready:** ${commitLink(repo, sha)}. A writer reviews [the plan](${statusUrl}) and approves it with \`${PLAN_LABELS.approved.name}\`.`,
  ].join("\n");
}

/**
 * The comment of a run whose plan failed `checkPlan()` on every turn it had: `turns` of them, the
 * base turn and the fix turns beside it. The errors quote the agent's plan, so they go in a code
 * block, where nothing notifies or closes.
 */
export function renderPlanInvalid(runId: string, errors: readonly string[], turns: number): string {
  return [
    runMarker(runId),
    `The planner's plan failed the factory's checks ${times(turns)}, so nothing was published:`,
    "",
    fence(errors.join("\n")),
    "",
    `Comment what should change, then add \`${PLAN_LABELS.run.name}\` to try again.`,
  ].join("\n");
}

/**
 * The comment of a run that refused to plan or to approve. `reason` is the factory's own text;
 * `details` may quote the board, so they go in a code block.
 */
export function renderRefused(input: {
  runId: string;
  what: string;
  reason: string;
  details?: readonly string[];
  statusUrl?: string | null;
}): string {
  const link = input.statusUrl ? ` See [the plan](${input.statusUrl}).` : "";
  const lines = [runMarker(input.runId), `${input.what} refused: ${input.reason}.${link}`];
  if (input.details && input.details.length > 0) lines.push("", fence(input.details.join("\n")));
  return lines.join("\n");
}

/**
 * The comment of a re-plan driven by task feedback that the planner declared needs a broader
 * change than a re-plan may make (q2's answer): the run id, the planner's reason, which is its own
 * text and goes in a code block, and the two ways forward, both the factory's words. The board
 * stands as it is; nothing is merged.
 */
export function renderCarryRefused(input: {
  runId: string;
  /** The planner's reason for the broader change, shown as data. */
  reason: string;
  statusUrl?: string | null;
}): string {
  const link = input.statusUrl ? ` See [the plan](${input.statusUrl}).` : "";
  return [
    runMarker(input.runId),
    `The re-plan was refused: the task feedback needs a broader change than a re-plan driven by feedback may make, so this board stands. See the run log (\`${input.runId}\`).${link}`,
    "",
    "The planner's reason:",
    "",
    fence(input.reason.trim() || "(none given)"),
    "",
    "To make the change, someone who can push can either:",
    "",
    "- quote-reply the `Task tNN:` line of each task the change needs beyond the feedback, below the board's status comment, and write what should change below the quote. The factory records that feedback and plans again with those tasks named;",
    `- or comment what should change and add \`${PLAN_LABELS.run.name}\`, for a full re-plan of the board.`,
  ].join("\n");
}

/**
 * The comment of an implement run, which wrote the board from the issue and approved it. `via` says
 * who asked for the label: a writer added it, or the captain did at a maintainer's request
 * (`docs/design/captain-agent.md` §4), where "added" would name the wrong person. Either way the
 * comment names the person the run records as the approver.
 */
export function renderImplementing(
  runId: string,
  repo: string,
  by: string,
  sha: string,
  statusUrl: string,
  via: "label" | "captain" = "label",
) {
  const asked =
    via === "captain"
      ? `${inlineCode(by)} asked the captain for \`implement: run\``
      : `${inlineCode(by)} added \`implement: run\``;
  return [
    runMarker(runId),
    `${asked}: the factory wrote this issue as a one-task board, ${commitLink(repo, sha)}, approved by that label, and builds it. A person merges its pull request unless the repository's policy lists every path it changes under \`auto_merge["planned-task"]\`. See [the plan](${statusUrl}).`,
  ].join("\n");
}

/**
 * The comment of a bug hand-off that published a board waiting for a writer's approval (#78): the
 * triage agent confirmed and reproduced the bug, and the factory wrote it as one task.
 */
export function renderBugReady(runId: string, repo: string, sha: string, statusUrl: string) {
  return [
    runMarker(runId),
    IMPORTANT,
    `> The triage agent confirmed and reproduced this bug, so the factory wrote it as a one-task board, ${commitLink(repo, sha)}. A writer's \`${PLAN_LABELS.approved.name}\` starts it. See [the plan](${statusUrl}).`,
  ].join("\n");
}

/**
 * The comment of a bug hand-off whose board it approved itself (`BugHandOff.approved`, where the
 * repository's config opts in to building such a bug), and which the factory builds.
 */
export function renderBugBuilding(runId: string, repo: string, sha: string, statusUrl: string) {
  return [
    runMarker(runId),
    `The triage agent confirmed and reproduced this bug, so the factory wrote it as a one-task board, ${commitLink(repo, sha)}, and approved it as the hand-off's own: this repository's config builds a reproduced, unassigned bug without waiting for a writer's approval. It builds it; a person merges its pull request unless the repository's policy lists every path it changes under \`auto_merge["planned-task"]\`. See [the plan](${statusUrl}).`,
  ].join("\n");
}

/**
 * The comment of the weekly dependency upgrade's board (`BumpTrigger`, #208): the factory filed
 * the week's issue, wrote it as a one-task board and approved it as the hand-off's own (q1), so
 * the factory builds it. A person merges its pull request unless the repository's policy lists
 * every path it changes under `auto_merge["bump-deps"]`, as for any bump-deps pull request.
 */
export function renderBumpBuilding(runId: string, repo: string, sha: string, statusUrl: string) {
  return [
    runMarker(runId),
    `The factory filed this week's dependency upgrade, wrote it as a one-task board, ${commitLink(repo, sha)}, and approved it as the hand-off's own. It builds it; a person merges its pull request unless the repository's policy lists every path it changes under \`auto_merge["bump-deps"]\`. See [the plan](${statusUrl}).`,
  ].join("\n");
}

/**
 * The short ask an answer run posts for the answers or task feedback it did not record. The notes
 * name questions, tasks, comment ids and logins, and quote nothing a person wrote; each goes on a
 * line of its own, escaped all the same.
 */
export function answerNotesAsk(notes: readonly string[]): string {
  return [
    "Needs a writer: some answers or task feedback were not recorded:",
    ...notes.map((note) => `- ${inline(note)}`),
  ].join("\n");
}

/**
 * The short ask an answer run posts when the queue dropped the tasks run it asked for (another
 * run was waiting): every design question has an answer, and a writer's `plan: run` plans the
 * tasks if that run does not.
 */
export function tasksNotStartedAsk(): string {
  return `Needs a writer: every design question has an answer, but the factory could not start planning the tasks, because another run was waiting. If that run does not plan them, add \`${PLAN_LABELS.run.name}\`.`;
}

/**
 * Marks the factory's one answer to a `/plan` comment, by the comment's id: every run that handles
 * the comment updates the same note, and a comment the factory has answered is never handled again
 * (`plan/workflow.ts`'s drain), even when its board could not record the mark.
 */
export function amendMarker(issue: number, comment: number): string {
  return `<!-- oxc-factory:plan amend issue=${issue} comment=${comment} -->`;
}

/**
 * The `/plan` comments the factory has answered on `issue`: the ids its own notes name
 * (`amendMarker()`), read only from the factory's own comments (`own`: the current App's or a
 * former App's), so no one else's text marks a comment as handled.
 */
export function notedAmends(
  comments: readonly { user?: { login: string } | null; body?: string | null }[],
  own: OwnLogins,
  issue: number,
): Set<number> {
  const pattern = new RegExp(`<!-- oxc-factory:plan amend issue=${issue} comment=(\\d+) -->`);
  const noted = new Set<number>();
  for (const comment of comments) {
    if (!isOwnLogin(own, comment.user?.login)) continue;
    const match = pattern.exec(comment.body ?? "");
    if (match) noted.add(Number(match[1]));
  }
  return noted;
}

/** The `/plan` comment a note answers, as a link the factory builds from its own ids. */
function amendCommentLink(repo: string, issue: number, comment: number): string {
  return `[this comment](https://github.com/${repo}/issues/${issue}#issuecomment-${comment})`;
}

/**
 * The note an amend run posts when it does not run a writer's `/plan` command: the comment it
 * answers, then the refusal in fixed words (`amendRefusalBody()`), never the comment's own words
 * and no login, so it pings no one.
 */
export function renderAmendRefused(input: {
  repo: string;
  issue: number;
  comment: number;
  refusal: AmendRefusal;
}): string {
  return [
    amendMarker(input.issue, input.comment),
    `Re ${amendCommentLink(input.repo, input.issue, input.comment)}: ${amendRefusalBody(input.refusal)}`,
  ].join("\n");
}

/** Marks the scheduler's comment about the board it closed, one per issue. */
export function closingMarker(issue: number): string {
  return `<!-- oxc-factory:plan closed issue=${issue} -->`;
}

/**
 * The comment of the advance that closed the issue (`advance-close`): the board is done, and each
 * task is listed with its pull request, or as closed out when it has none (a person's, or a
 * draft's), and its title through `cell()`. The factory's own text around agent text.
 */
export function renderClosing(input: {
  issue: number;
  repo: string;
  tasks: readonly { id: string; title: string; pr: number | null }[];
  /** The board's last pull request, when its merge closed the issue before the factory could. */
  closedBy?: number | null;
}): string {
  const closed =
    input.closedBy == null
      ? "so the factory closed this issue as completed."
      : `and the merge of [#${input.closedBy}](https://github.com/${input.repo}/pull/${input.closedBy}) closed this issue as completed.`;
  const lines = [
    closingMarker(input.issue),
    `The board for #${input.issue} is done: every task is merged, ${closed}`,
    "",
  ];
  for (const task of input.tasks) {
    const how =
      task.pr === null
        ? "closed out"
        : `[#${task.pr}](https://github.com/${input.repo}/pull/${task.pr})`;
    lines.push(`- ${inlineCode(task.id)}: ${how} — ${cell(task.title)}`);
  }
  return lines.join("\n");
}

/** Marks the scheduler's comment about a board it cannot build, one per issue. */
export function problemMarker(issue: number): string {
  return `<!-- oxc-factory:plan scheduler issue=${issue} -->`;
}

/**
 * One `stale` notice's line: the tasks it marks, and the merge that marked them when one did, or
 * that the default branch changed their area on another advance. Never a path: the build reads
 * those, and the plan's state cell says when the compare cannot tell which changed.
 */
function staleLine(repo: string, notice: Extract<Notice, { kind: "stale" }>): string {
  const ids = notice.tasks.map((id) => inlineCode(id)).join(", ");
  const what =
    notice.pr === null
      ? "files in their area changed on the default branch since this board was planned"
      : `[#${notice.pr}](https://github.com/${repo}/pull/${notice.pr}) merged files in their area since this board was planned`;
  return `- ${ids} may already be partly done: ${what}. The build reads what changed before it builds, and says so when the change already covers the task.`;
}

/** One notice's line: the task ids and reasons are the factory's, never agent text. */
function noticeLine(repo: string, notice: Notice): string {
  switch (notice.kind) {
    case "person-builds":
      return `- A person builds ${notice.tasks.map((id) => inlineCode(id)).join(", ")}: the factory never pushes their files. A merged pull request whose body holds a \`Builds #<n> t<NN>\` line, merged by someone who can push, closes the task with no tick; otherwise tick its box in the plan.`;
    case "drafted":
      return `- ${inlineCode(notice.task)} is drafted: the factory never pushes under \`.github/\`, so someone who can push applies the diff linked in the plan, and ticks its box once their pull request is merged.`;
    case "needs-person":
      return `- ${inlineCode(notice.task)} needs a person: ${inline(notice.reason)}.`;
    case "failed":
      return `- ${inlineCode(notice.task)} failed: ${inline(notice.reason)}. Adding \`${PLAN_LABELS.approved.name}\` again gives it one more attempt.`;
    case "ready":
      return `- Merge [#${notice.pr}](https://github.com/${repo}/pull/${notice.pr}) (${inlineCode(notice.task)}).`;
    case "stale":
      return staleLine(repo, notice);
    case "stopped":
      return notice.reason === "budget"
        ? `- The board stopped: its sandbox time is spent. Adding \`${PLAN_LABELS.approved.name}\` again resumes it with one more budget.`
        : `- The board stopped, as \`${PLAN_LABELS.stop.name}\` asked: nothing new starts. Adding \`${PLAN_LABELS.approved.name}\` again resumes it.`;
    case "done":
      return "- The board is done: every task is merged. The factory closes the issue.";
  }
}

/**
 * The Now line of an advance that needs a writer: the same words as the first line of the ask it
 * posts (`renderNotices()`), so the status comment and the ask say the same thing.
 */
export function noticesNow(count: number): string {
  const noun = count === 1 ? "thing" : "things";
  const verb = count === 1 ? "waits" : "wait";
  return `Needs a writer: ${count} ${noun} on this board ${verb} for you.`;
}

/**
 * The short comment of an advance with notices: what a writer must act on now (`openAsks()`), so
 * it replaces the earlier one, which the advance then minimizes.
 */
export function renderNotices(
  marker: string,
  repo: string,
  notices: readonly Notice[],
  statusUrl: string,
): string {
  return [
    marker,
    IMPORTANT,
    `> **${noticesNow(notices.length)}** ([the plan](${statusUrl}))`,
    ">",
    ...notices.map((notice) => `> ${noticeLine(repo, notice)}`),
  ].join("\n");
}

/**
 * Why `plan: run` may not re-plan an approved board (`replanCheck()`), or null when it may.
 * `stopOnIssue` says whether the issue carries `plan: stop`: on hold, a stop the events do not
 * attribute to a writer yet (or one only people who cannot push added) does not unblock the
 * re-plan, and asking for a label that is already there would mislead.
 */
export function replanRefusalReason(check: ReplanCheck, stopOnIssue: boolean): string | null {
  const stop = PLAN_LABELS.stop.name;
  const run = PLAN_LABELS.run.name;
  switch (check.kind) {
    case "ok":
      return null;
    case "unreadable":
      return `the approved board's \`${STATUS_FILE}\` cannot be read, so a task may still be running`;
    case "blocked": {
      const tasks = check.tasks.join(", ");
      if (check.onHold) {
        const remedy = stopOnIssue
          ? `\`${stop}\` is on the issue, but its events do not yet show someone with write access adding it; a writer must add it, or add \`${run}\` again shortly`
          : `add \`${stop}\` first, then \`${run}\` again`;
        return `building is on hold and the approved board's status still shows ${tasks} running; ${remedy}`;
      }
      return check.stopped
        ? `the approved board is stopped, but ${tasks} still run; add \`${run}\` again once they end`
        : `the approved board is building ${tasks}; add \`${stop}\` first, then \`${run}\` again once they end`;
    }
  }
}

/**
 * The reasons a board's last re-plan recorded, in the order its Plan changes lines show them: what
 * an on-hold ask lists, since no status can be written beside a board that fails the checks.
 */
export function changeReasons(changes: BoardChanges | undefined): string[] {
  if (changes === undefined) return [];
  const reasons: string[] = [];
  for (const task of changes.tasks) if (task.reason !== undefined) reasons.push(task.reason);
  for (const task of changes.added) if (task.reason !== undefined) reasons.push(task.reason);
  for (const task of changes.dropped) if (task.reason !== undefined) reasons.push(task.reason);
  return reasons;
}
