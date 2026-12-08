import { describe, expect, test } from "vite-plus/test";
import { DEEPSEEK_V4_1_FLASH, GLM_5_3, modelCallMiddleware, servedModel } from "./model.ts";
import type { ModelCall } from "./turn-metrics.ts";

describe("servedModel", () => {
  test("reads the model that answered from the Cloudflare metadata", () => {
    expect(servedModel({ cloudflare: { model: DEEPSEEK_V4_1_FLASH, gateway: "default" } })).toBe(
      DEEPSEEK_V4_1_FLASH,
    );
  });

  test("is null without it", () => {
    expect(servedModel(undefined)).toBeNull();
    expect(servedModel({})).toBeNull();
    expect(servedModel({ cloudflare: null })).toBeNull();
    expect(servedModel({ cloudflare: { model: 1 } })).toBeNull();
  });
});

function streamOf(parts: unknown[]) {
  return async () => ({
    stream: new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  });
}

async function drain(stream: unknown): Promise<unknown[]> {
  const seen: unknown[] = [];
  for await (const part of stream as ReadableStream<unknown>) seen.push(part);
  return seen;
}

const USAGE = {
  inputTokens: { total: 1200, noCache: 1200, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 80, text: 80, reasoning: 0 },
};

function observe() {
  const served: (string | null)[] = [];
  const calls: ModelCall[] = [];
  const middleware = modelCallMiddleware({
    onServed: (model) => served.push(model),
    onCall: (call) => calls.push(call),
  });
  return { served, calls, middleware };
}

describe("modelCallMiddleware", () => {
  test("reports a stream's model, usage and finish reason once, and passes every part on", async () => {
    const { served, calls, middleware } = observe();
    const parts = [
      { type: "stream-start", warnings: [] },
      { type: "text-delta", id: "0", delta: "hi" },
      {
        type: "finish",
        usage: USAGE,
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        providerMetadata: { cloudflare: { model: GLM_5_3 } },
      },
    ];
    // Only the parts of the middleware's arguments that it reads.
    const result = await middleware.wrapStream!({ doStream: streamOf(parts) } as never);
    expect(await drain(result.stream)).toEqual(parts);
    expect(served).toEqual([GLM_5_3]);
    expect(calls).toEqual([
      {
        kind: "answered",
        model: GLM_5_3,
        inputTokens: 1200,
        outputTokens: 80,
        finishReason: "tool-calls",
      },
    ]);
  });

  test("reports a stream's error part as the failed call, and still the model a finish names", async () => {
    const { served, calls, middleware } = observe();
    const error = { name: "AI_APICallError", statusCode: 429 };
    const finish = {
      type: "finish",
      usage: USAGE,
      providerMetadata: { cloudflare: { model: DEEPSEEK_V4_1_FLASH } },
    };
    const result = await middleware.wrapStream!({
      doStream: streamOf([{ type: "error", error }, finish]),
    } as never);
    await drain(result.stream);
    expect(calls).toEqual([{ kind: "failed", failure: { kind: "model-http", status: 429 } }]);
    expect(served).toEqual([DEEPSEEK_V4_1_FLASH]);
  });

  test("reports a finish on the provider's error as a failed call", async () => {
    const { calls, middleware } = observe();
    const result = await middleware.wrapStream!({
      doStream: streamOf([{ type: "finish", usage: USAGE, finishReason: { unified: "error" } }]),
    } as never);
    await drain(result.stream);
    expect(calls).toEqual([{ kind: "failed", failure: { kind: "model" } }]);
  });

  test("reports a stream that ends without a finish part", async () => {
    const { calls, middleware } = observe();
    const result = await middleware.wrapStream!({
      doStream: streamOf([{ type: "text-delta", id: "0", delta: "hi" }]),
    } as never);
    await drain(result.stream);
    expect(calls).toEqual([{ kind: "failed", failure: { kind: "model" } }]);
  });

  test("reports a stream that fails mid-read, and throws it on", async () => {
    const { calls, middleware } = observe();
    const error = Object.assign(new Error("stalled"), { name: "ChatStreamStalledError" });
    const doStream = async () => ({
      stream: new ReadableStream({
        pull() {
          throw error;
        },
      }),
    });
    const result = await middleware.wrapStream!({ doStream } as never);
    await expect(drain(result.stream)).rejects.toBe(error);
    expect(calls).toEqual([{ kind: "failed", failure: { kind: "stalled" } }]);
  });

  test("reports a cancelled stream and cancels the model's", async () => {
    const { calls, middleware } = observe();
    let cancelled: unknown;
    const doStream = async () => ({
      stream: new ReadableStream({
        cancel(reason) {
          cancelled = reason;
        },
      }),
    });
    const result = await middleware.wrapStream!({ doStream } as never);
    const reason = Object.assign(new Error("stalled"), { name: "StreamStalledError" });
    await (result.stream as ReadableStream).cancel(reason);
    expect(cancelled).toBe(reason);
    expect(calls).toEqual([{ kind: "failed", failure: { kind: "stalled" } }]);
  });

  test("reports a call that throws, and throws it on", async () => {
    const { calls, middleware } = observe();
    const error = Object.assign(new Error("busy"), { name: "CloudflareAIError", status: 503 });
    const doStream = async () => {
      throw error;
    };
    await expect(middleware.wrapStream!({ doStream } as never)).rejects.toBe(error);
    expect(calls).toEqual([{ kind: "failed", failure: { kind: "model-http", status: 503 } }]);
  });

  test("reports a generated result, with no usage as unknown counts", async () => {
    const { served, calls, middleware } = observe();
    const doGenerate = async () => ({
      providerMetadata: { cloudflare: { model: DEEPSEEK_V4_1_FLASH } },
      finishReason: { unified: "stop", raw: "stop" },
    });
    await middleware.wrapGenerate!({ doGenerate } as never);
    expect(served).toEqual([DEEPSEEK_V4_1_FLASH]);
    expect(calls).toEqual([
      {
        kind: "answered",
        model: DEEPSEEK_V4_1_FLASH,
        inputTokens: undefined,
        outputTokens: undefined,
        finishReason: "stop",
      },
    ]);
  });
});
