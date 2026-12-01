/**
 * Structured logs for Workers Logs. Logging an object (not a string) makes every field
 * queryable, so a whole run can be pulled up by filtering on `runId`.
 */

/** Output kept per stream in a log line; the tail, where errors usually are. */
export const LOG_OUTPUT_CHARS = 4000;

type Level = "info" | "warn" | "error";

export function log(event: string, fields: Record<string, unknown> = {}, level: Level = "info") {
  const entry = { event, ...fields };
  if (level === "error") console.error(entry);
  else if (level === "warn") console.warn(entry);
  else console.log(entry);
}

/** Message and stack of an unknown thrown value, for logging. */
export function describeError(error: unknown): { message: string; stack?: string } {
  return error instanceof Error
    ? { message: error.message, stack: error.stack }
    : { message: String(error) };
}
