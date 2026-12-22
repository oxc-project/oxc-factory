import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import {
  aiAccess,
  BUILD_MODELS,
  chooseModels,
  DEEPSEEK_V4_1_FLASH,
  DEFAULT_MODELS,
  fallbackFirst,
  GLM_5_3,
  MAX_MODELS_BYTES,
  modelCallMiddleware,
  MODELS_PATH,
  parseFactoryModels,
  parseRepositoryModels,
  resolveModels,
  servedModel,
  type ModelInputs,
} from "./model.ts";
import type { ModelCall } from "./turn-metrics.ts";

describe("aiAccess", () => {
  const binding = { run: () => undefined } as unknown as Ai;

  test("uses the AI binding when one is bound, even beside account credentials", () => {
    expect(aiAccess({ AI: binding })).toEqual({ binding });
    expect(
      aiAccess({ AI: binding, AI_GATEWAY_ACCOUNT_ID: "a", AI_GATEWAY_API_TOKEN: "t" }),
    ).toEqual({ binding });
  });

  test("falls back to an account id and token without a binding", () => {
    expect(aiAccess({ AI_GATEWAY_ACCOUNT_ID: "a", AI_GATEWAY_API_TOKEN: "t" })).toEqual({
      accountId: "a",
      apiToken: "t",
    });
  });

  test("refuses with a reason when neither is set", () => {
    expect(() => aiAccess({})).toThrow(/bind AI/);
    expect(() => aiAccess({ AI_GATEWAY_ACCOUNT_ID: "a" })).toThrow(/bind AI/);
  });
});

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

/** A model neither code default names, for the allowlist's refusals. */
const OTHER_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/** The `FACTORY_MODELS` the Worker binds: the build agent's pair, a default, and the allowlist. */
const FACTORY = JSON.stringify({
  agents: { build: { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 } },
  default: DEFAULT_MODELS,
  allow: [GLM_5_3, DEEPSEEK_V4_1_FLASH],
});

/** The plan agent's inputs, overridable: the code default, the factory's text, and no file. */
function inputs(overrides: Partial<ModelInputs> = {}): ModelInputs {
  return { agent: "plan", code: DEFAULT_MODELS, factory: FACTORY, repository: null, ...overrides };
}

/** The entries `console.log` and `console.warn` got, as the factory logs them. */
function captureLogs() {
  const info: Record<string, unknown>[] = [];
  const warn: Record<string, unknown>[] = [];
  vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
    info.push(entry as Record<string, unknown>);
  });
  vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
    warn.push(entry as Record<string, unknown>);
  });
  return { info, warn };
}

describe("parseFactoryModels", () => {
  test("is an error when the binding is absent or empty, so the code defaults apply", () => {
    expect(parseFactoryModels(undefined)).toEqual({
      ok: false,
      error: "FACTORY_MODELS is not set",
    });
    expect(parseFactoryModels("")).toEqual({ ok: false, error: "FACTORY_MODELS is not set" });
    expect(parseFactoryModels("  \n")).toEqual({ ok: false, error: "FACTORY_MODELS is not set" });
  });

  test("is an error when the text is not the JSON it asks for", () => {
    expect(parseFactoryModels("{")).toMatchObject({ ok: false });
    expect(parseFactoryModels('{"default": "glm"}')).toMatchObject({ ok: false });
    expect(
      parseFactoryModels('{"agents": {"reviewer": {"primary": "a", "fallback": "b"}}}'),
    ).toMatchObject({ ok: false, error: expect.stringContaining('"reviewer" is not an agent') });
  });

  test("parses each agent's pair, the default and the allowlist", () => {
    expect(parseFactoryModels(FACTORY)).toEqual({
      ok: true,
      models: {
        agents: { build: { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 } },
        default: DEFAULT_MODELS,
        allow: [GLM_5_3, DEEPSEEK_V4_1_FLASH],
      },
    });
  });

  test("allows every model it names when it names no allowlist", () => {
    const parsed = parseFactoryModels(
      JSON.stringify({ agents: { build: BUILD_MODELS }, default: DEFAULT_MODELS }),
    );
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) return;
    expect([...parsed.models.allow].sort()).toEqual([DEEPSEEK_V4_1_FLASH, GLM_5_3].sort());
    expect(parsed.models.default).toEqual(DEFAULT_MODELS);
  });
});

describe("parseRepositoryModels", () => {
  test("parses a repository's pairs, by the agent's snapshot name", () => {
    const text = JSON.stringify({ plan: { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 } });
    expect(parseRepositoryModels(text)).toEqual({
      ok: true,
      models: { plan: { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 } },
    });
  });

  test("refuses an agent name no agent class declares, and anything that is not its JSON", () => {
    expect(
      parseRepositoryModels(JSON.stringify({ reviewer: { primary: GLM_5_3, fallback: GLM_5_3 } })),
    ).toMatchObject({ ok: false, error: expect.stringContaining('"reviewer" is not an agent') });
    expect(parseRepositoryModels("not json")).toMatchObject({ ok: false });
    expect(parseRepositoryModels(" ".repeat(MAX_MODELS_BYTES + 1))).toMatchObject({
      ok: false,
      error: expect.stringContaining("over the"),
    });
  });
});

describe("resolveModels", () => {
  test("runs the repository's pair for the agent, over the factory's", () => {
    const repository = parseRepositoryModels(
      JSON.stringify({ plan: { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 } }),
    );
    expect(resolveModels(inputs({ repository }))).toEqual({
      models: { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 },
      source: "repository",
    });
  });

  test("runs the factory's entry for the agent, then its default, then the code default", () => {
    expect(resolveModels(inputs({ agent: "build", code: BUILD_MODELS }))).toEqual({
      models: BUILD_MODELS,
      source: "factory-agent",
    });
    expect(resolveModels(inputs())).toEqual({ models: DEFAULT_MODELS, source: "factory-default" });
    expect(resolveModels(inputs({ factory: undefined }))).toEqual({
      models: DEFAULT_MODELS,
      source: "code",
      factoryError: "FACTORY_MODELS is not set",
    });
  });

  test("runs the factory's choice when the repository's file is invalid", () => {
    const repository = parseRepositoryModels("{}");
    expect(repository).toMatchObject({ ok: true });
    const invalid = { ok: false, error: "not JSON" } as const;
    expect(resolveModels(inputs({ repository: invalid }))).toEqual({
      models: DEFAULT_MODELS,
      source: "factory-default",
      repositoryError: "not JSON",
    });
    // An agent the file does not name is not an error: the factory's choice applies.
    expect(resolveModels(inputs({ repository }))).toEqual({
      models: DEFAULT_MODELS,
      source: "factory-default",
    });
  });

  test("refuses a model the allowlist does not name, and runs the factory's choice", () => {
    const repository = parseRepositoryModels(
      JSON.stringify({ plan: { primary: OTHER_MODEL, fallback: GLM_5_3 } }),
    );
    const choice = resolveModels(inputs({ repository }));
    expect(choice.models).toEqual(DEFAULT_MODELS);
    expect(choice.source).toBe("factory-default");
    expect(choice.repositoryError).toContain(OTHER_MODEL);
  });

  test("allows only the models the code names when the factory's variable is absent", () => {
    const repository = parseRepositoryModels(
      JSON.stringify({ plan: { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 } }),
    );
    expect(resolveModels(inputs({ factory: undefined, repository }))).toMatchObject({
      source: "repository",
    });
    const refused = resolveModels(
      inputs({
        factory: undefined,
        repository: parseRepositoryModels(
          JSON.stringify({ plan: { primary: OTHER_MODEL, fallback: GLM_5_3 } }),
        ),
      }),
    );
    expect(refused).toMatchObject({
      models: DEFAULT_MODELS,
      source: "code",
      factoryError: "FACTORY_MODELS is not set",
    });
    expect(refused.repositoryError).toContain(OTHER_MODEL);
  });

  test("does not gate the factory's own entries by its allowlist", () => {
    const factory = JSON.stringify({
      agents: { build: BUILD_MODELS },
      allow: [OTHER_MODEL],
    });
    expect(resolveModels(inputs({ agent: "build", code: BUILD_MODELS, factory }))).toEqual({
      models: BUILD_MODELS,
      source: "factory-agent",
    });
  });
});

describe("chooseModels", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("logs the pair it chose once, with the agent and where it came from", () => {
    const logs = captureLogs();
    const repository = parseRepositoryModels(
      JSON.stringify({ plan: { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 } }),
    );
    chooseModels({ ...inputs({ repository }), runId: "run-1" });
    expect(logs.info).toEqual([
      {
        event: "models-chosen",
        runId: "run-1",
        agent: "plan",
        primary: DEEPSEEK_V4_1_FLASH,
        fallback: GLM_5_3,
        source: "repository",
      },
    ]);
    expect(logs.warn).toEqual([]);
  });

  test("warns models-invalid for a file it refused, and still runs the factory's choice", () => {
    const logs = captureLogs();
    const choice = chooseModels({
      ...inputs({ repository: { ok: false, error: "not JSON" } }),
      runId: "run-2",
    });
    expect(choice.models).toEqual(DEFAULT_MODELS);
    expect(logs.warn).toEqual([
      {
        event: "models-invalid",
        runId: "run-2",
        path: MODELS_PATH,
        error: "not JSON",
      },
    ]);
    expect(logs.info).toMatchObject([{ event: "models-chosen", source: "factory-default" }]);
  });

  test("warns models-invalid for a disallowed model, and for an absent FACTORY_MODELS", () => {
    const logs = captureLogs();
    chooseModels({
      ...inputs({
        factory: undefined,
        repository: parseRepositoryModels(
          JSON.stringify({ plan: { primary: OTHER_MODEL, fallback: GLM_5_3 } }),
        ),
      }),
      runId: "run-3",
    });
    expect(logs.warn.map((entry) => entry.event)).toEqual(["models-invalid", "models-invalid"]);
    expect(logs.warn[0]).toMatchObject({
      config: "FACTORY_MODELS",
      error: "FACTORY_MODELS is not set",
    });
    expect(logs.warn[1]).toMatchObject({
      path: MODELS_PATH,
      error: expect.stringContaining(OTHER_MODEL),
    });
    expect(logs.info).toMatchObject([{ event: "models-chosen", source: "code" }]);
  });

  test("the build agent runs the pair it resolved, and swaps it for a fallback-first turn", () => {
    const logs = captureLogs();
    const factory = JSON.stringify({
      agents: { build: { primary: GLM_5_3, fallback: DEEPSEEK_V4_1_FLASH } },
      default: DEFAULT_MODELS,
      allow: [GLM_5_3, DEEPSEEK_V4_1_FLASH],
    });
    const choice = chooseModels({
      ...inputs({ agent: "build", code: BUILD_MODELS, factory }),
      runId: "run-4",
    });
    expect(choice).toEqual({
      models: { primary: GLM_5_3, fallback: DEEPSEEK_V4_1_FLASH },
      source: "factory-agent",
    });
    expect(fallbackFirst(choice.models)).toEqual({
      primary: DEEPSEEK_V4_1_FLASH,
      fallback: GLM_5_3,
    });
    // Without configuration, the build agent keeps its own primary and fallback.
    const code = resolveModels(inputs({ agent: "build", code: BUILD_MODELS, factory: undefined }));
    expect(code).toMatchObject({ models: BUILD_MODELS, source: "code" });
    expect(fallbackFirst(code.models)).toEqual({
      primary: GLM_5_3,
      fallback: DEEPSEEK_V4_1_FLASH,
    });
    expect(logs.info).toHaveLength(1);
  });
});
