/**
 * The factory's own record of the captain's earlier requests on one thread
 * (`docs/design/captain-agent.md` §5): each request's comment id, its first line, the findings its
 * answer returned and the reply it got, kept in the captain's Durable Object. It is never read back
 * from a comment's text, so an edited comment cannot rewrite what the captain answered, and it is
 * capped, so a long thread cannot fill the next turn's context.
 */
import { z } from "zod";
import type { RecordEntry } from "./prompt.ts";
import { firstLine, findingsOf, type AnswerReport } from "./report.ts";
import { MAX_RECORD_ENTRIES } from "./limits.ts";

/**
 * One request as the factory keeps it: the entry `renderRecord()` shows, and the reply's URL, so a
 * maintainer's follow-up can be traced back to what was answered.
 */
export type CaptainRecordEntry = RecordEntry & { reply: string };

/** What one entry is, for reading the record back from storage without trusting it. */
const entrySchema = z.object({
  comment: z.number(),
  at: z.string(),
  author: z.string(),
  request: z.string(),
  findings: z.array(z.string()),
  actions: z.array(z.object({ name: z.string(), result: z.string() })),
  reply: z.string(),
});

const recordSchema = z.array(entrySchema).catch([]);

/**
 * The record `value` holds, or an empty one when it is not a record: storage the factory wrote
 * itself, read defensively so a bad value costs a follow-up's context and never the run.
 */
export function parseRecord(value: unknown): CaptainRecordEntry[] {
  return recordSchema.parse(value) as CaptainRecordEntry[];
}

/** `entries` with `entry` after them, keeping the newest `MAX_RECORD_ENTRIES`. */
export function appendRecord(
  entries: readonly CaptainRecordEntry[],
  entry: CaptainRecordEntry,
): CaptainRecordEntry[] {
  return [...entries, entry].slice(-MAX_RECORD_ENTRIES);
}

/** What `recordEntryOf()` builds an entry from: the request, its report and the reply posted. */
export interface RecordedRequest {
  /** The request's comment id, as the run read it. */
  comment: number;
  /** When the factory answered, ISO 8601. */
  at: string;
  /** The login GitHub gave the comment, live. */
  author: string;
  /** The request's text after the mention. */
  text: string;
  /** The answer the reply posted. */
  report: AnswerReport;
  /** The reply's URL. */
  reply: string;
}

/**
 * The entry one answered request leaves: its comment id, its first line, the findings the answer
 * returned (capped, `findingsOf()`) and the reply. No action has run yet: the captain only answers.
 */
export function recordEntryOf(request: RecordedRequest): CaptainRecordEntry {
  return {
    comment: request.comment,
    at: request.at,
    author: request.author,
    request: firstLine(request.text),
    findings: findingsOf(request.report),
    actions: [],
    reply: request.reply,
  };
}
