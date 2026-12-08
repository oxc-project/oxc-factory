import type { LanguageModelMiddleware } from "ai";

/**
 * The model every agent runs on: Claude Opus 5.5 from AI Gateway's catalog, in the catalog's
 * spelling (`claude-opus-5.5`, not the vendor's `claude-opus-5-5`). The gateway account pays for it
 * through Unified Billing, or a key stored on its `default` gateway.
 */
export const MODEL = "anthropic/claude-opus-5.5";

/**
 * GLM-5.3 on Workers AI, called when `MODEL` fails before it produces any output: the gateway
 * account has no credits or key for Anthropic, its token is refused, or Anthropic is down. Each
 * model call tries `MODEL` first.
 */
export const FALLBACK_MODEL = "@cf/zai-org/glm-5.3";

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
