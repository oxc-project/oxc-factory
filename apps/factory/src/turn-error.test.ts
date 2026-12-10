import { describe, expect, it } from "vite-plus/test";
import {
  TRANSIENT_BACKOFF_MS,
  TRANSIENT_RETRIES,
  classifyTurnError,
  isTransient,
  parseTurnFailure,
} from "./turn-error.ts";

const named = (name: string, fields: Record<string, unknown> = {}, message = "x") =>
  Object.assign(new Error(message), { name, ...fields });

describe("classifyTurnError", () => {
  it("reads a model error's HTTP status, through a spent retry", () => {
    expect(classifyTurnError(named("CloudflareAIError", { status: 529, statusCode: 529 }))).toEqual(
      { kind: "model-http", status: 529 },
    );
    expect(classifyTurnError(named("AI_APICallError", { statusCode: 400 }))).toEqual({
      kind: "model-http",
      status: 400,
    });
    expect(
      classifyTurnError(
        named("AI_RetryError", { lastError: named("AI_APICallError", { statusCode: 503 }) }),
      ),
    ).toEqual({ kind: "model-http", status: 503 });
    // A status that is not an integer HTTP status is no status.
    expect(classifyTurnError(named("CloudflareAIError", { status: "529" }))).toEqual({
      kind: "model",
    });
    expect(classifyTurnError(named("CloudflareAIError", { status: 99.5 }))).toEqual({
      kind: "model",
    });
    // Another error's status is not a model's.
    expect(classifyTurnError(named("HttpError", { status: 500 }))).toEqual({ kind: "other" });
  });

  it("matches Think's fixed sentences whole", () => {
    expect(
      classifyTurnError(new Error("Model ended the turn without calling the final_answer tool")),
    ).toEqual({ kind: "no-output" });
    expect(
      classifyTurnError("Model ended the turn without calling the final_answer tool. Also: x"),
    ).toEqual({ kind: "other" });
    expect(
      classifyTurnError(
        new Error("Structured output is 2000000 bytes; a workflow event holds at most 1044480"),
      ),
    ).toEqual({ kind: "output-too-large" });
    expect(
      classifyTurnError(new Error("Submission was interrupted after messages were applied.")),
    ).toEqual({ kind: "interrupted" });
    expect(classifyTurnError(named("ChatStreamStalledError"))).toEqual({ kind: "stalled" });
    expect(
      classifyTurnError(named("Error", { cause: named("ChatStreamStalledError") }, "wrapped")),
    ).toEqual({ kind: "stalled" });
    expect(
      classifyTurnError(
        "Chat stream stalled: no activity for 90000ms; the turn was aborted by the stall watchdog.",
      ),
    ).toEqual({ kind: "stalled" });
    expect(
      classifyTurnError(
        new Error("Submission was interrupted and automatic continuation was declined."),
      ),
    ).toEqual({ kind: "interrupted" });
    expect(classifyTurnError(new Error("anything else"))).toEqual({ kind: "other" });
    expect(classifyTurnError(null)).toEqual({ kind: "other" });
  });

  it("takes a Workers AI 413 as the context overflow it is", () => {
    for (const name of ["CloudflareAIError", "AI_APICallError"]) {
      const failure = classifyTurnError(named(name, { statusCode: 413 }));
      expect(failure).toEqual({ kind: "context-overflow" });
      // An overflow is not a resume: Think compacts and re-runs the turn instead.
      expect(isTransient(failure)).toBe(false);
    }
    // Whichever of the two fields carries the status, and through a spent retry.
    expect(classifyTurnError(named("CloudflareAIError", { status: 413 }))).toEqual({
      kind: "context-overflow",
    });
    expect(
      classifyTurnError(
        named("AI_RetryError", { lastError: named("AI_APICallError", { statusCode: 413 }) }),
      ),
    ).toEqual({ kind: "context-overflow" });
  });

  it("takes Think's context-overflow classification", () => {
    expect(classifyTurnError("Context window exceeded.", "context_overflow")).toEqual({
      kind: "context-overflow",
    });
  });
});

describe("parseTurnFailure", () => {
  it("accepts only known kinds and integer statuses", () => {
    expect(parseTurnFailure({ kind: "model-http", status: 529, runId: "r" })).toEqual({
      kind: "model-http",
      status: 529,
    });
    expect(parseTurnFailure({ kind: "no-output", extra: "text" })).toEqual({ kind: "no-output" });
    expect(parseTurnFailure({ kind: "model-http", status: 529.5 })).toBeNull();
    expect(parseTurnFailure({ kind: "model-http", status: 42 })).toBeNull();
    expect(parseTurnFailure({ kind: "model-http" })).toBeNull();
    expect(parseTurnFailure({ kind: "the model said hi" })).toBeNull();
    expect(parseTurnFailure({ kind: "toString" })).toBeNull();
    expect(parseTurnFailure("no-output")).toBeNull();
    expect(parseTurnFailure(null)).toBeNull();
  });
});

describe("isTransient", () => {
  it("resumes rate limits, timeouts, server errors, stalls and interruptions", () => {
    for (const status of [408, 429, 500, 502, 503, 504, 520, 524, 529]) {
      expect(isTransient({ kind: "model-http", status })).toBe(true);
    }
    expect(isTransient({ kind: "model" })).toBe(true);
    expect(isTransient({ kind: "stalled" })).toBe(true);
    expect(isTransient({ kind: "interrupted" })).toBe(true);
  });

  it("lets a failure a resume would repeat stand", () => {
    for (const status of [400, 401, 403, 404, 413, 422, 501, 505]) {
      expect(isTransient({ kind: "model-http", status })).toBe(false);
    }
    for (const kind of ["context-overflow", "no-output", "output-too-large", "other"] as const) {
      expect(isTransient({ kind })).toBe(false);
    }
    expect(isTransient(null)).toBe(false);
  });

  it("has a wait for every resume", () => {
    expect(TRANSIENT_BACKOFF_MS).toHaveLength(TRANSIENT_RETRIES);
  });
});
