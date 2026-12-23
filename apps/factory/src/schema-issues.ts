/**
 * The failing fields of an agent's structured output, read from the Zod error that refused a
 * turn and from the output schema, never from the report. A prompt that asks the model for its
 * report again and a log that says why a turn's output was refused both show
 * `renderSchemaIssues()`; the planner's failure notice reads the same fields and keeps its own,
 * shorter sentence (`plan/report.ts`).
 *
 * Only what the schema says is named. A key the model invented shows as `?`, since
 * `maskedPath()` walks the output schema, and an issue's `message` is never read, since it can
 * quote the output. The keys of an `unrecognized_keys` issue are the model's own words too, so
 * they are never read either.
 */
import { z } from "zod";

/** The most failing fields a prompt or a log names, so its text stays readable. */
export const SCHEMA_ISSUES_NAMED = 20;

/** The most failing fields the planner's failure notice names, so its sentence stays readable. */
export const NOTICE_SCHEMA_ISSUES = 3;

/**
 * One failing field, as a prompt, a log or a notice names it: its masked path, its Zod code, and
 * what the issue says about the field from the schema alone.
 */
export interface SchemaIssue {
  /** The path, each segment masked: an index, a declared key, or `?` for a key the model chose. */
  path: string;
  /** The issue's Zod code (`invalid_type`, `too_big`, ...), a literal of Zod's. */
  code: string;
  /** The type Zod expected, when the issue carries a string one. */
  expected?: string;
  /**
   * The values the schema allows: an `invalid_value` issue's own (`values`), or the ones a
   * discriminated union allows, which a wrong discriminator carries in its `options`.
   */
  values?: readonly string[];
  /** The limit the value passed, from a `too_big` issue. */
  maximum?: number;
  /** The least the value needed, from a `too_small` issue. */
  minimum?: number;
  /** True when the limit itself is refused too (`z.number().positive()` refuses 0). */
  exclusive?: true;
}

/** The failing fields a Zod error names: those to show (`named`), and how many more there are. */
export interface SchemaIssues {
  named: SchemaIssue[];
  more: number;
}

/**
 * The failing fields a Zod error names, at most `limit` of them, and how many more there are.
 * `schema` is the output schema the turn's output failed, whose keys mask each path; null when
 * the caller has none, which masks every key.
 */
export function readSchemaIssues(
  cause: unknown,
  schema: z.ZodType | null,
  limit: number,
): SchemaIssues {
  const issues =
    typeof cause === "object" && cause !== null
      ? (cause as { issues?: unknown }).issues
      : undefined;
  if (!Array.isArray(issues)) return { named: [], more: 0 };
  const named: SchemaIssue[] = [];
  let total = 0;
  for (const issue of issues) {
    const read = readSchemaIssue(issue, schema);
    if (read === null) continue;
    total++;
    if (named.length < limit) named.push(read);
  }
  return { named, more: total - named.length };
}

/** One Zod issue as the factory names it, or null when it is not issue-shaped. */
function readSchemaIssue(issue: unknown, schema: z.ZodType | null): SchemaIssue | null {
  if (typeof issue !== "object" || issue === null) return null;
  const { path, code, expected, values, options, maximum, minimum, inclusive } = issue as {
    path?: unknown;
    code?: unknown;
    expected?: unknown;
    values?: unknown;
    options?: unknown;
    maximum?: unknown;
    minimum?: unknown;
    inclusive?: unknown;
  };
  if (typeof code !== "string") return null;
  const read: SchemaIssue = { path: maskedPath(Array.isArray(path) ? path : [], schema), code };
  if (typeof expected === "string") read.expected = expected;
  const allowed = allowedValues(code, values, options);
  if (allowed !== undefined) read.values = allowed;
  if (code === "too_big" && typeof maximum === "number") read.maximum = maximum;
  if (code === "too_small" && typeof minimum === "number") read.minimum = minimum;
  if (inclusive === false && (read.maximum !== undefined || read.minimum !== undefined)) {
    read.exclusive = true;
  }
  return read;
}

/**
 * The values an issue allows, read from the issue and never from the output: an `invalid_value`
 * issue's `values` (an enum's), or an `invalid_union` issue's `options` (the discriminators of a
 * discriminated union, which a wrong one names that way). Undefined when the issue names none,
 * or none the factory prints.
 */
function allowedValues(code: string, values: unknown, options: unknown): string[] | undefined {
  const raw = code === "invalid_value" ? values : code === "invalid_union" ? options : undefined;
  if (!Array.isArray(raw)) return undefined;
  const allowed: string[] = [];
  for (const value of raw) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      allowed.push(String(value));
    }
  }
  return allowed.length === 0 ? undefined : allowed;
}

/**
 * One failing field on one line: the masked path, then the type Zod expected, the values the
 * schema allows, or the limit the value passed. An issue that names none of those shows its code
 * instead, which is the factory's own word, never the report's.
 */
export function schemaIssueLine(issue: SchemaIssue): string {
  const details: string[] = [];
  if (issue.expected !== undefined) details.push(`expected ${issue.expected}`);
  if (issue.values !== undefined) details.push(`one of ${issue.values.join(", ")}`);
  details.push(...limitText(issue));
  if (details.length === 0) details.push(issue.code);
  return `${issue.path}: ${details.join("; ")}`;
}

/** The limit an issue names, in words: an exclusive one refuses the number itself too. */
export function limitText(issue: SchemaIssue): string[] {
  const text: string[] = [];
  if (issue.maximum !== undefined) {
    text.push(`${issue.exclusive ? "less than" : "at most"} ${issue.maximum}`);
  }
  if (issue.minimum !== undefined) {
    text.push(`${issue.exclusive ? "more than" : "at least"} ${issue.minimum}`);
  }
  return text;
}

/**
 * The failing fields as one line each (`schemaIssueLine()`), then the rest counted: what a prompt
 * that asks the model again, and a log, show. "" when the error named no field.
 */
export function renderSchemaIssues(issues: SchemaIssues): string {
  const lines = issues.named.map(schemaIssueLine);
  if (issues.more > 0) lines.push(`and ${issues.more} more`);
  return lines.join("\n");
}

/**
 * A Zod issue's path as the factory names it: an array index as its number, a key the output
 * schema declares at that point by its name, and any other segment, a key the model chose, as
 * `?`. Walking the schema is what keeps a key the model invented out of a prompt, a log and a
 * comment.
 */
export function maskedPath(segments: readonly unknown[], schema: unknown): string {
  const parts: string[] = [];
  let current = walkable(schema);
  for (const segment of segments) {
    if (typeof segment === "number") {
      parts.push(`[${segment}]`);
      current = current instanceof z.ZodArray ? walkable(current.element) : null;
      continue;
    }
    const named =
      typeof segment === "string" ? declaredKey(current, segment) : { key: "?", next: null };
    parts.push(parts.length === 0 ? named.key : `.${named.key}`);
    current = named.next;
  }
  // The whole output failed, not a part of it.
  return parts.length === 0 ? "(the whole output)" : parts.join("");
}

/** The name a key segment shows and the schema it descends into: `?` and nothing if undeclared. */
function declaredKey(schema: Walked | null, segment: string): { key: string; next: Walked | null } {
  if (schema instanceof z.ZodObject) {
    if (!Object.hasOwn(schema.shape, segment)) return { key: "?", next: null };
    return { key: segment, next: walkable(schema.shape[segment]) };
  }
  if (schema instanceof z.ZodDiscriminatedUnion) return unionKey(schema, segment);
  return { key: "?", next: null };
}

/**
 * A key of a discriminated union: its discriminator, or a key at least one option declares, which
 * is the schema's own word whichever option the output chose. The path does not say which one that
 * was, so the key is walked only when every option that declares it holds the same schema there. A
 * key no option declares is `?`.
 */
function unionKey(
  union: z.ZodDiscriminatedUnion,
  segment: string,
): { key: string; next: Walked | null } {
  if (segment === union.def.discriminator) return { key: segment, next: null };
  const declared: (Walked | null)[] = [];
  for (const option of union.options) {
    if (option instanceof z.ZodObject && Object.hasOwn(option.shape, segment)) {
      declared.push(walkable(option.shape[segment]));
    }
  }
  if (declared.length === 0) return { key: "?", next: null };
  const [next = null] = declared;
  return { key: segment, next: declared.every((shape) => shape === next) ? next : null };
}

/** A schema whose declared keys a path can name. */
type Walked = z.ZodObject | z.ZodArray | z.ZodDiscriminatedUnion;

/**
 * The schema a path can walk at this point: an object with declared keys, an array, or a
 * discriminated union with its discriminator. Zod's wrappers are unwrapped on the way (a
 * `z.preprocess` is a pipe). Null where the path cannot descend any further.
 */
function walkable(schema: unknown): Walked | null {
  let current: unknown = schema;
  for (let depth = 0; depth < 16; depth++) {
    if (
      current instanceof z.ZodObject ||
      current instanceof z.ZodArray ||
      current instanceof z.ZodDiscriminatedUnion
    ) {
      return current;
    }
    current = wrapped(current);
    if (current === null) return null;
  }
  return null;
}

/**
 * The schema a wrapper holds: `ZodOptional`, `ZodNullable`, `ZodDefault`, `ZodPrefault`,
 * `ZodNonOptional`, `ZodReadonly` and `ZodCatch` keep theirs in `def.innerType`, and a pipe
 * (`z.preprocess`) its `out`.
 */
function wrapped(schema: unknown): unknown {
  if (typeof schema !== "object" || schema === null) return null;
  const { def } = schema as { def?: unknown };
  if (typeof def !== "object" || def === null) return null;
  const { innerType, out } = def as { innerType?: unknown; out?: unknown };
  return innerType ?? out ?? null;
}
