/** The models, their prices, and the AI SDK model an agent's turns call. */
import { createAI } from "agents/models/ai-sdk";
import { wrapLanguageModel } from "ai";
import { requiredToolCallMiddleware } from "./tool-choice.ts";

/** Workers AI models and their price in dollars per million tokens. */
export const MODELS = {
  "@cf/zai-org/glm-5.3": { name: "GLM-5.3", input: 1.4, cached: 0.26, output: 4.4 },
  "@cf/deepseek-ai/deepseek-v4.1-flash-1214": {
    name: "DeepSeek V4.1 Flash",
    input: 0.3,
    cached: 0.006,
    output: 1.2,
  },
} as const;
export type ModelId = keyof typeof MODELS;
export const REVIEW_MODEL: ModelId = "@cf/zai-org/glm-5.3";
export const BUILD_MODEL: ModelId = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";

/** `id` with every other model as its fallback, for a call that fails before any output. */
export function languageModel(binding: Ai, id: ModelId) {
  const fallback = (Object.keys(MODELS) as ModelId[]).filter((other) => other !== id);
  return wrapLanguageModel({
    model: createAI({ binding })(id, { fallback }),
    middleware: [requiredToolCallMiddleware()],
  });
}

export function costUsd(
  id: ModelId,
  usage: { input: number; cached: number; output: number },
): number {
  const price = MODELS[id];
  const fresh = Math.max(0, usage.input - usage.cached);
  return (fresh * price.input + usage.cached * price.cached + usage.output * price.output) / 1e6;
}
