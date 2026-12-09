import type { CloudflareLanguageModelId } from "agents/models/ai-sdk";
import type { LanguageModelMiddleware } from "ai";
import { classifyTurnError } from "./turn-error.ts";
import type { ModelCall } from "./turn-metrics.ts";

/** GLM-5.3 on Workers AI. */
export const GLM_5_3: CloudflareLanguageModelId = "@cf/zai-org/glm-5.3";

/** DeepSeek V4.1 Flash on Workers AI. */
export const DEEPSEEK_V4_1_FLASH: CloudflareLanguageModelId =
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

/**
 * The models an agent runs on: each call tries `primary` first, and goes to `fallback` when
 * `primary` fails before it produces any output.
 */
export interface AgentModels {
  readonly primary: CloudflareLanguageModelId;
  readonly fallback: CloudflareLanguageModelId;
}

/** Every other agent's models (plan, triage, review, rebase, bump-deps): GLM-5.3, then DeepSeek. */
export const DEFAULT_MODELS: AgentModels = { primary: GLM_5_3, fallback: DEEPSEEK_V4_1_FLASH };

/** The build agent's models, for implementing a task and its fix rounds: DeepSeek, then GLM. */
export const BUILD_MODELS: AgentModels = { primary: DEEPSEEK_V4_1_FLASH, fallback: GLM_5_3 };

/**
 * `models` with the fallback first. A turn whose model answered with text alone, ending it without
 * the report tool, is not a failed call, so the fallback never answers it; the build agent runs the
 * turns after one in this order (`BuildAgent.beforeTurn()`).
 */
export function fallbackFirst(models: AgentModels): AgentModels {
  return { primary: models.fallback, fallback: models.primary };
}

/**
 * The model that answered a call, from the `providerMetadata.cloudflare.model` that
 * `agents/models/ai-sdk` stamps on every result (the fallback, when one answered), or null when it
 * is missing.
 */
export function servedModel(providerMetadata: unknown): string | null {
  if (typeof providerMetadata !== "object" || providerMetadata === null) return null;
  const cloudflare = (providerMetadata as { cloudflare?: unknown }).cloudflare;
  if (typeof cloudflare !== "object" || cloudflare === null) return null;
  const model = (cloudflare as { model?: unknown }).model;
  return typeof model === "string" ? model : null;
}

/** A call's token counts and finish reason, from a result or a stream's `finish` part. */
function finished(model: string | null, usage: unknown, finishReason: unknown): ModelCall {
  const reason = (finishReason ?? {}) as { unified?: unknown };
  const unified = typeof reason.unified === "string" ? reason.unified : undefined;
  // The provider ended the call on an error of its own, with no error part to classify.
  if (unified === "error") return { kind: "failed", failure: { kind: "model" } };
  const { inputTokens, outputTokens } = (usage ?? {}) as {
    inputTokens?: { total?: unknown };
    outputTokens?: { total?: unknown };
  };
  const total = (value: unknown) => (typeof value === "number" ? value : undefined);
  return {
    kind: "answered",
    model,
    inputTokens: total(inputTokens?.total),
    outputTokens: total(outputTokens?.total),
    finishReason: unified,
  };
}

/** What `modelCallMiddleware()` reports. */
export interface ModelCallObserver {
  /** The model that answered, from every result and every stream `finish` part. */
  onServed(model: string | null): void;
  /** How the call ended, once per call. */
  onCall(call: ModelCall): void;
}

/**
 * A middleware that reports each model call to `observer`: the model that answered
 * (`servedModel()`) from each result or stream `finish` part, and how the call ended, once: its
 * token counts and finish reason, or, when the call throws, its stream sends an error, fails
 * mid-read, is cancelled, or ends without a `finish` part, the factory's classification of the
 * error (`classifyTurnError()`). It changes nothing in the call.
 */
export function modelCallMiddleware(observer: ModelCallObserver): LanguageModelMiddleware {
  const failed = (error: unknown): ModelCall => ({
    kind: "failed",
    failure: classifyTurnError(error),
  });
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate }) {
      let result;
      try {
        result = await doGenerate();
      } catch (error) {
        observer.onCall(failed(error));
        throw error;
      }
      const model = servedModel(result.providerMetadata);
      observer.onServed(model);
      observer.onCall(finished(model, result.usage, result.finishReason));
      return result;
    },
    async wrapStream({ doStream }) {
      let result;
      try {
        result = await doStream();
      } catch (error) {
        observer.onCall(failed(error));
        throw error;
      }
      let reported = false;
      const report = (call: ModelCall) => {
        if (reported) return;
        reported = true;
        observer.onCall(call);
      };
      const reader = result.stream.getReader();
      return {
        ...result,
        stream: new ReadableStream({
          async pull(controller) {
            let next;
            try {
              next = await reader.read();
            } catch (error) {
              report(failed(error));
              throw error;
            }
            if (next.done) {
              report({ kind: "failed", failure: { kind: "model" } });
              controller.close();
              return;
            }
            const part = next.value;
            if (part.type === "finish") {
              const model = servedModel(part.providerMetadata);
              observer.onServed(model);
              report(finished(model, part.usage, part.finishReason));
            } else if (part.type === "error") {
              report(failed(part.error));
            }
            controller.enqueue(part);
          },
          async cancel(reason) {
            report(failed(reason));
            await reader.cancel(reason);
          },
        }),
      };
    },
  };
}
