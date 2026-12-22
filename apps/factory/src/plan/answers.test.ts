import { describe, expect, it } from "vite-plus/test";
import {
  MAX_QUOTE_CHECKS,
  MAX_QUOTE_WRITERS,
  allAnswered,
  answerEffect,
  answeredInSameWords,
  boxes,
  carryAnswers,
  carryQuestionKinds,
  carriesOnlyFeedback,
  hasQuoteAnswer,
  pendingAnswers,
  pickLine,
  previousAnswers,
  quoteAnswers,
  quoteFeedback,
  quotePicks,
  quoteReplies,
  sameTitle,
  recommendedAnswers,
  resolveAnswers,
  planBoxLine,
  PLAN_BOX_TEXT,
  shownRevision,
  tickChanges,
  revisionMarker,
  type AnswerComment,
  type CarryComment,
  type CarryRun,
  type TickEdit,
} from "./answers.ts";
import type {
  BoardFeedback,
  BoardQuestion,
  DirectionPin,
  PlanPick,
  SettledEntry,
} from "./board.ts";
import { writersComments } from "./direction.ts";

const TIP = "a".repeat(40);
const ASKED = "2026-12-04T00:00:00Z";
const QUESTIONS: BoardQuestion[] = [
  { id: "q1", text: "Which way?", options: { a: "this", b: "that" }, recommended: "b" },
  { id: "q2", text: "How?", options: { a: "fast", b: "slow", c: "both" }, recommended: "a" },
];
const START = recommendedAnswers(QUESTIONS, ASKED);
const TASKS = [
  { id: "t01", title: "Add the thing", done: ["it works", "it is tested"] },
  { id: "t02", title: "Do it", done: ["it runs"] },
];
/** A pick the planner made for an open ask, asked half an hour after the board was planned. */
const PICKS: PlanPick[] = [
  {
    id: "p1",
    task: "t01",
    value: "the page's route stays /contact",
    follows: "Which route should the page use?",
    reason: "the direction names /contact",
    asked_at: "2026-12-04T00:30:00Z",
  },
];

function edit(ticks: TickEdit["ticks"], revision: string | null = TIP): TickEdit {
  return { revision, sender: "bob", at: "2026-12-04T01:00:00Z", ticks };
}

function quote(id: number, body: string, createdAt = "2026-12-04T02:00:00Z"): AnswerComment {
  return { id, author: "carol", createdAt, body };
}

function resolve(input: {
  edit?: TickEdit;
  comments?: AnswerComment[];
  feedback?: BoardFeedback[];
  picks?: PlanPick[];
}) {
  return resolveAnswers({
    tip: TIP,
    questions: QUESTIONS,
    answers: START,
    tasks: TASKS,
    plannedAt: ASKED,
    feedback: input.feedback ?? [],
    ...(input.picks === undefined ? {} : { picks: input.picks }),
    edit: input.edit ?? null,
    comments: input.comments ?? [],
  });
}

describe("the status comment's boxes", () => {
  it("finds the revision only when it is there once", () => {
    expect(shownRevision(`x\n${revisionMarker(TIP)}\n`)).toBe(TIP);
    expect(shownRevision("x")).toBeNull();
    expect(shownRevision(`${revisionMarker(TIP)}${revisionMarker("b".repeat(40))}`)).toBeNull();
  });

  it("reads each box, and counts a box listed twice as unticked", () => {
    const body = "- [x] **q1 a.** x\n* [X] **q2 other.** y\n- [ ] **q1 b.** z\nQuestion q1: x";
    expect([...boxes(body)]).toEqual([
      ["q1 a", true],
      ["q2 other", true],
      ["q1 b", false],
    ]);
    expect(boxes("- [x] **q1 a.** x\n- [x] **q1 a.** forged").get("q1 a")).toBe(false);
  });

  it("lists the boxes an edit ticked, not those it unticked or left", () => {
    const from = "- [ ] **q1 a.** x\n- [x] **q1 b.** y\n- [ ] **q2 c.** z";
    const to = "- [x] **q1 a.** x\n- [ ] **q1 b.** y\n- [x] **q2 c.** z";
    expect(tickChanges(from, to)).toEqual([
      { kind: "option", question: "q1", choice: "a" },
      { kind: "option", question: "q2", choice: "c" },
    ]);
    expect(tickChanges(to, from)).toEqual([{ kind: "option", question: "q1", choice: "b" }]);
    expect(tickChanges(from, from)).toEqual([]);
  });

  it("reads the plan box of a questions revision beside the questions' own", () => {
    const line = planBoxLine();
    expect([...boxes(line)]).toEqual([["plan", false]]);
    const ticked = line.replace("- [ ]", "- [x]");
    expect([...boxes(ticked)]).toEqual([["plan", true]]);
    // A forged second plan box counts as unticked, as a question's box does.
    expect(boxes(`${ticked}\n${ticked}`).get("plan")).toBe(false);
    expect(tickChanges(`- [ ] **q1 a.** x\n${line}`, `- [x] **q1 a.** x\n${ticked}`)).toEqual([
      { kind: "option", question: "q1", choice: "a" },
      { kind: "plan" },
    ]);
  });
});

describe("the plan box's text", () => {
  it("builds the box's line and the regex that reads it from one constant", () => {
    expect(planBoxLine()).toContain(`**${PLAN_BOX_TEXT}**`);
    // The regex reads back the line the writer shows, and the line alone.
    expect([...boxes(`- [x] **${PLAN_BOX_TEXT}** and more`)]).toEqual([["plan", true]]);
    expect(boxes(`- [ ] **${PLAN_BOX_TEXT}**`).get("plan")).toBe(false);
    // Its full stop is a full stop: a line whose bold text differs is no plan box.
    expect(boxes(`- [x] **${PLAN_BOX_TEXT.slice(0, -1)}x**`).size).toBe(0);
    expect(boxes(`- [x] **${PLAN_BOX_TEXT.replace(".", "!")}**`).size).toBe(0);
  });
});

describe("quote-replies", () => {
  it("take the comment's own lines after each quoted question line", () => {
    const body = [
      "> Question q1: Which way?",
      "> - [ ] **q1 a.** this",
      "",
      "Neither: do x.",
      "Really.",
      "",
      "> **Question q2:** How?",
      "Slowly",
    ].join("\n");
    expect(hasQuoteAnswer(body)).toBe(true);
    expect(quoteAnswers(body)).toEqual([
      { question: "q1", text: "Neither: do x.\nReally." },
      { question: "q2", text: "Slowly" },
    ]);
  });

  it("need a quoted question line", () => {
    expect(hasQuoteAnswer("Question q1: x")).toBe(false);
    expect(hasQuoteAnswer("> Question: x")).toBe(false);
    expect(quoteAnswers("text before\n> Question q3: x")).toEqual([{ question: "q3", text: "" }]);
  });

  it("read a pick's line as an answer to that pick, not as a question's or a task's", () => {
    const body = `> ${pickLine("p1")} the page's route stays /contact\nKeep it.`;
    expect(pickLine("p1")).toBe("Pick p1:");
    expect(hasQuoteAnswer(body)).toBe(true);
    expect(quotePicks(body)).toEqual([{ pick: "p1", text: "Keep it." }]);
    expect(quoteAnswers(body)).toEqual([]);
    expect(quoteFeedback(body)).toEqual([]);
    // A pick's id runs to three digits (`PICK_ID`), and no further.
    expect(quotePicks("> Pick p100: x\nUse it.")).toEqual([{ pick: "p100", text: "Use it." }]);
    expect(quotePicks("> Pick p1000: x\nUse it.")).toEqual([]);
    expect(hasQuoteAnswer("Pick p1: x")).toBe(false);
  });
});

describe("resolveAnswers", () => {
  it("records a writer's tick of another option", () => {
    const result = resolve({ edit: edit([{ kind: "option", question: "q1", choice: "a" }]) });
    expect(result.changed).toBe(true);
    expect(result.notes).toEqual([]);
    expect(result.answers[0]).toEqual({
      question: "q1",
      asked_at: ASKED,
      kind: "option",
      option: "a",
      text: null,
      by: "bob",
      at: "2026-12-04T01:00:00Z",
      comment: null,
    });
    expect(result.answers[1]).toEqual(START[1]);
  });

  it("records a tick of the recommendation as a person's answer", () => {
    const result = resolve({ edit: edit([{ kind: "option", question: "q1", choice: "b" }]) });
    expect(result.changed).toBe(true);
    expect(result.answers[0]).toMatchObject({ kind: "option", option: "b", by: "bob" });
  });

  it("ignores stale, unknown, doubled and Other ticks, with a note each", () => {
    const stale = resolve({
      edit: edit([{ kind: "option", question: "q1", choice: "a" }], "b".repeat(40)),
    });
    expect(stale.changed).toBe(false);
    expect(stale.notes).toEqual([
      { comment: null, text: expect.stringContaining("no longer the latest") },
    ]);
    const result = resolve({
      edit: edit([
        { kind: "option", question: "q3", choice: "a" },
        { kind: "option", question: "q1", choice: "a" },
        { kind: "option", question: "q1", choice: "b" },
        { kind: "option", question: "q2", choice: "other" },
      ]),
    });
    expect(result.changed).toBe(false);
    expect(result.answers).toEqual(START);
    expect(result.notes.map((note) => note.text)).toEqual([
      "The board asks no question q3",
      "q1: more than one box was ticked at once; tick one",
      expect.stringContaining("q2: Other needs text; quote-reply the line Question q2:"),
    ]);
    expect(
      resolve({ edit: edit([{ kind: "option", question: "q1", choice: "c" }]) }).notes,
    ).toEqual([{ comment: null, text: "q1: there is no option c" }]);
  });

  it("records quote-replies as Other, several per comment, the later one winning", () => {
    const result = resolve({
      comments: [
        quote(12, "> Question q1: x\nLater answer", "2026-12-04T03:00:00Z"),
        quote(10, "> Question q1: x\nFirst\n> Question q2: y\nBoth, slowly"),
      ],
    });
    expect(result.changed).toBe(true);
    expect(result.answers.map((answer) => [answer.kind, answer.text, answer.comment])).toEqual([
      ["other", "Later answer", 12],
      ["other", "Both, slowly", 10],
    ]);
    expect(result.answers[0]).toMatchObject({ by: "carol", option: null });
  });

  it("ignores quotes of unknown or re-asked questions, empty ones and long ones", () => {
    const result = resolve({
      comments: [
        quote(10, "> Question q9: x\nhi"),
        quote(11, "> Question q1: x\nToo early", ASKED),
        quote(12, "> Question q1: x\n"),
        quote(13, `> Question q2: x\n${"y".repeat(2001)}`),
      ],
    });
    expect(result.changed).toBe(false);
    expect(result.notes.map((note) => note.comment)).toEqual([10, 11, 12, 13]);
    expect(result.notes.map((note) => note.text)).toEqual([
      "q9 (comment 10 by carol): the board asks no such question",
      "q1 (comment 11 by carol): the question was asked again since; answer it again",
      "q1 (comment 12 by carol): no answer below the quote",
      "q2 (comment 13 by carol): the answer is over 2000 characters",
    ]);
  });

  it("records a quote-reply of a pick's line as that pick's answer, the later one winning", () => {
    const result = resolve({
      picks: PICKS,
      comments: [
        quote(
          12,
          `> ${pickLine("p1")} the page's route stays /contact\nKeep /contact, then.`,
          "2026-12-04T03:00:00Z",
        ),
        quote(10, `> ${pickLine("p1")} the page's route stays /contact\nUse /contact`),
      ],
    });
    expect(result.changed).toBe(true);
    expect(result.notes).toEqual([]);
    expect(result.picks).toEqual([
      {
        ...PICKS[0]!,
        answer: {
          text: "Keep /contact, then.",
          by: "carol",
          at: "2026-12-04T03:00:00Z",
          comment: 12,
        },
      },
    ]);
    // The pick's own line is no question and no task: nothing else on the board changes.
    expect(result.answers).toEqual(START);
    expect(result.feedback).toEqual([]);
  });

  it("ignores a pick the board does not hold, a quote before it was asked, an empty one and a long one", () => {
    const result = resolve({
      picks: PICKS,
      comments: [
        quote(10, `> ${pickLine("p2")} x\nUse it.`),
        // After the board was planned, but before the pick was asked.
        quote(11, `> ${pickLine("p1")} x\nToo early`, "2026-12-04T00:10:00Z"),
        quote(12, `> ${pickLine("p1")} x\n`),
        quote(13, `> ${pickLine("p1")} x\n${"y".repeat(2001)}`),
      ],
    });
    expect(result.changed).toBe(false);
    expect(result.picks).toEqual(PICKS);
    expect(result.notes.map((note) => note.comment)).toEqual([10, 11, 12, 13]);
    expect(result.notes.map((note) => note.text)).toEqual([
      "p2 (comment 10 by carol): the board holds no such pick",
      "p1 (comment 11 by carol): the pick was asked after that comment; answer it again",
      "p1 (comment 12 by carol): no answer below the quote",
      "p1 (comment 13 by carol): the answer is over 2000 characters",
    ]);
  });

  it("reads a pick id of three digits, since a plan holds as many picks as it fits", () => {
    const result = resolve({
      picks: [{ ...PICKS[0]!, id: "p100" }],
      comments: [quote(10, `> ${pickLine("p100")} x\nUse /contact`)],
    });
    expect(result.picks?.[0]?.answer).toEqual({
      text: "Use /contact",
      by: "carol",
      at: "2026-12-04T02:00:00Z",
      comment: 10,
    });
  });

  it("counts a pick published before picks were stamped as asked when the board was planned", () => {
    const unstamped: PlanPick[] = [
      { id: "p1", task: "t01", value: "v", follows: "f", reason: "r" },
    ];
    const after = resolve({
      picks: unstamped,
      comments: [quote(10, `> ${pickLine("p1")} x\nUse /contact`)],
    });
    expect(after.picks?.[0]?.answer?.text).toBe("Use /contact");
    const before = resolve({
      picks: unstamped,
      comments: [quote(10, `> ${pickLine("p1")} x\nToo early`, "2026-12-03T00:00:00Z")],
    });
    expect(before.changed).toBe(false);
    expect(before.notes.map((note) => note.text)).toEqual([
      "p1 (comment 10 by carol): the pick was asked after that comment; answer it again",
    ]);
  });

  it("takes the plan box's recommendations as accepted, beside an option tick", () => {
    const questions: BoardQuestion[] = QUESTIONS.map((question) => ({
      ...question,
      kind: "design",
    }));
    const accepted = resolveAnswers({
      tip: TIP,
      questions,
      answers: START,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      phase: "questions",
      edit: edit([{ kind: "plan" }]),
      comments: [],
    });
    expect(accepted.changed).toBe(true);
    expect(accepted.notes).toEqual([]);
    // Every recommendation still on is the writer's: q1's b and q2's a.
    expect(accepted.answers).toEqual([
      {
        question: "q1",
        asked_at: ASKED,
        kind: "accepted",
        option: "b",
        text: null,
        by: "bob",
        at: "2026-12-04T01:00:00Z",
        comment: null,
      },
      {
        question: "q2",
        asked_at: ASKED,
        kind: "accepted",
        option: "a",
        text: null,
        by: "bob",
        at: "2026-12-04T01:00:00Z",
        comment: null,
      },
    ]);
    // The box a writer ticked in the same edit wins for its own question.
    const both = resolveAnswers({
      tip: TIP,
      questions,
      answers: START,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      phase: "questions",
      edit: edit([{ kind: "option", question: "q1", choice: "a" }, { kind: "plan" }]),
      comments: [],
    });
    expect(both.answers[0]).toMatchObject({ kind: "option", option: "a", by: "bob" });
    expect(both.answers[1]).toMatchObject({ kind: "accepted", option: "a", by: "bob" });
    // A question someone already answered is not taken again.
    const answered = resolveAnswers({
      tip: TIP,
      questions,
      answers: resolve({ edit: edit([{ kind: "option", question: "q2", choice: "c" }]) }).answers,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      phase: "questions",
      edit: edit([{ kind: "plan" }]),
      comments: [],
    });
    expect(answered.answers[1]).toMatchObject({ kind: "option", option: "c", by: "bob" });
  });

  it("notes a plan box ticked on a board that asks no design question", () => {
    const elsewhere = resolve({ edit: edit([{ kind: "plan" }]) });
    expect(elsewhere.changed).toBe(false);
    expect(elsewhere.answers).toEqual(START);
    expect(elsewhere.notes).toEqual([
      {
        comment: null,
        text: "The plan box was ticked by bob, but the board asks no design question; tick a question's box, or quote-reply its line",
      },
    ]);
    // A stale edit's plan box is stale too, as its questions' boxes are.
    const stale = resolveAnswers({
      tip: TIP,
      questions: QUESTIONS,
      answers: START,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      phase: "questions",
      edit: edit([{ kind: "plan" }], "b".repeat(40)),
      comments: [],
    });
    expect(stale.changed).toBe(false);
    expect(stale.notes).toEqual([
      { comment: null, text: expect.stringContaining("no longer the latest") },
    ]);
  });

  it("lets a tick replace an Other answer", () => {
    const other = resolve({ comments: [quote(10, "> Question q1: x\nMine")] }).answers;
    const result = resolveAnswers({
      tip: TIP,
      questions: QUESTIONS,
      answers: other,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      edit: edit([{ kind: "option", question: "q1", choice: "b" }]),
      comments: [],
    });
    expect(result.answers[0]).toMatchObject({ kind: "option", option: "b", text: null });
  });
});

describe("task feedback", () => {
  it("reads the text below each quoted task line, apart from question answers", () => {
    const body = [
      "> Task t01: Add the thing",
      "Make it smaller.",
      "> Question q1: Which way?",
      "Neither.",
      "> > **Task t02: Other",
      "Split it.",
      "> Task t012: not a task line",
    ].join("\n");
    expect(quoteFeedback(body)).toEqual([
      { task: "t01", title: " Add the thing", text: "Make it smaller." },
      { task: "t02", title: " Other", text: "Split it." },
    ]);
    expect(quoteAnswers(body)).toEqual([{ question: "q1", text: "Neither." }]);
    expect(hasQuoteAnswer("> Task t03: x\ny")).toBe(true);
    expect(hasQuoteAnswer("Task t03: x")).toBe(false);
  });

  it("does not read a quoted line whose id runs on past two digits", () => {
    // `q\d{1,2}` stops at the second digit; the word boundary after it keeps `q100` from
    // answering q10.
    expect(quoteAnswers("> Question q100: not a question line\nMore.")).toEqual([]);
  });

  it("reads a done item's line as feedback on that item alone", () => {
    const body = "> Task t01 done 2: it is tested\nMake it cover the plan too.";
    expect(quoteFeedback(body)).toEqual([
      { task: "t01", item: 2, title: " it is tested", text: "Make it cover the plan too." },
    ]);
    expect(hasQuoteAnswer(body)).toBe(true);
    const result = resolve({ comments: [quote(20, body)] });
    expect(result.changed).toBe(true);
    expect(result.feedback).toEqual([
      {
        task: "t01",
        item: 2,
        text: "Make it cover the plan too.",
        by: "carol",
        at: "2026-12-04T02:00:00Z",
        comment: 20,
        revision: TIP,
      },
    ]);
    // The quoted text is the item's own: a quote that stops part way, as a cut line does, counts.
    expect(quoteFeedback("> Task t02 done 1: it run\nMore.")).toEqual([
      { task: "t02", item: 1, title: " it run", text: "More." },
    ]);
  });

  it("ignores a done item quote whose text is not that item's now", () => {
    // A quote copied from an older comment can name an item a re-plan has renumbered.
    const result = resolve({ comments: [quote(22, "> Task t02 done 1: anything at all\nMore.")] });
    expect(result.changed).toBe(false);
    expect(result.feedback).toEqual([]);
    expect(result.notes.map((note) => note.text)).toEqual([
      "t02 done 1 (comment 22 by carol): the quoted done item is not that item's text now; quote the item's line again",
    ]);
  });

  it("ignores a done item the task does not have", () => {
    const result = resolve({ comments: [quote(21, "> Task t02 done 2: it runs\nMore.")] });
    expect(result.changed).toBe(false);
    expect(result.notes.map((note) => note.text)).toEqual([
      "t02 done 2 (comment 21 by carol): the task has no done item 2; quote one of its lines again",
    ]);
  });

  it("ignores a quote of the whole status comment", () => {
    const whole = [
      "> ### Plan",
      "> | Task | Title | Depends on | Size | Build | Merge |",
      "> <summary>Task t01: Add the thing</summary>",
      "> Task t02: Do it",
      "> Board: board.json at abc",
      "> Board revision: " + "a".repeat(40) + ".",
      "",
      "Looks good, approving tomorrow.",
    ].join("\n");
    expect(quoteFeedback(whole)).toEqual([]);
    expect(hasQuoteAnswer(whole)).toBe(true);
    const result = resolve({ comments: [quote(10, whole)] });
    expect(result.changed).toBe(false);
    expect(result.notes.map((note) => note.text)).toEqual([
      "comment 10 by carol quotes the whole status comment, so it answers nothing; quote only the line of the question or task",
    ]);
    // Split by unquoted blank lines, it is still the whole comment: nothing in it counts.
    const split = "> Question q1: Which way?\n\n> | Task | Title | Depends on |\n\nNeither.";
    expect(quoteAnswers(split)).toEqual([]);
    // A brief's own table, quoted with its task, is not the status comment's.
    expect(quoteFeedback("> Task t02: Do it\n> | Task | Owner |\n\nSmaller.")).toEqual([
      { task: "t02", title: " Do it", text: "Smaller." },
    ]);
  });

  it("keeps two blocks on one task in one comment, and ignores a renumbered task", () => {
    const two = resolve({
      comments: [
        quote(10, "> Task t01: Add the thing\nFirst.\n> Task t01: Add the thing\nSecond."),
      ],
    });
    expect(two.feedback.map((item) => item.text)).toEqual(["First.", "Second."]);
    const renumbered = resolve({ comments: [quote(11, "> Task t02: Upd\u200Bate docs\nMore.")] });
    expect(renumbered.changed).toBe(false);
    expect(renumbered.notes.map((note) => note.text)).toEqual([
      "t02 (comment 11 by carol): the quoted title is not the task's now; quote the task again",
    ]);
    // Rendering escapes, entities and a partial selection still match.
    expect(sameTitle(" Escape & in output", "Escape &amp; in output")).toBe(true);
    expect(sameTitle(" Step 2 parser", "Step &#50; parser")).toBe(true);
    expect(sameTitle(" Step 3", "Step &#x32; parser")).toBe(false);
    expect(sameTitle(" Café menu", "Caf&eacute; menu")).toBe(true);
    expect(resolve({ comments: [quote(12, "> Task t01: A\u200Bdd the\nMore.")] }).changed).toBe(
      true,
    );
  });

  it("records feedback with its author, comment and revision, and adds up", () => {
    const first = resolve({ comments: [quote(10, "> Task t01: Add\nSmaller, please.")] });
    expect(first.changed).toBe(true);
    expect(first.answers).toEqual(START);
    const recorded: BoardFeedback = {
      task: "t01",
      text: "Smaller, please.",
      by: "carol",
      at: "2026-12-04T02:00:00Z",
      comment: 10,
      revision: TIP,
    };
    expect(first.feedback).toEqual([recorded]);
    const second = resolve({
      feedback: first.feedback,
      comments: [
        quote(10, "> Task t01: Add\nSmaller, please."),
        quote(11, "> Task t01: Add\nAnd faster."),
      ],
    });
    expect(second.feedback.map((item) => item.comment)).toEqual([10, 11]);
    expect(second.notes).toEqual([]);
  });

  it("ignores unknown, stale, empty, long and excess feedback, with a note", () => {
    const result = resolve({
      comments: [
        quote(10, "> Task t09: x\nMore."),
        quote(11, "> Task t01: Add\nMore.", "2026-12-03T00:00:00Z"),
        quote(12, "> Task t01: Add\n"),
        quote(13, `> Task t02: Do\n${"y".repeat(2001)}`),
      ],
    });
    expect(result.changed).toBe(false);
    expect(result.notes.map((note) => note.text)).toEqual([
      "t09 (comment 10 by carol): the board has no such task",
      "t01 (comment 11 by carol): the board was planned again since; quote the task again",
      "t01 (comment 12 by carol): no feedback below the quote",
      "t02 (comment 13 by carol): the feedback is over 2000 characters",
    ]);
    const full = Array.from({ length: 20 }, (_, index) => ({
      task: "t01",
      text: "x",
      by: "carol",
      at: ASKED,
      comment: index + 1,
      revision: TIP,
    }));
    const over = resolve({ feedback: full, comments: [quote(30, "> Task t02: Do\nMore.")] });
    expect(over.changed).toBe(false);
    expect(over.notes[0]?.text).toContain("already holds 20 pieces of feedback");
  });
});

describe("carryAnswers", () => {
  const answered = resolve({
    edit: edit([{ kind: "option", question: "q1", choice: "a" }]),
  }).answers;

  it("keeps the answer of a question asked again in the same words", () => {
    const later = "2026-12-05T00:00:00Z";
    expect(carryAnswers({ questions: QUESTIONS, answers: answered }, QUESTIONS, later)).toEqual(
      answered,
    );
  });

  it("asks a changed or new question again, from the recommendation", () => {
    const later = "2026-12-05T00:00:00Z";
    const changed: BoardQuestion[] = [
      { ...QUESTIONS[0]!, text: "Which way, really?" },
      { id: "q3", text: "New?", options: { a: "y", b: "n" }, recommended: "a" },
    ];
    expect(carryAnswers({ questions: QUESTIONS, answers: answered }, changed, later)).toEqual(
      recommendedAnswers(changed, later),
    );
    expect(carryAnswers(null, QUESTIONS, later)).toEqual(recommendedAnswers(QUESTIONS, later));
  });

  it("never carries a recommendation no one chose as an answer", () => {
    // #43's shape: q1 recommended "a", no one answered, and the re-plan recommends "d".
    const later = "2026-12-08T05:17:18Z";
    const before: BoardQuestion[] = [
      { id: "q1", text: "What triggers it?", options: { a: "scan", d: "queue" }, recommended: "a" },
    ];
    const after: BoardQuestion[] = [{ ...before[0]!, recommended: "d" }];
    const carried = carryAnswers(
      { questions: before, answers: recommendedAnswers(before, ASKED) },
      after,
      later,
    );
    // Asked in the same words, so a quote-reply of its line since the first asking still counts.
    expect(carried).toEqual(recommendedAnswers(after, ASKED));
    expect(carried[0]).toMatchObject({ kind: "recommended", option: "d", by: null });
  });

  const THREE: BoardQuestion[] = [
    {
      id: "q1",
      text: "Which way?",
      options: { a: "this", b: "that", c: "else" },
      recommended: "a",
    },
  ];
  const ticked = [{ ...answered[0]!, kind: "option" as const, option: "a" as const }];
  const other = [
    { ...ticked[0]!, kind: "other" as const, option: null, text: "My way", comment: 9 },
  ];

  it("keeps a ticked answer when the recommendation moves off it (a to b)", () => {
    const moved: BoardQuestion[] = [{ ...THREE[0]!, recommended: "b" }];
    expect(
      carryAnswers({ questions: THREE, answers: ticked }, moved, "2026-12-05T00:00:00Z"),
    ).toEqual(ticked);
  });

  it("keeps a ticked answer when the recommendation moves onto it", () => {
    const before: BoardQuestion[] = [{ ...THREE[0]!, recommended: "c" }];
    expect(
      carryAnswers({ questions: before, answers: ticked }, THREE, "2026-12-05T00:00:00Z"),
    ).toEqual(ticked);
  });

  it("keeps an Other answer when the recommendation changes", () => {
    const moved: BoardQuestion[] = [{ ...THREE[0]!, recommended: "c" }];
    expect(
      carryAnswers({ questions: THREE, answers: other }, moved, "2026-12-05T00:00:00Z"),
    ).toEqual(other);
  });

  it("asks a reworded question again, dropping the person's answer", () => {
    const later = "2026-12-05T00:00:00Z";
    // How the planner reopens an answer a writer's later comment contradicts.
    const reworded: BoardQuestion[] = [
      { ...THREE[0]!, text: "Which way, now that a comment asks for c?", recommended: "c" },
    ];
    for (const answers of [ticked, other]) {
      expect(carryAnswers({ questions: THREE, answers }, reworded, later)).toEqual(
        recommendedAnswers(reworded, later),
      );
    }
  });
});

describe("allAnswered", () => {
  it("needs a writer's answer for every question", () => {
    expect(allAnswered(START)).toBe(false);
    expect(allAnswered([])).toBe(false);
    const [first, second] = START;
    expect(
      allAnswered([
        { ...first!, kind: "accepted", by: "bob", at: ASKED },
        { ...second!, kind: "accepted", by: "bob", at: ASKED },
      ]),
    ).toBe(true);
    expect(
      allAnswered([
        { ...first!, kind: "other", option: null, text: "Mine", comment: 9 },
        { ...second!, kind: "option", option: "b" },
      ]),
    ).toBe(true);
    expect(
      allAnswered([
        { ...first!, kind: "accepted", by: "bob" },
        { ...second!, kind: "recommended" },
      ]),
    ).toBe(false);
  });
});

describe("carryQuestionKinds", () => {
  const design: BoardQuestion[] = [
    {
      id: "q1",
      text: "Which way?",
      options: { a: "this", b: "that" },
      recommended: "a",
      kind: "design",
    },
  ];

  it("keeps an answered design question's kind in a tasks revision", () => {
    // The planner re-asks it in the same words but leaves the kind out: it is still the design
    // decision a writer answered.
    const asked: BoardQuestion[] = [
      { id: "q1", text: "Which way?", options: { a: "this", b: "that" }, recommended: "a" },
      {
        id: "q2",
        text: "How?",
        options: { a: "fast", b: "slow" },
        recommended: "a",
        kind: "detail",
        tasks: ["t01"],
      },
    ];
    expect(carryQuestionKinds({ questions: design }, asked)).toEqual([
      { ...asked[0]!, kind: "design" },
      asked[1]!,
    ]);
    expect(carryQuestionKinds(null, asked)).toEqual(asked);
  });

  it("leaves a reworded question, or one that names its tasks, as the planner asked it", () => {
    const reworded: BoardQuestion[] = [{ ...design[0]!, text: "Which way, now?" }];
    expect(carryQuestionKinds({ questions: design }, reworded)).toEqual(reworded);
    const withTasks: BoardQuestion[] = [{ ...design[0]!, tasks: ["t01"] }];
    expect(carryQuestionKinds({ questions: design }, withTasks)).toEqual(withTasks);
    const detail: BoardQuestion[] = [{ ...design[0]!, kind: "detail" }];
    expect(carryQuestionKinds({ questions: detail }, [{ ...design[0]!, kind: undefined }])).toEqual(
      [{ ...design[0]!, kind: undefined }],
    );
  });
});

describe("previousAnswers", () => {
  it("reads a board's questions, answers and comment mark, or null", () => {
    const text = JSON.stringify({ questions: QUESTIONS, answers: START, answers_read_through: 9 });
    expect(previousAnswers(text)).toEqual({ questions: QUESTIONS, answers: START, readThrough: 9 });
    // A question's kind comes with it, so a tasks revision keeps a design question's.
    const design: BoardQuestion[] = [{ ...QUESTIONS[0]!, kind: "design" }];
    expect(
      previousAnswers(
        JSON.stringify({ questions: design, answers: START, answers_read_through: 9 }),
      )?.questions,
    ).toEqual(design);
    expect(previousAnswers(null)).toBeNull();
    expect(previousAnswers("{")).toBeNull();
    expect(previousAnswers(JSON.stringify({ questions: QUESTIONS }))).toBeNull();
  });

  it("reads a board's picks whole, with the answers writers gave them", () => {
    const picks: PlanPick[] = [
      { ...PICKS[0]! },
      {
        id: "p2",
        task: "t02",
        value: "the page keeps its footer",
        follows: "Does the page keep its footer?",
        reason: "the direction asks for no footer change",
        answer: { text: "Keep it.", by: "carol", at: "2026-12-04T02:00:00Z", comment: 9 },
      },
    ];
    expect(
      previousAnswers(
        JSON.stringify({ questions: QUESTIONS, answers: START, answers_read_through: 9, picks }),
      ),
    ).toEqual({ questions: QUESTIONS, answers: START, readThrough: 9, picks });
    // A pick published before the plan run stamped one comes back without `asked_at`.
    const unstamped = [{ id: "p1", task: "t01", value: "v", follows: "f", reason: "r" }];
    expect(
      previousAnswers(
        JSON.stringify({ questions: [], answers: [], answers_read_through: 0, picks: unstamped }),
      )?.picks,
    ).toEqual(unstamped);
    // A board that holds no picks has none, as every board before the list did.
    expect(
      previousAnswers(
        JSON.stringify({ questions: QUESTIONS, answers: START, answers_read_through: 9 }),
      ),
    ).toEqual({ questions: QUESTIONS, answers: START, readThrough: 9 });
  });
});

describe("pendingAnswers", () => {
  function status(ticked: Record<string, string>, sha = TIP): string {
    const lines = [revisionMarker(sha)];
    for (const question of QUESTIONS) {
      lines.push(`Question ${question.id}: ${question.text}`);
      for (const choice of [...Object.keys(question.options), "other"]) {
        const box = ticked[question.id] === choice ? "x" : " ";
        lines.push(`- [${box}] **${question.id} ${choice}.** ...`);
      }
    }
    return lines.join("\n");
  }
  const expected = status({ q1: "b", q2: "a" });
  function pending(input: Partial<Parameters<typeof pendingAnswers>[0]> = {}) {
    return pendingAnswers({
      tip: TIP,
      questions: QUESTIONS,
      answers: START,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      expected,
      live: expected,
      quotes: [],
      unchecked: false,
      ...input,
    });
  }

  it("passes when the status comment ticks what the board records and no answer is unread", () => {
    expect(pending()).toEqual([]);
  });

  it("refuses a box the board does not record, whoever ticked it", () => {
    expect(pending({ live: status({ q1: "a", q2: "a" }) })).toEqual([
      "q1: the status comment ticks a, which the board does not record",
    ]);
    expect(pending({ live: status({ q1: "b" }) })).toEqual([
      "q2: the status comment ticks nothing, which the board does not record",
    ]);
    const both = expected.replace("- [ ] **q1 a.**", "- [x] **q1 a.**");
    expect(pending({ live: both })).toEqual([
      "q1: the status comment ticks a, b, which the board does not record",
    ]);
  });

  it("refuses a missing status comment, or one that shows another revision", () => {
    expect(pending({ live: null })).toEqual(["the plan's status comment is missing"]);
    const other = "b".repeat(40);
    expect(pending({ live: status({ q1: "b", q2: "a" }, other) })).toEqual([
      `the status comment shows ${other}, not ${TIP}`,
    ]);
  });

  it("refuses a writer's unread quote-reply that would change an answer", () => {
    expect(pending({ quotes: [quote(9, "> Question q1: Which way?\n\nNeither.")] })).toEqual([
      "quote-replies not recorded yet (comments 9)",
    ]);
    // One the answer run would ignore, with a note, is not pending.
    expect(pending({ quotes: [quote(9, "> Question q1: Which way?\n")] })).toEqual([]);
    expect(pending({ quotes: [quote(9, "> Question q7: What?\n\nYes.")] })).toEqual([]);
  });

  it("refuses a writer's unread task feedback, but not a stale one", () => {
    expect(pending({ quotes: [quote(9, "> Task t02: Do it\n\nSmaller.")] })).toEqual([
      "quote-replies not recorded yet (comments 9)",
    ]);
    expect(
      pending({ quotes: [quote(9, "> Task t02: Do it\n\nSmaller.", "2026-12-03T00:00:00Z")] }),
    ).toEqual([]);
  });

  it("names a pick a quote-reply answers, which the board does not record", () => {
    expect(
      pending({
        picks: PICKS,
        quotes: [quote(9, `> ${pickLine("p1")} the page's route stays /contact\n\nUse /contact`)],
      }),
    ).toEqual([
      "quote-replies not recorded yet (comments 9)",
      "pick p1: a quote-reply answers it, which the board does not record",
    ]);
    // A pick the board holds no answer for is not pending while nothing answers it.
    expect(pending({ picks: PICKS })).toEqual([]);
  });

  it("refuses when a quote-reply's author was left unchecked", () => {
    expect(pending({ unchecked: true })).toEqual([
      "more than 20 people who can push, or 200 people in all, quote-replied a question or task since the answers were last recorded, more than one run checks",
    ]);
  });
});

describe("quoteReplies", () => {
  const quote = (id: number, login: string, body = "> Question q1: Which way?\n\nthis") => ({
    id,
    user: { login, type: "User" },
    body,
    created_at: ASKED,
  });
  const run = async (
    comments: ReturnType<typeof quote>[],
    writers: (login: string) => boolean,
    after = 0,
  ) => {
    const checked: string[] = [];
    const result = await quoteReplies(comments, after, async (login) => {
      checked.push(login);
      return writers(login);
    });
    return { ...result, checked };
  };

  it("keeps writers' quote-replies after `after`, checking each author once", async () => {
    const result = await run(
      [quote(5, "w"), quote(1, "w"), quote(3, "x"), quote(4, "w"), quote(6, "x", "plain")],
      (login) => login === "w",
      1,
    );
    expect(result.quotes.map((q) => q.id)).toEqual([4, 5]);
    expect(result.checked).toEqual(["x", "w"]);
    expect(result.readThrough).toBe(6);
    expect(result.unchecked).toBe(false);
  });

  it("skips a /plan command, even one that quotes a line, without checking its author", async () => {
    const result = await run(
      [
        quote(2, "w"),
        quote(3, "x", "/plan edit t02 Split it\n> Task t02: Add it\n\nas above"),
        quote(4, "x", "  /plan add Split it\n\n> Question q1: Which way?\n\nthis"),
      ],
      () => true,
    );
    expect(result.quotes.map((q) => q.id)).toEqual([2]);
    expect(result.checked).toEqual(["w"]);
    // Read and skipped: a later run never reads it again.
    expect(result.readThrough).toBe(4);
    expect(result.unchecked).toBe(false);
  });

  it("skips a captain request, taking no quote from it and reading past it", async () => {
    const result = await run(
      [
        quote(2, "w"),
        quote(3, "x", "@oxc-captain is this still needed?\n\n> Question q1: Which way?\n\nthis"),
        quote(4, "x", "  @oxc-captain please look at #12"),
      ],
      () => true,
    );
    expect(result.quotes.map((q) => q.id)).toEqual([2]);
    // No author check is spent on a request, even one that quotes a line.
    expect(result.checked).toEqual(["w"]);
    // Read and skipped: a later run never reads it again.
    expect(result.readThrough).toBe(4);
    expect(result.unchecked).toBe(false);
  });

  it("skips bots without checking them", async () => {
    const bot = { ...quote(2, "app[bot]"), user: { login: "app[bot]", type: "Bot" } };
    const result = await run([bot], () => true);
    expect(result.checked).toEqual([]);
    expect(result.quotes).toEqual([]);
    expect(result.readThrough).toBe(2);
  });

  it("does not let people who cannot push use up the writers' cap", async () => {
    const outsiders = Array.from({ length: MAX_QUOTE_WRITERS * 3 }, (_, i) =>
      quote(i + 1, `outsider${i}`),
    );
    const last = outsiders.length + 1;
    const result = await run([...outsiders, quote(last, "w")], (login) => login === "w");
    expect(result.unchecked).toBe(false);
    expect(result.quotes.map((q) => q.id)).toEqual([last]);
    expect(result.readThrough).toBe(last);
  });

  it("stops before the first author past the writers' cap", async () => {
    const writers = Array.from({ length: MAX_QUOTE_WRITERS + 1 }, (_, i) => quote(i + 1, `w${i}`));
    const result = await run([...writers, quote(99, "w0")], () => true);
    expect(result.unchecked).toBe(true);
    expect(result.quotes).toHaveLength(MAX_QUOTE_WRITERS);
    expect(result.readThrough).toBe(MAX_QUOTE_WRITERS);
    expect(result.checked).toHaveLength(MAX_QUOTE_WRITERS);
  });

  it("stops before the first author past the checks' cap", async () => {
    const outsiders = Array.from({ length: MAX_QUOTE_CHECKS + 1 }, (_, i) =>
      quote(i + 1, `outsider${i}`),
    );
    const result = await run(outsiders, () => false);
    expect(result.unchecked).toBe(true);
    expect(result.readThrough).toBe(MAX_QUOTE_CHECKS);
    expect(result.checked).toHaveLength(MAX_QUOTE_CHECKS);
  });
});

describe("the patch-or-replan decision", () => {
  /** A tasks revision's detail question, which t01's brief follows. */
  const DETAIL: BoardQuestion[] = [
    {
      id: "q1",
      text: "Which name should the page's route use?",
      options: { a: "/about", b: "/team" },
      recommended: "a",
      kind: "detail",
      tasks: ["t01"],
    },
  ];
  /** The same question on a board planned before questions had a kind. */
  const UNKIND: BoardQuestion[] = DETAIL.map((question) => ({
    id: question.id,
    text: question.text,
    options: question.options,
    recommended: question.recommended,
  }));
  /** A carried design question, whose answer changed the task list itself. */
  const DESIGN: BoardQuestion[] = [
    {
      id: "q1",
      text: "Should the page be static?",
      options: { a: "static", b: "rendered" },
      recommended: "a",
      kind: "design",
    },
  ];

  /** The effect of resolving `edit` and `comments` against a tasks revision of `questions`. */
  function decide(input: {
    questions?: BoardQuestion[];
    phase?: "questions";
    replan?: boolean;
    picks?: PlanPick[];
    edit?: TickEdit;
    comments?: AnswerComment[];
  }): "patch" | "replan" {
    const questions = input.questions ?? DETAIL;
    const answers = recommendedAnswers(questions, ASKED);
    const resolved = resolveAnswers({
      tip: TIP,
      questions,
      answers,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      ...(input.phase === undefined ? {} : { phase: input.phase }),
      ...(input.picks === undefined ? {} : { picks: input.picks }),
      edit: input.edit ?? null,
      comments: input.comments ?? [],
    });
    return answerEffect(
      {
        phase: input.phase,
        replan: input.replan ?? false,
        questions,
        answers,
        feedback: [],
        ...(input.picks === undefined ? {} : { picks: input.picks }),
      },
      resolved,
    );
  }

  const tick = edit([{ kind: "option", question: "q1", choice: "b" }]);

  it("records an option tick on a detail question as a patch", () => {
    expect(decide({ edit: tick })).toBe("patch");
    // A question with no kind is a detail question, as on every older board.
    expect(decide({ questions: UNKIND, edit: tick })).toBe("patch");
  });

  it("plans again for an Other answer, whose text may change the design", () => {
    expect(
      decide({
        comments: [quote(1, `> Question q1: Which name should the page's route use?\n/contact`)],
      }),
    ).toBe("replan");
  });

  it("plans again for a tick on a carried design question", () => {
    expect(decide({ questions: DESIGN, edit: tick })).toBe("replan");
  });

  it("plans again for task feedback, alone and beside a detail tick", () => {
    const feedback = [quote(2, "> Task t01: Add the thing\nMake it smaller.")];
    expect(decide({ comments: feedback })).toBe("replan");
    expect(decide({ edit: tick, comments: feedback })).toBe("replan");
  });

  it("plans again for a detail tick mixed with a design question's tick", () => {
    const questions = [DETAIL[0]!, { ...DESIGN[0]!, id: "q2" }];
    expect(
      decide({
        questions,
        edit: edit([
          { kind: "option", question: "q1", choice: "b" },
          { kind: "option", question: "q2", choice: "b" },
        ]),
      }),
    ).toBe("replan");
  });

  it("plans again for a pick's answer, even beside a detail tick that would patch alone", () => {
    const picks: PlanPick[] = [
      { id: "p1", task: "t01", value: "v", follows: "f", reason: "r", asked_at: ASKED },
    ];
    const answer = [quote(1, `> ${pickLine("p1")} v\nUse /contact`)];
    expect(decide({ picks, comments: answer })).toBe("replan");
    expect(decide({ picks, edit: tick, comments: answer })).toBe("replan");
    // The same tick without the pick's answer is a patch, so the pick is what plans again.
    expect(decide({ picks, edit: tick })).toBe("patch");
  });

  it("never patches a questions revision, or a board already waiting for a re-plan", () => {
    expect(decide({ phase: "questions", edit: tick })).toBe("replan");
    expect(decide({ replan: true, edit: tick })).toBe("replan");
  });

  it("does not patch a run that changed nothing", () => {
    expect(decide({})).toBe("replan");
  });
});

describe("carriesOnlyFeedback", () => {
  const PLANNED = "2026-12-05T00:00:00Z";
  const HEAD = "c".repeat(40);
  const PIN: DirectionPin = {
    title: "Direction",
    sha256: "d".repeat(64),
    updated_at: "2026-12-05T02:00:00Z",
  };
  const DETAIL: BoardQuestion[] = [
    { id: "q1", text: "Which way?", options: { a: "this", b: "that" }, recommended: "a" },
  ];
  const FEEDBACK: BoardFeedback = {
    task: "t01",
    text: "Make it smaller.",
    by: "carol",
    at: "2026-12-05T01:00:00Z",
    comment: 10,
    revision: TIP,
  };

  type Previous = Parameters<typeof carriesOnlyFeedback>[0]["previous"];

  function previous(overrides: Partial<Previous> = {}): Previous {
    return {
      planned_at: PLANNED,
      base_sha: HEAD,
      replan: true,
      questions: DETAIL,
      answers: recommendedAnswers(DETAIL, PLANNED),
      feedback: [FEEDBACK],
      direction: PIN,
      ...overrides,
    };
  }

  /** A quote-reply of a task line, written after the board was planned. */
  function reply(overrides: Partial<CarryComment> = {}): CarryComment {
    return {
      body: "> Task t01: Add the thing\nMake it smaller.",
      createdAt: "2026-12-05T01:00:00Z",
      updatedAt: "2026-12-05T01:00:00Z",
      ...overrides,
    };
  }

  /** A comment as a person wrote it once and left alone. */
  function said(body: string, createdAt = "2026-12-05T01:00:00Z"): CarryComment {
    return { body, createdAt, updatedAt: createdAt };
  }

  function carries(
    input: {
      previous?: Partial<Previous>;
      run?: CarryRun;
      headSha?: string;
      pin?: DirectionPin;
      comments?: CarryComment[];
    } = {},
  ): boolean {
    return carriesOnlyFeedback({
      previous: previous(input.previous),
      run: input.run ?? "answer",
      headSha: input.headSha ?? HEAD,
      pin: input.pin ?? PIN,
      comments: input.comments ?? [reply()],
    });
  }

  it("carries a re-plan that only task feedback asks for", () => {
    expect(carries()).toBe(true);
    expect(carries({ comments: [] })).toBe(true);
  });

  it("does not count a /plan command, which writersComments() leaves out", async () => {
    // A writer's command after the board was planned is no amendment of the direction: the
    // comments the carry decision reads come from `writersComments()`, which skips it.
    const read = await writersComments(
      [
        { id: 10, user: { login: "carol" }, body: reply().body, created_at: reply().createdAt },
        {
          id: 11,
          user: { login: "carol" },
          body: "/plan drop t02",
          created_at: "2026-12-05T01:30:00Z",
        },
      ],
      async () => true,
    );
    const comments = read.map((comment) => ({
      body: comment.body,
      createdAt: comment.createdAt,
      updatedAt: comment.createdAt,
    }));
    expect(comments.map((comment) => comment.body)).toEqual([reply().body]);
    expect(carries({ comments })).toBe(true);
    // Had it been read, it would block the carry as any other new comment does.
    expect(carries({ comments: [reply(), said("/plan drop t02", "2026-12-05T01:30:00Z")] })).toBe(
      false,
    );
  });

  it("carries a tick on a detail question, whose options change how a task works", () => {
    const answers = recommendedAnswers(DETAIL, PLANNED);
    answers[0] = {
      ...answers[0]!,
      kind: "option",
      option: "b",
      by: "bob",
      at: "2026-12-05T00:30:00Z",
    };
    expect(carries({ previous: { answers } })).toBe(true);
  });

  it("does not carry an answer that may change the task list", () => {
    const design: BoardQuestion[] = [{ ...DETAIL[0]!, kind: "design" }];
    const ticked = recommendedAnswers(DETAIL, PLANNED);
    ticked[0] = {
      ...ticked[0]!,
      kind: "option",
      option: "b",
      by: "bob",
      at: "2026-12-05T00:30:00Z",
    };
    expect(carries({ previous: { answers: ticked, questions: design } })).toBe(false);
    const other = recommendedAnswers(DETAIL, PLANNED);
    other[0] = {
      ...other[0]!,
      kind: "other",
      option: null,
      text: "Neither.",
      by: "carol",
      at: "2026-12-05T00:30:00Z",
      comment: 11,
    };
    expect(carries({ previous: { answers: other } })).toBe(false);
  });

  it("does not carry past a pick a writer answered after the board was planned", () => {
    const picks: PlanPick[] = [
      {
        id: "p1",
        task: "t01",
        value: "the page's route stays /contact",
        follows: "Which route should the page use?",
        reason: "the direction names /contact",
        asked_at: PLANNED,
      },
    ];
    expect(carries({ previous: { picks } })).toBe(true);
    const answered = [
      {
        ...picks[0]!,
        answer: { text: "Use /contact", by: "carol", at: "2026-12-05T01:00:00Z", comment: 11 },
      },
    ];
    expect(carries({ previous: { picks: answered } })).toBe(false);
    // An answer written before `planned_at` is one the planner read, so it blocks nothing.
    const early = [
      {
        ...picks[0]!,
        answer: { text: "Use /contact", by: "carol", at: "2026-12-04T00:00:00Z", comment: 11 },
      },
    ];
    expect(carries({ previous: { picks: early } })).toBe(true);
  });

  it("does not carry a board with no feedback, no re-plan, or questions to ask", () => {
    expect(carries({ previous: { feedback: [] } })).toBe(false);
    expect(carries({ previous: { feedback: undefined } })).toBe(false);
    expect(carries({ previous: { replan: false } })).toBe(false);
    expect(carries({ previous: { phase: "questions" } })).toBe(false);
  });

  it("does not carry a run a label or the tasks step started", () => {
    expect(carries({ run: "label" })).toBe(false);
    expect(carries({ run: "tasks" })).toBe(false);
  });

  it("does not carry a direction or a base the tasks were not planned for", () => {
    expect(carries({ pin: { ...PIN, sha256: "e".repeat(64) } })).toBe(false);
    expect(carries({ pin: { ...PIN, title: "Direction, reworded" } })).toBe(false);
    expect(carries({ headSha: "f".repeat(40) })).toBe(false);
    // `updated_at` moves with every comment and label, and decides nothing.
    expect(carries({ pin: { ...PIN, updated_at: "2026-12-06T00:00:00Z" } })).toBe(true);
  });

  it("carries past a comment the board was planned after", () => {
    expect(
      carries({
        comments: [said("Use the second option, please.", "2026-12-04T00:00:00Z"), reply()],
      }),
    ).toBe(true);
  });

  it("does not carry past a plain comment written after the board was planned", () => {
    expect(carries({ comments: [said("Also change the route.")] })).toBe(false);
  });

  it("takes a quote-reply only when nothing comes before the first quote", () => {
    expect(carries({ comments: [reply({ body: "\n> Task t01: Add the thing\nSmaller." })] })).toBe(
      true,
    );
    const first = "Also, one more thing:\n> Task t01: Add the thing\nSmaller.";
    expect(carries({ comments: [reply({ body: first })] })).toBe(false);
    const after = "Also, one more thing:\n\n> Task t01: Add the thing\nSmaller.";
    expect(carries({ comments: [reply({ body: after })] })).toBe(false);
    // A quote of a question line is a quote-reply too, as `quotedItems()` reads both.
    expect(carries({ comments: [reply({ body: "> Question q1: Which way?\nNeither." })] })).toBe(
      true,
    );
  });

  it("does not carry past a quote of the whole status comment", () => {
    const whole = [
      "> Task t01: Add the thing",
      "> | Task | Title | Depends on |",
      "",
      "Looks good, approving tomorrow.",
    ].join("\n");
    expect(carries({ comments: [reply({ body: whole })] })).toBe(false);
  });

  it("does not carry past a comment edited after the board was planned", () => {
    expect(carries({ comments: [reply({ updatedAt: "2026-12-05T03:00:00Z" })] })).toBe(false);
    // Edited before `planned_at`, a comment still says what the planner read.
    expect(
      carries({
        comments: [
          {
            body: "Use the second option, please.",
            createdAt: "2026-12-04T00:00:00Z",
            updatedAt: "2026-12-04T01:00:00Z",
          },
        ],
      }),
    ).toBe(true);
    // An older plain comment edited after `planned_at` changes the direction the planner reads.
    expect(
      carries({
        comments: [
          {
            body: "Use the second option, please.",
            createdAt: "2026-12-04T00:00:00Z",
            updatedAt: "2026-12-05T01:00:00Z",
          },
        ],
      }),
    ).toBe(false);
  });

  it("counts a comment with no edit time as edited", () => {
    expect(carries({ comments: [reply({ updatedAt: undefined })] })).toBe(false);
    expect(carries({ comments: [reply({ updatedAt: null })] })).toBe(false);
  });

  it("carries past a captain command, which is no amendment", () => {
    expect(carries({ comments: [said("@oxc-captain what is left here?")] })).toBe(true);
    // A mention later in a comment is a conversation between people, not a command.
    expect(carries({ comments: [said("I asked @oxc-captain about this.")] })).toBe(false);
  });
});

/** A settled question, as the plan step carries one onto a board: whole, with its answer. */
const SETTLED: SettledEntry[] = [
  {
    id: "q3",
    text: "Which name should the page use?",
    options: { a: "/about", b: "/team" },
    recommended: "a",
    kind: "design",
    answer: {
      question: "q3",
      asked_at: ASKED,
      kind: "option",
      option: "a",
      text: null,
      by: "bob",
      at: "2026-12-04T01:00:00Z",
      comment: null,
    },
  },
];

describe("two-digit question ids", () => {
  it("reads them in a box, in a quote-reply and in a previous board's settled list", () => {
    // #237 asked six questions, so a settled one may be q10 or more.
    expect(boxes("- [x] **q10 a.** ...").get("q10 a")).toBe(true);
    expect(boxes("- [ ] **q10 other.** ...").get("q10 other")).toBe(false);
    expect(quoteAnswers("> Question q10: Which way?\n\nthis")).toEqual([
      { question: "q10", text: "this" },
    ]);
    // Three digits are no id: a box or a quote of one answers nothing.
    expect(boxes("- [x] **q100 a.** ...").size).toBe(0);
    expect(quoteAnswers("> Question q100: Which way?\n\nthis")).toEqual([]);
  });
});

describe("a settled list", () => {
  function settled(input: { edit?: TickEdit; comments?: AnswerComment[] }) {
    return resolveAnswers({
      tip: TIP,
      questions: QUESTIONS,
      answers: START,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      settled: SETTLED,
      edit: input.edit ?? null,
      comments: input.comments ?? [],
    });
  }
  const REOPEN = "> Question q3: Which name should the page use?\n\n/contact";

  it("reopens a settled question in place, with the writer's answer and its comment", () => {
    const result = settled({ comments: [quote(9, REOPEN)] });
    expect(result.changed).toBe(true);
    expect(result.notes).toEqual([]);
    expect(result.settled).toEqual([
      {
        ...SETTLED[0]!,
        answer: {
          question: "q3",
          asked_at: ASKED,
          kind: "other",
          option: null,
          text: "/contact",
          by: "carol",
          at: "2026-12-04T02:00:00Z",
          comment: 9,
        },
      },
    ]);
    // The open questions' answers are untouched: a reopen moves nothing else.
    expect(result.answers).toEqual(START);
  });

  it("records an open question's answer in place beside the settled list", () => {
    const ticked = settled({ edit: edit([{ kind: "option", question: "q1", choice: "a" }]) });
    expect(ticked.changed).toBe(true);
    expect(ticked.answers[0]).toMatchObject({ kind: "option", option: "a", by: "bob" });
    expect(ticked.settled).toEqual(SETTLED);
    const quoted = settled({ comments: [quote(9, "> Question q1: Which way?\n\nneither")] });
    expect(quoted.answers[0]).toMatchObject({ kind: "other", text: "neither", comment: 9 });
    expect(quoted.settled).toEqual(SETTLED);
  });

  it("leaves a settled answer a writer's comment came before alone, with a note", () => {
    const result = settled({ comments: [quote(9, REOPEN, "2026-12-04T00:30:00Z")] });
    expect(result.changed).toBe(false);
    expect(result.notes).toEqual([
      {
        comment: 9,
        text: "q3 (comment 9 by carol): the question's answer changed since; answer it again",
      },
    ]);
    expect(result.settled).toEqual(SETTLED);
  });

  it("ignores an empty or long reopen, and a settled id the board has none of", () => {
    expect(settled({ comments: [quote(9, "> Question q3: Which name?\n")] }).notes).toEqual([
      { comment: 9, text: "q3 (comment 9 by carol): no answer below the quote" },
    ]);
    const long = `> Question q3: Which name?\n\n${"x".repeat(2001)}`;
    expect(settled({ comments: [quote(9, long)] }).notes).toEqual([
      { comment: 9, text: "q3 (comment 9 by carol): the answer is over 2000 characters" },
    ]);
    // Without the settled list, a quote of q3 answers nothing, as before the list existed.
    expect(resolve({ comments: [quote(9, REOPEN)] }).notes).toEqual([
      { comment: 9, text: "q3 (comment 9 by carol): the board asks no such question" },
    ]);
    expect(resolve({}).settled).toBeUndefined();
  });
});

describe("previousAnswers and the settled list", () => {
  const ASKED_LATER = "2026-12-05T00:00:00Z";
  const text = JSON.stringify({
    questions: QUESTIONS,
    answers: START,
    answers_read_through: 9,
    settled: SETTLED,
  });
  const previous = previousAnswers(text);

  it("reads the settled list beside the questions and answers", () => {
    expect(previous?.questions).toEqual(QUESTIONS);
    expect(previous?.settled).toEqual(SETTLED);
    // A board with no settled list has none, as every board had before the list existed.
    expect(
      previousAnswers(
        JSON.stringify({ questions: QUESTIONS, answers: START, answers_read_through: 9 }),
      )?.settled,
    ).toBeUndefined();
  });

  it("counts a settled question asked again in the same words as settled", () => {
    const same: BoardQuestion = {
      id: "q3",
      text: SETTLED[0]!.text,
      options: SETTLED[0]!.options,
      recommended: "b",
    };
    expect(answeredInSameWords(previous, same)).toBe(true);
    // The words are not the ones the board settled: it is a new question.
    expect(answeredInSameWords(previous, { ...same, text: "Which name, now?" })).toBe(false);
    // Its answer is not asked again, since the question is settled.
    expect(carryAnswers(previous, [same], ASKED_LATER)).toEqual([SETTLED[0]!.answer]);
    // Without the settled list the board never asked it.
    expect(answeredInSameWords({ questions: QUESTIONS, answers: START }, same)).toBe(false);
  });
});

describe("#237: the answers a questions round must not lose", () => {
  const LATER = "2026-12-05T00:00:00Z";
  const Q1: BoardQuestion = {
    id: "q1",
    text: SETTLED[0]!.text,
    options: SETTLED[0]!.options,
    recommended: "a",
    kind: "design",
  };
  const ANSWERED: SettledEntry[] = [
    { ...SETTLED[0]!, id: "q1", answer: { ...SETTLED[0]!.answer, question: "q1" } },
  ];
  const Q2: BoardQuestion = {
    id: "q2",
    text: "How should the page render?",
    options: { a: "static", b: "rendered" },
    recommended: "a",
    kind: "design",
  };

  it("keeps an answered q1 settled while the round asks only q2", () => {
    const previous = { questions: [], answers: [], settled: ANSWERED };
    // q1 is answered in the same words, so asking it again asks nothing new.
    expect(answeredInSameWords(previous, Q1)).toBe(true);
    // q2 is new, so the round asks something and the run publishes it.
    expect(answeredInSameWords(previous, Q2)).toBe(false);
    // q1's answer rides on, and q2 starts from its recommendation.
    expect(carryAnswers(previous, [Q2], LATER)).toEqual(recommendedAnswers([Q2], LATER));
  });
});

describe("the patch-or-replan decision beside a settled list", () => {
  const DETAIL: BoardQuestion[] = [
    {
      id: "q1",
      text: "Which name should the page's route use?",
      options: { a: "/about", b: "/team" },
      recommended: "a",
      kind: "detail",
      tasks: ["t01"],
    },
  ];
  const answers = recommendedAnswers(DETAIL, ASKED);
  const board = {
    phase: undefined,
    replan: false,
    questions: DETAIL,
    answers,
    feedback: [],
    settled: SETTLED,
  };
  const tick: TickEdit = edit([{ kind: "option", question: "q1", choice: "b" }]);
  const reopen = quote(9, "> Question q3: Which name should the page use?\n\n/contact");

  function decided(input: {
    edit?: TickEdit;
    comments?: AnswerComment[];
    settled?: SettledEntry[];
  }) {
    const resolved = resolveAnswers({
      tip: TIP,
      questions: DETAIL,
      answers,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      ...(input.settled === undefined ? {} : { settled: input.settled }),
      edit: input.edit ?? null,
      comments: input.comments ?? [],
    });
    return answerEffect(board, resolved);
  }

  it("plans again whenever the settled list differs, even beside a detail tick", () => {
    // The tick alone is a patch, and a caller that reads no settled list keeps patching.
    expect(decided({ edit: tick })).toBe("patch");
    expect(decided({ edit: tick, comments: [reopen], settled: SETTLED })).toBe("replan");
    // A reopen of a settled question whose answer did not change plans again all the same.
    expect(
      decided({
        comments: [quote(9, "> Question q3: Which?\n\n/contact", "2026-12-04T00:30:00Z")],
        settled: SETTLED,
      }),
    ).toBe("replan");
  });

  it("reads a settled list the board has none of as a change", () => {
    const resolved = resolveAnswers({
      tip: TIP,
      questions: DETAIL,
      answers,
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      settled: SETTLED,
      edit: null,
      comments: [],
    });
    expect(answerEffect({ ...board, settled: undefined }, resolved)).toBe("replan");
  });
});

describe("pendingAnswers and the settled list", () => {
  const Q1 = QUESTIONS[0]!;
  const expected = [
    revisionMarker(TIP),
    `Question q1: ${Q1.text}`,
    `- [x] **q1 ${Q1.recommended}.** ...`,
  ].join("\n");
  const reopen = "> Question q3: Which name should the page use?\n\n/contact";

  function pending(input: { quotes?: AnswerComment[]; settled?: SettledEntry[] }) {
    return pendingAnswers({
      tip: TIP,
      questions: [Q1],
      answers: [START[0]!],
      tasks: TASKS,
      plannedAt: ASKED,
      feedback: [],
      ...(input.settled === undefined ? {} : { settled: input.settled }),
      expected,
      live: expected,
      quotes: input.quotes ?? [],
      unchecked: false,
    });
  }

  it("refuses a quote-reply of a settled line that no run has recorded yet", () => {
    expect(pending({})).toEqual([]);
    expect(pending({ settled: SETTLED, quotes: [quote(9, reopen)] })).toEqual([
      "quote-replies not recorded yet (comments 9)",
    ]);
    // Without the settled list the quote answers nothing, so nothing waits to be recorded.
    expect(pending({ quotes: [quote(9, reopen)] })).toEqual([]);
  });
});
