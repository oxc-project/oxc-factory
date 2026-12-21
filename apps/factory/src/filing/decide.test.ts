import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_CAPS, DEFAULT_CONFIG, type RepositoryConfig } from "../environment.ts";
import { emptyLedger, ledgerDay, noteIssue, type FilingLedger } from "./budget.ts";
import {
  PENDING_NOTE_LEASE_MS,
  PENDING_OPEN_LEASE_MS,
  REOPEN_WINDOW_MS,
  filingDecision,
  type FilingAsk,
  type FilingCaller,
  type KeyedIssue,
  type PendingNote,
  type PendingOpen,
} from "./decide.ts";
import { SELF_FILED_LABEL } from "./labels.ts";
import {
  buildFailureReport,
  mainRedReport,
  type FilingRepos,
  type IssueFacts,
  type Report,
} from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const TOMORROW = NOW + 24 * 60 * 60 * 1000;
const WEBSITE = "https://factory.example.com";
const REPOS: FilingRepos = { factory: REPO, target: REPO };

/** A repository that asks the factory to file its finds: the default is off. */
const CONFIG: RepositoryConfig = {
  ...DEFAULT_CONFIG,
  agents: { ...DEFAULT_CONFIG.agents, self_filing: true },
};

/** The caller of one step of one run. */
const CALLER: FilingCaller = { run: "build-1-aaaaaaaa", step: "file-failure" };

/** A build failure on issue `issue` of `repo`, of the kind q2 files. */
function failure(issue: number, repo = REPO): Report {
  const report = buildFailureReport({
    repo,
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

/** A decision's input, with everything a plain open needs unless a test says otherwise. */
function ask(overrides: Partial<FilingAsk> = {}): FilingAsk {
  return {
    report: failure(225),
    repos: REPOS,
    config: CONFIG,
    caps: DEFAULT_CAPS,
    keyed: null,
    own: null,
    caller: CALLER,
    pending: null,
    ledger: emptyLedger(),
    now: NOW,
    website: WEBSITE,
    ...overrides,
  };
}

/** The key's issue as a step read it: open, closed as completed, or closed some other way. */
function keyed(state: "open" | "completed" | "not-planned" | "old", issue = 12): KeyedIssue {
  if (state === "open")
    return { repo: REPO, issue, open: true, closedReason: null, closedAt: null };
  return {
    repo: REPO,
    issue,
    open: false,
    closedReason: state === "not-planned" ? "not-planned" : "completed",
    closedAt: state === "old" ? NOW - REOPEN_WINDOW_MS - 1000 : NOW - 60 * 60 * 1000,
  };
}

/** The report's own issue, as the no-chains rule reads it. */
const OWN: IssueFacts = { labels: [SELF_FILED_LABEL], app: true };

describe("filingDecision: opening", () => {
  it("opens a new issue, spends the budget and records the pending open for the caller", () => {
    const answer = filingDecision(ask());
    expect(answer.decision?.action).toBe("open");
    if (answer.decision?.action !== "open") return;
    expect(answer.decision.key).toBe(`build:error:${REPO}#225/t01@${REV}`);
    expect(answer.decision.title).toBe("Factory: #225 t01 build failed (error)");
    expect(answer.decision.body).toContain(WEBSITE);
    expect(answer.decision.ledger.normal).toBe(1);
    expect(answer.pending).toEqual({
      key: answer.decision.key,
      caller: CALLER,
      leaseUntil: NOW + PENDING_OPEN_LEASE_MS,
    });
  });

  it("decides nothing at all with agents.self_filing off, the default", () => {
    const ledger = emptyLedger();
    const answer = filingDecision(ask({ config: DEFAULT_CONFIG, ledger }));
    expect(answer.decision).toBeNull();
    expect(answer.pending).toBeNull();
  });

  it("opens in the repository the kind files in", () => {
    const answer = filingDecision(
      ask({
        report: mainRedReport("target/repo"),
        repos: { factory: "factory/repo", target: "target/repo" },
      }),
    );
    expect(answer.decision?.action === "open" && answer.decision.repo).toBe("target/repo");
  });

  it("cuts the repository's cap to the deployment's", () => {
    const config: RepositoryConfig = { ...CONFIG, self_filing_max_per_day: 9 };
    const caps = { ...DEFAULT_CAPS, maxFiledPerDay: 2 };
    let ledger: FilingLedger = emptyLedger();
    const actions: string[] = [];
    for (let index = 0; index < 3; index++) {
      const answer = filingDecision(
        ask({ report: failure(100 + index), config, caps, ledger, pending: null }),
      );
      actions.push(answer.decision?.action ?? "none");
      if (answer.decision !== null) ledger = answer.decision.ledger;
    }
    expect(actions).toEqual(["open", "open", "record"]);
  });

  it("keeps a report as a record once the day's budget is spent", () => {
    let ledger: FilingLedger = emptyLedger();
    for (let index = 0; index < DEFAULT_CAPS.maxFiledPerDay; index++) {
      const answer = filingDecision(ask({ report: failure(index + 1), ledger }));
      if (answer.decision !== null) ledger = answer.decision.ledger;
    }
    const answer = filingDecision(ask({ report: failure(300), ledger }));
    expect(answer.decision?.action).toBe("record");
    expect(answer.decision?.action === "record" && answer.decision.reason).toBe("cap");
    expect(answer.decision?.ledger.kept.at(-1)?.key).toBe(`build:error:${REPO}#300/t01@${REV}`);
    expect(answer.pending).toBeNull();
  });

  it("still opens main:red from the reserved budget after the day is spent", () => {
    let ledger: FilingLedger = emptyLedger();
    for (let index = 0; index < DEFAULT_CAPS.maxFiledPerDay; index++) {
      const answer = filingDecision(ask({ report: failure(index + 1), ledger }));
      if (answer.decision !== null) ledger = answer.decision.ledger;
    }
    const answer = filingDecision(ask({ report: mainRedReport(REPO), ledger }));
    expect(answer.decision?.action).toBe("open");
    expect(answer.decision?.ledger.reserved).toBe(1);
  });
});

describe("filingDecision: the pending open", () => {
  const opened = filingDecision(ask());
  const key = opened.decision?.action === "open" ? opened.decision.key : "";
  const pending: PendingOpen = {
    key,
    caller: CALLER,
    leaseUntil: NOW + PENDING_OPEN_LEASE_MS,
  };

  it("answers the same caller with the same open, without spending the budget again", () => {
    const ledger = opened.decision?.ledger ?? emptyLedger();
    const answer = filingDecision(ask({ ledger, pending }));
    expect(answer.decision?.action).toBe("open");
    expect(answer.decision?.ledger.normal).toBe(1);
    expect(answer.decision?.action === "open" && answer.decision.body).toBe(
      opened.decision?.action === "open" ? opened.decision.body : "",
    );
    expect(answer.pending).toEqual(pending);
  });

  it("tells another caller to wait while the lease holds", () => {
    const answer = filingDecision(
      ask({ pending, caller: { run: "build-2-bbbbbbbb", step: "file-failure" } }),
    );
    expect(answer.decision?.action).toBe("wait");
    expect(answer.decision?.action === "wait" && answer.decision.reason).toBe("pending");
    expect(answer.pending).toEqual(pending);
  });

  it("lets the next caller take a pending open whose lease has passed, spending nothing", () => {
    const ledger = opened.decision?.ledger ?? emptyLedger();
    const stale = { ...pending, leaseUntil: NOW };
    const caller = { run: "build-2-bbbbbbbb", step: "file-failure" };
    const answer = filingDecision(ask({ ledger, pending: stale, caller, now: NOW }));
    expect(answer.decision?.action).toBe("open");
    expect(answer.decision?.ledger.normal).toBe(1);
    expect(answer.pending).toEqual({
      key,
      caller,
      leaseUntil: NOW + PENDING_OPEN_LEASE_MS,
    });
  });

  it("ignores a pending open once the key's issue is recorded", () => {
    const answer = filingDecision(ask({ keyed: keyed("open"), pending }));
    expect(answer.decision?.action).toBe("comment");
  });

  it("guards an open that replaces the key's closed issue, so two callers never both create", () => {
    const ledger = emptyLedger();
    const replacing = filingDecision(ask({ keyed: keyed("not-planned"), ledger }));
    expect(replacing.decision?.action).toBe("open");
    expect(replacing.decision?.ledger.normal).toBe(1);
    const replacingPending: PendingOpen = {
      key,
      caller: CALLER,
      leaseUntil: NOW + PENDING_OPEN_LEASE_MS,
    };
    expect(replacing.pending).toEqual(replacingPending);
    const other = { run: "build-2-bbbbbbbb", step: "file-failure" };
    const spent = replacing.decision?.ledger ?? emptyLedger();
    const second = filingDecision(
      ask({ keyed: keyed("not-planned"), ledger: spent, pending: replacingPending, caller: other }),
    );
    expect(second.decision?.action).toBe("wait");
    expect(second.decision?.action === "wait" && second.decision.reason).toBe("pending");
    expect(second.decision?.ledger.normal).toBe(1);
    expect(second.pending).toEqual(replacingPending);
  });
});

describe("filingDecision: commenting and reopening", () => {
  it("comments on the key's open issue, and spends no budget", () => {
    const ledger = { ...emptyLedger(), day: ledgerDay(NOW), normal: 3 };
    const answer = filingDecision(ask({ keyed: keyed("open"), ledger }));
    expect(answer.decision?.action).toBe("comment");
    expect(answer.decision?.action === "comment" && answer.decision.issue).toBe(12);
    expect(answer.decision?.action === "comment" && answer.decision.repo).toBe(REPO);
    expect(answer.decision?.ledger.normal).toBe(3);
    // The day's note waits for the write: the step records it through `filing.filed()`.
    expect(answer.decision?.ledger.noted).toEqual({});
    expect(answer.pending).toBeNull();
  });

  it("comments again after a write that failed, because no note was recorded yet", () => {
    const first = filingDecision(ask({ keyed: keyed("open") }));
    const ledger = first.decision?.ledger ?? emptyLedger();
    const retry = filingDecision(ask({ keyed: keyed("open"), ledger, now: NOW + 60_000 }));
    expect(retry.decision?.action).toBe("comment");
    expect(retry.decision?.action === "comment" && retry.decision.issue).toBe(12);
  });

  it("comments at most once a day per issue, and keeps the next repeat as a record", () => {
    const first = filingDecision(ask({ keyed: keyed("open") }));
    const ledger = noteIssue(
      first.decision?.ledger ?? emptyLedger(),
      { repo: REPO, issue: 12 },
      NOW,
    );
    const second = filingDecision(ask({ keyed: keyed("open"), ledger, now: NOW + 60_000 }));
    expect(second.decision?.action).toBe("record");
    expect(second.decision?.action === "record" && second.decision.reason).toBe("noted");
    // The same problem is already on the issue, so the repeat is dropped, not kept.
    expect(second.decision?.ledger.kept).toHaveLength(0);
    expect(second.decision?.ledger.normal).toBe(0);
  });

  it("comments again the next UTC day", () => {
    const ledger = noteIssue(emptyLedger(), { repo: REPO, issue: 12 }, NOW);
    const answer = filingDecision(ask({ keyed: keyed("open"), ledger, now: TOMORROW }));
    expect(answer.decision?.action).toBe("comment");
    expect(answer.decision?.ledger.noted).toEqual({});
  });

  it("reopens an issue closed as completed within 24 hours, with the comment", () => {
    const answer = filingDecision(ask({ keyed: keyed("completed") }));
    expect(answer.decision?.action).toBe("reopen");
    expect(answer.decision?.action === "reopen" && answer.decision.issue).toBe(12);
    expect(answer.decision?.ledger.normal).toBe(0);
    expect(answer.decision?.ledger.noted).toEqual({});
  });

  it("reopens at most once a day, like a comment", () => {
    const first = filingDecision(ask({ keyed: keyed("completed") }));
    const ledger = noteIssue(
      first.decision?.ledger ?? emptyLedger(),
      { repo: REPO, issue: 12 },
      NOW,
    );
    const second = filingDecision(ask({ keyed: keyed("completed"), ledger, now: NOW + 60_000 }));
    expect(second.decision?.action).toBe("record");
  });

  it("opens a new issue for an issue closed as not planned, or closed long ago", () => {
    for (const state of ["not-planned", "old"] as const) {
      const answer = filingDecision(ask({ keyed: keyed(state) }));
      expect(answer.decision?.action).toBe("open");
      expect(answer.decision?.ledger.normal).toBe(1);
    }
  });

  it("comments on the report's own issue when the App wrote it and it is factory-filed", () => {
    const answer = filingDecision(ask({ own: OWN }));
    expect(answer.decision?.action).toBe("comment");
    expect(answer.decision?.action === "comment" && answer.decision.issue).toBe(225);
    expect(answer.decision?.action === "comment" && answer.decision.repo).toBe(REPO);
    expect(answer.decision?.ledger.normal).toBe(0);
  });

  it("files a new issue for a report whose own issue is a person's", () => {
    const answer = filingDecision(ask({ own: { ...OWN, app: false } }));
    expect(answer.decision?.action).toBe("open");
  });
});

describe("filingDecision: a wait keeps its report", () => {
  it("adds the report to the kept records while another caller holds the open", () => {
    const opened = filingDecision(ask());
    const key = opened.decision?.action === "open" ? opened.decision.key : "";
    const pending: PendingOpen = { key, caller: CALLER, leaseUntil: NOW + PENDING_OPEN_LEASE_MS };
    const other = { run: "build-2-bbbbbbbb", step: "file-failure" };
    const answer = filingDecision(ask({ pending, caller: other }));
    expect(answer.decision?.action).toBe("wait");
    expect(answer.decision?.ledger.kept.map((one) => one.key)).toEqual([key]);
    // A second wait of the same key keeps one entry, within the per-key cap.
    const again = filingDecision(
      ask({ pending, caller: other, ledger: answer.decision?.ledger ?? emptyLedger() }),
    );
    expect(again.decision?.ledger.kept).toHaveLength(1);
  });
});

describe("filingDecision: the pending comment or reopen", () => {
  const other: FilingCaller = { run: "build-2-bbbbbbbb", step: "file-failure" };
  const held: PendingNote = {
    issue: `${REPO}#12`,
    caller: CALLER,
    leaseUntil: NOW + PENDING_NOTE_LEASE_MS,
  };

  it("takes the issue's lease for the caller told to comment", () => {
    const answer = filingDecision(ask({ keyed: keyed("open") }));
    expect(answer.decision?.action).toBe("comment");
    expect(answer.note).toEqual(held);
  });

  it("tells a second caller to wait while the first one's comment lease holds", () => {
    const answer = filingDecision(
      ask({ keyed: keyed("open"), caller: other, notes: { [held.issue]: held } }),
    );
    expect(answer.decision?.action).toBe("wait");
    expect(answer.decision?.action === "wait" && answer.decision.reason).toBe("noting");
    expect(answer.note).toBeNull();
    expect(answer.decision?.ledger.kept).toHaveLength(1);
  });

  it("answers the same caller's retry with the comment again, keeping its lease", () => {
    const answer = filingDecision(
      ask({ keyed: keyed("open"), now: NOW + 60_000, notes: { [held.issue]: held } }),
    );
    expect(answer.decision?.action).toBe("comment");
    expect(answer.note).toEqual(held);
  });

  it("lets the next caller comment once the lease has passed", () => {
    const stale = { ...held, leaseUntil: NOW };
    const answer = filingDecision(
      ask({ keyed: keyed("open"), caller: other, notes: { [held.issue]: stale } }),
    );
    expect(answer.decision?.action).toBe("comment");
    expect(answer.note).toEqual({ ...held, caller: other });
  });

  it("guards a reopen the same way", () => {
    const answer = filingDecision(
      ask({ keyed: keyed("completed"), caller: other, notes: { [held.issue]: held } }),
    );
    expect(answer.decision?.action).toBe("wait");
  });

  it("guards a comment on the report's own issue, under that issue's name", () => {
    const own: PendingNote = { ...held, issue: `${REPO}#225` };
    const first = filingDecision(ask({ own: OWN }));
    expect(first.note).toEqual(own);
    const second = filingDecision(ask({ own: OWN, caller: other, notes: { [own.issue]: own } }));
    expect(second.decision?.action).toBe("wait");
    // A lease on another issue does not hold this one.
    const unrelated = filingDecision(
      ask({ own: OWN, caller: other, notes: { [held.issue]: held } }),
    );
    expect(unrelated.decision?.action).toBe("comment");
  });
});
