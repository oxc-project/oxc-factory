/**
 * The daily cap on the issues one repository files (`q4`): the effective budget of a day, plus two
 * kept for a red default branch and a stuck run, which no other kind can spend. The budget is the
 * repository's own key (`self_filing_max_per_day`), cut to the deployment's
 * (`FACTORY_MAX_FILED_PER_DAY`): `filedPerDay()` in `../environment.ts` computes it, and this
 * module never restates it. A report over the cap is not lost: it becomes a kept record for the
 * day, so a person still sees it. The counts turn over at midnight UTC, and a comment or a reopen
 * spends nothing. Pure: no Durable Object, no I/O, so it is unit-tested; `./agent.ts` stores the
 * ledger.
 */
import { reportKey, type Report, type ReportKind } from "./report.ts";
import { reportTitle } from "./text.ts";

/** The issues a day keeps for `RESERVED_KINDS`, which no other kind can spend. */
export const RESERVED_ISSUE_BUDGET = 2;

/** The kinds that may spend the reserved budget. */
export const RESERVED_KINDS: ReadonlySet<ReportKind> = new Set<ReportKind>(["main", "stuck"]);

/** One report the budget turned away: kept, so it is never lost. */
export interface KeptReport {
  /** The report's key (`reportKey()`). */
  key: string;
  kind: ReportKind;
  /** The factory's fixed title (`reportTitle()`), so the record reads without the report. */
  title: string;
  /** When the report arrived, in epoch milliseconds. */
  at: number;
}

/** A repository's filing ledger: the day's counts, and every report the cap turned away. */
export interface FilingLedger {
  /** The UTC day (`ledgerDay()`) the counts are for; null before the first report. */
  day: string | null;
  /** How many issues the normal budget filed that day. */
  normal: number;
  /** How many the reserved budget filed that day. */
  reserved: number;
  /**
   * The UTC day each issue last took a comment or a reopen, by issue number: a comment or a
   * reopen happens at most once a day per issue (`notedToday()`). Only the day's entries matter,
   * so a new day starts it over.
   */
  noted: Readonly<Record<string, string>>;
  /** The reports the budget turned away, oldest first. They stay when the day turns. */
  kept: readonly KeptReport[];
}

/** A ledger with nothing filed: a new repository's, or one whose day has not started. */
export function emptyLedger(): FilingLedger {
  return { day: null, normal: 0, reserved: 0, noted: {}, kept: [] };
}

/** The UTC day of `now`, as `YYYY-MM-DD`: the budgets turn at midnight UTC. */
export function ledgerDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** `ledger` with both counts started over when `now` is another day; the kept records stay. */
export function rollLedger(ledger: FilingLedger, now: number): FilingLedger {
  const day = ledgerDay(now);
  return ledger.day === day ? ledger : { ...ledger, day, normal: 0, reserved: 0, noted: {} };
}

/** Whether `issue` already took a comment or a reopen on `now`'s UTC day. */
export function notedToday(ledger: FilingLedger, issue: number, now: number): boolean {
  return rollLedger(ledger, now).noted[String(issue)] === ledgerDay(now);
}

/** `ledger` recording that `issue` took a comment or a reopen on `now`'s UTC day. */
export function noteIssue(ledger: FilingLedger, issue: number, now: number): FilingLedger {
  const day = rollLedger(ledger, now);
  return { ...day, noted: { ...day.noted, [String(issue)]: ledgerDay(now) } };
}

/** What a report did to the ledger. */
export interface AdmitResult {
  /** Whether the report files a new issue. */
  filed: boolean;
  /** The ledger after the report: a budget spent, or the report kept. */
  ledger: FilingLedger;
}

/**
 * Spends the day's budget for `report`, or keeps it as a record when the budget is spent.
 * `budget` is the day's normal budget, as `filedPerDay()` computes it for the repository. A
 * reserved kind (`RESERVED_KINDS`) spends the normal budget first, then the reserved one; every
 * other kind spends only the normal one, so it can never use up what a red main or a stuck run
 * needs. A report that files no issue is appended to `kept`, never dropped.
 */
export function admitReport(
  ledger: FilingLedger,
  report: Report,
  now: number,
  budget: number,
): AdmitResult {
  const day = rollLedger(ledger, now);
  const reserved = RESERVED_KINDS.has(report.kind);
  if (day.normal < budget) {
    return { filed: true, ledger: { ...day, normal: day.normal + 1 } };
  }
  if (reserved && day.reserved < RESERVED_ISSUE_BUDGET) {
    return { filed: true, ledger: { ...day, reserved: day.reserved + 1 } };
  }
  return {
    filed: false,
    ledger: {
      ...day,
      kept: [
        ...day.kept,
        { key: reportKey(report), kind: report.kind, title: reportTitle(report), at: now },
      ],
    },
  };
}
