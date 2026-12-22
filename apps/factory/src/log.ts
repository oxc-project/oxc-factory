/**
 * Structured logs for Workers Logs. Logging an object (not a string) makes every field
 * queryable, so a whole run can be pulled up by filtering on `runId`.
 */

/** Output kept per stream in a log line; the tail, where errors usually are. */
export const LOG_OUTPUT_CHARS = 4000;

type Level = "info" | "warn" | "error";

export function log(event: string, fields: Record<string, unknown> = {}, level: Level = "info") {
  // The event name is written last, so a field called `event` cannot replace it: the name is what
  // Workers Logs and `scripts/logs.ts` filter on. GitHub's event goes in `githubEvent`.
  const entry = { ...fields, event };
  if (level === "error") console.error(entry);
  else if (level === "warn") console.warn(entry);
  else console.log(entry);
}

/**
 * The events that report a guard's refusal of a change: the guard worked, so they are warnings,
 * never errors. `logRefusal()` accepts no other name, so the level stays uniform.
 */
export const REFUSAL_EVENTS = [
  "area-violation",
  "protected-change-rejected",
  "sensitive-change-rejected",
  "unsupported-change-rejected",
  "package-manager-change-rejected",
  "bump-change-rejected",
  "draft-binary-rejected",
  "draft-marker-rejected",
] as const;

/** Logs a guard's refusal of a change as a warning: a guard that turned a change away worked. */
export function logRefusal(
  event: (typeof REFUSAL_EVENTS)[number],
  fields: Record<string, unknown> = {},
): void {
  log(event, fields, "warn");
}

/** Message and stack of an unknown thrown value, for logging. */
export function describeError(error: unknown): { message: string; stack?: string } {
  return error instanceof Error
    ? { message: error.message, stack: error.stack }
    : { message: String(error) };
}
