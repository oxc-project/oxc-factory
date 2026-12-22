/**
 * The day's notes on the issues one repository files: which issue took a comment or a reopen on
 * which UTC day, so a repeat of one problem comments on or reopens its issue at most once a day.
 * The notes turn over at midnight UTC. There is no cap on how many new issues a day may open: one
 * key files one issue (`reportKey()`), and a repeat of a key only ever comments or reopens. Pure:
 * no Durable Object, no I/O, so it is unit-tested; `./agent.ts` stores the ledger.
 */

/** A repository's filing ledger: the day it is for, and the issues that took a note that day. */
export interface FilingLedger {
  /** The UTC day (`ledgerDay()`) the notes are for; null before the first report. */
  day: string | null;
  /**
   * The UTC day each issue last took a comment or a reopen, by `repo#issue` (`notedKey()`): a
   * comment or a reopen happens at most once a day per issue (`notedToday()`), and the same
   * number in two repositories is two issues. Only the day's entries matter, so a new day starts
   * it over.
   */
  noted: Readonly<Record<string, string>>;
}

/** A ledger with nothing noted: a new repository's, or one whose day has not started. */
export function emptyLedger(): FilingLedger {
  return { day: null, noted: {} };
}

/** The UTC day of `now`, as `YYYY-MM-DD`: the budgets turn at midnight UTC. */
export function ledgerDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * `ledger` with its notes started over when `now` is a later day. A `now` on an earlier day than
 * the ledger's (a late `noted`, or a stale clock from before midnight) never moves the day
 * backward: the ledger stays as it is, so an issue never takes a second note on one day. Only the
 * two fields are kept, so a ledger stored with the old cap's counts and kept reports sheds them.
 */
export function rollLedger(ledger: FilingLedger, now: number): FilingLedger {
  const day = ledgerDay(now);
  if (ledger.day !== null && day <= ledger.day) return { day: ledger.day, noted: ledger.noted };
  return { day, noted: {} };
}

/** One issue, as the day's notes name it: the repository it is in, and its number. */
export interface NotedIssue {
  repo: string;
  issue: number;
}

/**
 * The ledger's name for `issue`: `repo#issue`, so the factory's own #12 and a target
 * repository's #12 are two notes, not one.
 */
export function notedKey(issue: NotedIssue): string {
  return `${issue.repo}#${issue.issue}`;
}

/** Whether `issue` already took a comment or a reopen on `now`'s UTC day. */
export function notedToday(ledger: FilingLedger, issue: NotedIssue, now: number): boolean {
  return rollLedger(ledger, now).noted[notedKey(issue)] === ledgerDay(now);
}

/** `ledger` recording that `issue` took a comment or a reopen on `now`'s UTC day. */
export function noteIssue(ledger: FilingLedger, issue: NotedIssue, now: number): FilingLedger {
  const day = rollLedger(ledger, now);
  return { ...day, noted: { ...day.noted, [notedKey(issue)]: ledgerDay(now) } };
}
