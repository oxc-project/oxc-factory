/**
 * Structured logs for Workers Logs. Logging an object (not a string) makes every field
 * queryable, so a whole run can be pulled up by filtering on `runId`.
 */

/** Output kept per stream in a log line; the tail, where errors usually are. */
export const LOG_OUTPUT_CHARS = 4000;

export type Level = "info" | "warn" | "error";

/** Where a deployment keeps its logs besides the console: `setLogSink()`. */
export type LogSink = (entry: Record<string, unknown>, level: Level, time: number) => void;

let sink: LogSink | undefined;

/**
 * Sends every log entry to `next` as well as to the console, for a deployment whose platform
 * keeps no queryable logs (a Void platform keeps 7 days, per request): it records each run's
 * events itself. A sink that throws loses that entry and nothing else.
 */
export function setLogSink(next: LogSink | undefined): void {
  sink = next;
}

export function log(event: string, fields: Record<string, unknown> = {}, level: Level = "info") {
  const entry = { event, ...fields };
  if (level === "error") console.error(entry);
  else if (level === "warn") console.warn(entry);
  else console.log(entry);
  if (sink) {
    try {
      sink(entry, level, Date.now());
    } catch (error) {
      console.warn({ event: "log-sink-failed", message: String(error) });
    }
  }
}

/** Message and stack of an unknown thrown value, for logging. */
export function describeError(error: unknown): { message: string; stack?: string } {
  return error instanceof Error
    ? { message: error.message, stack: error.stack }
    : { message: String(error) };
}
