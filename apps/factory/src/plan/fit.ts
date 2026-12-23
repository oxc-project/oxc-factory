/**
 * Whether a plan's board fits the status comment. The comment does not show the briefs, which
 * the board page and `board.json` hold (a status comment of about 33 KB, most of it briefs, took
 * no ticks in GitHub's UI, #89), so what it shows is bounded by the plan's own caps: the summary,
 * the task titles, the questions and the out-of-scope list. A questions revision, which shows its
 * outline, its questions and the plan box instead, is bounded the same way
 * (`worstQuestionsBytes()`). Its
 * longest render must stay within `STATUS_BUDGET`, well under both GitHub's comment limit and that
 * size, so a person can always tick its boxes. Pure, so it is unit-tested.
 */
import {
  MAX_ANSWER_CHARS,
  MAX_COMMENT_REASON_CHARS,
  MAX_FEEDBACK,
  MAX_PICK_FOLLOWS_CHARS,
  MAX_PICK_REASON_CHARS,
  MAX_PICK_VALUE_CHARS,
  MAX_QUESTIONS,
  MAX_SETTLED,
  MAX_TASKS,
  TASK_CHANGE_FIELDS,
  commentOutcomeProblem,
  readCommentOutcomes,
  thousands,
  validatePlan,
  validateQuestions,
  type AmendEntry,
  type ApprovalRecord,
  type Board,
  type BoardAnswer,
  type BoardChanges,
  type BoardComment,
  type BoardFeedback,
  type BoardQuestion,
  type CommentOutcomeOutput,
  type PickAnswer,
  type PlanCheck,
  type PlanPick,
  type QuestionsCheck,
  type QuestionsRevision,
  type ReadComment,
  type SettledEntry,
  type ValidPlan,
} from "./board.ts";
import type { RepoPolicy } from "../policy.ts";
import { answeredInSameWords } from "./answers.ts";
import {
  MAX_CARRY_REASON_CHARS,
  carryBoardErrors,
  carrySettled,
  droppedAnswerErrors,
  type CarryCheckInput,
  type QuestionCarryInput,
  type WriterComment,
} from "./carry.ts";
import { MAX_WEBSITE_URL_CHARS } from "../build/progress.ts";
import {
  COMMENT_MARGIN,
  MAX_AMEND_IDS,
  MAX_SHOWN_AMENDS,
  MAX_SHOWN_COMMENTS,
  MAX_SHOWN_UNREAD,
  MAX_STATUS_BYTES,
  renderStatus,
  STATUS_BUDGET,
  worstPickField,
  worstPickFieldBytes,
  type StatusLinks,
  type UnreadComment,
} from "./report.ts";
import type { BuildStatus, TaskStatus } from "./status.ts";

// The renderer cuts the status comment's done item lines to this budget, and the checks here bound
// the longest render by it; it is defined beside the render, where the cut is made.
export { COMMENT_MARGIN, MAX_STATUS_BYTES, STATUS_BUDGET };

/** GitHub's cap on a comment's body, in characters. Counted here in UTF-16 code units, which is never fewer. */
export const MAX_COMMENT_CHARS = 65_536;

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The longest names GitHub allows: a 39-character owner and a 100-character repository. */
const REPO = `${"o".repeat(39)}/${"r".repeat(100)}`;
const LOGIN = "u".repeat(39);
const SHA = "f".repeat(40);
const TIME = "2026-12-31T23:59:59.999Z";
/** A time after `TIME`: an answer a writer gave a pick after the board was planned. */
const LATER = "2027-01-01T00:00:00.000Z";
const BIG = 999_999_999;
/**
 * A writer's longest text. The comment shows at most `SHOWN_TEXT_CHARS` of it as escaped, so text
 * that escapes to itself shows the most.
 */
const WORST_TEXT = "x".repeat(MAX_ANSWER_CHARS);
/** A comment id longer than GitHub's, which are 10 digits now. */
const COMMENT_ID = 999_999_999_999;
/** The longest reason `status.json` holds (`parseStatus()`). */
const MAX_REASON_CHARS = 500;

/**
 * The longest what-changed list a re-plan of `plan` can store on its board, as the status comment
 * shows it, bounded by the plan's own limits because `statusSizeErrors()` never sees the previous
 * board: every task of the new board with every field changed and a follow-on's reason at
 * `MAX_CARRY_REASON_CHARS` (`MAX_TASKS` tasks at most, since the board holds no more), `MAX_TASKS`
 * tasks added and `MAX_TASKS` dropped, each by id and a 100-character title, and `MAX_QUESTIONS`
 * questions that each no longer name `MAX_TASKS` dropped ids. The renderer shows at most
 * `MAX_CHANGED_ROWS` rows, so its cap is part of this bound too.
 */
function worstChanges(plan: ValidPlan): BoardChanges {
  const ids = Array.from(
    { length: MAX_TASKS },
    (_, index) => `t${String(index + 1).padStart(2, "0")}`,
  );
  const title = "T".repeat(100);
  return {
    previous_sha: SHA,
    summary: true,
    tasks: plan.tasks.map((task) => ({ id: task.id, fields: [...TASK_CHANGE_FIELDS] })),
    added: ids.map((id) => ({ id, title })),
    dropped: ids.map((id) => ({ id, title })),
    questions: Array.from({ length: MAX_QUESTIONS }, (_, index) => ({
      id: `q${index + 1}`,
      removed: ids,
    })),
    follow_ons: plan.tasks.map((task) => ({
      id: task.id,
      reason: "r".repeat(MAX_CARRY_REASON_CHARS),
    })),
  };
}

/** The longest run id a Workflow takes, which an amend line links to on the website. */
const RUN = "r".repeat(100);

/**
 * The longest amend record the status comment shows: one more amend than `MAX_SHOWN_AMENDS`, so
 * the line that counts the earlier ones shows too, each by the longest login, from a comment with
 * the longest id, with a run id at its longest, and naming more task ids than a line shows
 * (`MAX_AMEND_IDS`), in every kind, so each line counts the rest.
 */
function worstAmends(): AmendEntry[] {
  const ids = Array.from(
    { length: MAX_AMEND_IDS + 1 },
    (_, index) => `t${String(index + 1).padStart(2, "0")}`,
  );
  return Array.from({ length: MAX_SHOWN_AMENDS + 1 }, (_, index) => ({
    comment: COMMENT_ID - MAX_SHOWN_AMENDS + index,
    by: LOGIN,
    run: RUN,
    record: {
      named: ids,
      follow_ons: ids.map((id) => ({ id, reason: "r" })),
      adds: ids.map((id) => ({ id, reason: "r" })),
      drops: ids.map((id) => ({ id, reason: "r" })),
    },
  }));
}

/**
 * The longest comment record the status comment shows: `MAX_SHOWN_COMMENTS` records plus one more,
 * so the line that counts the earlier ones shows too, each by the longest login, from a comment
 * with the longest id, with a `declined` reason at its cap — the longest outcome a line shows, as
 * `<`s escape to `&lt;` (four bytes a character), which `MAX_SHOWN_REASON_BYTES` then cuts, so a
 * real reason never renders larger than this.
 */
function worstComments(): BoardComment[] {
  return Array.from({ length: MAX_SHOWN_COMMENTS + 1 }, (_, index) => ({
    id: COMMENT_ID - MAX_SHOWN_COMMENTS + index,
    by: LOGIN,
    sha256: "0".repeat(64),
    outcome: { kind: "declined", reason: "<".repeat(MAX_COMMENT_REASON_CHARS) },
  }));
}

/**
 * The longest `not read yet` list the status comment shows: `MAX_SHOWN_UNREAD` comments plus one
 * more, so the line that counts the rest shows too, each by the longest login, from a comment with
 * the longest id.
 */
function worstUnread(): UnreadComment[] {
  return Array.from({ length: MAX_SHOWN_UNREAD + 1 }, (_, index) => ({
    id: COMMENT_ID - MAX_SHOWN_UNREAD + index,
    by: LOGIN,
  }));
}

/**
 * A pick at its longest, as the status comment counts it. A pick the plan leaves open keeps no
 * answer, so the render shows the section's note and its line whole, with `value`, `follows` and
 * `reason` each at their cap (`pickLines()` in `report.ts`). Each keeps the pick's own text,
 * escaped the way the comment escapes it, then `<` to its cap: a `<` takes the most bytes a
 * character can take once escaped (`&lt;`), so a field of `<`s, or of characters of several bytes,
 * never renders larger than this bound, and a real render never outgrows it
 * (`worstPickField()` in `report.ts`). A pick a writer answered — one the previous board carries
 * on — renders in the room the rest of the comment leaves, so only the section's floor counts it;
 * it takes the longest answer (`WORST_TEXT`, shown cut to `SHOWN_TEXT_CHARS`) and the longest
 * comment link, in case the room shows it.
 */
function worstPick(pick: PlanPick): PlanPick {
  const capped = {
    ...pick,
    value: worstPickField(pick.value, MAX_PICK_VALUE_CHARS),
    follows: worstPickField(pick.follows, MAX_PICK_FOLLOWS_CHARS),
    reason: worstPickField(pick.reason, MAX_PICK_REASON_CHARS),
  };
  if (pick.answer === undefined) return capped;
  return {
    ...capped,
    answer: { text: WORST_TEXT, by: LOGIN, at: LATER, comment: COMMENT_ID },
  };
}

/**
 * A board around `plan`'s summary, tasks, questions, picks and out-of-scope list, with the longest
 * metadata the factory writes in place of its own (a `Board` passed in keeps only its `source`).
 */
function worstBoard(
  plan: ValidPlan & {
    source?: "implement" | "bug" | "bump";
    settled?: readonly SettledEntry[];
    picks?: readonly PlanPick[];
  },
  answers: BoardAnswer[],
): Board {
  return {
    version: 1,
    repo: REPO,
    issue: BIG,
    direction: { title: "", sha256: "0".repeat(64), updated_at: TIME },
    base_sha: SHA,
    plan_run: "",
    planned_at: TIME,
    summary: plan.summary,
    tasks: plan.tasks,
    questions: plan.questions,
    out_of_scope: plan.out_of_scope,
    answers,
    // The settled list the board carries: the renderer shows as many entries as the room left
    // holds and links the rest, so only the section's floor counts against the budget
    // (`settledLines()`); a board that carries none (`fits()` in `implement.ts`) shows none.
    ...(plan.settled === undefined ? {} : { settled: [...plan.settled] }),
    // The picks the board carries: the plan's own show whole at their caps, and the answered ones
    // a re-plan keeps render in the room left and count at the section's floor (`pickLines()`);
    // a board that carries none shows none.
    ...(plan.picks === undefined ? {} : { picks: plan.picks.map(worstPick) }),
    replan: false,
    answers_read_through: 0,
    // A re-plan's board shows what it changed; the worst list it can store is part of the bound.
    what_changed: worstChanges(plan),
    // An approved board shows its amends (`/plan` commands since the approval); the other renders
    // show none.
    amend: worstAmends(),
    plans_read_through: COMMENT_ID,
    // The writer comments a run read and what it did with them: the render shows the newest
    // `MAX_SHOWN_COMMENTS` and a line counting the rest, and the mark sits at their newest id.
    comments: worstComments(),
    comments_read_through: COMMENT_ID,
    ...(plan.source === undefined ? {} : { source: plan.source }),
  };
}

/**
 * The longest links the status comment can show: a website URL at `MAX_WEBSITE_URL_CHARS`, and a
 * progress comment and a draft comment for every task, with the largest comment id JavaScript
 * holds exactly. A drafted task's cell, its diff link and its close-out box are shorter than the
 * needs-person cell the worst case renders (`fit.test.ts` checks it).
 */
export function worstLinks(plan: ValidPlan): StatusLinks {
  const ids = (): Map<string, number> =>
    new Map(plan.tasks.map((task) => [task.id, Number.MAX_SAFE_INTEGER]));
  return {
    website: `https://${"w".repeat(MAX_WEBSITE_URL_CHARS - "https://".length)}`,
    progress: ids(),
    drafts: ids(),
  };
}

/**
 * The worst a task's entry in the status comment can render (`worstStatusBytes()`): a task that
 * needs a person, with the largest attempt, counts and pull request, the longest reason, and a
 * writer's `/fix` waiting for a slot. The rounds given back are 0, as every status the factory
 * builds sets them, and so is the free retry absent: neither shows in the comment.
 */
export function worstTask(id: string): TaskStatus {
  return {
    id,
    state: "needs-person",
    attempt: BIG,
    failures: BIG,
    fix_rounds: BIG,
    conflict_rounds: BIG,
    fix_rounds_given_back: 0,
    conflict_rounds_given_back: 0,
    fix_cause: null,
    pr: BIG,
    head: SHA,
    reason: "x".repeat(MAX_REASON_CHARS),
    fix_request: { comment: COMMENT_ID, pr: BIG, head: SHA },
  };
}

/**
 * The worst a task's entry renders while it waits for a writer's confirm (`worstStatusBytes()`):
 * the state cell names the `/plan confirm` command, and the task has no attempt, pull request or
 * reason yet. `worstStatusBytes()` charges this render too, so a longer confirm cell never
 * outgrows the bound.
 */
export function worstConfirmTask(id: string): TaskStatus {
  return {
    id,
    state: "needs-confirm",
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
 * The worst a task's entry renders while a writer's comment holds it (`worstStatusBytes()`): the
 * hold takes the state cell's place, with a link to the comment that holds it, the task's pull
 * request and its progress link, so this render shows the longest held line a board can hold.
 * `worstStatusBytes()` charges it, so the held lines are part of the bound.
 */
export function worstHeldTask(id: string): TaskStatus {
  return { ...worstTask(id), held: { comment: COMMENT_ID, author: LOGIN, outcome: null } };
}

/**
 * The longest status comment the factory shows for `plan`, in UTF-8 bytes, but for
 * `COMMENT_MARGIN`: the largest of the board as published (waiting for approval, each question on
 * its recommendation),
 * the board waiting for a re-plan with `MAX_FEEDBACK` pieces of task feedback (each shown up to
 * `SHOWN_TEXT_CHARS`) and the longest Other answers, and the approved board while it builds,
 * with those answers and each task's state cell at its longest (a needs-person reason, attempt,
 * pull request and progress link), each with the longest links (`worstLinks()`). Every render
 * also shows the settled list the board carries (`plan.settled`, as `carrySettled()` composes it)
 * in the room the rest leaves, as the done items take theirs: at the least its floor (a heading,
 * a note and one line linking every settled answer, `settledLines()`), which is all a plan at its
 * caps leaves room for; a board that carries none shows and counts none.
 * Each of them shows the longest what-changed list a re-plan can store (`worstChanges()`), which
 * the plan run adds to a board after `checkPlan()` has bounded the plan. The approved board also
 * shows the longest amends section (`worstAmends()`): `/plan` commands change an approved board
 * after every check here, so the section is bounded by its own caps, not by the plan. So does every
 * render the writer comments section (`commentLines()`): the newest `MAX_SHOWN_COMMENTS` records
 * at their longest and the line that counts the earlier ones (`worstComments()`), and the
 * `not read yet` lines at `MAX_SHOWN_UNREAD` and the line that counts the rest
 * (`worstUnread()`). One render holds every task as a writer's comment holds it (`worstHeldTask()`),
 * beside that full comment record: a held task shows the hold where its state would be, and the two
 * line kinds fit together in the budget.
 *
 * Every render shows the picks the board carries too (`plan.picks`): the plan's own open picks
 * whole, each line with `value`, `follows` and `reason` at their caps, escaped as the comment
 * escapes them and padded to the cap with the character that escapes longest (`worstPickField()`,
 * so text of `<`s or of several bytes a character is never larger than the bound), and the answered
 * picks a re-plan carries at the picks section's floor — its heading and one count line, never
 * every answered pick whole — because they render in the room the rest of the comment leaves
 * (`pickLines()` in `report.ts`, `worstPick()`). There is no count cap on picks: the budget is the
 * only bound, and it bounds the open ones.
 */
export function worstStatusBytes(
  plan: ValidPlan & {
    source?: "implement" | "bug" | "bump";
    settled?: readonly SettledEntry[];
    picks?: readonly PlanPick[];
  },
): number {
  const recommended = plan.questions.map((question): BoardAnswer => ({
    question: question.id,
    asked_at: TIME,
    kind: "recommended",
    option: question.recommended,
    text: null,
    by: null,
    at: null,
    comment: null,
  }));
  const published = renderStatus({
    repo: REPO,
    board: worstBoard(plan, recommended),
    sha: SHA,
    branch: `factory/plan-${BIG}`,
    approval: null,
    links: worstLinks(plan),
    unread: worstUnread(),
  });
  const other = plan.questions.map((question): BoardAnswer => ({
    question: question.id,
    asked_at: TIME,
    kind: "other",
    option: null,
    text: WORST_TEXT,
    by: LOGIN,
    at: TIME,
    comment: COMMENT_ID,
  }));
  const status: BuildStatus = {
    version: 1,
    board_sha: SHA,
    state: "building",
    stopped: null,
    sandbox_ms: BIG * 1000,
    budget_ms: BIG * 1000,
    handled_resume: BIG,
    tasks: plan.tasks.map((task) => worstTask(task.id)),
  };
  const building = renderStatus({
    repo: REPO,
    board: worstBoard(plan, other),
    sha: SHA,
    branch: `factory/plan-${BIG}`,
    approval: { by: LOGIN, at: TIME, sha: SHA, commit: SHA },
    build: { status, tip: SHA },
    links: worstLinks(plan),
    unread: worstUnread(),
  });
  // A board whose tasks all wait for a writer's confirm: the state cell names the command, and the
  // approved board's own worst case is the longer one, so this render never wins today. It is
  // charged anyway, so a change to the confirm cell cannot outgrow the bound unnoticed.
  const confirming = renderStatus({
    repo: REPO,
    board: worstBoard(plan, other),
    sha: SHA,
    branch: `factory/plan-${BIG}`,
    approval: { by: LOGIN, at: TIME, sha: SHA, commit: SHA },
    build: {
      status: { ...status, tasks: plan.tasks.map((task) => worstConfirmTask(task.id)) },
      tip: SHA,
    },
    links: worstLinks(plan),
    unread: worstUnread(),
  });
  // Every task held by a writer's comment (`TaskStatus.held`), beside the longest writer comment
  // record the board can hold (`worstComments()`): the two line kinds fit together in the budget.
  const holding = renderStatus({
    repo: REPO,
    board: worstBoard(plan, other),
    sha: SHA,
    branch: `factory/plan-${BIG}`,
    approval: { by: LOGIN, at: TIME, sha: SHA, commit: SHA },
    build: {
      status: { ...status, tasks: plan.tasks.map((task) => worstHeldTask(task.id)) },
      tip: SHA,
    },
    links: worstLinks(plan),
    unread: worstUnread(),
  });
  // An implement board and a bump board are approved as they are written, so they never take
  // feedback. A bug board that waits for a writer's approval can, so it takes the re-plan case's
  // longest comment.
  if (plan.source === "implement" || plan.source === "bump") {
    return Math.max(...[published, building, confirming, holding].map(utf8Bytes));
  }
  // Waiting for the re-plan that task feedback starts: every piece at its longest.
  const feedback: BoardFeedback[] = Array.from({ length: MAX_FEEDBACK }, () => ({
    task: plan.tasks[0]?.id ?? "t01",
    text: WORST_TEXT,
    by: LOGIN,
    at: TIME,
    comment: COMMENT_ID,
    revision: SHA,
  }));
  const replanning = renderStatus({
    repo: REPO,
    board: { ...worstBoard(plan, other), replan: true, feedback },
    sha: SHA,
    branch: `factory/plan-${BIG}`,
    approval: null,
    links: worstLinks(plan),
    unread: worstUnread(),
  });
  return Math.max(...[published, building, confirming, holding, replanning].map(utf8Bytes));
}

/**
 * A questions revision as the status comment reads it, around its own summary, outline and
 * questions: the longest metadata the factory writes in place of its own, as `worstBoard()`.
 */
function questionsBoard(
  revision: QuestionsRevision,
  answers: BoardAnswer[],
  settled: readonly SettledEntry[] = [],
  picks: readonly PlanPick[] = [],
): Board {
  return {
    version: 1,
    repo: REPO,
    issue: BIG,
    direction: { title: "", sha256: "0".repeat(64), updated_at: TIME },
    base_sha: SHA,
    plan_run: "",
    planned_at: TIME,
    phase: "questions",
    questions_round: revision.questions_round,
    summary: revision.summary,
    outline: revision.outline,
    questions: revision.questions,
    out_of_scope: [],
    tasks: [],
    answers,
    ...(settled.length === 0 ? {} : { settled: [...settled] }),
    // The answered picks the carry-settled step copies onto the revision: they render in the room
    // the rest of the comment leaves and count at the section's floor (`pickLines()`).
    ...(picks.length === 0 ? {} : { picks: picks.map(worstPick) }),
    replan: false,
    answers_read_through: 0,
  };
}

/**
 * The longest status comment a questions revision can reach, in UTF-8 bytes, but for
 * `COMMENT_MARGIN`: the revision's own summary, outline and questions, each question's longest
 * answer (an Other answer of `MAX_ANSWER_CHARS`, shown cut to `SHOWN_TEXT_CHARS`, with the link
 * to its comment), the settled list the revision carries (`settled`, as many entries as the room
 * left holds, the rest linked: `settledLines()`), the answered picks the carry-settled step copies
 * onto it (`picks`, which render in the room left and count at the section's floor: a revision
 * holds no open pick), and the longest metadata and links (`worstLinks()`). At the planner's
 * caps (`MAX_DESIGN_QUESTIONS` questions and `MAX_OUTLINE` outline lines, each at its own limit) it
 * is the most a questions round can show, so `checkQuestions()` refuses a round whose comment
 * would not fit.
 */
export function worstQuestionsBytes(
  revision: QuestionsRevision,
  settled: readonly SettledEntry[] = [],
  picks: readonly PlanPick[] = [],
): number {
  const answers = revision.questions.map((question): BoardAnswer => ({
    question: question.id,
    asked_at: TIME,
    kind: "other",
    option: null,
    text: WORST_TEXT,
    by: LOGIN,
    at: TIME,
    comment: COMMENT_ID,
  }));
  const board = questionsBoard(revision, answers, settled, picks);
  return utf8Bytes(
    renderStatus({
      repo: REPO,
      board,
      sha: SHA,
      branch: `factory/plan-${BIG}`,
      approval: null,
      links: worstLinks(board),
    }),
  );
}

/** One part of a status comment's size, in UTF-8 bytes, and how the cut advice names it. */
interface Part {
  name: string;
  bytes: number;
}

/**
 * "q2 and its options are 2,104 bytes", for the three longest of `parts`, longest first: what
 * the factory asks a planner to cut.
 */
function longestParts(parts: readonly Part[]): string[] {
  return parts
    .filter((part) => part.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map((part) => `${part.name} ${thousands(part.bytes)} bytes`);
}

/** The parts of `plan`'s status comment, in UTF-8 bytes. */
function planParts(plan: ValidPlan): Part[] {
  return [
    { name: "the summary is", bytes: utf8Bytes(plan.summary) },
    // Shown twice before approval: in the table and on the task's quotable line.
    {
      name: "the task titles, shown twice, are",
      bytes: 2 * utf8Bytes(plan.tasks.map((task) => task.title).join("")),
    },
    { name: "the out-of-scope list is", bytes: utf8Bytes(plan.out_of_scope.join("")) },
    ...plan.questions.map((question) => ({
      name: `${question.id} and its options are`,
      bytes: utf8Bytes(question.text + Object.values(question.options).join("")),
    })),
    // An open pick's line is shown whole: its value, the ask it follows from and its reason
    // (`pickLines()` in `report.ts`), each escaped as the comment escapes it and padded to its cap
    // (`worstPickField()`), so the part counts the bytes the bound does, not the raw text's. An
    // answered pick the plan carries renders at the section's floor, so it is no part to cut.
    ...(plan.picks ?? [])
      .filter((pick) => pick.answer === undefined)
      .map((pick) => ({
        name: `the pick ${pick.id} is`,
        bytes:
          worstPickFieldBytes(pick.value, MAX_PICK_VALUE_CHARS) +
          worstPickFieldBytes(pick.follows, MAX_PICK_FOLLOWS_CHARS) +
          worstPickFieldBytes(pick.reason, MAX_PICK_REASON_CHARS),
      })),
  ];
}

/** The parts of a questions revision's status comment, in UTF-8 bytes. */
function questionsParts(revision: QuestionsRevision): Part[] {
  return [
    { name: "the summary is", bytes: utf8Bytes(revision.summary) },
    { name: "the outline is", bytes: utf8Bytes(revision.outline.join("")) },
    ...revision.questions.map((question) => ({
      name: `${question.id} and its options are`,
      bytes: utf8Bytes(question.text + Object.values(question.options).join("")),
    })),
  ];
}

/**
 * Why a status comment `bytes` long, which shows `shows`, would not fit (`STATUS_BUDGET`),
 * naming the longest of `parts` and how much to cut; empty when it fits.
 */
function sizeErrors(input: {
  what: string;
  shows: string;
  bytes: number;
  parts: readonly Part[];
}): string[] {
  const { what, shows, bytes, parts } = input;
  if (bytes <= STATUS_BUDGET) return [];
  const over = bytes - STATUS_BUDGET;
  return [
    `${what} is too long for its status comment, which shows ${shows}: it could reach ${thousands(bytes)} bytes of UTF-8, and the factory allows ${thousands(STATUS_BUDGET)}, so people can still tick its boxes. Cut at least ${thousands(over)} bytes, most of them from the longest parts: ${longestParts(parts).join("; ")}`,
  ];
}

/**
 * Why `plan`'s status comment would not fit (`worstStatusBytes()` over `STATUS_BUDGET`), naming
 * the longest parts it shows and how much to cut, for the fix-plan round; empty when it fits.
 */
export function statusSizeErrors(
  plan: ValidPlan & { settled?: readonly SettledEntry[]; picks?: readonly PlanPick[] },
): string[] {
  return sizeErrors({
    what: "the plan",
    shows:
      "the summary, the task titles, the done items, the questions, the settled answers, the picks, the out-of-scope list and a re-plan's what-changed list (not the briefs)",
    bytes: worstStatusBytes(plan),
    parts: planParts(plan),
  });
}

/**
 * Why a questions revision's status comment would not fit (`worstQuestionsBytes()` over
 * `STATUS_BUDGET`), naming the longest parts it shows and how much to cut, for the
 * fix-questions round; empty when it fits.
 */
export function questionsSizeErrors(
  revision: QuestionsRevision,
  settled: readonly SettledEntry[] = [],
  picks: readonly PlanPick[] = [],
): string[] {
  return sizeErrors({
    what: "the questions revision",
    shows: "the summary, the outline, the questions, the settled answers and the picks",
    bytes: worstQuestionsBytes(revision, settled, picks),
    parts: questionsParts(revision),
  });
}

/**
 * The previous board's questions, answers, settled list and picks, the writers' comments that may
 * reopen a settled question, and the previous board's approval record when it has one: what the
 * carry composes a revision's settled list from (`carrySettled()`). A caller that passes none
 * plans on no previous board, so the checks below find no dropped answer, no settled line, no
 * reused pick id and no cap.
 */
export interface PreviousQuestions {
  /**
   * The previous board's questions, answers and settled list, as `carrySettled()` reads them, and
   * its picks, open and answered, as `previousAnswers()` returns them: an id a pick used is never
   * used again, and the answered picks ride the next board, so the bound counts them.
   */
  previous: {
    questions: readonly BoardQuestion[];
    answers: readonly BoardAnswer[];
    settled?: readonly SettledEntry[];
    picks?: readonly PlanPick[];
  };
  /** The comments by people who can push, which may ask for a settled question to be asked again. */
  comments: readonly WriterComment[];
  /** `approval.json`'s record when the previous board was approved; absent when it was not. */
  approval?: ApprovalRecord | null;
}

/** What a revision's questions make of the previous board: the settled list, and why it may not. */
interface QuestionHistory {
  /** The settled list the board will carry, each entry whole with its answer. */
  settled: SettledEntry[];
  /** The dropped answers the carry refuses, and the settled list's cap, as `carry.ts` words them. */
  errors: string[];
}

/**
 * Why `questions` may not be asked beside `settled` settled questions, or an empty list: the
 * board would hold more than `MAX_SETTLED` of them. Worded so the planner can act on it — no plan
 * reopens or drops a settled question, only a writer can — by asking fewer questions and planning
 * the rest on recommendations.
 */
function settledCapErrors(settled: number, questions: number): string[] {
  if (settled + questions <= MAX_SETTLED) return [];
  const room = Math.max(0, MAX_SETTLED - settled);
  return [
    `settled holds ${settled} of ${MAX_SETTLED}; ask at most ${room} ${room === 1 ? "question" : "questions"} and plan the rest on recommendations: a settled question stays settled unless a writer reopens it`,
  ];
}

/**
 * The next pick id `picks` leaves free: `p1`, `p2`, ..., the first no pick of the previous board
 * and none of `picks` uses, as `nextFreeId()` names a question's in `carry.ts`. A pick's ids never
 * restart at `p1` (`PlanPick`).
 */
function nextFreePickId(
  picks: readonly { id: string }[],
  previous: readonly { id: string }[],
): string {
  const used = new Set([...previous, ...picks].map((pick) => pick.id));
  for (let n = 1; ; n++) if (!used.has(`p${n}`)) return `p${n}`;
}

/**
 * Why the plan reuses a pick id, or an empty list: a pick's id is never restarted (`PlanPick`), so
 * a new pick takes one no pick on the previous board used. Worded as `droppedAnswerErrors()` in
 * `carry.ts` words its own, so the fix turn can correct it before the board is published: it names
 * the next free id.
 */
function reusedPickErrors(
  picks: readonly { id: string }[] | undefined,
  previous: readonly { id: string }[] | undefined,
): string[] {
  const used = new Set((previous ?? []).map((pick) => pick.id));
  const errors: string[] = [];
  for (const pick of picks ?? []) {
    if (!used.has(pick.id)) continue;
    errors.push(
      `${pick.id}: is a pick on the previous board, so the plan reuses its id; keep the pick as it was, or take the next free id as ${nextFreePickId(picks ?? [], previous ?? [])}`,
    );
  }
  return errors;
}

/**
 * The answered picks a board carries on: the ones a writer answered, out of the previous board's
 * picks, which the new board keeps and shows (`pickLines()` in `report.ts`). An open pick is not
 * carried: it is the previous board's own, and a re-plan records it again or not.
 */
function answeredPicks(picks: readonly PlanPick[] | undefined): PlanPick[] {
  return (picks ?? []).filter(
    (pick): pick is PlanPick & { answer: PickAnswer } => pick.answer !== undefined,
  );
}

/**
 * `questions` against the previous board `history`: the settled list the carry composes from the
 * previous board and its approval record (`carrySettled()`), and every reason the plan may not
 * ask them — an answer it would drop (`droppedAnswerErrors()`), and a settled list plus the
 * questions that would pass `MAX_SETTLED`.
 */
function questionHistory(
  history: PreviousQuestions,
  questions: readonly BoardQuestion[],
): QuestionHistory {
  const input: QuestionCarryInput = { ...history, questions };
  const { settled } = carrySettled(input);
  return {
    settled,
    errors: [...droppedAnswerErrors(input), ...settledCapErrors(settled.length, questions.length)],
  };
}

/**
 * The previous board's comment records and mark, and the writer comments this run read: what the
 * comment outcome check reads (`commentOutcomeErrors()`). A caller that passes none, as every
 * caller did before the record existed, finds no comment without an outcome.
 */
export interface CommentHistory {
  /** The previous board's `comments` and `comments_read_through`, when the plan had a board. */
  previous?: {
    comments?: readonly BoardComment[];
    comments_read_through?: number;
  };
  /** The comments this run read, in id order: every one needs an outcome (`ReadComment`). */
  comments: readonly ReadComment[];
}

/**
 * Why the plan leaves a comment this run read without an outcome, or an empty list, for the fix
 * round:
 * - every comment `history` lists, which the run read, needs an outcome, unless the previous board
 *   recorded it with the same body hash — the run read it again, and the board already says what it
 *   did — or it sits at or below the previous board's mark and the board has no record of it, as a
 *   board from before the record existed does;
 * - an edited comment, whose hash no longer matches the board's record, counts as new again, so it
 *   needs a fresh outcome;
 * - an outcome that does not hold together (`commentOutcomeProblem()`), or two outcomes for one
 *   comment, are refused too, so the board the run publishes is one `checkBoard()` keeps.
 */
function commentOutcomeErrors(
  history: CommentHistory,
  outcomes: readonly CommentOutcomeOutput[],
): string[] {
  const errors: string[] = [];
  const given = new Set<number>();
  for (const outcome of outcomes) {
    const at = `comment ${outcome.comment}`;
    if (given.has(outcome.comment)) errors.push(`${at}: the plan gives it more than one outcome`);
    given.add(outcome.comment);
    const problem = commentOutcomeProblem(outcome);
    if (problem !== null) errors.push(`${at}: ${problem}`);
  }
  const recorded = new Map(
    (history.previous?.comments ?? []).map((comment) => [comment.id, comment.sha256]),
  );
  const mark = history.previous?.comments_read_through ?? 0;
  for (const comment of history.comments) {
    if (given.has(comment.id)) continue;
    const known = recorded.get(comment.id);
    if (known === comment.sha256) continue;
    if (known === undefined && comment.id <= mark) continue;
    errors.push(
      known === undefined
        ? `comment ${comment.id}: the plan gives it no outcome, and this run read it after the previous board's mark (${mark}); say what the plan did with it, or that it did not read it, with the reason`
        : `comment ${comment.id}: it changed since the previous board recorded it, so the plan says what it did with it now, or that it did not read it, with the reason`,
    );
  }
  return errors;
}

/**
 * `validatePlan()`, then `statusSizeErrors()`: every check a planner's plan must pass before the
 * factory publishes it. `root`, `counts` and `paths` are what the plan run read at the commit the
 * planner read: the root's names, each task's area files for `MAX_TASK_FILES`, and every file's
 * path, which a task's `changes` are resolved against. A board checked without them, as
 * `checkBoard()` is, passes as before.
 *
 * `carry` is the previous board, its feedback and its carry record, when a re-plan driven by
 * feedback merged the board (`carryBoardErrors()`): the check then also refuses a task the
 * feedback does not name and no follow-on lists that changed, a task dropped that no feedback
 * names, and a question the re-plan did not keep as it was. A plan run passes none.
 *
 * `previous` is the board the plan is planned on, when there is one: the check then also refuses
 * a question whose answer the plan would drop (`droppedAnswerErrors()`), a plan whose carried
 * settled list plus its questions pass `MAX_SETTLED`, and a pick that reuses an id of one of the
 * previous board's picks (`reusedPickErrors()`), and counts the settled list and the picks the
 * published board will show in its status comment. A plan run on a direction with no board passes
 * none.
 *
 * `comments` is the previous board's comment records and the comments this run read: the check
 * then also refuses a plan that leaves a comment it read without an outcome, or gives one that
 * does not hold together (`commentOutcomeErrors()`). A plan run that reads no comments passes none.
 */
export function checkPlan(
  input: unknown,
  policy: RepoPolicy,
  root?: readonly string[],
  counts?: Readonly<Record<string, number>>,
  paths?: readonly string[],
  carry?: CarryCheckInput,
  previous?: PreviousQuestions,
  comments?: CommentHistory,
): PlanCheck {
  const checked = validatePlan(input, policy, root, counts, paths);
  if (!checked.ok) return checked;
  const history = previous === undefined ? null : questionHistory(previous, checked.plan.questions);
  const read = comments === undefined ? null : { history: comments, ...readCommentOutcomes(input) };
  // The picks the published board carries: the plan's own, shown whole, and the answered ones the
  // previous board keeps, which render in the room left and count at their section's floor
  // (`worstStatusBytes()`).
  const picks = [...(checked.plan.picks ?? []), ...answeredPicks(previous?.previous.picks)];
  const errors = [
    ...(carry === undefined ? [] : carryBoardErrors({ ...carry, plan: checked.plan })),
    ...(history === null ? [] : history.errors),
    ...reusedPickErrors(checked.plan.picks, previous?.previous.picks),
    ...(read === null
      ? []
      : [...read.errors, ...commentOutcomeErrors(read.history, read.outcomes)]),
    ...statusSizeErrors({
      ...checked.plan,
      ...(history === null ? {} : { settled: history.settled }),
      ...(picks.length === 0 ? {} : { picks }),
    }),
  ];
  return errors.length > 0 ? { ok: false, errors } : checked;
}

/**
 * `validateQuestions()`, then `questionsSizeErrors()`: every check a questions round must pass
 * before the factory publishes its revision. A round that asks no design question passes as it
 * is: the run goes on to the tasks, whose comment `checkPlan()` bounds. So does a round that asks
 * only questions the previous board's writers already answered in the same words (`previous`,
 * `previousAnswers()`): it asks nothing new.
 *
 * `history` is the board the round is asked on, when there is one: the check then refuses a
 * question whose answer the round would drop, and a carried settled list plus the round's
 * questions that pass `MAX_SETTLED`, and counts the settled list and the answered picks the
 * revision will show. When `previous` is null, the round reads the same board from `history`.
 *
 * `comments` is the previous board's comment records and the comments this run read: a questions
 * round reads the comments too, so its check refuses a plan that leaves one without an outcome as
 * `checkPlan()` does (`commentOutcomeErrors()`).
 */
export function checkQuestions(
  input: unknown,
  previousRound: number | null = null,
  previous: {
    questions: readonly BoardQuestion[];
    answers: readonly BoardAnswer[];
    settled?: readonly SettledEntry[];
  } | null = null,
  history: PreviousQuestions | null = null,
  comments: CommentHistory | null = null,
): QuestionsCheck {
  const board = previous ?? history?.previous ?? null;
  const checked = validateQuestions(input, previousRound, (question) =>
    answeredInSameWords(board, question),
  );
  if (!checked.ok || checked.revision === null) return checked;
  const checkedHistory =
    history === null ? null : questionHistory(history, checked.revision.questions);
  const read = comments === null ? null : { history: comments, ...readCommentOutcomes(input) };
  const errors = [
    ...(checkedHistory === null ? [] : checkedHistory.errors),
    ...(read === null
      ? []
      : [...read.errors, ...commentOutcomeErrors(read.history, read.outcomes)]),
    ...questionsSizeErrors(
      checked.revision,
      checkedHistory?.settled ?? [],
      answeredPicks(history?.previous.picks),
    ),
  ];
  return errors.length > 0 ? { ok: false, errors } : checked;
}
