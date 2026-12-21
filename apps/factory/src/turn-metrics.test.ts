import { expect, test } from "vite-plus/test";
import {
  MAX_CALL_FAILURES,
  addCall,
  addSkillLoad,
  addToolCall,
  startTurn,
  turnEndFields,
} from "./turn-metrics.ts";

const answered = (model: string | null, inputTokens?: number, outputTokens?: number) =>
  ({ kind: "answered", model, inputTokens, outputTokens, finishReason: "tool-calls" }) as const;

test("sums a turn's calls, tokens and tools, and keeps the peak prompt", () => {
  const metrics = startTurn(1_000);
  addCall(metrics, answered("glm", 1_000, 50));
  addCall(metrics, { kind: "failed", failure: { kind: "model-http", status: 429 } });
  addCall(metrics, answered("deepseek", 4_000, 20));
  addCall(metrics, { ...answered("glm", 3_000, 10), finishReason: "stop" });
  addToolCall(metrics, true);
  addToolCall(metrics, false);
  addSkillLoad(metrics, "lint");
  expect(turnEndFields(metrics, 61_000, "completed")).toEqual({
    outcome: "completed",
    durationMs: 60_000,
    calls: 4,
    failedCalls: 1,
    callFailures: ["model-http 429"],
    inputTokens: 8_000,
    outputTokens: 80,
    maxInputTokens: 4_000,
    callsWithoutUsage: 0,
    finishReason: "stop",
    models: ["glm", "deepseek"],
    toolCalls: 2,
    toolCallsThrown: 1,
    skillsLoaded: ["lint"],
  });
});

test("names each skill a turn loaded once, and starts a turn with none", () => {
  const metrics = startTurn(0);
  expect(turnEndFields(metrics, 0, "completed").skillsLoaded).toEqual([]);
  addSkillLoad(metrics, "lint");
  addSkillLoad(metrics, "lint");
  addSkillLoad(metrics, "docs");
  expect(turnEndFields(metrics, 0, "completed").skillsLoaded).toEqual(["lint", "docs"]);
});

test("counts calls without usage, and caps the failures it names", () => {
  const metrics = startTurn(0);
  addCall(metrics, answered(null));
  for (let i = 0; i < MAX_CALL_FAILURES + 2; i++) {
    addCall(metrics, { kind: "failed", failure: { kind: "stalled" } });
  }
  const fields = turnEndFields(metrics, 0, "error");
  expect(fields.callsWithoutUsage).toBe(1);
  expect(fields.models).toEqual([]);
  expect(fields.failedCalls).toBe(MAX_CALL_FAILURES + 2);
  expect(fields.callFailures).toHaveLength(MAX_CALL_FAILURES);
});
