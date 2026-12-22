import { describe, expect, it } from "vite-plus/test";
import {
  emptyLedger,
  ledgerDay,
  noteIssue,
  notedKey,
  notedToday,
  rollLedger,
  type FilingLedger,
} from "./budget.ts";

const REPO = "oxc-project/oxc-factory";
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const TOMORROW = NOW + 24 * 60 * 60 * 1000;

describe("rollLedger", () => {
  it("leaves a ledger on the same day as it is", () => {
    const ledger = noteIssue(emptyLedger(), { repo: REPO, issue: 12 }, NOW);
    expect(rollLedger(ledger, NOW + 1000)).toEqual(ledger);
  });

  it("starts the day's noted issues over on a later day", () => {
    const noted = noteIssue(emptyLedger(), { repo: REPO, issue: 12 }, NOW);
    expect(notedToday(noted, { repo: REPO, issue: 12 }, NOW)).toBe(true);
    const rolled = rollLedger(noted, TOMORROW);
    expect(rolled).toEqual({ day: "2026-01-03", noted: {} });
  });

  it("never moves the day backward: a late note from the day before keeps today's day", () => {
    // A note on day N+1, then a `noted` stamped on day N (a late step, or a stale clock).
    const today = noteIssue(emptyLedger(), { repo: REPO, issue: 7 }, TOMORROW);
    const late = noteIssue(today, { repo: REPO, issue: 8 }, NOW);
    expect(late.day).toBe(ledgerDay(TOMORROW));
    expect(rollLedger(today, NOW)).toEqual(today);
  });

  it("sheds the counts and kept reports a ledger stored under the old day's cap", () => {
    const stored = {
      day: ledgerDay(NOW),
      normal: 5,
      reserved: 2,
      noted: { [`${REPO}#12`]: ledgerDay(NOW) },
      kept: [{ key: "k", kind: "main", title: "t", at: NOW }],
    } as unknown as FilingLedger;
    expect(rollLedger(stored, NOW)).toEqual({ day: ledgerDay(NOW), noted: stored.noted });
    expect(rollLedger(stored, TOMORROW)).toEqual({ day: ledgerDay(TOMORROW), noted: {} });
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
