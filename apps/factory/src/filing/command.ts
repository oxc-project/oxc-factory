/**
 * The commands a queue records: a writer's `/fix`, `/review`, `/merge` or `@oxc-factory`, taken
 * by one of the three queues that opt in — review, captain and rebase — and kept in the filing
 * object until the run that answers it ends (`t12`, the plan's §10).
 *
 * Triage and plan record nothing: neither takes a command, so nothing they start can go
 * unanswered that way.
 *
 * A command still recorded two hours past its run's own limits is one no run answered, and the
 * sweep files it (`overdueCommand()`), so the writer sees it without watching the run. The queue
 * that took it clears the record when its run ends (`FilingAgent.clearCommand()`), so a command
 * that was answered is never filed.
 *
 * Pure: no Durable Object, no I/O, so it is unit-tested beside this file.
 */

/** One accepted command, as its queue records it and the sweep reads it. */
export interface CommandRecord {
  /** The repository the command was given in. */
  repo: string;
  /** The issue or pull request it was given on. */
  issue: number;
  /**
   * The comment that gave it, by its GitHub id; null for a `/review`, whose trigger carries no
   * comment id (`review/webhook.ts`).
   */
  comment: number | null;
  /** The run the queue started for it, which answers it or does not. */
  run: string;
  /** The Workflow that runs it, e.g. `WORKFLOW_REVIEW`, so the sweep can read its status. */
  workflow: string;
  /** The queue that took it: `review`, `captain` or `rebase`. */
  agent: string;
  /** When the queue accepted it, in epoch milliseconds. */
  at: number;
  /**
   * How long its run may take, in milliseconds: the run's own timeouts plus the wait for a slot
   * in the queue, as the agent that took it defines them.
   */
  limit: number;
}

/** The record name the filing object keeps the commands under (`FilingAgent.getRecord()`). */
export const COMMAND_RECORD = "commands";

/** What a clear names: one run's record, or the one a comment gave on an issue or pull request. */
export type CommandWhere = { run: string } | { issue: number; comment: number | null };

/**
 * `current` with `record` in it: one entry per run, so a delivery that records the same command
 * again changes nothing, and a re-recorded one replaces what was there.
 */
export function withCommand(
  current: readonly CommandRecord[],
  record: CommandRecord,
): CommandRecord[] {
  return [...current.filter((one) => one.run !== record.run), record];
}

/** `current` without the records `where` names. */
export function withoutCommand(
  current: readonly CommandRecord[],
  where: CommandWhere,
): CommandRecord[] {
  return current.filter((one) => !matches(one, where));
}

/** Whether `record` is the one `where` names. */
function matches(record: CommandRecord, where: CommandWhere): boolean {
  if ("run" in where) return record.run === where.run;
  return record.issue === where.issue && record.comment === where.comment;
}

/**
 * The commands `value` holds, as the object stored them: a value that is not a list, or an entry
 * that does not name the repository, run, workflow and time the sweep needs, says nothing, so
 * the sweep files no report on a guess.
 */
export function commandRecords(value: unknown): CommandRecord[] {
  if (!Array.isArray(value)) return [];
  const records: CommandRecord[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const { repo, issue, comment, run, workflow, agent, at, limit } = record;
    if (typeof repo !== "string" || repo === "") continue;
    if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue <= 0) continue;
    if (comment !== null && (typeof comment !== "number" || !Number.isSafeInteger(comment))) {
      continue;
    }
    if (typeof run !== "string" || run === "") continue;
    if (typeof workflow !== "string" || workflow === "") continue;
    if (typeof agent !== "string" || agent === "") continue;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) continue;
    records.push({
      repo,
      issue,
      comment: comment as number | null,
      run,
      workflow,
      agent,
      at,
      limit,
    });
  }
  return records;
}

/**
 * How long past its run's own limits a command must stay recorded before the sweep files it: two
 * hours, a margin over limits that may under-count a run's turns. A captain's request may take six
 * 30-minute turns where `CAPTAIN_RUN_MS` counts three, and a review may take a second 60-minute
 * turn (`REVIEW_SANDBOX_RETRIES`), so a run still working is not filed as unanswered.
 */
export const COMMAND_GRACE_MS = 2 * 60 * 60_000;

/**
 * Whether `record`'s command has had no answer: its run's own limits and the two hours past them
 * (`COMMAND_GRACE_MS`) have passed, and the run has not ended (`ended`), so nothing will answer
 * it now. A run that ended is the queue's to clear, and the sweep files nothing for it.
 */
export function overdueCommand(record: CommandRecord, now: number, ended: boolean): boolean {
  return !ended && now - record.at > record.limit + COMMAND_GRACE_MS;
}
