import type { CloudflareLanguageModelId } from "agents/models/ai-sdk";
import type { LanguageModelMiddleware } from "ai";
import { z } from "zod";
import { log } from "./log.ts";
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

/** Every other agent's models (plan, triage, review, rebase, captain): GLM-5.3, then DeepSeek. */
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

/** How a model call reaches Workers AI: `createAI()`'s first argument. */
export type AIAccess = { binding: Ai } | { accountId: string; apiToken: string };

/** The bindings `aiAccess()` reads. */
export interface AIBindings {
  readonly AI?: Ai;
  readonly AI_GATEWAY_ACCOUNT_ID?: string;
  readonly AI_GATEWAY_API_TOKEN?: string;
}

/**
 * How the factory reaches its models. A deployment binds `AI`, the Void platform's Workers AI
 * proxy, so it holds no Cloudflare account or token. Without the binding, an account id and API
 * token reach the REST API instead: the Workers-runtime tests (whose fake model answers that URL)
 * and a local eval run use them. Throws when neither is set, so a misconfigured deployment fails
 * its first turn with a reason rather than with a 401.
 */
export function aiAccess(env: AIBindings): AIAccess {
  if (env.AI) return { binding: env.AI };
  if (env.AI_GATEWAY_ACCOUNT_ID && env.AI_GATEWAY_API_TOKEN) {
    return { accountId: env.AI_GATEWAY_ACCOUNT_ID, apiToken: env.AI_GATEWAY_API_TOKEN };
  }
  throw new Error(
    "No model access: bind AI, or set AI_GATEWAY_ACCOUNT_ID and AI_GATEWAY_API_TOKEN",
  );
}

/** Where a repository defines the models its runs run on, read from the default branch only. */
export const MODELS_PATH = ".agents/models.json";

/** The models file's size cap, in UTF-8 bytes. */
export const MAX_MODELS_BYTES = 4 * 1024;

/**
 * The names `FACTORY_MODELS` and a repository's `.agents/models.json` key their entries by: each
 * agent class's `snapshotName`.
 */
export const AGENT_NAMES = ["build", "captain", "plan", "rebase", "review", "triage"] as const;

/**
 * A Workers AI model id, as `agents/models/ai-sdk` takes it. Its ids are a union of literals, so a
 * value from configuration cannot be narrowed to one: it is checked as a model id's text and cast.
 */
const modelId = z
  .string()
  .min(1)
  .max(200)
  .transform((value) => value as CloudflareLanguageModelId);

/** One agent's pair: the model a call tries first, and the one it goes to when that fails. */
const agentModelsSchema = z.object({ primary: modelId, fallback: modelId }).strict();

/** Why `agent` cannot key an entry, or null when it can. */
function agentNameError(agent: string): string | null {
  return (AGENT_NAMES as readonly string[]).includes(agent)
    ? null
    : `"${agent}" is not an agent; the names are ${AGENT_NAMES.join(", ")}`;
}

/** A zod error's issues as one line, as `parseEnvironment()` writes them. */
function issuesText(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

/** Each entry of `agents` is keyed by an agent's name. */
function knownAgents(
  agents: Readonly<Record<string, unknown>>,
  ctx: z.RefinementCtx,
  path: string[],
) {
  for (const agent of Object.keys(agents)) {
    const error = agentNameError(agent);
    if (error) ctx.addIssue({ code: "custom", message: error, path: [...path, agent] });
  }
}

const factoryModelsSchema = z
  .object({
    /** Each agent's pair, by the agent class's `snapshotName`. */
    agents: z.record(z.string(), agentModelsSchema).optional(),
    /** The pair for an agent `agents` names none for. */
    default: agentModelsSchema.optional(),
    /** The models a repository's `.agents/models.json` may pick from; every model named here by default. */
    allow: z.array(modelId).min(1).max(20).optional(),
  })
  .strict()
  .superRefine((value, ctx) => knownAgents(value.agents ?? {}, ctx, ["agents"]));

/** The factory's `FACTORY_MODELS`, parsed. */
export interface FactoryModels {
  /** Each agent's pair, by the agent class's `snapshotName`. */
  readonly agents: Readonly<Record<string, AgentModels>>;
  /** The pair for an agent `agents` names none for, or null. */
  readonly default: AgentModels | null;
  /** The models a repository's `.agents/models.json` may pick from. */
  readonly allow: readonly string[];
}

export type ParsedFactoryModels =
  | { ok: true; models: FactoryModels }
  | { ok: false; error: string };

/**
 * Parses the `FACTORY_MODELS` binding's text: JSON naming each agent's pair, the default pair, and
 * the allowlist. Absent, empty or invalid is an error, so the caller logs `models-invalid` and the
 * code defaults apply. Without an `allow` list, every model the file names may be picked.
 */
export function parseFactoryModels(text: string | undefined): ParsedFactoryModels {
  if (text === undefined || text.trim() === "") {
    return { ok: false, error: "FACTORY_MODELS is not set" };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `FACTORY_MODELS is not JSON: ${String(error)}` };
  }
  const parsed = factoryModelsSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, error: `FACTORY_MODELS: ${issuesText(parsed.error)}` };
  }
  const { agents = {}, default: fallbackPair = null, allow } = parsed.data;
  const named = [
    ...Object.values(agents).flatMap((pair) => [pair.primary, pair.fallback]),
    ...(fallbackPair === null ? [] : [fallbackPair.primary, fallbackPair.fallback]),
  ];
  return {
    ok: true,
    models: { agents, default: fallbackPair, allow: [...new Set(allow ?? named)] },
  };
}

const repositoryModelsSchema = z
  .record(z.string(), agentModelsSchema)
  .superRefine((value, ctx) => knownAgents(value, ctx, []));

/** A repository's `.agents/models.json`: each agent's pair, by the agent class's `snapshotName`. */
export type RepositoryModels = Readonly<Record<string, AgentModels>>;

export type ParsedRepositoryModels =
  | { ok: true; models: RepositoryModels }
  | { ok: false; error: string };

/** Parses and validates the repository's models file; see `MODELS_PATH`. */
export function parseRepositoryModels(text: string): ParsedRepositoryModels {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_MODELS_BYTES) {
    return { ok: false, error: `${bytes} bytes, over the ${MAX_MODELS_BYTES}-byte cap` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${String(error)}` };
  }
  const parsed = repositoryModelsSchema.safeParse(json);
  if (!parsed.success) return { ok: false, error: issuesText(parsed.error) };
  return { ok: true, models: parsed.data };
}

/** Where a run's models came from. */
export type ModelSource = "repository" | "factory-agent" | "factory-default" | "code";

/** The models a run runs on, where they came from, and what was wrong with what it did not use. */
export interface ModelChoice {
  readonly models: AgentModels;
  readonly source: ModelSource;
  /** Why `FACTORY_MODELS` was not used, when it was not; logged as `models-invalid`. */
  readonly factoryError?: string;
  /** Why `.agents/models.json` was not used, when it was not; logged as `models-invalid`. */
  readonly repositoryError?: string;
}

/** What `resolveModels()` chooses from. */
export interface ModelInputs {
  /** The agent class's `snapshotName`. */
  readonly agent: string;
  /** The models the code uses when nothing else chooses: `DEFAULT_MODELS` or `BUILD_MODELS`. */
  readonly code: AgentModels;
  /** The `FACTORY_MODELS` binding's text, or undefined when the Worker has none. */
  readonly factory: string | undefined;
  /** The repository's `.agents/models.json`, parsed, or null when its default branch has none. */
  readonly repository: ParsedRepositoryModels | null;
}

/**
 * The models `agent` runs on: the repository's file, else the factory's entry for the agent, else
 * the factory's default, else the code default. A pair the allowlist does not name is refused like
 * an invalid file: the factory's choice applies instead. When `FACTORY_MODELS` is absent or
 * invalid the code defaults apply, and the allowlist is the models they name.
 */
export function resolveModels(input: ModelInputs): ModelChoice {
  const factory = parseFactoryModels(input.factory);
  const factoryError = factory.ok ? undefined : factory.error;
  const allow = factory.ok ? factory.models.allow : [input.code.primary, input.code.fallback];
  const factoryChoice = (): ModelChoice => {
    const entry = factory.ok ? factory.models.agents[input.agent] : undefined;
    const pair = entry ?? (factory.ok ? factory.models.default : null);
    const source: ModelSource =
      entry !== undefined ? "factory-agent" : pair === null ? "code" : "factory-default";
    return {
      models: pair ?? input.code,
      source,
      ...(factoryError === undefined ? {} : { factoryError }),
    };
  };
  const refused = (error: string): ModelChoice => ({ ...factoryChoice(), repositoryError: error });
  const repository = input.repository;
  if (repository === null) return factoryChoice();
  if (!repository.ok) return refused(repository.error);
  const pair = repository.models[input.agent];
  if (pair === undefined) return factoryChoice();
  const disallowed = [pair.primary, pair.fallback].filter((model) => !allow.includes(model));
  if (disallowed.length > 0) {
    return refused(`${disallowed.join(", ")} is not in the factory's allowlist`);
  }
  return {
    models: pair,
    source: "repository",
    ...(factoryError === undefined ? {} : { factoryError }),
  };
}

/**
 * `resolveModels()`, logging what it chose: `models-chosen` once per run (the agent, its pair and
 * where they came from), and `models-invalid` for a `FACTORY_MODELS` or a `.agents/models.json`
 * that was not used.
 */
export function chooseModels(input: ModelInputs & { readonly runId: string }): ModelChoice {
  const choice = resolveModels(input);
  log("models-chosen", {
    runId: input.runId,
    agent: input.agent,
    primary: choice.models.primary,
    fallback: choice.models.fallback,
    source: choice.source,
  });
  if (choice.factoryError !== undefined) {
    log(
      "models-invalid",
      { runId: input.runId, config: "FACTORY_MODELS", error: choice.factoryError },
      "warn",
    );
  }
  if (choice.repositoryError !== undefined) {
    log(
      "models-invalid",
      { runId: input.runId, path: MODELS_PATH, error: choice.repositoryError },
      "warn",
    );
  }
  return choice;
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
