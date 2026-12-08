import { describe, expect, it } from "vite-plus/test";
import { planPrompt, previousPlanText, SYSTEM_PROMPT } from "./prompt.ts";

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
