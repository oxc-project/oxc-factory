/**
 * The eval's model client: one Workers AI model, called through the AI Gateway with `createAI`
 * from `agents/models/ai-sdk`, so the eval needs no deployed Worker. The account and the token
 * come from the environment (`AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_API_TOKEN`) and nowhere else:
 * the eval's workflow holds them as secrets, and no file of the repository has them.
 *
 * Each call requires a tool call, as the agents' structured-output steps do, and asks a model that
 * answers text alone again in the same step with its answer and `TOOL_CALL_NUDGE`, which is what
 * `requiredToolCallMiddleware()` does for the agents' streamed calls (`src/tool-choice.ts`): a
 * model is measured doing what the factory asks of it, not what a stricter client would make of
 * it. A call is offered only the tools its turn may call (`EvalModelRequest.tools`), and the
 * report tool the turn ends in, with that turn's schema.
 */
import { type AI, type CloudflareLanguageModelId, createAI } from "agents/models/ai-sdk";
import {
  type ModelMessage,
  type TextPart,
  type Tool,
  type ToolCallPart,
  type ToolResultPart,
  type ToolSet,
  ToolChoiceViolationError,
  generateText,
  tool,
} from "ai";
import { MAX_TOOL_CALL_NUDGES, TOOL_CALL_NUDGE } from "../tool-choice.ts";
import type { EvalMessage, EvalModel, EvalModelRequest, EvalToolCall } from "./harness.ts";
import {
  FETCH_URL,
  FETCH_URL_DESCRIPTION,
  LOAD_SKILL,
  LOAD_SKILL_DESCRIPTION,
  RUN_COMMAND,
  RUN_COMMAND_DESCRIPTION,
  WRITE_FILE,
  WRITE_FILE_DESCRIPTION,
  fetchUrlInput,
  loadSkillInput,
  runCommandInput,
  writeFileInput,
} from "./tools.ts";

/** The environment variable holding the Cloudflare account the gateway is in. */
export const ACCOUNT_ID_ENV = "AI_GATEWAY_ACCOUNT_ID";
/** The environment variable holding a token with Workers AI access. */
export const API_TOKEN_ENV = "AI_GATEWAY_API_TOKEN";

/** What the gateway needs to answer a call. */
export interface GatewayCredentials {
  accountId: string;
  apiToken: string;
}

export type CredentialsCheck =
  | { ok: true; credentials: GatewayCredentials }
  | { ok: false; error: string };

/**
 * The gateway's credentials, read from `env` (the process's environment in the CLI) and nowhere
 * else. A missing one is an error that names it, never a default.
 */
export function gatewayCredentials(
  env: Readonly<Record<string, string | undefined>>,
): CredentialsCheck {
  const accountId = env[ACCOUNT_ID_ENV]?.trim() ?? "";
  const apiToken = env[API_TOKEN_ENV]?.trim() ?? "";
  const missing = [
    ...(accountId === "" ? [ACCOUNT_ID_ENV] : []),
    ...(apiToken === "" ? [API_TOKEN_ENV] : []),
  ];
  if (missing.length > 0) {
    return {
      ok: false,
      error: `the eval needs ${missing.join(" and ")} in the environment; it reads no file for them`,
    };
  }
  return { ok: true, credentials: { accountId, apiToken } };
}

/**
 * The tools a call may be offered, by name, with the agent's descriptions and schemas: the three
 * workspace tools and `activate_skill`, which the harness answers from the case's skills. They have
 * no `execute`: the harness runs each call in the clone, so the model's step ends with the call
 * rather than with a tool the client ran.
 */
const TOOL_DEFINITIONS: Readonly<Record<string, () => Tool>> = {
  [RUN_COMMAND]: () => tool({ description: RUN_COMMAND_DESCRIPTION, inputSchema: runCommandInput }),
  [WRITE_FILE]: () => tool({ description: WRITE_FILE_DESCRIPTION, inputSchema: writeFileInput }),
  [FETCH_URL]: () => tool({ description: FETCH_URL_DESCRIPTION, inputSchema: fetchUrlInput }),
  [LOAD_SKILL]: () => tool({ description: LOAD_SKILL_DESCRIPTION, inputSchema: loadSkillInput }),
};

/**
 * The tools a call is offered: the workspace tools its turn named (`EvalModelRequest.tools`), and
 * the structured-output tool the turn ends in, with that turn's own schema — the plan's report,
 * the build report, the fix report or the review. A name with no definition is left out, so the
 * model cannot call a tool the harness would not answer.
 */
export function gatewayTools(request: EvalModelRequest): ToolSet {
  const tools: ToolSet = {};
  for (const name of request.tools) {
    const definition = TOOL_DEFINITIONS[name];
    if (definition !== undefined) tools[name] = definition();
  }
  tools[request.output.name] = tool({
    description: request.output.description,
    inputSchema: request.output.schema,
  });
  return tools;
}

/**
 * The eval's conversation as the AI SDK's messages: a user message's text, an assistant message's
 * text and tool calls, and a tool message's result for the call it answers. An assistant message
 * with neither text nor a tool call is left out: a step that said nothing has nothing to send.
 */
export function toModelMessages(messages: readonly EvalMessage[]): ModelMessage[] {
  const converted: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      converted.push({ role: "user", content: message.text });
      continue;
    }
    if (message.role === "assistant") {
      const content: Array<TextPart | ToolCallPart> = [];
      if (message.text.trim() !== "") content.push({ type: "text", text: message.text });
      for (const call of message.toolCalls) {
        content.push({
          type: "tool-call",
          toolCallId: call.id,
          toolName: call.name,
          input: call.input,
        });
      }
      if (content.length > 0) converted.push({ role: "assistant", content });
      continue;
    }
    const part: ToolResultPart = {
      type: "tool-result",
      toolCallId: message.call.id,
      toolName: message.call.name,
      output: { type: "text", value: message.result },
    };
    converted.push({ role: "tool", content: [part] });
  }
  return converted;
}

/** The tool calls a model step made, in the harness's shape. */
export function toToolCalls(
  calls: readonly { toolCallId: string; toolName: string; input: unknown }[],
): EvalToolCall[] {
  return calls.map((call) => ({ id: call.toolCallId, name: call.toolName, input: call.input }));
}

/** The text a call that broke the required tool choice answered, for the nudge to carry it. */
function answeredText(error: ToolChoiceViolationError): string {
  return error.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
    .trim();
}

/** The messages that ask a model again for the tool call its step owed. */
function nudged(text: string): ModelMessage[] {
  return [
    ...(text === "" ? [] : [{ role: "assistant" as const, content: text }]),
    { role: "user" as const, content: TOOL_CALL_NUDGE },
  ];
}

/**
 * A model id as `createAI` takes it. Its ids are a union of literals, so a value from a flag
 * cannot be narrowed to one: it is passed as text, as `src/model.ts` passes a configured id.
 */
function modelId(model: string): CloudflareLanguageModelId {
  return model as CloudflareLanguageModelId;
}

/**
 * The model the eval drives: one call per step through the gateway, requiring a tool call and
 * nudging a text answer within the same step. A call that fails for another reason (a status, a
 * network error) is raised, and the run stops with it: a model that never answered is not scored
 * as a model that answered badly.
 */
export function gatewayModel(model: string, credentials: GatewayCredentials): EvalModel {
  const ai: AI = createAI({ accountId: credentials.accountId, apiToken: credentials.apiToken });
  const languageModel = ai(modelId(model));
  return {
    async call(request: EvalModelRequest) {
      const messages = toModelMessages(request.messages);
      const tools = gatewayTools(request);
      for (let nudges = 0; ; nudges += 1) {
        try {
          const result = await generateText({
            model: languageModel,
            system: request.system,
            messages,
            tools,
            toolChoice: "required",
          });
          return { text: result.text, toolCalls: toToolCalls(result.toolCalls) };
        } catch (error) {
          if (!ToolChoiceViolationError.isInstance(error) || nudges >= MAX_TOOL_CALL_NUDGES) {
            throw error;
          }
          messages.push(...nudged(answeredText(error)));
        }
      }
    },
  };
}
