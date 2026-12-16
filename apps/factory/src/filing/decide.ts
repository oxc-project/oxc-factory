/**
 * What the filing step does with one report: open a new issue, comment on the issue its key or
 * the no-chains rule names, or keep it as a record when the day's budget is spent. It puts
 * `report.ts`'s keys and rules, `budget.ts`'s cap and `text.ts`'s words together, and does no
 * I/O: `t03` reads the labels and the ledger, opens or comments, and writes the ledger back.
 */
import { admitReport, type FilingLedger } from "./budget.ts";
import { chainIssue, filingRepo, reportKey, type FilingRepos, type Report } from "./report.ts";
import { reportBody, reportTitle } from "./text.ts";

/** What the filing step does with a report, and the ledger after it. */
export type FilingDecision =
  /** Open a new issue, titled and written by the factory, in `repo`. */
  | { action: "file"; key: string; repo: string; title: string; body: string; ledger: FilingLedger }
  /**
   * Add a repeat to the one comment on `issue` in `repo`: the issue the key already filed or
   * commented on, or the factory-filed issue the report came from (in its own repository).
   */
  | { action: "comment"; key: string; repo: string; issue: number; ledger: FilingLedger }
  /** Keep the report as a record: the day's budget is spent, so no new issue. */
  | { action: "record"; key: string; reason: "cap"; ledger: FilingLedger };

/**
 * The decision for `report` at `now`:
 *
 * - the issue `filedIssue` names, when the key already filed or commented: a comment there, in
 *   that issue's own repository, which spends no budget;
 * - else the issue the report came from, when that issue is itself factory-filed (`chainIssue()`):
 *   a comment there, in the report's own repository;
 * - else a new issue, when `admitReport()` says the day's budget has room;
 * - else a kept record, never dropped.
 */
export function filingDecision(input: {
  report: Report;
  /** The factory's own repository, and the one the run worked on (`filingRepo()`). */
  repos: FilingRepos;
  /** The labels on the issue the report came from, when it has one; else empty. */
  labels: readonly string[];
  /** The issue this report's key already filed or commented on, and its repository, if any. */
  filedIssue: { repo: string; issue: number } | null;
  ledger: FilingLedger;
  now: number;
  /** The website's URL (`websiteUrl()`), for the body's link. */
  website?: string | undefined;
}): FilingDecision {
  const { report, now } = input;
  const key = reportKey(report);
  if (input.filedIssue !== null) {
    return {
      action: "comment",
      key,
      repo: input.filedIssue.repo,
      issue: input.filedIssue.issue,
      ledger: input.ledger,
    };
  }
  const chained = chainIssue(report, input.labels);
  if (chained !== null) {
    return { action: "comment", key, repo: report.repo, issue: chained, ledger: input.ledger };
  }
  const admitted = admitReport(input.ledger, report, now);
  if (!admitted.filed) {
    return { action: "record", key, reason: "cap", ledger: admitted.ledger };
  }
  return {
    action: "file",
    key,
    repo: filingRepo(report.kind, input.repos),
    title: reportTitle(report),
    body: reportBody(report, { website: input.website }),
    ledger: admitted.ledger,
  };
}
