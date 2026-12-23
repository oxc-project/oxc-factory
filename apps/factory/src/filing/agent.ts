/**
 * The filing records: one plain Durable Object per repository, named by its full name, like
 * `SnapshotRegistry` and `RebaseQueueAgent` (no container, no sandbox, no conversation). It holds
 * what the factory knows about the issues it files itself, and decides nothing GitHub can see:
 *
 * - the key → issue map, the truth of what a report's key already filed (`keyed()`, `filed()`);
 * - the day's ledger: the issues that took a comment or a reopen that day (`ledger()`);
 * - the boards the sweep watches, by direction issue (`boards()`, `putBoard()`, `removeBoard()`);
 * - the key's pending open, which makes an open safe on a step retry and with two callers, and
 *   the issue's pending comment or reopen, which does the same for a repeat (`decide()`);
 * - one group per cause (`./group.ts`): the issue that covers every report of that cause, the runs
 *   it lists, and the lease of the one caller that writes it (`group()`, `groupSnapshot()`,
 *   `groupSynced()`). The object is single-threaded, so of two reports of one cause asked at
 *   once, the second finds the first's group and joins it instead of opening a second issue;
 * - the records the later tasks keep, by name: the red main (t05), the queue's commands (t12)
 *   (`getRecord()`, `putRecord()`);
 * - the runs a report named, one entry each with its time, and the logs' first check's issue
 *   (`storeRun()`, `storedRuns()`, `firstCheck()`), which parts 2 and 3 read to count a run once;
 * - the red-main record: the last read of the default branch's head and the hold it sets
 *   (`recordMain()`, `mainHeld()`), which the sweep and a run's advance report to and nothing
 *   else writes.
 *
 * Every GitHub read and write stays in a Workflow step, as AGENTS.md's Security rule says: the
 * weekly upgrade's issue too, which the `weekly` Workflow's file-issue step files
 * (`./weekly-workflow.ts`). This object holds no credential and calls GitHub never. A step reads
 * the live state, asks `decide()`, writes what the decision says (`./step.ts`), and reports the
 * issue number back here.
 */
import { DurableObject } from "cloudflare:workers";
import { factoryRepository } from "../served.ts";
import { emptyLedger, noteIssue, notedKey, type FilingLedger } from "./budget.ts";
import {
  COMMAND_RECORD,
  type CommandRecord,
  type CommandWhere,
  commandRecords,
  withCommand,
  withoutCommand,
} from "./command.ts";
import {
  filingDecision,
  sameCaller,
  type FilingAnswer,
  type FilingAsk,
  type FilingCaller,
  type OpenedGroup,
  type PendingNote,
  type PendingOpen,
} from "./decide.ts";
import { groupCause, GROUP_LEASE_MS, type FilingGroup } from "./group.ts";
import { mainHeld as heldRecord, recordMainRead, type MainRead, type MainRecord } from "./main.ts";
import { isLogReport, reportKey, type FilingRepos, type Report } from "./report.ts";

/** The day's ledger, as the object stores it. */
const LEDGER_KEY = "ledger";

/** The prefix of the boards' storage: one entry per direction issue, by its number. */
const BOARD_PREFIX = "board:";

/** The prefix of a key's recorded issue. */
const KEYED_PREFIX = "keyed:";

/** The prefix of a key's pending open. */
const PENDING_PREFIX = "pending:";

/** The prefix of an issue's pending comment or reopen, by `repo#issue` (`notedKey()`). */
const NOTING_PREFIX = "noting:";

/** The prefix of a cause's group (`groupCause()`). */
const GROUP_PREFIX = "group:";

/** The prefix of the records the later tasks keep. */
const RECORD_PREFIX = "record:";

/** The prefix of a run a report named: one entry per run id, so two reports at once add two. */
const RUN_PREFIX = "run:";

/** The name of the record the logs' first check leaves: the issue it filed. */
const FIRST_CHECK_RECORD = "first-check";

/** How long the object remembers a run a report named: 14 days, longer than any check counts. */
export const STORED_RUN_MS = 14 * 24 * 60 * 60 * 1000;

/** A run a report named, as the object stores it: the id, and when the report came. */
export interface StoredRun {
  run: string;
  /** When the report that named it was filed, in epoch milliseconds. */
  at: number;
}

/** The name of the red-main record: the last head read, and whether new builds are held. */
const MAIN_RECORD = "main";

/** The issue a report's key filed or commented on: the map's entry, as the object records it. */
export interface KeyedIssueRecord {
  /** The repository the issue is in, as the step that opened or adopted it reported. */
  repo: string;
  issue: number;
  /**
   * The caller that joined the key to its group's issue, so its retry joins again instead of
   * commenting; absent for a key that opened, adopted or commented on its issue alone.
   */
  by?: FilingCaller | undefined;
}

/** A board the sweep watches: its direction issue, its revision and the sha its approval named. */
export interface BoardRecord {
  /** The direction issue whose board it is. */
  issue: number;
  /** The board revision the sweep last read: the number of revisions on `factory/plan-<n>`. */
  revision: number;
  /** The approved board's head sha (`approval.json`'s `approved_sha`). */
  approved: string;
}

/** What a step asks `decide()`: everything a decision needs but the object's own records. */
export type FilingAskInput = Omit<
  FilingAsk,
  "ledger" | "pending" | "notes" | "repos" | "group" | "keyedBy" | "firstCheck"
>;

/** What `filed()` answers: whether the group's issue must list members that joined meanwhile. */
export interface FiledAnswer {
  /** True when the step holds the group's lease and its body shows fewer members than joined. */
  resync: boolean;
}

/**
 * The repositories a report files in: the factory's own (`FACTORY_REPO`), and the one the run
 * worked on (`report.repo`).
 */
function reposOf(env: Env, report: Report): FilingRepos {
  return { factory: factoryRepository(env), target: report.repo };
}

export class FilingAgent extends DurableObject<Env> {
  /** The issue the key filed or commented on, as the map records it; null when it recorded none. */
  async keyed(key: string): Promise<KeyedIssueRecord | null> {
    return (await this.ctx.storage.get<KeyedIssueRecord>(`${KEYED_PREFIX}${key}`)) ?? null;
  }

  /**
   * The repository's filing ledger: the day, and the issues noted that day. A ledger stored with
   * the old day's cap reads as its day and notes alone.
   */
  async ledger(): Promise<FilingLedger> {
    const stored = await this.ctx.storage.get<FilingLedger>(LEDGER_KEY);
    return stored === undefined ? emptyLedger() : { day: stored.day, noted: stored.noted };
  }

  /**
   * Decides `ask`, and records what the decision takes: the ledger, and the key's pending open.
   * A repository with `agents.self_filing` off answers no decision for a `main`, `env` or `idle`
   * report, and a decision for every other kind, which files in the factory's own repository. The
   * same caller asking again gets the same open.
   */
  async decide(ask: FilingAskInput): Promise<FilingAnswer> {
    const key = reportKey(ask.report);
    const ledger = await this.ledger();
    const pending = await this.ctx.storage.get<PendingOpen>(`${PENDING_PREFIX}${key}`);
    const notes = await this.#notes(ask.now);
    const cause = groupCause(ask.report);
    const group = cause === null ? null : await this.group(cause);
    const keyedRecord = await this.keyed(key);
    const answer = filingDecision({
      ...ask,
      repos: reposOf(this.env, ask.report),
      ledger,
      pending: pending ?? null,
      notes,
      group,
      keyedBy: keyedRecord?.by ?? null,
      firstCheck: isLogReport(ask.report) ? await this.firstCheck() : null,
    });
    if (answer.decision !== null) {
      if (answer.group !== undefined) {
        await this.ctx.storage.put(`${GROUP_PREFIX}${answer.group.cause}`, answer.group);
      }
      const decision = answer.decision;
      if (decision.action === "join" && decision.issue !== null) {
        // The key maps to its group's issue now, so a repeat of it comments there, once a day.
        const record: KeyedIssueRecord = {
          repo: decision.repo,
          issue: decision.issue,
          by: ask.caller,
        };
        await this.ctx.storage.put(`${KEYED_PREFIX}${key}`, record);
      }
      await this.ctx.storage.put(LEDGER_KEY, answer.decision.ledger);
      if (answer.pending === null) {
        await this.ctx.storage.delete(`${PENDING_PREFIX}${key}`);
      } else {
        await this.ctx.storage.put(`${PENDING_PREFIX}${key}`, answer.pending);
      }
      if (answer.note !== null) {
        await this.ctx.storage.put(`${NOTING_PREFIX}${answer.note.issue}`, answer.note);
      }
    }
    return answer;
  }

  /**
   * The comment and reopen leases that still hold at `now`, by issue. A lease whose step died
   * without reporting back is deleted here once it has passed, so the list stays short.
   */
  async #notes(now: number): Promise<Record<string, PendingNote>> {
    const stored = await this.ctx.storage.list<PendingNote>({ prefix: NOTING_PREFIX });
    const notes: Record<string, PendingNote> = {};
    const passed: string[] = [];
    for (const [name, note] of stored) {
      if (note.leaseUntil > now) notes[note.issue] = note;
      else passed.push(name);
    }
    if (passed.length > 0) await this.ctx.storage.delete(passed);
    return notes;
  }

  /**
   * Writes the issue `key` is on into the map, and clears the key's pending open and the issue's
   * pending comment or reopen: the step calls it with the issue it opened, the one it adopted by
   * its marker after a lost record, or the one it commented on or reopened.
   *
   * `noted` is when a comment or a reopen of that issue succeeded: only then does the day's ledger
   * record it, so a write that fails is tried again rather than counted as done.
   */
  async filed(input: {
    key: string;
    repo: string;
    issue: number;
    noted?: number | undefined;
    /** The group the step opened the issue for, with the caller that opened it. */
    group?: OpenedGroup | undefined;
    caller?: FilingCaller | undefined;
    now?: number | undefined;
    /**
     * The other keys the issue covers: the logs' first check maps every error it lists to it
     * (`coveredKeys()`), so each error's key is that issue's from then on.
     */
    keys?: readonly string[] | undefined;
    /** Whether this issue is the logs' first check's, which the object records once. */
    firstCheck?: boolean | undefined;
  }): Promise<FiledAnswer> {
    const record: KeyedIssueRecord = { repo: input.repo, issue: input.issue };
    if (input.group !== undefined && input.caller !== undefined) record.by = input.caller;
    await this.ctx.storage.put(`${KEYED_PREFIX}${input.key}`, record);
    for (const key of input.keys ?? []) {
      if (key === input.key) continue;
      await this.ctx.storage.put(`${KEYED_PREFIX}${key}`, record);
    }
    if (input.firstCheck === true) {
      await this.putRecord(FIRST_CHECK_RECORD, { issue: input.issue });
    }
    await this.ctx.storage.delete(`${PENDING_PREFIX}${input.key}`);
    await this.ctx.storage.delete(`${NOTING_PREFIX}${notedKey(input)}`);
    if (input.noted !== undefined) {
      const ledger = await this.ledger();
      await this.ctx.storage.put(
        LEDGER_KEY,
        noteIssue(ledger, { repo: input.repo, issue: input.issue }, input.noted),
      );
    }
    if (input.group === undefined) return { resync: false };
    return await this.#groupOpened(input.group, input.repo, input.issue, input.caller, input.now);
  }

  /**
   * Records the issue a group's open created or adopted: every member that joined while it was
   * being opened now maps to it, and the opener keeps the lease only when the body it wrote shows
   * fewer members than joined (`resync`), to list them; otherwise the lease is released.
   */
  async #groupOpened(
    opened: OpenedGroup,
    repo: string,
    issue: number,
    caller: FilingCaller | undefined,
    now: number | undefined,
  ): Promise<FiledAnswer> {
    const group = await this.group(opened.cause);
    if (group === null || group.id !== opened.id) return { resync: false };
    for (const waiting of group.waiting) {
      const record: KeyedIssueRecord = { repo, issue, by: waiting.caller };
      await this.ctx.storage.put(`${KEYED_PREFIX}${waiting.key}`, record);
    }
    const shown = Math.max(group.shown, opened.shown);
    const resync = shown < group.count && caller !== undefined;
    const next: FilingGroup = {
      ...group,
      repo,
      issue,
      shown,
      waiting: [],
      lease:
        resync && caller !== undefined
          ? { caller, leaseUntil: (now ?? Date.now()) + GROUP_LEASE_MS }
          : null,
    };
    await this.ctx.storage.put(`${GROUP_PREFIX}${group.cause}`, next);
    return { resync };
  }

  /** The group of `cause` as it is, or null when the object holds none. */
  async group(cause: string): Promise<FilingGroup | null> {
    return (await this.ctx.storage.get<FilingGroup>(`${GROUP_PREFIX}${cause}`)) ?? null;
  }

  /**
   * The group `id` of `cause`, for `caller` to write its issue's run list: null when the group is
   * another one now, its issue is not known, or another caller holds its lease. A lease that
   * passed is taken over, and the caller's own is extended.
   */
  async groupSnapshot(input: {
    cause: string;
    id: string;
    caller: FilingCaller;
    now: number;
  }): Promise<FilingGroup | null> {
    const group = await this.group(input.cause);
    if (group === null || group.id !== input.id || group.issue === null) return null;
    const lease = group.lease;
    if (lease !== null && lease.leaseUntil > input.now && !sameCaller(lease.caller, input.caller)) {
      return null;
    }
    const next: FilingGroup = {
      ...group,
      lease: { caller: input.caller, leaseUntil: input.now + GROUP_LEASE_MS },
    };
    await this.ctx.storage.put(`${GROUP_PREFIX}${group.cause}`, next);
    return next;
  }

  /**
   * Records that `caller` wrote the group's issue with `shown` members listed, and answers whether
   * that is all of them: then its lease is released; else it keeps the lease and writes again.
   */
  async groupSynced(input: {
    cause: string;
    id: string;
    caller: FilingCaller;
    shown: number;
  }): Promise<boolean> {
    const group = await this.group(input.cause);
    if (group === null || group.id !== input.id) return true;
    const shown = Math.max(group.shown, input.shown);
    const done = shown >= group.count;
    const mine = group.lease !== null && sameCaller(group.lease.caller, input.caller);
    await this.ctx.storage.put(`${GROUP_PREFIX}${group.cause}`, {
      ...group,
      shown,
      lease: done && mine ? null : group.lease,
    });
    return done || !mine;
  }

  /** The boards the sweep watches, by direction issue, oldest issue number first. */
  async boards(): Promise<BoardRecord[]> {
    const stored = await this.ctx.storage.list<BoardRecord>({ prefix: BOARD_PREFIX });
    return [...stored.values()].sort((one, other) => one.issue - other.issue);
  }

  /** The board of direction issue `issue`, or null when the sweep does not watch it. */
  async board(issue: number): Promise<BoardRecord | null> {
    return (await this.ctx.storage.get<BoardRecord>(`${BOARD_PREFIX}${issue}`)) ?? null;
  }

  /** Records the board the sweep watches: its revision and its approved sha. */
  async putBoard(board: BoardRecord): Promise<void> {
    await this.ctx.storage.put(`${BOARD_PREFIX}${board.issue}`, board);
  }

  /**
   * Stops watching the board of direction issue `issue`: the advance calls it once the board is
   * done or its issue is closed. Removing a board the sweep does not watch changes nothing.
   */
  async removeBoard(issue: number): Promise<void> {
    await this.ctx.storage.delete(`${BOARD_PREFIX}${issue}`);
  }

  /**
   * The red-main record as it is, or null when no read has been recorded. The record is
   * `./main.ts`'s: the last read of the default branch's head, and whether new builds are held.
   */
  async main(): Promise<MainRecord | null> {
    return await this.getRecord<MainRecord>(MAIN_RECORD);
  }

  /** Whether new builds are held: the default branch's own checks read red and are not yet green. */
  async mainHeld(): Promise<boolean> {
    return heldRecord(await this.main());
  }

  /**
   * Records `read` of the default branch's head, and answers the record after it. A read of a sha
   * that is not the default branch's current head, or one that could not read the branch, changes
   * nothing, so the record stays as it was (null when there is none).
   */
  async recordMain(read: MainRead): Promise<MainRecord | null> {
    const previous = await this.main();
    const next = recordMainRead(previous, read);
    if (next !== null && next !== previous) await this.putRecord(MAIN_RECORD, next);
    return next;
  }

  /**
   * The commands the queues recorded and no run has answered yet, oldest first (`./command.ts`).
   * Review, captain and rebase record the writer's commands they take; the sweep files the ones
   * whose run never answered, and the queue clears the ones its run did answer.
   */
  async commands(): Promise<CommandRecord[]> {
    return commandRecords(await this.getRecord<unknown>(COMMAND_RECORD));
  }

  /**
   * Records `command`, a command a queue accepted: one entry per run, so a delivery that records
   * it again changes nothing. The queue that took it clears it when the run that answers it ends
   * (`clearCommand()`).
   */
  async recordCommand(command: CommandRecord): Promise<void> {
    await this.putRecord(COMMAND_RECORD, withCommand(await this.commands(), command));
  }

  /** Clears the records `where` names, and answers how many it cleared. */
  async clearCommand(where: CommandWhere): Promise<number> {
    const current = await this.commands();
    const next = withoutCommand(current, where);
    if (next.length !== current.length) await this.putRecord(COMMAND_RECORD, next);
    return current.length - next.length;
  }

  /**
   * The issue the logs' first check filed, or null when it has not run yet (`./decide.ts`). A
   * check that finds the record writes nothing: every error it listed maps to that issue already.
   */
  async firstCheck(): Promise<number | null> {
    const record = await this.getRecord<{ issue: number }>(FIRST_CHECK_RECORD);
    return record === null ? null : record.issue;
  }

  /**
   * Stores `run`, a run a report named, with `at` the time the report came: one entry per run id,
   * so two reports filed at once each keep their own. A later log check reads them
   * (`storedRuns()`) and counts no run that already reported.
   */
  async storeRun(run: string, at: number): Promise<void> {
    await this.ctx.storage.put(`${RUN_PREFIX}${run}`, at);
  }

  /**
   * Every run a report named that is still worth remembering, oldest first, with the entries older
   * than `STORED_RUN_MS` deleted on the way. The logs' part-2 check counts no run this answers.
   */
  async storedRuns(now: number): Promise<StoredRun[]> {
    const stored = await this.ctx.storage.list<number>({ prefix: RUN_PREFIX });
    const kept: StoredRun[] = [];
    const stale: string[] = [];
    for (const [name, at] of stored) {
      if (now - at > STORED_RUN_MS) stale.push(name);
      else kept.push({ run: name.slice(RUN_PREFIX.length), at });
    }
    if (stale.length > 0) await this.ctx.storage.delete(stale);
    return kept.sort((one, other) => one.at - other.at);
  }

  /** A record a later task keeps by name: the red main (t05), the queue's commands (t12). */
  async getRecord<T>(name: string): Promise<T | null> {
    return (await this.ctx.storage.get<T>(`${RECORD_PREFIX}${name}`)) ?? null;
  }

  /** Keeps `value` as the record `name`, replacing the one before it. */
  async putRecord<T>(name: string, value: T): Promise<void> {
    await this.ctx.storage.put(`${RECORD_PREFIX}${name}`, value);
  }
}
