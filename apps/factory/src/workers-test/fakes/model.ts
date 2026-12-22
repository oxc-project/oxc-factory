/**
 * The fake Workers AI / AI Gateway the Workers-runtime tests answer the agents' model calls from.
 *
 * `SandboxAgent.getModel()` builds its model with `createAI({ accountId, apiToken })`
 * (`agents/models/ai-sdk`), so every turn is plain outbound HTTPS: a `@cf/...` model id goes to
 * the REST API's run path, `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/<model>`,
 * and a vendor model goes to `gateway.ai.cloudflare.com`. The fake answers both in the wire format
 * the AI SDK consumes: an OpenAI `chat.completion.chunk` event stream for a streamed call, and a
 * `chat.completion` body otherwise.
 *
 * A test scripts the answers (`answer({ text })`, `answer({ toolCalls: [...] })`); each call takes
 * the next one that is due, and every call is recorded, so a test can assert what the model was
 * asked. Nothing here knows about the factory: the turns, the tools and the reporting are the
 * production code's.
 */
import { http, HttpResponse } from "msw";
import type { HttpHandler } from "msw";

/** The REST API's run path, where a Workers AI model id is called with an account and a token. */
const REST_RUN = /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]+\/ai\/run\/(.+)$/;

/** The provider-native gateway path, where a vendor's model object is called. */
const GATEWAY = /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/[^/]+\/[^/]+\/.+$/;

/** A tool call a scripted answer makes. */
export interface ScriptedToolCall {
  /** The tool's name, as the agent's tool set names it. */
  name: string;
  /** The call's arguments: an object, sent as its JSON text. */
  args?: unknown;
  /**
   * The call's id; derived from the name when omitted, one per answer, since a turn that calls
   * the same tool twice must not repeat an id.
   */
  id?: string;
}

/** One scripted model answer. */
export interface ModelAnswer {
  /** The assistant's text, streamed as the answer's first content. */
  text?: string;
  /** The tool calls the answer makes, in order. */
  toolCalls?: readonly ScriptedToolCall[];
  /** How the answer finished: `stop` by default, or `tool_calls` when it calls a tool. */
  finishReason?: "stop" | "tool_calls" | "length";
  /** Token counts for the turn's metrics and the stream's `finish` part. */
  inputTokens?: number;
  outputTokens?: number;
  /** Answers only calls whose last user message contains this text. */
  when?: string;
  /** How many calls this answer answers; unlimited by default. */
  times?: number;
  /**
   * The answer is an HTTP error with this status instead of a model answer: how Workers AI
   * refuses a prompt past the model's context window (413), a rate limit (429) or a spent
   * account (400).
   */
  errorStatus?: number;
  /** The error body's message, when `errorStatus` is set. */
  errorMessage?: string;
}

/** The body the AI SDK sent with a model call. */
export interface ModelRequestBody {
  messages?: readonly { role?: string; content?: unknown }[];
  stream?: boolean;
  tools?: readonly { function?: { name?: string } }[];
  tool_choice?: unknown;
}

/** One call the production code made to the model. */
export interface ModelRequest {
  url: string;
  /** The model id from the run path. */
  model: string;
  /** The request body, as the AI SDK sent it. */
  body: ModelRequestBody;
  /** The text of the last user message, which `ModelAnswer.when` is matched against. */
  lastUserText: string;
}

/** The text of a message's content, which the AI SDK sends as a string or as parts. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const record = part as { type?: unknown; text?: unknown };
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .join("");
}

/** The text of the last user message of `body`. */
export function lastUserText(body: ModelRequestBody): string {
  const messages = body.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === "user") return messageText(message.content);
  }
  return "";
}

/** The system text of `request`, which carries the catalog of the turn's skills. */
export function systemText(request: ModelRequest | undefined): string {
  return (request?.body.messages ?? [])
    .filter((message) => message.role === "system")
    .map((message) => messageText(message.content))
    .join("\n");
}

/** One tool call of a streamed delta, in the OpenAI wire format. */
interface DeltaToolCall {
  index: number;
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** A `chat.completion.chunk` of the OpenAI wire format the AI SDK parses. */
interface Chunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: {
    index: number;
    delta: { role?: "assistant"; content?: string; tool_calls?: DeltaToolCall[] };
    finish_reason: string | null;
  }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

/** An assistant turn, as a scripted answer or a helper call describes it. */
export interface AssistantTurn {
  text?: string;
  toolCalls?: readonly ScriptedToolCall[];
  finishReason?: "stop" | "tool_calls" | "length";
  inputTokens?: number;
  outputTokens?: number;
}

/** How many tool calls the fake has scripted, so each gets an id of its own. */
let toolCallIds = 0;

/** The chunks of one assistant turn, as the AI SDK's chat-completions parser reads them. */
export function turnChunks(turn: AssistantTurn, model: string): Chunk[] {
  const created = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-${created}`;
  const chunks: Chunk[] = [];
  const delta: Chunk["choices"][number]["delta"] = { role: "assistant" };
  if (turn.text !== undefined && turn.text !== "") delta.content = turn.text;
  if (turn.toolCalls !== undefined && turn.toolCalls.length > 0) {
    delta.tool_calls = turn.toolCalls.map((call, index) => ({
      index,
      id: call.id ?? `call_${(toolCallIds += 1)}_${call.name}`,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
    }));
  }
  if (delta.content !== undefined || delta.tool_calls !== undefined) {
    chunks.push({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
    });
  }
  const calledTool = turn.toolCalls !== undefined && turn.toolCalls.length > 0;
  const finishReason = turn.finishReason ?? (calledTool ? "tool_calls" : "stop");
  const prompt = turn.inputTokens ?? 10;
  const completion = turn.outputTokens ?? 5;
  chunks.push({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
  });
  return chunks;
}

/** The line break of an event stream. */
const EOL = String.fromCharCode(10);

/** The prefix of one event of an event stream. */
const EVENT = ["da", "ta"].join("") + ":";

/** One event of an event stream, from one chunk. */
function toEvent(chunk: Chunk): string {
  return EVENT + " " + JSON.stringify(chunk);
}

/** An assistant turn as the event stream the AI SDK consumes. */
export function assistantSse(turn: AssistantTurn, model = "fake-model"): string {
  const events = turnChunks(turn, model).map(toEvent);
  return events.join(EOL + EOL) + EOL + EOL;
}

/** An assistant turn as the `chat.completion` body the AI SDK reads for a non-streamed call. */
export function chatCompletion(turn: AssistantTurn, model = "fake-model"): Record<string, unknown> {
  const chunk = turnChunks(turn, model)[0];
  return {
    id: "chatcmpl-" + Math.floor(Date.now() / 1000),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: chunk?.choices[0]?.delta ?? { role: "assistant", content: "" },
        finish_reason: turnChunks(turn, model)[1]?.choices[0]?.finish_reason ?? "stop",
      },
    ],
    usage: {
      prompt_tokens: turn.inputTokens ?? 10,
      completion_tokens: turn.outputTokens ?? 5,
      total_tokens: 15,
    },
  };
}

/** The scripted answers, and every call the production code made. */
export class FakeModel {
  #answers: { answer: ModelAnswer; used: number }[] = [];
  #requests: ModelRequest[] = [];
  /** While set, every answer waits on it: a test that needs a run to stay in its turn. */
  #gate: { promise: Promise<void>; resolve: () => void } | null = null;

  /** Every call the production code made, oldest first. */
  get requests(): readonly ModelRequest[] {
    return this.#requests;
  }

  /** The model ids the production code called, in order. */
  get models(): string[] {
    return this.#requests.map((request) => request.model);
  }

  /** Replaces the scripted answers. */
  answers(answers: readonly ModelAnswer[]): this {
    this.#answers = answers.map((answer) => ({ answer, used: 0 }));
    return this;
  }

  /** Adds scripted answers after the ones already scripted. */
  answer(...answers: readonly ModelAnswer[]): this {
    this.#answers.push(...answers.map((answer) => ({ answer, used: 0 })));
    return this;
  }

  /**
   * Holds every answer from now on, until `release()`: a run whose turn calls the model then stays
   * in that turn, which is how a test watches a queue with one run active and another waiting.
   */
  hold(): this {
    this.#gate ??= Promise.withResolvers<void>();
    return this;
  }

  /** Releases the answers `hold()` held. */
  release(): this {
    const gate = this.#gate;
    this.#gate = null;
    gate?.resolve();
    return this;
  }

  /** Forgets the scripted answers and the calls. */
  reset(): void {
    this.#answers = [];
    this.#requests = [];
    this.#gate = null;
  }

  /** The handlers that answer the model calls from these answers. */
  handlers(): HttpHandler[] {
    return [
      http.post(REST_RUN, async ({ request }) => this.#reply(request)),
      http.post(GATEWAY, async ({ request }) => this.#reply(request)),
    ];
  }

  async #reply(request: { url: string; json(): Promise<unknown> }): Promise<Response> {
    const url = request.url;
    const body = (await request.json()) as ModelRequestBody;
    const model = modelOf(url);
    const call: ModelRequest = { url, model, body, lastUserText: lastUserText(body) };
    this.#requests.push(call);
    // A held answer waits here, before anything else, so the run stays in its turn.
    if (this.#gate !== null) await this.#gate.promise;
    const found = this.#due(call);
    if (found === null) {
      return HttpResponse.json(
        {
          success: false,
          errors: [{ message: "No scripted model answer for " + call.lastUserText.slice(0, 200) }],
        },
        { status: 500 },
      );
    }
    if (found.errorStatus !== undefined) {
      return HttpResponse.json(
        {
          success: false,
          errors: [{ code: found.errorStatus, message: found.errorMessage ?? "Fake model error" }],
        },
        { status: found.errorStatus },
      );
    }
    if (body.stream === true) {
      return new HttpResponse(assistantSse(found, model), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return HttpResponse.json(chatCompletion(found, model));
  }

  /** The next answer that is due for `call`, or null when none is scripted for it. */
  #due(call: ModelRequest): ModelAnswer | null {
    for (const entry of this.#answers) {
      if (entry.answer.times !== undefined && entry.used >= entry.answer.times) continue;
      const when = entry.answer.when;
      if (when !== undefined && !call.lastUserText.includes(when)) continue;
      entry.used += 1;
      return entry.answer;
    }
    return null;
  }
}

/** The model id of a run path or a gateway path. */
function modelOf(url: string): string {
  const run = REST_RUN.exec(url);
  if (run?.[1] !== undefined) return decodeURIComponent(run[1]);
  const path = new URL(url).pathname.split("/");
  return path.slice(3).join("/");
}

/** The one fake model of this isolate; see `./container.ts` on why it lives on `globalThis`. */
export function fakeModel(): FakeModel {
  const globals = globalThis as unknown as Record<string, FakeModel | undefined>;
  return (globals.__oxcFactoryFakeModel ??= new FakeModel());
}
