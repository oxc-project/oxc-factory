import type { SessionMessage } from "agents/sessions";
import { describe, expect, it } from "vite-plus/test";
import {
  KEEP_RECENT_MESSAGES,
  createCompaction,
  estimateTokens,
  isCompactionMessage,
  isProtectedMessage,
  summarizeRange,
  summaryPrompt,
  wrappedTag,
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
  it("finds the tag a prompt wrapped its data in", () => {
    expect(wrappedTag(said("m", "user", "Read this.\n<plan>\nA plan.\n</plan>"))).toBe("plan");
    expect(wrappedTag(said("m", "user", '<issue number="7" author="x">'))).toBe("issue");
    expect(wrappedTag(said("m", "user", '<task id="t01">'))).toBe("task");
    expect(wrappedTag(said("m", "user", "<review>"))).toBe("review");
    expect(wrappedTag(said("m", "user", "no wrappers here"))).toBeNull();
    // Only the factory's own tags count: a word that starts like one is not one.
    expect(wrappedTag(said("m", "user", "<planning> <taskforce>"))).toBeNull();
    expect(wrappedTag(said("m", "user", "&lt;plan&gt;"))).toBeNull();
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
