/** A model that runs one command and then hands in the report a test wrote for it. */
import { MockLanguageModelV4 } from "ai/test";
import type { AgentName } from "../../src/core/types.ts";
import type { World } from "./world.ts";

type Stream = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"];
type Part = Stream extends ReadableStream<infer P> ? P : never;

export function fakeModel(world: World, agent: AgentName): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const text = JSON.stringify(prompt);
      world.prompts.push({ agent, text });
      const first = !prompt.some((message) => message.role === "tool");
      const queue = world.reports[agent] ?? [];
      const report = queue.length > 1 ? (first ? queue[0] : queue.shift()) : queue[0];
      if (report === undefined) throw new Error(`No report is scripted for ${agent}`);
      const call = first
        ? { toolName: "run_command", input: JSON.stringify({ command: "echo looking" }) }
        : { toolName: "think_final_answer", input: JSON.stringify(report) };
      const parts: Part[] = [
        { type: "stream-start", warnings: [] },
        { type: "tool-call", toolCallId: crypto.randomUUID(), ...call },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: {
            inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 100, text: 100, reasoning: 0 },
          },
        },
      ];
      const stream = new ReadableStream<Part>({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      });
      return { stream: stream as Stream };
    },
  });
}
