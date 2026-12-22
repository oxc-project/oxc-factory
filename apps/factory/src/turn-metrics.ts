/**
 * What each agent turn did, for its `turn-end` log: how long it took, how many model calls it
 * made and how they ended, the tokens in and out, the largest prompt (the context size at its
 * peak), the models that answered, its tool calls and those that threw, and the skills it loaded.
 * Pure, so it is unit-tested; `SandboxAgent` feeds it from its model middleware
 * (`modelCallMiddleware()`) and Think's tool hook, and logs it when the turn ends.
 */
import type { TurnFailure } from "./turn-error.ts";

/** One model call as the middleware saw it end: answered, or failed. */
export type ModelCall =
  | {
      kind: "answered";
      /** The model that answered (`servedModel()`), or null when the metadata names none. */
      model: string | null;
      inputTokens: number | undefined;
      outputTokens: number | undefined;
      /** The AI SDK's unified finish reason: `stop`, `tool-calls`, `length`, ... */
      finishReason: string | undefined;
    }
  | { kind: "failed"; failure: TurnFailure };

export interface TurnMetrics {
  startedAt: number;
  calls: number;
  failedCalls: number;
  /** Each failed call's kind (with its HTTP status for `model-http`), oldest first, capped. */
  callFailures: string[];
  inputTokens: number;
  outputTokens: number;
  /** The largest prompt of any call, in tokens: how full the context got. */
  maxInputTokens: number;
  /** Calls whose usage named no token counts, so the sums above undercount. */
  callsWithoutUsage: number;
  /** The last answered call's finish reason. */
  finishReason: string | null;
  /** Every model that answered, in the order each first did. */
  models: string[];
  toolCalls: number;
  /** Tool calls that threw. A tool's own failure it returns as output (a command's exit code, a
   * fetch's HTTP status) is not one. */
  toolCallsThrown: number;
  /** The skills this turn loaded with `activate_skill`, by name, oldest first. */
  skillsLoaded: string[];
}

/** How many failed calls a turn's log names one by one. */
export const MAX_CALL_FAILURES = 10;

export function startTurn(now: number): TurnMetrics {
  return {
    startedAt: now,
    calls: 0,
    failedCalls: 0,
    callFailures: [],
    inputTokens: 0,
    outputTokens: 0,
    maxInputTokens: 0,
    callsWithoutUsage: 0,
    finishReason: null,
    models: [],
    toolCalls: 0,
    toolCallsThrown: 0,
    skillsLoaded: [],
  };
}

function count(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Adds a model call to the turn. */
export function addCall(metrics: TurnMetrics, call: ModelCall): void {
  metrics.calls += 1;
  if (call.kind === "failed") {
    metrics.failedCalls += 1;
    if (metrics.callFailures.length < MAX_CALL_FAILURES) {
      const { failure } = call;
      metrics.callFailures.push(
        failure.kind === "model-http" ? `${failure.kind} ${failure.status}` : failure.kind,
      );
    }
    return;
  }
  const input = count(call.inputTokens);
  const output = count(call.outputTokens);
  if (input === null || output === null) metrics.callsWithoutUsage += 1;
  metrics.inputTokens += input ?? 0;
  metrics.outputTokens += output ?? 0;
  metrics.maxInputTokens = Math.max(metrics.maxInputTokens, input ?? 0);
  metrics.finishReason = call.finishReason ?? null;
  if (call.model !== null && !metrics.models.includes(call.model)) metrics.models.push(call.model);
}

/** Adds a tool call to the turn. */
export function addToolCall(metrics: TurnMetrics, succeeded: boolean): void {
  metrics.toolCalls += 1;
  if (!succeeded) metrics.toolCallsThrown += 1;
}

/** Adds a skill the turn loaded with `activate_skill`, for `skillsLoaded`. */
export function addSkillLoad(metrics: TurnMetrics, name: string): void {
  if (!metrics.skillsLoaded.includes(name)) metrics.skillsLoaded.push(name);
}

/** How a turn ended, as Think reports it to `onChatResponse()`. */
export type TurnOutcome = "completed" | "error" | "aborted";

/** The `turn-end` log's fields. */
export function turnEndFields(metrics: TurnMetrics, now: number, outcome: TurnOutcome) {
  const { startedAt: _startedAt, ...fields } = metrics;
  return { outcome, durationMs: Math.max(0, now - metrics.startedAt), ...fields };
}
