/**
 * Every agent's outermost model middleware: a call that must call a tool but ends with text alone
 * is asked again, up to `MAX_TOOL_CALL_NUDGES` times.
 */
import type { LanguageModelMiddleware } from "ai";

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type CallOptions = Parameters<WrapStream>[0]["params"];
type Prompt = CallOptions["prompt"];
type StreamPart =
  Awaited<ReturnType<WrapStream>>["stream"] extends ReadableStream<infer Part> ? Part : never;

/** How many times one model call is asked again for the tool call it owed. */
export const MAX_TOOL_CALL_NUDGES = 2;

/**
 * The finishes that are not a text answer to retry: a cut (`length`), a refusal, an error, or the
 * provider's tool calls (which a `tool-call` part shows anyway).
 */
const FINAL_FINISHES: ReadonlySet<string> = new Set([
  "length",
  "content-filter",
  "error",
  "tool-calls",
  "interrupted",
]);

/** The message that asks the model again for a tool call. */
export const TOOL_CALL_NUDGE =
  "Your reply ended without a tool call, but this step requires one. Do not answer in text: call one of the available tools now, to keep working or, once you are done, to return your final answer.";

/**
 * Whether a call must end in a tool call: `toolChoice` `required`, or a named tool, as Think asks
 * on every step of a structured-output turn that has other tools, and on its last step.
 */
export function requiresToolCall(params: Pick<CallOptions, "toolChoice">): boolean {
  const type = params.toolChoice?.type;
  return type === "required" || type === "tool";
}

/**
 * `prompt` with the model's text answer and a request for the tool call it owed, for the next try.
 * Reasoning is left out: the providers replay it differently, and the text says what was answered.
 */
export function nudgedPrompt(prompt: Prompt, text: string): Prompt {
  return [
    ...prompt,
    ...(text.trim()
      ? [{ role: "assistant" as const, content: [{ type: "text" as const, text }] }]
      : []),
    { role: "user", content: [{ type: "text", text: TOOL_CALL_NUDGE }] },
  ];
}

/**
 * Holds a model to a required tool call. Workers AI's models (DeepSeek V4.1 Flash, GLM-5.3) can
 * answer a `toolChoice: "required"` call with text alone and finish with `stop`; the AI SDK then
 * raises a tool-choice violation, and Think ends the turn on the text, so a structured-output turn
 * fails without its report (`no-output`). When a call that requires a tool call finishes with
 * `stop` and none, this asks the model again, in the same step, with its answer and
 * `TOOL_CALL_NUDGE` appended to the prompt, up to `MAX_TOOL_CALL_NUDGES` times, and streams the
 * new call's parts after the first's, so Think sees one step that ends in a tool call. `onNudge`
 * is told of each. A finish in `FINAL_FINISHES` is passed on as it is, as is the last try's.
 * Streamed calls only: Think's turns stream.
 *
 * It must be the outermost middleware: each try is a call of the model it wraps, so the inner
 * middleware (`modelCallMiddleware()`) counts every try.
 */
export function requiredToolCallMiddleware(
  onNudge: (nudge: number, finishReason: string | undefined) => void = () => {},
): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async wrapStream({ doStream, params, model }) {
      const first = await doStream();
      if (!requiresToolCall(params)) return first;
      let reader = first.stream.getReader();
      let prompt = params.prompt;
      let nudges = 0;
      let sawToolCall = false;
      let text = "";
      return {
        ...first,
        stream: new ReadableStream<StreamPart>({
          async pull(controller) {
            for (;;) {
              const next = await reader.read();
              if (next.done) {
                controller.close();
                return;
              }
              const part = next.value;
              if (part.type === "tool-call") sawToolCall = true;
              if (part.type === "text-delta") text += part.delta;
              const answeredInText =
                part.type === "finish" &&
                !sawToolCall &&
                !FINAL_FINISHES.has(part.finishReason.unified) &&
                nudges < MAX_TOOL_CALL_NUDGES;
              if (!answeredInText) {
                // A later try's own start is not passed on: the stream has started. Read on, since
                // a pull that enqueues nothing is not called again.
                if (nudges > 0 && part.type === "stream-start") continue;
                controller.enqueue(part);
                return;
              }
              nudges += 1;
              onNudge(nudges, part.finishReason.unified);
              prompt = nudgedPrompt(prompt, text);
              text = "";
              const retry = await model.doStream({ ...params, prompt });
              reader = retry.stream.getReader();
            }
          },
          async cancel(reason) {
            await reader.cancel(reason);
          },
        }),
      };
    },
  };
}
