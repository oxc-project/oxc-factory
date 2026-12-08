import type { CloudflareLanguageModelId } from "agents/models/ai-sdk";
import type { LanguageModelMiddleware } from "ai";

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

/**
 * A middleware that reports the model that answered each call (`servedModel()`, or null), to
 * `onServed`: from a generated result, or from a stream's `finish` part. It changes nothing in the
 * call.
 */
export function servedModelMiddleware(
  onServed: (model: string | null) => void,
): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      onServed(servedModel(result.providerMetadata));
      return result;
    },
    async wrapStream({ doStream }) {
      const result = await doStream();
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              if (part.type === "finish") onServed(servedModel(part.providerMetadata));
              controller.enqueue(part);
            },
          }),
        ),
      };
    },
  };
}
