import { describe, expect, test } from "vite-plus/test";
import {
  MAX_TOOL_CALL_NUDGES,
  TOOL_CALL_NUDGE,
  nudgedPrompt,
  requiredToolCallMiddleware,
} from "./tool-choice.ts";

const USAGE = {
  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};

function finish(unified: string) {
  return { type: "finish", usage: USAGE, finishReason: { unified, raw: unified } };
}

function streamOf(parts: unknown[]) {
  return {
    stream: new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

const TEXT = [
  { type: "stream-start", warnings: [] },
  { type: "text-start", id: "0" },
  { type: "text-delta", id: "0", delta: "I will now continue." },
  { type: "text-end", id: "0" },
  finish("stop"),
];
const TOOL_CALL = [
  { type: "stream-start", warnings: [] },
  { type: "tool-call", toolCallId: "c1", toolName: "run_command", input: "{}" },
  finish("tool-calls"),
];

const PROMPT = [{ role: "user", content: [{ type: "text", text: "Build the task." }] }];

/** Runs the middleware over a first call and the calls it makes of the inner model. */
async function run(toolChoice: unknown, first: unknown[], retries: unknown[][]) {
  const prompts: unknown[] = [];
  const nudges: unknown[] = [];
  const model = {
    doStream: async (params: { prompt: unknown }) => {
      prompts.push(params.prompt);
      const next = retries.shift();
      if (!next) throw new Error("no more scripted calls");
      return streamOf(next);
    },
  };
  const result = await requiredToolCallMiddleware((...args) => nudges.push(args)).wrapStream!({
    doStream: async () => streamOf(first),
    params: { prompt: PROMPT, toolChoice },
    model,
  } as never);
  const seen: { type: string }[] = [];
  for await (const part of result.stream as ReadableStream<{ type: string }>) seen.push(part);
  return { seen, prompts, nudges };
}

describe("requiredToolCallMiddleware", () => {
  test("asks again when a required tool call was answered in text, and streams the retry after it", async () => {
    const { seen, prompts, nudges } = await run({ type: "required" }, TEXT, [TOOL_CALL]);
    expect(nudges).toEqual([[1, "stop"]]);
    expect(seen.map((part) => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-end",
      "tool-call",
      "finish",
    ]);
    expect(prompts).toEqual([nudgedPrompt(PROMPT as never, "I will now continue.")]);
  });

  test("gives up after its nudges and passes the last text answer on", async () => {
    const retries = Array.from({ length: MAX_TOOL_CALL_NUDGES }, () => TEXT);
    const { seen, prompts } = await run({ type: "required" }, TEXT, retries);
    expect(prompts).toHaveLength(MAX_TOOL_CALL_NUDGES);
    expect(seen.filter((part) => part.type === "finish")).toEqual([finish("stop")]);
    expect(seen.filter((part) => part.type === "stream-start")).toHaveLength(1);
  });

  test("passes on a tool call, a length cut, or a call that requires no tool, as it is", async () => {
    for (const [toolChoice, parts] of [
      [{ type: "required" }, TOOL_CALL],
      [{ type: "required" }, [...TEXT.slice(0, -1), finish("length")]],
      [{ type: "required" }, [...TEXT.slice(0, -1), finish("error")]],
      [{ type: "auto" }, TEXT],
      [undefined, TEXT],
    ] as const) {
      const { seen, prompts } = await run(toolChoice, [...parts], []);
      expect(seen).toEqual(parts);
      expect(prompts).toEqual([]);
    }
  });
});

describe("nudgedPrompt", () => {
  test("adds the text answer and the nudge, or only the nudge when there was no text", () => {
    const nudge = { role: "user", content: [{ type: "text", text: TOOL_CALL_NUDGE }] };
    expect(nudgedPrompt(PROMPT as never, "Done.")).toEqual([
      ...PROMPT,
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
      nudge,
    ]);
    expect(nudgedPrompt(PROMPT as never, "  ")).toEqual([...PROMPT, nudge]);
  });
});
