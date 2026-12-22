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
 * - the records the later tasks keep, by name: the red main (t05), the queue's commands (t12)
 *   (`getRecord()`, `putRecord()`);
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
  type FilingAnswer,
  type FilingAsk,
  type PendingNote,
  type PendingOpen,
} from "./decide.ts";
import { mainHeld as heldRecord, recordMainRead, type MainRead, type MainRecord } from "./main.ts";
import { reportKey, type FilingRepos, type Report } from "./report.ts";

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

/** The prefix of the records the later tasks keep. */
const RECORD_PREFIX = "record:";

/** The name of the red-main record: the last head read, and whether new builds are held. */
const MAIN_RECORD = "main";

/** The issue a report's key filed or commented on: the map's entry, as the object records it. */
export interface KeyedIssueRecord {
  /** The repository the issue is in, as the step that opened or adopted it reported. */
  repo: string;
  issue: number;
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
export type FilingAskInput = Omit<FilingAsk, "ledger" | "pending" | "notes" | "repos">;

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
   * A repository with `agents.self_filing` off writes nothing and answers no decision. The same
   * caller asking again gets the same open.
   */
  async decide(ask: FilingAskInput): Promise<FilingAnswer> {
    const key = reportKey(ask.report);
    const ledger = await this.ledger();
    const pending = await this.ctx.storage.get<PendingOpen>(`${PENDING_PREFIX}${key}`);
    const notes = await this.#notes(ask.now);
    const answer = filingDecision({
      ...ask,
      repos: reposOf(this.env, ask.report),
      ledger,
      pending: pending ?? null,
      notes,
    });
    if (answer.decision !== null) {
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
  }): Promise<void> {
    const record: KeyedIssueRecord = { repo: input.repo, issue: input.issue };
    await this.ctx.storage.put(`${KEYED_PREFIX}${input.key}`, record);
    await this.ctx.storage.delete(`${PENDING_PREFIX}${input.key}`);
    await this.ctx.storage.delete(`${NOTING_PREFIX}${notedKey(input)}`);
    if (input.noted !== undefined) {
      const ledger = await this.ledger();
      await this.ctx.storage.put(
        LEDGER_KEY,
        noteIssue(ledger, { repo: input.repo, issue: input.issue }, input.noted),
      );
    }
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

  /** A record a later task keeps by name: the red main (t05), the queue's commands (t12). */
  async getRecord<T>(name: string): Promise<T | null> {
    return (await this.ctx.storage.get<T>(`${RECORD_PREFIX}${name}`)) ?? null;
  }

  /** Keeps `value` as the record `name`, replacing the one before it. */
  async putRecord<T>(name: string, value: T): Promise<void> {
    await this.ctx.storage.put(`${RECORD_PREFIX}${name}`, value);
  }
}
