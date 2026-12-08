import { describe, expect, test } from "vite-plus/test";
import { DEEPSEEK_V4_1_FLASH, GLM_5_3, servedModel, servedModelMiddleware } from "./model.ts";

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

describe("servedModelMiddleware", () => {
  test("reports a stream's model from its finish part and passes every part on", async () => {
    const served: (string | null)[] = [];
    const middleware = servedModelMiddleware((model) => served.push(model));
    const parts = [
      { type: "stream-start", warnings: [] },
      { type: "text-delta", id: "0", delta: "hi" },
      { type: "finish", providerMetadata: { cloudflare: { model: GLM_5_3 } } },
    ];
    const doStream = async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    });
    // Only the parts of the middleware's arguments that it reads.
    const result = await middleware.wrapStream!({ doStream } as never);
    const seen: unknown[] = [];
    for await (const part of result.stream as ReadableStream<unknown>) seen.push(part);
    expect(seen).toEqual(parts);
    expect(served).toEqual([GLM_5_3]);
  });

  test("reports a generated result's model", async () => {
    const served: (string | null)[] = [];
    const middleware = servedModelMiddleware((model) => served.push(model));
    const doGenerate = async () => ({
      providerMetadata: { cloudflare: { model: DEEPSEEK_V4_1_FLASH } },
    });
    await middleware.wrapGenerate!({ doGenerate } as never);
    expect(served).toEqual([DEEPSEEK_V4_1_FLASH]);
  });
});
