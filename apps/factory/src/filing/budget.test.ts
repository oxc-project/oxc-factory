import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_CAPS, DEFAULT_CONFIG, filedPerDay } from "../environment.ts";
import {
  MAX_KEPT_REPORTS,
  RESERVED_ISSUE_BUDGET,
  admitReport,
  emptyLedger,
  ledgerDay,
  noteIssue,
  notedKey,
  notedToday,
  rollLedger,
  type FilingLedger,
} from "./budget.ts";
import { buildFailureReport, mainRedReport, stuckRunReport, type Report } from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const TOMORROW = NOW + 24 * 60 * 60 * 1000;
/** The day's budget as a default deployment and a default repository give it: q4's 5. */
const BUDGET = filedPerDay(DEFAULT_CONFIG, DEFAULT_CAPS);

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
  budget = BUDGET,
): { filed: number; ledger: FilingLedger } {
  let filed = 0;
  let current = ledger;
  for (const report of reports) {
    const result = admitReport(current, report, NOW, budget);
    if (result.filed) filed += 1;
    current = result.ledger;
  }
  return { filed, ledger: current };
}

describe("the daily cap", () => {
  it("files the normal budget of task failures, and keeps the rest as records", () => {
    const burst = Array.from({ length: 10 }, (_, index) => failure(100 + index));
    const { filed, ledger } = run(burst);
    expect(filed).toBe(BUDGET);
    expect(ledger.normal).toBe(BUDGET);
    expect(ledger.reserved).toBe(0);
    expect(ledger.kept.length).toBe(10 - BUDGET);
    expect(ledger.kept[0]?.key).toBe(`build:error:${REPO}#105/t01@${REV}`);
    expect(ledger.kept[0]?.title).toBe("Factory: #105 t01 build failed (error)");
    expect(ledger.kept[0]?.at).toBe(NOW);
  });

  it("files no more than the budget the repository and the deployment leave", () => {
    const burst = Array.from({ length: 4 }, (_, index) => failure(100 + index));
    expect(run(burst, emptyLedger(), 2).filed).toBe(2);
  });

  it("spends the normal budget before the reserved one, and keeps the reserved part", () => {
    // A red main early in the day spends the normal budget, so the day still has room for the
    // normal budget's worth of task failures, and the reserved part stays for the reserved kinds.
    const main = admitReport(emptyLedger(), mainRedReport(REPO), NOW, BUDGET);
    expect(main.ledger.normal).toBe(1);
    expect(main.ledger.reserved).toBe(0);
    const rest = run(
      Array.from({ length: BUDGET - 1 }, (_, i) => failure(i + 1)),
      main.ledger,
    );
    expect(rest.ledger.normal).toBe(BUDGET);
    expect(rest.ledger.reserved).toBe(0);
    const over = admitReport(rest.ledger, failure(99), NOW, BUDGET);
    expect(over.filed).toBe(false);
    const stuck = admitReport(
      over.ledger,
      stuckRunReport({ repo: REPO, issue: 1, task: "t02", run: "build-2", agent: "build" }),
      NOW,
      BUDGET,
    );
    expect(stuck.filed).toBe(true);
    expect(stuck.ledger.reserved).toBe(1);
  });

  it("still files main:red and a stuck run after the normal budget is spent", () => {
    const spent = run(Array.from({ length: BUDGET }, (_, i) => failure(i + 1))).ledger;
    const main = admitReport(spent, mainRedReport(REPO), NOW, BUDGET);
    expect(main.filed).toBe(true);
    expect(main.ledger.reserved).toBe(1);
    const stuck = admitReport(
      main.ledger,
      stuckRunReport({ repo: REPO, issue: 1, task: "t02", run: "build-2", agent: "build" }),
      NOW,
      BUDGET,
    );
    expect(stuck.filed).toBe(true);
    expect(stuck.ledger.reserved).toBe(RESERVED_ISSUE_BUDGET);
    const another = admitReport(
      stuck.ledger,
      stuckRunReport({ repo: REPO, issue: 1, task: "t02", run: "build-3", agent: "build" }),
      NOW,
      BUDGET,
    );
    expect(another.filed).toBe(false);
    expect(another.ledger.kept.at(-1)?.key).toBe(`stuck:stuck:${REPO}#1/t02@build-3`);
  });

  it("never lets another kind spend the reserved budget", () => {
    const burst = Array.from({ length: BUDGET + 5 }, (_, i) => failure(i + 1));
    const { ledger } = run(burst);
    expect(ledger.normal).toBe(BUDGET);
    expect(ledger.reserved).toBe(0);
    const main = admitReport(ledger, mainRedReport(REPO), NOW, BUDGET);
    expect(main.filed).toBe(true);
    expect(main.ledger.reserved).toBe(1);
  });

  it("turns the counts over at midnight UTC, and keeps the records", () => {
    const spent = run(Array.from({ length: BUDGET + 1 }, (_, i) => failure(i + 1))).ledger;
    expect(spent.day).toBe(ledgerDay(NOW));
    const next = admitReport(spent, failure(200), TOMORROW, BUDGET);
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

  it("starts the day's noted issues over too", () => {
    const noted = noteIssue(run([failure(1)]).ledger, { repo: REPO, issue: 12 }, NOW);
    expect(notedToday(noted, { repo: REPO, issue: 12 }, NOW)).toBe(true);
    expect(rollLedger(noted, TOMORROW).noted).toEqual({});
  });

  it("never moves the day backward: a late note from the day before keeps today's counts", () => {
    // A write on day N+1, then a `noted` stamped on day N (a late step, or a stale clock).
    const today = admitReport(emptyLedger(), failure(100), TOMORROW, BUDGET).ledger;
    expect(today.day).toBe(ledgerDay(TOMORROW));
    expect(today.normal).toBe(1);
    const late = noteIssue(today, { repo: REPO, issue: 7 }, NOW);
    expect(late.day).toBe(ledgerDay(TOMORROW));
    expect(late.normal).toBe(1);
    expect(rollLedger(today, NOW)).toBe(today);
    // So the day's budget is never spent twice around midnight.
    const stale = admitReport(late, failure(101), NOW, BUDGET).ledger;
    expect(stale.day).toBe(ledgerDay(TOMORROW));
    expect(stale.normal).toBe(2);
  });
});

describe("the kept records", () => {
  it("keeps one entry per key, the newest, so a repeat takes no second entry", () => {
    const spent = run(Array.from({ length: BUDGET }, (_, index) => failure(index + 1))).ledger;
    const first = admitReport(spent, failure(300), NOW, BUDGET);
    expect(first.ledger.kept.map((one) => one.key)).toEqual([`build:error:${REPO}#300/t01@${REV}`]);
    const again = admitReport(first.ledger, failure(300), NOW + 60_000, BUDGET);
    expect(again.ledger.kept).toHaveLength(1);
    expect(again.ledger.kept[0]?.at).toBe(NOW + 60_000);
  });

  it("drops the oldest past the cap, so the stored value cannot grow without limit", () => {
    const spent = run(Array.from({ length: BUDGET }, (_, index) => failure(index + 1))).ledger;
    let ledger = spent;
    for (let index = 0; index < MAX_KEPT_REPORTS + 5; index++) {
      ledger = admitReport(ledger, failure(400 + index), NOW, BUDGET).ledger;
    }
    expect(ledger.kept).toHaveLength(MAX_KEPT_REPORTS);
    expect(ledger.kept[0]?.key).toBe(`build:error:${REPO}#405/t01@${REV}`);
    expect(ledger.kept.at(-1)?.key).toBe(
      `build:error:${REPO}#${400 + MAX_KEPT_REPORTS + 4}/t01@${REV}`,
    );
  });
});

describe("notedToday", () => {
  it("notes an issue once, for the UTC day it took a comment or a reopen", () => {
    const ledger = noteIssue(emptyLedger(), { repo: REPO, issue: 12 }, NOW);
    expect(notedToday(ledger, { repo: REPO, issue: 12 }, NOW)).toBe(true);
    expect(notedToday(ledger, { repo: REPO, issue: 13 }, NOW)).toBe(false);
    expect(notedToday(ledger, { repo: REPO, issue: 12 }, TOMORROW)).toBe(false);
  });

  it("names an issue by its repository and number, so two repositories' #12 differ", () => {
    const ledger = noteIssue(emptyLedger(), { repo: REPO, issue: 12 }, NOW);
    expect(notedKey({ repo: REPO, issue: 12 })).toBe(`${REPO}#12`);
    expect(notedToday(ledger, { repo: "oxc-project/oxc", issue: 12 }, NOW)).toBe(false);
    expect(ledger.noted).toEqual({ [`${REPO}#12`]: ledgerDay(NOW) });
  });

  it("counts the day in UTC: 23:59 and 00:00 are two days", () => {
    const late = Date.UTC(2026, 0, 2, 23, 59, 59);
    const early = Date.UTC(2026, 0, 3, 0, 0, 0);
    const ledger = noteIssue(emptyLedger(), { repo: REPO, issue: 12 }, late);
    expect(notedToday(ledger, { repo: REPO, issue: 12 }, late)).toBe(true);
    expect(notedToday(ledger, { repo: REPO, issue: 12 }, early)).toBe(false);
  });
});
