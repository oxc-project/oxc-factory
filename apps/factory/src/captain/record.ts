/**
 * The factory's own record of the captain's earlier requests on one thread
 * (`docs/design/captain-agent.md` §5): each request's comment id, its first line, the findings its
 * answer returned and the reply it got, kept in the captain's Durable Object. It is never read back
 * from a comment's text, so an edited comment cannot rewrite what the captain answered, and it is
 * capped, so a long thread cannot fill the next turn's context.
 *
 * It also holds what one run leaves behind for the rest of that run (`docs/…` §4): the proof its
 * approving write stands on, which the plan agent the captain hands the write to reads back, and
 * each write step's result as the step records it, which the reply and the thread's record entry
 * list. Both are read through the Durable Object, never from a trigger.
 */
import { z } from "zod";
import type { RecordedAction, RecordEntry } from "./prompt.ts";
import { firstLine, findingsOf, type AnswerReport } from "./report.ts";
import { MAX_RECORD_ENTRIES } from "./limits.ts";

/**
 * Most writes one captain run records: a report proposes a handful of actions at most
 * (`captain/actions.ts` caps each kind), and a run answers one request, so this is a ceiling no
 * run reaches; a value past it is a storage the factory did not write.
 */
export const MAX_WRITES = 20;

/**
 * One request as the factory keeps it: the entry `renderRecord()` shows, and the reply's URL, so a
 * maintainer's follow-up can be traced back to what was answered.
 */
export type CaptainRecordEntry = RecordEntry & { reply: string };

/** One action's name and result, as the thread's record and a run's writes both keep them. */
const actionSchema = z.object({ name: z.string(), result: z.string() });

/** What one entry is, for reading the record back from storage without trusting it. */
const entrySchema = z.object({
  comment: z.number(),
  at: z.string(),
  author: z.string(),
  request: z.string(),
  findings: z.array(z.string()),
  actions: z.array(actionSchema),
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
  /** What the run's write steps recorded: the actions the entry lists are the ones it wrote. */
  writes: readonly CaptainWrite[];
}

/**
 * The entry one answered request leaves: its comment id, its first line, the findings the answer
 * returned (capped, `findingsOf()`), the writes the run's steps recorded and the reply.
 */
export function recordEntryOf(request: RecordedRequest): CaptainRecordEntry {
  return {
    comment: request.comment,
    at: request.at,
    author: request.author,
    request: firstLine(request.text),
    findings: findingsOf(request.report),
    actions: writtenWrites(request.writes),
    reply: request.reply,
  };
}

/**
 * What one captain run's approving write stands on (`docs/design/captain-agent.md` §4): the issue
 * the run wrote, the label it added and the id of the `labeled` event its own write made. The plan
 * run the captain hands the write to reads this from the captain's Durable Object, never from the
 * trigger, and refuses a proof this record does not name.
 */
export interface CaptainProofRecord {
  /** The issue the captain's write is on: the plan run's own issue. */
  issue: number;
  /** The label the run added, as GitHub spells it: `implement: run` or `plan: run`. */
  label: string;
  /** The id of the `labeled` event the App's write made, which the issue's events must show. */
  eventId: number;
}

const proofSchema = z.object({ issue: z.number(), label: z.string(), eventId: z.number() });

/**
 * The proof record `value` holds, or null when it is not one: storage the factory wrote itself,
 * read defensively, so a bad value refuses the proof and never the run.
 */
export function parseProofRecord(value: unknown): CaptainProofRecord | null {
  const parsed = proofSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * What one write step of a captain run did, as the run's record of writes keeps it: the action's
 * name (`captain/actions.ts` names it) and what it wrote, in one fixed line, which action of the
 * report it is, and whether it is the attempt the step recorded before its API call or what it
 * wrote. The reply, the thread's record entry and a failed run's note read this back
 * (`captain/workflow.ts`), so what the factory says it wrote is what its own steps recorded,
 * never the turn's text.
 */
export interface CaptainWrite extends RecordedAction {
  /** The action's index in the report's `actions`, so a retried step finds its own entry. */
  action: number;
  /** `attempted` before the API call; `written` once the step has written. */
  state: "attempted" | "written";
}

const writeSchema = z.object({
  name: z.string(),
  result: z.string(),
  action: z.number().int().nonnegative(),
  state: z.enum(["attempted", "written"]),
});

const writesSchema = z.array(writeSchema).catch([]);

/**
 * The writes `value` holds, oldest first, or none when it is not a record: storage the factory
 * wrote itself, read defensively so a bad value costs the reply its list and never the run.
 */
export function parseWrites(value: unknown): CaptainWrite[] {
  return writesSchema.parse(value) as CaptainWrite[];
}

/**
 * The entry a write step records before its API call: the attempt, so a retry that finds the
 * issue or the comment it may already have written knows the earlier attempt reached the call.
 */
export function attemptWrite(name: string, action: number): CaptainWrite {
  return { name, result: "", action, state: "attempted" };
}

/** The entry a write step records once it wrote: what it wrote, in one fixed line. */
export function writtenWrite(name: string, action: number, result: string): CaptainWrite {
  return { name, result, action, state: "written" };
}

/**
 * What the run wrote, as the reply and the thread's record entry list it: the steps' results,
 * oldest first. An attempt that wrote nothing is not one of them.
 */
export function writtenWrites(writes: readonly CaptainWrite[]): RecordedAction[] {
  return writes
    .filter((write) => write.state === "written")
    .map(({ name, result }) => ({ name, result }));
}

/**
 * `writes` with `write` after them, keeping the newest `MAX_WRITES`: an entry for the same
 * action and state is replaced where it is, so a retried step records one entry and not two.
 */
export function appendWrite(writes: readonly CaptainWrite[], write: CaptainWrite): CaptainWrite[] {
  const at = writes.findIndex((one) => one.action === write.action && one.state === write.state);
  if (at === -1) return [...writes, write].slice(-MAX_WRITES);
  const next = [...writes];
  next[at] = write;
  return next;
}
