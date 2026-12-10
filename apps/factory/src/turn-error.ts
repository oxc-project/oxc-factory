/**
 * Why an agent's turn ended in an error, as the factory's own classification: a kind from a
 * fixed set and, for a model API error, the HTTP status it carried. Never the error's text, which
 * may hold agent output or a service's response. `SandboxAgent.onChatError()` records it, and a
 * Workflow's failure notice reads it back (`parseTurnFailure()`).
 */
export type TurnFailure =
  /** A model call failed with an HTTP status (`CloudflareAIError`, the AI SDK's `APICallError`). */
  | { kind: "model-http"; status: number }
  /** A model call failed without a status the factory could read. */
  | { kind: "model" }
  /** The conversation outgrew the model's context window (Workers AI's 413, Think's own classification). */
  | { kind: "context-overflow" }
  /** The model ended the turn without calling the structured-output tool. */
  | { kind: "no-output" }
  /** The structured output was larger than a Workflow event holds. */
  | { kind: "output-too-large" }
  /** The turn was interrupted (its isolate restarted) and recovery gave up. */
  | { kind: "interrupted" }
  /** The model's stream sent nothing for too long. */
  | { kind: "stalled" }
  /** Anything else. */
  | { kind: "other" };

export type TurnFailureKind = TurnFailure["kind"];

const KINDS: ReadonlySet<string> = new Set<TurnFailureKind>([
  "model-http",
  "model",
  "context-overflow",
  "no-output",
  "output-too-large",
  "interrupted",
  "stalled",
  "other",
]);

/** The names of the model client's errors that carry an HTTP status. */
const MODEL_ERRORS: ReadonlySet<string> = new Set(["CloudflareAIError", "AI_APICallError"]);
/** The status Workers AI answers a prompt past the model's context window with. */
const CONTEXT_OVERFLOW_STATUS = 413;
/** The AI SDK's error once its own retries are spent; the newest attempt is `lastError`. */
const RETRY_ERROR = "AI_RetryError";

/**
 * Think's and the agents SDK's fixed sentences for a turn that was interrupted and not taken up
 * again (`SUBMISSION_INTERRUPTED`, `TURN_NOT_CONTINUED`, `SUBMISSION_PARTLY_APPLIED`, chat recovery's default
 * `terminalMessage`).
 */
const INTERRUPTED: ReadonlySet<string> = new Set([
  "Submission was interrupted after messages were applied.",
  "Submission was interrupted and automatic continuation was declined.",
  "Submission was interrupted after messages were partially applied.",
  "The assistant was interrupted and could not recover. Please try again.",
]);

/** Think's sentence when the model ends a structured-output turn without the output tool. */
const NO_OUTPUT = /^Model ended the turn without calling the [\w-]{1,64} tool$/;
/** Think's sentence for a structured output past a Workflow event's limit. */
const TOO_LARGE = /^Structured output is \d+ bytes; a workflow event holds at most \d+$/;

/** The agents SDK's stall watchdog's sentence (`chatStreamStalledMessage()`). */
const STALLED =
  /^Chat stream stalled: no activity for \d+ms; the turn was aborted by the stall watchdog\.$/;

/** An integer HTTP status, or null. */
function httpStatus(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : null;
}

/**
 * Classify the error a turn ended with, as Think hands it to `onChatError()`. Think passes the
 * thrown object (whose `cause` or, for a spent retry, `lastError` is read too) when the turn failed in this isolate, and otherwise an `Error` holding only the
 * failure's text, which is matched against the libraries' fixed sentences above, whole, and never
 * kept. `classification` is Think's own (`ChatErrorContext.classification`).
 */
export function classifyTurnError(error: unknown, classification?: string): TurnFailure {
  if (classification === "context_overflow") return { kind: "context-overflow" };
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    const { name, statusCode, status, lastError, cause } = current as {
      name?: unknown;
      statusCode?: unknown;
      status?: unknown;
      lastError?: unknown;
      cause?: unknown;
    };
    if (typeof name === "string" && MODEL_ERRORS.has(name)) {
      const code = httpStatus(statusCode) ?? httpStatus(status);
      if (code === null) return { kind: "model" };
      // Workers AI answers a prompt past the model's context window with 413, which is a full
      // conversation rather than a failed call: Think compacts and re-runs the turn on it.
      if (code === CONTEXT_OVERFLOW_STATUS) return { kind: "context-overflow" };
      return { kind: "model-http", status: code };
    }
    if (name === "ChatStreamStalledError" || name === "StreamStalledError")
      return { kind: "stalled" };
    current = name === RETRY_ERROR ? lastError : cause;
  }
  const message =
    typeof error === "string"
      ? error
      : typeof error === "object" && error !== null
        ? (error as { message?: unknown }).message
        : undefined;
  if (typeof message !== "string") return { kind: "other" };
  if (NO_OUTPUT.test(message)) return { kind: "no-output" };
  if (TOO_LARGE.test(message)) return { kind: "output-too-large" };
  if (INTERRUPTED.has(message)) return { kind: "interrupted" };
  if (STALLED.test(message)) return { kind: "stalled" };
  return { kind: "other" };
}

/**
 * A recorded `TurnFailure`, checked again where it is read: a known kind, and for `model-http`
 * an integer status from 100 to 599. Anything else is null.
 */
export function parseTurnFailure(value: unknown): TurnFailure | null {
  if (typeof value !== "object" || value === null) return null;
  const { kind, status } = value as { kind?: unknown; status?: unknown };
  if (typeof kind !== "string" || !KINDS.has(kind)) return null;
  if (kind === "model-http") {
    const code = httpStatus(status);
    return code === null ? null : { kind, status: code };
  }
  return { kind: kind as Exclude<TurnFailureKind, "model-http"> };
}

/** How many times a turn that failed on a transient error is resumed before its failure stands. */
export const TRANSIENT_RETRIES = 2;

/**
 * The wait before each resume, in milliseconds, oldest first: long enough for a rate limit or a
 * blip to pass. An account quota that a 429 reports does not pass in that time, so it costs each
 * turn these waits before the attempt fails as it would have.
 */
export const TRANSIENT_BACKOFF_MS = [60_000, 5 * 60_000] as const;

/** The server errors a resume may get past: a gateway's or an overloaded server's. */
const TRANSIENT_SERVER: ReadonlySet<number> = new Set([500, 502, 503, 504]);

/**
 * Whether a turn that failed with `failure` may succeed if resumed as it is: a model API error
 * that is rate limiting (429), a timeout (408), a server or gateway error (500, 502–504, and
 * Cloudflare's 52x), a model call that failed without a status, a stalled stream, or an
 * interrupted turn. Not a context overflow, a turn without output, an oversized output, another
 * status (a 501 or 505 among them) or anything unknown, which a resume would only repeat.
 */
export function isTransient(failure: TurnFailure | null): boolean {
  if (failure === null) return false;
  switch (failure.kind) {
    case "model-http":
      return (
        failure.status === 408 ||
        failure.status === 429 ||
        TRANSIENT_SERVER.has(failure.status) ||
        (failure.status >= 520 && failure.status <= 530)
      );
    case "model":
    case "stalled":
    case "interrupted":
      return true;
    default:
      return false;
  }
}
