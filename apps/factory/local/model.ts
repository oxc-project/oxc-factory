import { stepCountIs, streamText, tool } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { expect, vi } from "vite-plus/test";
import type { ZodType } from "zod";
import type { SandboxAgent } from "../src/sandbox-agent.ts";

interface Reply {
  tool: string;
  input: unknown;
}

export const finalAnswer = (input: unknown): Reply => ({ tool: "think_final_answer", input });

/** Local replacement for the durable Think turn. Only the AI SDK provider replies are scripted. */
export function localStep(
  agent: SandboxAgent,
  replies: readonly Reply[],
  checkPrompt: (prompt: string) => void,
) {
  return {
    do: (_name: string, configOrCall: unknown, call?: () => unknown) =>
      Promise.resolve((call ?? (configOrCall as () => unknown))()),
    reportComplete: vi.fn(),
    async prompt(_name: string, { prompt, output }: { prompt: string; output: ZodType }) {
      checkPrompt(prompt);
      let index = 0;
      let report: unknown;
      const model = new MockLanguageModelV4({
        doStream: async () => {
          const reply = replies[index++];
          if (!reply) throw new Error("The agent requested an unexpected model turn");
          return {
            stream: convertArrayToReadableStream([
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: `tool-${index}`,
                toolName: reply.tool,
                input: JSON.stringify(reply.input),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: {
                  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 0, text: 0, reasoning: 0 },
                },
              },
            ]),
          };
        },
      });
      const turn = streamText({
        model,
        prompt,
        tools: {
          ...agent.getTools(),
          think_final_answer: tool({
            inputSchema: output,
            execute: (value) => {
              report = value;
            },
          }),
        },
        maxRetries: 0,
        stopWhen: stepCountIs(replies.length),
      });
      const steps = await turn.steps;
      expect(index).toBe(replies.length);
      for (const { content } of steps) {
        expect(content.filter((part) => part.type === "tool-error")).toEqual([]);
      }
      return output.parse(report);
    },
  };
}
