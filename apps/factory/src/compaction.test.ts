import type { SessionMessage } from "agents/sessions";
import { describe, expect, it } from "vite-plus/test";
import { answerPrompt } from "./captain/prompt.ts";
import {
  KEEP_RECENT_MESSAGES,
  WRAPPED_TAGS,
  createCompaction,
  estimateTokens,
  isCompactionMessage,
  isProtectedMessage,
  summarizeRange,
  summaryPrompt,
  wrappedTags,
} from "./compaction.ts";

/** A message that says `value`. */
function said(id: string, role: string, value: string): SessionMessage {
  return { id, role, parts: [{ type: "text", text: value }] };
}

/**
 * A message that made (or answered) a tool call. The name is in the part's type alone, as the
 * sessions library stores it; `toolName` is set only where a test says so.
 */
function called(
  id: string,
  role: string,
  name: string,
  input: unknown,
  output?: unknown,
  named = false,
): SessionMessage {
  return {
    id,
    role,
    parts: [
      {
        type: `tool-${name}`,
        toolCallId: `call-${id}`,
        ...(named ? { toolName: name } : {}),
        state: output === undefined ? "input-available" : "output-available",
        input,
        output,
      },
    ],
  };
}

/** A compaction overlay, as the sessions library stores one. */
function overlay(id: string, summary: string): SessionMessage {
  return said(`compaction_${id}`, "assistant", summary);
}

describe("wrapped data and reports", () => {
  it("finds the tags a prompt wrapped its data in", () => {
    expect(wrappedTags(said("m", "user", "Read this.\n<plan>\nA plan.\n</plan>"))).toEqual([
      "plan",
    ]);
    expect(wrappedTags(said("m", "user", '<issue number="7" author="x">'))).toEqual(["issue"]);
    expect(wrappedTags(said("m", "user", '<task id="t01">'))).toEqual(["task"]);
    expect(wrappedTags(said("m", "user", "<review>"))).toEqual(["review"]);
    expect(wrappedTags(said("m", "user", "no wrappers here"))).toEqual([]);
    // Only the factory's own tags count: a word that starts like one is not one.
    expect(wrappedTags(said("m", "user", "<planning> <taskforce>"))).toEqual([]);
    expect(wrappedTags(said("m", "user", "&lt;plan&gt;"))).toEqual([]);
  });

  it("finds every wrapper, in order, when a prompt wraps more than one", () => {
    // The plan prompt as the planner reads it: the skill, then the issue's own direction.
    const prompt = said(
      "m",
      "user",
      [
        "<skill>",
        "Plan it.",
        "</skill>",
        '<direction number="43" author="maintainer">',
        "Title: A direction",
        "<body>",
        "The issue's body.",
        "</body>",
        "<comments>",
        "(none)",
        "</comments>",
        "</direction>",
      ].join("\n"),
    );
    expect(wrappedTags(prompt)).toEqual(["skill", "direction", "body", "comments"]);
  });

  it("finds the wrappers of a plan run, a review run and a build fix round", () => {
    // The plan agent's, whose unfinished runs on #43 motivated this: the issue's own direction,
    // its body and its comments, and the previous board the planner was given.
    expect(wrappedTags(said("m", "user", '<direction number="43" author="maintainer">'))).toEqual([
      "direction",
    ]);
    expect(wrappedTags(said("m", "user", "<body>\nThe issue's body.\n</body>"))).toEqual(["body"]);
    expect(wrappedTags(said("m", "user", "<comments>"))).toEqual(["comments"]);
    expect(wrappedTags(said("m", "user", '<comment author="x" created="2026-01-01">'))).toEqual([
      "comment",
    ]);
    expect(wrappedTags(said("m", "user", "<previous-plan>\nThe board.\n</previous-plan>"))).toEqual(
      ["previous-plan"],
    );
    // The review and rebase agents' pull request, and the writer's /fix request in a build round.
    expect(wrappedTags(said("m", "user", '<pull_request number="7" author="x" head="y">'))).toEqual(
      ["pull_request"],
    );
    expect(wrappedTags(said("m", "user", "<files>\nsrc/a.ts\n</files>"))).toEqual(["files"]);
    expect(wrappedTags(said("m", "user", "<request>\nFix it.\n</request>"))).toEqual(["request"]);
    // Triage's other open issues, and the skill and gate a prompt shows as data.
    expect(wrappedTags(said("m", "user", "<open-issues>"))).toEqual(["open-issues"]);
    expect(wrappedTags(said("m", "user", "<skill>"))).toEqual(["skill"]);
    expect(wrappedTags(said("m", "user", "<gate>"))).toEqual(["gate"]);
    expect(wrappedTags(said("m", "user", "<approval>"))).toEqual(["approval"]);
  });

  it("protects every tag in its list, and no word that only starts like one", () => {
    for (const tag of WRAPPED_TAGS) {
      const message = said("m", "user", `<${tag}>\nSECRET\n</${tag}>`);
      expect(wrappedTags(message)).toEqual([tag]);
      expect(isProtectedMessage(message)).toBe(true);
      // A tag that merely starts with one is not one: `<commenting>` is no wrapper.
      expect(wrappedTags(said("m", "user", `<${tag}ing>`))).toEqual([]);
    }
  });

  it("protects a report and the data a prompt wrapped, and nothing else", () => {
    expect(isProtectedMessage(called("m", "assistant", "think_final_answer", { ok: true }))).toBe(
      true,
    );
    // The sessions library may set the part's `toolName` too; both name the report.
    expect(
      isProtectedMessage(
        called("m", "assistant", "think_final_answer", { ok: true }, undefined, true),
      ),
    ).toBe(true);
    expect(isProtectedMessage(said("m", "user", "<task>Do it.</task>"))).toBe(true);
    expect(isProtectedMessage(called("m", "assistant", "run_command", { command: "ls" }))).toBe(
      false,
    );
    expect(isProtectedMessage(said("m", "assistant", "I read the code."))).toBe(false);
  });

  it("knows a compaction overlay from what the conversation said", () => {
    expect(isCompactionMessage(overlay("1", "A summary."))).toBe(true);
    expect(isCompactionMessage(said("m", "assistant", "A summary."))).toBe(false);
  });
});

describe("estimateTokens", () => {
  it("counts text and tool payloads, four characters to the token", () => {
    expect(estimateTokens(said("m", "user", "x".repeat(4000)))).toBe(1000);
    expect(estimateTokens(called("m", "assistant", "run_command", { command: "ls" }))).toBe(
      Math.ceil(JSON.stringify({ command: "ls" }).length / 4),
    );
  });
});

describe("summaryPrompt", () => {
  const messages: SessionMessage[] = [
    said("u1", "user", "<plan>\nSECRET PLAN TEXT\n</plan>"),
    said("a1", "assistant", "I will read the code first."),
    called("a2", "assistant", "run_command", { command: "rg todo" }, { stdout: "src/a.ts:1" }),
    called("a3", "assistant", "think_final_answer", { summary: "SECRET REPORT TEXT" }),
    said("u2", "user", "Carry on."),
  ];

  it("keeps wrapped data and a turn's report out of the summary", () => {
    const prompt = summaryPrompt(messages);
    expect(prompt).not.toContain("SECRET PLAN TEXT");
    expect(prompt).not.toContain("SECRET REPORT TEXT");
    expect(prompt).toContain("[wrapped data omitted: plan]");
    expect(prompt).toContain("[report omitted]");
    // What is neither wrapped nor a report is summarized as it was.
    expect(prompt).toContain("I will read the code first.");
    expect(prompt).toContain("src/a.ts:1");
    expect(prompt).toContain("Carry on.");
  });

  it("keeps a plan run's issue and a review run's pull request out of the summary", () => {
    // The plan agent's first turn: the issue as the prompt wrapped it, body and comments included.
    const planRun = summaryPrompt([
      said(
        "u1",
        "user",
        [
          '<direction number="43" author="maintainer">',
          "Title: SECRET ISSUE TITLE",
          "<body>",
          "SECRET ISSUE BODY",
          "</body>",
          "<comments>",
          '<comment author="x" created="2026-01-01">',
          "SECRET COMMENT",
          "</comment>",
          "</comments>",
          "</direction>",
        ].join("\n"),
      ),
      said("a1", "assistant", "I read the issue."),
      said("u2", "user", "Carry on."),
    ]);
    expect(planRun).not.toContain("SECRET ISSUE TITLE");
    expect(planRun).not.toContain("SECRET ISSUE BODY");
    expect(planRun).not.toContain("SECRET COMMENT");
    expect(planRun).toContain("[wrapped data omitted: direction, body, comments, comment]");
    expect(planRun).toContain("I read the issue.");

    // The review agent's: the pull request's title, body and changed files.
    const reviewRun = summaryPrompt([
      said(
        "u1",
        "user",
        [
          '<pull_request number="7" author="x" head="y">',
          "Title: SECRET PR TITLE",
          "<body>",
          "SECRET PR BODY",
          "</body>",
          "<files>",
          "SECRET FILE",
          "</files>",
          "</pull_request>",
        ].join("\n"),
      ),
      said("a1", "assistant", "I read the pull request."),
      said("u2", "user", "Carry on."),
    ]);
    expect(reviewRun).not.toContain("SECRET PR TITLE");
    expect(reviewRun).not.toContain("SECRET PR BODY");
    expect(reviewRun).not.toContain("SECRET FILE");
    expect(reviewRun).toContain("[wrapped data omitted: pull_request, body, files]");
  });

  it("asks for a summary body, and for an update when there is a previous one", () => {
    expect(summaryPrompt(messages)).toContain("## Current State");
    expect(summaryPrompt(messages)).not.toContain("PREVIOUS SUMMARY");
    const update = summaryPrompt(messages, "The earlier summary.");
    expect(update).toContain("PREVIOUS SUMMARY");
    expect(update).toContain("The earlier summary.");
  });
});

describe("summarizeRange", () => {
  it("summarizes nothing when the whole conversation fits the budget", () => {
    const messages = [
      said("u1", "user", "hello"),
      said("a1", "assistant", "hi"),
      said("u2", "user", "next"),
    ];
    expect(summarizeRange(messages)).toBeNull();
    expect(summarizeRange(messages.slice(0, KEEP_RECENT_MESSAGES))).toBeNull();
  });

  it("keeps the turn's own prompt and the newest message verbatim", () => {
    const messages = [
      said("u1", "user", "x".repeat(4000)),
      said("a1", "assistant", "y".repeat(4000)),
      said("u2", "user", "the turn's prompt"),
    ];
    // Everything before the turn's prompt is summarized, whatever the budget leaves over.
    expect(summarizeRange(messages, 100)).toEqual({ start: 0, end: 2 });
    // A tool result after the prompt is the newest message: it stays, and so does the prompt.
    const withTool = [...messages, called("a2", "assistant", "run_command", { command: "ls" })];
    expect(summarizeRange(withTool, 100)).toEqual({ start: 0, end: 2 });
  });

  it("summarizes an older overlay's turns, not the overlay itself", () => {
    const messages = [
      overlay("1", "The earlier summary."),
      said("a1", "assistant", "y".repeat(4000)),
      said("a2", "assistant", "z".repeat(4000)),
      said("u2", "user", "the turn's prompt"),
    ];
    expect(summarizeRange(messages, 100)).toEqual({ start: 1, end: 3 });
  });
});

describe("createCompaction", () => {
  const history: SessionMessage[] = [
    said("u1", "user", `the first turn: ${"x".repeat(4000)}`),
    said("a1", "assistant", "the first answer"),
    called("a2", "assistant", "run_command", { command: "ls" }),
    said("u2", "user", "the turn's prompt"),
  ];

  it("stores the summary over the messages it summarized", async () => {
    const prompts: string[] = [];
    const compact = createCompaction({
      summarize: async (prompt) => {
        prompts.push(prompt);
        return "A summary of the start.";
      },
      keepRecentTokens: 1,
    });
    expect(await compact(history)).toEqual({
      fromMessageId: "u1",
      toMessageId: "a2",
      summary: "A summary of the start.",
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("the first answer");
    // The turn's own prompt is not summarized: the re-run turn reads it as it is.
    expect(prompts[0]).not.toContain("the turn's prompt");
  });

  it("updates the previous summary instead of dropping it", async () => {
    const prompts: string[] = [];
    const compact = createCompaction({
      summarize: async (prompt) => {
        prompts.push(prompt);
        return "A longer summary.";
      },
      keepRecentTokens: 1,
    });
    const messages = [
      overlay("1", "The earlier summary."),
      said("a1", "assistant", `the first answer: ${"y".repeat(4000)}`),
      said("a2", "assistant", "z".repeat(4000)),
      said("u2", "user", "the turn's prompt"),
    ];
    expect(await compact(messages)).toMatchObject({ fromMessageId: "a1" });
    expect(prompts[0]).toContain("PREVIOUS SUMMARY");
    expect(prompts[0]).toContain("The earlier summary.");
  });

  it("compacts nothing when there is nothing to summarize, or no summary", async () => {
    const blank = createCompaction({ summarize: async () => "  ", keepRecentTokens: 1 });
    expect(await blank(history)).toBeNull();
    const nothing = createCompaction({ summarize: async () => "A summary." });
    expect(await nothing([said("u1", "user", "hello"), said("a1", "assistant", "hi")])).toBeNull();
  });
});

describe("a loaded skill", () => {
  /**
   * A message that called `load_skill` for `name` and read `body`, beside a second tool call: the
   * sessions library keeps each tool call and its answer as one part of the message.
   */
  function loadedSkill(id: string, name: string, body: string): SessionMessage {
    return {
      id,
      role: "assistant",
      parts: [
        {
          type: "tool-load_skill",
          toolCallId: `call-${id}`,
          state: "output-available",
          input: { name },
          output: `<skill name="${name}">\n${body}\n</skill>`,
        },
        {
          type: "tool-run_command",
          toolCallId: `call-${id}-read`,
          state: "output-available",
          input: { command: "ls" },
          output: "a.ts\nb.ts",
        },
      ],
    };
  }

  it("replaces a load's text with a note, and keeps the message's other tool calls", () => {
    const prompt = summaryPrompt([
      said("m0", "user", "Do the work."),
      loadedSkill("m1", "lint", "SECRET SKILL BODY"),
    ]);
    expect(prompt).toContain("skill `lint` was loaded");
    expect(prompt).not.toContain("SECRET SKILL BODY");
    expect(prompt).not.toContain("<skill");
    // The other tool call of the same message is still there, with its output.
    expect(prompt).toContain("[Tool: run_command]");
    expect(prompt).toContain("a.ts");
  });

  it("does not protect the message that read it, since the answer is a tool's output", () => {
    expect(isProtectedMessage(loadedSkill("m1", "lint", "SECRET SKILL BODY"))).toBe(false);
  });

  it("registers the index's own tag, so a summary names it and never repeats it", () => {
    expect(WRAPPED_TAGS).toContain("skills");
    expect(wrappedTags(said("m", "user", "<skills>\n- lint: Run it.\n</skills>"))).toEqual([
      "skills",
    ]);
  });

  it("tells the summarizer that a skill can be loaded again", () => {
    expect(summaryPrompt([said("m", "user", "Do the work.")])).toContain(
      "can call `load_skill` again",
    );
  });
});

describe("the repository's guides", () => {
  it("are named in a summary, without their text, and the tool's own output stays", () => {
    const prompt = summaryPrompt([
      said("m0", "user", "Do the work."),
      {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "tool-run_command",
            toolCallId: "call-m1",
            state: "output-available",
            input: { command: "ls" },
            output: {
              exitCode: 0,
              stdout: "a.ts",
              stderr: "",
              repository_guides: { guides: [{ path: "AGENTS.md", text: "SECRET GUIDE" }] },
            },
          },
        ],
      },
    ]);
    expect(prompt).toContain("a.ts");
    expect(prompt).toContain("[repository guides omitted: AGENTS.md]");
    expect(prompt).not.toContain("SECRET GUIDE");
  });
});

describe("the captain's prompt", () => {
  it("is data a summary never repeats, whatever the turn read", () => {
    const prompt = said(
      "m",
      "user",
      answerPrompt({
        repo: "oxc-project/oxc-factory",
        headSha: "c".repeat(40),
        request: {
          comment: 900,
          author: "alice",
          text: "is #12 solved?",
          subject: { kind: "issue", number: 7 },
        },
        thread: {
          kind: "issue",
          number: 7,
          title: "A crash",
          author: "bob",
          state: "open",
          body: "It crashes.",
          comments: [],
        },
        linked: [],
        record: [],
        skill: "Answer it.",
        steps: 60,
      }),
    );
    // Every tag the answer prompt wraps is registered, so a summary names each one instead of
    // repeating the request, the thread, the linked items, the record or the skill.
    expect(wrappedTags(prompt)).toEqual([
      "request",
      "issue",
      "body",
      "comments",
      "linked",
      "record",
      "skill",
    ]);
    expect(isProtectedMessage(prompt)).toBe(true);
  });
});
