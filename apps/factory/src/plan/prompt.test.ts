import { describe, expect, it } from "vite-plus/test";
import {
  fixQuestionsPrompt,
  planPrompt,
  previousPlanText,
  questionsPrompt,
  SYSTEM_PROMPT,
} from "./prompt.ts";

const UNANSWERED = {
  question: "q1",
  asked_at: "2026-12-08T03:25:39.508Z",
  kind: "recommended",
  option: "a",
  text: null,
  by: null,
  at: null,
  comment: null,
};
const TICKED = {
  ...UNANSWERED,
  question: "q2",
  kind: "option",
  option: "b",
  by: "alice",
  at: "2026-12-08T04:00:00Z",
  comment: 7,
};
// #43's shape: q1 recommends the body's automatic scan, and no one has answered it.
const BOARD = {
  issue: 43,
  questions: [
    {
      id: "q1",
      text: "What should trigger a rebase run?",
      options: { a: "Automatic scan", d: "A merge label and merge queue" },
      recommended: "a",
    },
    { id: "q2", text: "Rebase build branches?", options: { a: "No", b: "Yes" }, recommended: "a" },
  ],
  answers: [UNANSWERED, TICKED],
  replan: false,
};

const DIRECTION = {
  number: 43,
  url: "https://github.com/o/r/issues/43",
  title: "Rebase agent",
  author: "alice",
  body: "Scan every open pull request on each push.",
  comments: [
    {
      author: "bob",
      createdAt: "2026-12-04T00:00:00Z",
      body: "Use a merge label and a merge queue instead of the scan.",
    },
  ],
  pin: { title: "Rebase agent", sha256: "c".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
};

describe("previousPlanText", () => {
  it("keeps people's answers and leaves out recommendations no one chose", () => {
    const shown = JSON.parse(previousPlanText(JSON.stringify(BOARD)));
    expect(shown.answers).toEqual([TICKED]);
    expect(shown.questions).toEqual(BOARD.questions);
  });

  it("passes text that is not a board as is", () => {
    expect(previousPlanText("not json")).toBe("not json");
    expect(previousPlanText("[1]")).toBe("[1]");
    expect(previousPlanText('{"answers":3}')).toBe('{"answers":3}');
  });
});

describe("planPrompt", () => {
  it("does not show an unchosen recommendation as an answer", () => {
    const prompt = planPrompt({
      repo: "o/r",
      headSha: "b".repeat(40),
      skill: "Plan well.",
      direction: {
        number: 43,
        url: "https://github.com/o/r/issues/43",
        title: "Rebase agent",
        author: "alice",
        body: "Scan every open pull request on each push.",
        comments: [
          {
            author: "bob",
            createdAt: "2026-12-04T00:00:00Z",
            body: "Use a merge label and a merge queue instead of the scan.",
          },
        ],
        pin: { title: "Rebase agent", sha256: "c".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
      },
      previousBoard: JSON.stringify(BOARD),
    });
    expect(prompt).toContain("Use a merge label and a merge queue instead of the scan.");
    expect(prompt).not.toContain('"kind": "recommended"');
    expect(prompt).toContain('"kind": "option"');
  });

  it("tells the planner to decide an unanswered question again", () => {
    expect(SYSTEM_PROMPT).toContain("its `recommended` is only the previous plan's suggestion");
    expect(SYSTEM_PROMPT).not.toContain("your recommendation stands");
  });
});

describe("questionsPrompt", () => {
  const input = {
    repo: "o/r",
    headSha: "b".repeat(40),
    skill: "Plan well.",
    direction: DIRECTION,
    previousBoard: null,
  };

  it("states the design test and says to lean toward detail when unsure", () => {
    const prompt = questionsPrompt(input);
    expect(prompt).toContain("would give a different task list");
    expect(prompt).toContain("different tasks, different file areas, or different dependencies");
    expect(prompt).toContain(
      "a conflict between the direction and a writer's comment that the amendment rule cannot settle",
    );
    expect(prompt).toContain("a choice of which agent or package owns the work");
    expect(prompt).toContain("Lean toward detail when you are unsure");
    expect(prompt).toContain(
      "return none, and the factory goes on to plan the tasks in this same conversation",
    );
    expect(prompt).toContain("Scan every open pull request on each push.");
    expect(prompt).toContain("Plan well.");
  });

  it("shows the previous plan's answers and the rounds cap", () => {
    const prompt = questionsPrompt({ ...input, previousBoard: JSON.stringify(BOARD) });
    expect(prompt).toContain("at most two rounds of design questions");
    expect(prompt).toContain('"kind": "option"');
    expect(prompt).not.toContain('"kind": "recommended"');
    // An answered design question is carried unchanged into the tasks revision; a new question
    // is a detail one, with the tasks it changes.
    expect(prompt).toContain("must carry it in the same words");
    expect(prompt).toContain('with `kind: "design"`');
    expect(prompt).toContain("A new question is a detail question");
    expect(prompt).toContain('with `kind: "detail"`');
  });

  it("gives the fix turn every error, and allows a round with no design question", () => {
    const prompt = fixQuestionsPrompt(["q1: recommends c, which is not an option"]);
    expect(prompt).toContain("- q1: recommends c, which is not an option");
    expect(prompt).toContain("A round with no design questions is valid");
  });

  it("tells the planner in the system prompt which question is which", () => {
    expect(SYSTEM_PROMPT).toContain("would change the task list");
    expect(SYSTEM_PROMPT).toContain("Lean toward detail when you are unsure");
    // An answered question keeps its kind, and a new one is a detail question naming its tasks.
    expect(SYSTEM_PROMPT).toContain("a design question keeps");
    expect(SYSTEM_PROMPT).toContain('a design question keeps `kind: "design"`');
    expect(SYSTEM_PROMPT).toContain("A new question is a detail question");
  });
});
