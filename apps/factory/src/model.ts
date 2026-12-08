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
function answered(model: string | null, usage: unknown, finishReason: unknown): ModelCall {
  const { inputTokens, outputTokens } = (usage ?? {}) as {
    inputTokens?: { total?: unknown };
    outputTokens?: { total?: unknown };
  };
  const total = (value: unknown) => (typeof value === "number" ? value : undefined);
  const reason = (finishReason ?? {}) as { unified?: unknown };
  return {
    kind: "answered",
    model,
    inputTokens: total(inputTokens?.total),
    outputTokens: total(outputTokens?.total),
    finishReason: typeof reason.unified === "string" ? reason.unified : undefined,
  };
}

/**
 * A middleware that reports how each model call ended to `onCall`, once per call: the model that
 * answered (`servedModel()`), its token counts and finish reason, from a generated result or a
 * stream's `finish` part; or, when the call throws or its stream sends an error, the factory's
 * classification of the error (`classifyTurnError()`). It changes nothing in the call.
 */
export function modelCallMiddleware(onCall: (call: ModelCall) => void): LanguageModelMiddleware {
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
        onCall(failed(error));
        throw error;
      }
      onCall(answered(servedModel(result.providerMetadata), result.usage, result.finishReason));
      return result;
    },
    async wrapStream({ doStream }) {
      let result;
      try {
        result = await doStream();
      } catch (error) {
        onCall(failed(error));
        throw error;
      }
      let reported = false;
      const report = (call: ModelCall) => {
        if (reported) return;
        reported = true;
        onCall(call);
      };
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              if (part.type === "finish") {
                report(answered(servedModel(part.providerMetadata), part.usage, part.finishReason));
              } else if (part.type === "error") {
                report(failed(part.error));
              }
              controller.enqueue(part);
            },
          }),
        ),
      };
    },
  };
}
