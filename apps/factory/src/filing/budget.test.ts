import { describe, expect, it } from "vite-plus/test";
import {
  DAILY_ISSUE_BUDGET,
  RESERVED_ISSUE_BUDGET,
  admitReport,
  emptyLedger,
  ledgerDay,
  rollLedger,
  type FilingLedger,
} from "./budget.ts";
import { buildFailureReport, mainRedReport, stuckRunReport, type Report } from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const TOMORROW = NOW + 24 * 60 * 60 * 1000;

/** A build failure on issue `issue`: one of the many a spent day turns away. */
function failure(issue: number): Report {
  const report = buildFailureReport({
    repo: REPO,
    issue,
    task: "t01",
    rev: REV,
    run: `build-${issue}-aaaaaaaa`,
    why: { kind: "error", step: "verify", timeout: false },
    base: null,
  });
  if (report === null) throw new Error("expected a report");
  return report;
}

/** How many of `reports` filed, and the ledger after them all. */
function run(
  reports: readonly Report[],
  ledger: FilingLedger = emptyLedger(),
): { filed: number; ledger: FilingLedger } {
  let filed = 0;
  let current = ledger;
  for (const report of reports) {
    const result = admitReport(current, report, NOW);
    if (result.filed) filed += 1;
    current = result.ledger;
  }
  return { filed, ledger: current };
}

describe("the daily cap", () => {
  it("files the normal budget of task failures, and keeps the rest as records", () => {
    const burst = Array.from({ length: 10 }, (_, index) => failure(100 + index));
    const { filed, ledger } = run(burst);
    expect(filed).toBe(DAILY_ISSUE_BUDGET);
    expect(ledger.normal).toBe(DAILY_ISSUE_BUDGET);
    expect(ledger.reserved).toBe(0);
    expect(ledger.kept.length).toBe(10 - DAILY_ISSUE_BUDGET);
    expect(ledger.kept[0]?.key).toBe(`build:error:${REPO}#105/t01@${REV}`);
    expect(ledger.kept[0]?.title).toBe("Factory: #105 t01 build failed (error)");
    expect(ledger.kept[0]?.at).toBe(NOW);
  });

  it("still files main:red and a stuck run after the normal budget is spent", () => {
    const spent = run(Array.from({ length: DAILY_ISSUE_BUDGET }, (_, i) => failure(i + 1))).ledger;
    const main = admitReport(spent, mainRedReport(REPO), NOW);
    expect(main.filed).toBe(true);
    expect(main.ledger.reserved).toBe(1);
    const stuck = admitReport(
      main.ledger,
      stuckRunReport({ repo: REPO, issue: 1, task: "t02", run: "build-2", agent: "build" }),
      NOW,
    );
    expect(stuck.filed).toBe(true);
    expect(stuck.ledger.reserved).toBe(RESERVED_ISSUE_BUDGET);
    const another = admitReport(
      stuck.ledger,
      stuckRunReport({ repo: REPO, issue: 1, task: "t02", run: "build-3", agent: "build" }),
      NOW,
    );
    expect(another.filed).toBe(false);
    expect(another.ledger.kept.at(-1)?.key).toBe(`stuck:stuck:${REPO}#1/t02@build-3`);
  });

  it("never lets another kind spend the reserved budget", () => {
    const burst = Array.from({ length: DAILY_ISSUE_BUDGET + 5 }, (_, i) => failure(i + 1));
    const { ledger } = run(burst);
    expect(ledger.normal).toBe(DAILY_ISSUE_BUDGET);
    expect(ledger.reserved).toBe(0);
    const main = admitReport(ledger, mainRedReport(REPO), NOW);
    expect(main.filed).toBe(true);
    expect(main.ledger.reserved).toBe(1);
  });

  it("turns the counts over at midnight UTC, and keeps the records", () => {
    const spent = run(
      Array.from({ length: DAILY_ISSUE_BUDGET + 1 }, (_, i) => failure(i + 1)),
    ).ledger;
    expect(spent.day).toBe(ledgerDay(NOW));
    const next = admitReport(spent, failure(200), TOMORROW);
    expect(next.filed).toBe(true);
    expect(next.ledger.day).toBe("2026-01-03");
    expect(next.ledger.normal).toBe(1);
    expect(next.ledger.reserved).toBe(0);
    expect(next.ledger.kept).toEqual(spent.kept);
  });
});

describe("rollLedger", () => {
  it("leaves a ledger on the same day alone", () => {
    const ledger = run([failure(1)]).ledger;
    expect(rollLedger(ledger, NOW + 1000)).toBe(ledger);
  });

  it("starts both budgets over on a later day", () => {
    const ledger = run([failure(1), failure(2)]).ledger;
    const rolled = rollLedger(ledger, TOMORROW);
    expect(rolled.day).toBe("2026-01-03");
    expect(rolled.normal).toBe(0);
    expect(rolled.reserved).toBe(0);
    expect(rolled.kept).toEqual(ledger.kept);
  });
});
