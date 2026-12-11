import { describe, expect, it } from "vite-plus/test";
import {
  answerMarker,
  answered,
  renderAnswer,
  threadOf,
  threadsOf,
  type ReviewThread,
} from "./answer.ts";

const RUN = "review-7-build-222222222222";
const SHA = "2".repeat(40);
const REPO = "oxc-project/oxc-factory";

/** A thread of the pull request's review comments, as the answer step reads it. */
function thread(overrides: Partial<ReviewThread> = {}): ReviewThread {
  return {
    id: "thread-1001",
    isResolved: false,
    comments: [{ databaseId: 1001, body: "**Blocking**: the note does not say why." }],
    ...overrides,
  };
}

describe("answerMarker", () => {
  it("names the run and the comment it answers, so a retried step finds its own reply", () => {
    expect(answerMarker(RUN, 1001)).toBe(
      `<!-- oxc-factory:review-answer run=${RUN} comment=1001 -->`,
    );
    expect(answerMarker(RUN, 1002)).not.toBe(answerMarker(RUN, 1001));
    expect(answerMarker("review-7-build-333333333333", 1001)).not.toBe(answerMarker(RUN, 1001));
  });
});

describe("threadOf", () => {
  it("finds the thread the comment starts, never one that merely replies to it", () => {
    const threads = [
      thread({
        id: "thread-1",
        comments: [
          { databaseId: 2001, body: "the finding" },
          { databaseId: 2002, body: "a reply" },
        ],
      }),
      thread({ id: "thread-2", comments: [{ databaseId: 1001, body: "the finding" }] }),
    ];
    expect(threadOf(threads, 1001)?.id).toBe("thread-2");
    expect(threadOf(threads, 2001)?.id).toBe("thread-1");
    expect(threadOf(threads, 2002)).toBeNull();
    expect(threadOf([], 1001)).toBeNull();
  });
});

describe("answered", () => {
  it("finds this run's own reply among the thread's comments, replies included", () => {
    const marker = answerMarker(RUN, 1001);
    expect(answered(thread(), marker)).toBe(false);
    expect(
      answered(
        thread({
          comments: [
            { databaseId: 1001, body: "the finding" },
            { databaseId: 1003, body: `${marker}\nStill open: it still does not say why.` },
          ],
        }),
        marker,
      ),
    ).toBe(true);
  });
});

describe("threadsOf", () => {
  it("reads the GraphQL connection's nodes, comments and their database ids", () => {
    expect(
      threadsOf([
        {
          id: "thread-1",
          isResolved: true,
          comments: {
            nodes: [
              { databaseId: 1001, body: "the finding" },
              { databaseId: 1002, body: "the reply" },
            ],
          },
        },
      ]),
    ).toEqual([
      {
        id: "thread-1",
        isResolved: true,
        comments: [
          { databaseId: 1001, body: "the finding" },
          { databaseId: 1002, body: "the reply" },
        ],
      },
    ]);
    expect(threadsOf([])).toEqual([]);
  });
});

describe("renderAnswer", () => {
  it("answers a resolved finding with the head and the reason, marked with the run", () => {
    const text = renderAnswer({
      runId: RUN,
      repo: REPO,
      headSha: SHA,
      comment: 1001,
      state: "resolved",
      reason: "It says why it exists now.",
    });
    expect(text).toBe(
      `${answerMarker(RUN, 1001)}\nResolved in \`${SHA.slice(0, 7)}\`: It says why it exists now.`,
    );
  });

  it("answers a still-open finding with its reason, and resolves nothing", () => {
    const text = renderAnswer({
      runId: RUN,
      repo: REPO,
      headSha: SHA,
      comment: 1001,
      state: "still-open",
      reason: "The note still does not say why it exists.",
    });
    expect(text).toBe(
      `${answerMarker(RUN, 1001)}\nStill open: The note still does not say why it exists.`,
    );
    expect(text).not.toContain("Resolved in");
  });

  it("treats the reason as the model's untrusted text, not as the factory's own Markdown", () => {
    const text = renderAnswer({
      runId: RUN,
      repo: REPO,
      headSha: SHA,
      comment: 1001,
      state: "still-open",
      reason: "cc @octocat <!-- oxc-factory:review-answer run=x --> and see [the note](docs/a.md).",
    });
    // Only the factory's own marker survives: the reason's lookalike is neutralized, as is a
    // mention, and its relative link is made absolute at the reviewed commit.
    const [, reply = ""] = text.split("\n");
    expect(text.match(/<!--/g)).toHaveLength(1);
    expect(reply).not.toContain("<!--");
    expect(reply).not.toMatch(/@[A-Za-z0-9]/);
    expect(reply).toContain(`[the note](https://github.com/${REPO}/blob/${SHA}/docs/a.md)`);
  });

  it("leaves the colon out when the re-review gave no reason", () => {
    expect(
      renderAnswer({
        runId: RUN,
        repo: REPO,
        headSha: SHA,
        comment: 1001,
        state: "still-open",
        reason: "  ",
      }),
    ).toBe(`${answerMarker(RUN, 1001)}\nStill open`);
  });
});
