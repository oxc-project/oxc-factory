import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_CONFIG, type RepositoryConfig } from "../environment.ts";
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
import { GROUP_WINDOW_MS, MAX_GROUP_ROWS } from "./group.ts";
import { MAX_GROUP_BODY_CHARS } from "./text.ts";
import { SELF_FILED_LABEL } from "./labels.ts";
import {
  FAILED_RUN_EVENT,
  buildFailureReport,
  environmentBrokenReport,
  firstCheckReport,
  idlePullRequestReport,
  incompleteReviewReport,
  mainRedReport,
  planFailureReport,
  repeatErrorReport,
  repeatKey,
  reportKey,
  reportRun,
  risingWarningReport,
  stuckRunReport,
  unansweredCommandReport,
  worseTurnReport,
  type ErrorsReport,
  type FilingRepos,
  type IssueFacts,
  type LoggedRun,
  type RepeatReport,
  type Report,
  type TurnReport,
  type WarningReport,
} from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const TOMORROW = NOW + 24 * 60 * 60 * 1000;
const WEBSITE = "https://factory.example.com";
const REPOS: FilingRepos = { factory: REPO, target: REPO };

/** The factory's own repository, and one a run worked on: the two a decision tells apart. */
const TARGET = "oxc-project/oxc";
const SPLIT: FilingRepos = { factory: REPO, target: TARGET };

/** An environment's stored failure record: two failed builds in a row for one key. */
const BROKEN = { key: "environment-key", at: NOW, count: 2 };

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
  it("opens a new issue and records the pending open for the caller", () => {
    const answer = filingDecision(ask());
    expect(answer.decision?.action).toBe("open");
    if (answer.decision?.action !== "open") return;
    expect(answer.decision.key).toBe(`build:error:${REPO}#225/t01@${REV}`);
    expect(answer.decision.title).toBe("Factory: #225 t01 build failed (error)");
    expect(answer.decision.body).toContain(WEBSITE);
    expect(answer.pending).toEqual({
      key: answer.decision.key,
      caller: CALLER,
      leaseUntil: NOW + PENDING_OPEN_LEASE_MS,
    });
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

  it("sets no daily cap: every new key opens its own issue", () => {
    let ledger: FilingLedger = emptyLedger();
    const actions: string[] = [];
    for (let index = 0; index < 30; index++) {
      const answer = filingDecision(ask({ report: failure(100 + index), ledger, pending: null }));
      actions.push(answer.decision?.action ?? "none");
      if (answer.decision !== null) ledger = answer.decision.ledger;
    }
    expect(actions).toEqual(Array.from({ length: 30 }, () => "open"));
    expect(ledger).toEqual({ day: ledgerDay(NOW), noted: {} });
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

  it("answers the same caller with the same open", () => {
    const ledger = opened.decision?.ledger ?? emptyLedger();
    const answer = filingDecision(ask({ ledger, pending }));
    expect(answer.decision?.action).toBe("open");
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

  it("lets the next caller take a pending open whose lease has passed", () => {
    const ledger = opened.decision?.ledger ?? emptyLedger();
    const stale = { ...pending, leaseUntil: NOW };
    const caller = { run: "build-2-bbbbbbbb", step: "file-failure" };
    const answer = filingDecision(ask({ ledger, pending: stale, caller, now: NOW }));
    expect(answer.decision?.action).toBe("open");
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
    expect(second.pending).toEqual(replacingPending);
  });
});

describe("filingDecision: commenting and reopening", () => {
  it("comments on the key's open issue", () => {
    const ledger = { ...emptyLedger(), day: ledgerDay(NOW) };
    const answer = filingDecision(ask({ keyed: keyed("open"), ledger }));
    expect(answer.decision?.action).toBe("comment");
    expect(answer.decision?.action === "comment" && answer.decision.issue).toBe(12);
    expect(answer.decision?.action === "comment" && answer.decision.repo).toBe(REPO);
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

  it("comments at most once a day per issue, and writes nothing for the next repeat", () => {
    const first = filingDecision(ask({ keyed: keyed("open") }));
    const ledger = noteIssue(
      first.decision?.ledger ?? emptyLedger(),
      { repo: REPO, issue: 12 },
      NOW,
    );
    const second = filingDecision(ask({ keyed: keyed("open"), ledger, now: NOW + 60_000 }));
    expect(second.decision?.action).toBe("record");
    expect(second.decision?.action === "record" && second.decision.reason).toBe("noted");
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
    }
  });

  it("comments on the report's own issue when the App wrote it and it is factory-filed", () => {
    const answer = filingDecision(ask({ own: OWN }));
    expect(answer.decision?.action).toBe("comment");
    expect(answer.decision?.action === "comment" && answer.decision.issue).toBe(225);
    expect(answer.decision?.action === "comment" && answer.decision.repo).toBe(REPO);
  });

  it("files a new issue for a report whose own issue is a person's", () => {
    const answer = filingDecision(ask({ own: { ...OWN, app: false } }));
    expect(answer.decision?.action).toBe("open");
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

describe("filingDecision: one issue per cause", () => {
  const other: FilingCaller = { run: "build-2-bbbbbbbb", step: "file-failure" };

  /** The group the first report of a cause starts, as the object stores it after the open. */
  function opened(issue: number | null = 31) {
    const answer = filingDecision(ask());
    if (answer.group === undefined) throw new Error("expected a group");
    return issue === null
      ? answer.group
      : { ...answer.group, issue, shown: 1, waiting: [], lease: null };
  }

  it("opens the cause's group with the first report, under the report's own title", () => {
    const answer = filingDecision(ask());
    expect(answer.decision?.action).toBe("open");
    if (answer.decision?.action !== "open") return;
    expect(answer.decision.group).toEqual({
      cause: answer.group?.cause,
      id: answer.group?.id,
      shown: 1,
    });
    expect(answer.decision.title).toBe("Factory: #225 t01 build failed (error)");
    expect(answer.decision.body).toContain(`build-225-aaaaaaaa`);
  });

  it("joins a second report of the same cause to the open issue: an edit, never a comment", () => {
    const group = opened();
    const answer = filingDecision(
      ask({ report: failure(226), caller: other, group, groupIssue: { issue: 31, open: true } }),
    );
    expect(answer.decision).toMatchObject({ action: "join", issue: 31, sync: true });
    expect(answer.group?.count).toBe(2);
    expect(answer.group?.rows.map((row) => row.key)).toEqual([
      `build:error:${REPO}#225/t01@${REV}`,
      `build:error:${REPO}#226/t01@${REV}`,
    ]);
    expect(answer.group?.lease?.caller).toEqual(other);
    // The day's note is untouched: a join is not a repeat.
    expect(answer.decision?.ledger.noted).toEqual({});
  });

  it("opens a second issue for a different cause", () => {
    const group = opened();
    const report = buildFailureReport({
      repo: REPO,
      issue: 226,
      task: "t01",
      rev: REV,
      run: "build-226-aaaaaaaa",
      why: { kind: "error", step: "implement", timeout: false },
      base: null,
    });
    if (report === null) throw new Error("expected a report");
    // The object hands the decision only the report's own cause's group: another cause has none.
    const answer = filingDecision(ask({ report, caller: other, group }));
    expect(answer.decision?.action).toBe("open");
    expect(answer.group?.cause).not.toBe(group.cause);
  });

  it("opens a new issue once the window passed with no new member, or the issue closed", () => {
    const group = opened();
    const late = filingDecision(
      ask({
        report: failure(226),
        caller: other,
        group,
        groupIssue: { issue: 31, open: true },
        now: NOW + GROUP_WINDOW_MS + 1,
      }),
    );
    expect(late.decision?.action).toBe("open");
    expect(late.group?.id).not.toBe(group.id);
    expect(late.group?.count).toBe(1);
    const closed = filingDecision(
      ask({ report: failure(226), caller: other, group, groupIssue: { issue: 31, open: false } }),
    );
    expect(closed.decision?.action).toBe("open");
  });

  it("joins a report that comes while another caller is still opening the issue", () => {
    const pendingGroup = opened(null);
    const answer = filingDecision(
      ask({ report: failure(226), caller: other, group: pendingGroup }),
    );
    expect(answer.decision).toMatchObject({ action: "join", issue: null, sync: false });
    expect(answer.group?.count).toBe(2);
    expect(answer.group?.waiting.map((one) => one.key)).toContain(
      `build:error:${REPO}#226/t01@${REV}`,
    );
    // The opener's lease stands.
    expect(answer.group?.lease?.caller).toEqual(CALLER);
    // Once the opener's lease passed, the next report takes the open over, with every member.
    const taken = filingDecision(
      ask({
        report: failure(227),
        caller: other,
        group: answer.group,
        now: NOW + PENDING_OPEN_LEASE_MS + 1,
      }),
    );
    expect(taken.decision?.action).toBe("open");
    expect(taken.decision?.action === "open" && taken.decision.group?.shown).toBe(3);
  });

  it("leaves the run list's edit to the caller that holds the group's lease", () => {
    const group = {
      ...opened(),
      lease: { caller: CALLER, leaseUntil: NOW + 60_000 },
    };
    const answer = filingDecision(
      ask({ report: failure(226), caller: other, group, groupIssue: { issue: 31, open: true } }),
    );
    expect(answer.decision).toMatchObject({ action: "join", issue: 31, sync: false });
    expect(answer.group?.lease?.caller).toEqual(CALLER);
  });

  it("answers a step that retries its join with the join again, not a comment", () => {
    const group = filingDecision(
      ask({
        report: failure(226),
        caller: other,
        group: opened(),
        groupIssue: { issue: 31, open: true },
      }),
    ).group;
    const retry = filingDecision(
      ask({
        report: failure(226),
        caller: other,
        group,
        groupIssue: { issue: 31, open: true },
        keyed: keyed("open", 31),
        keyedBy: other,
      }),
    );
    expect(retry.decision).toMatchObject({ action: "join", issue: 31 });
    expect(retry.group?.count).toBe(2);
    // Another run's repeat of the same key is a repeat: one comment a day, as before.
    const repeat = filingDecision(
      ask({
        report: failure(226),
        caller: { run: "build-3-cccccccc", step: "file-failure" },
        group,
        groupIssue: { issue: 31, open: true },
        keyed: keyed("open", 31),
        keyedBy: other,
      }),
    );
    expect(repeat.decision?.action).toBe("comment");
  });

  it("still comments on a factory-filed issue the report came from, before any group", () => {
    const answer = filingDecision(
      ask({ own: OWN, group: opened(), groupIssue: { issue: 31, open: true } }),
    );
    expect(answer.decision).toMatchObject({ action: "comment", issue: 225 });
  });
});

describe("filingDecision: the narrower switch", () => {
  /** One report of each kind that files in the factory's own repository. */
  function factoryKinds(): Report[] {
    return [
      failure(225, TARGET),
      planFailureReport({
        repo: TARGET,
        issue: 225,
        rev: REV,
        run: "plan-225-aaaaaaaa",
        cause: { step: "questions", timedOut: false },
      })!,
      incompleteReviewReport({
        repo: TARGET,
        pr: 123,
        rev: REV,
        run: "review-123-aaaaaaaa",
        why: "sandbox",
      }),
      stuckRunReport({
        repo: TARGET,
        issue: 225,
        task: "t01",
        run: "build-225-aaaaaaaa",
        agent: "build",
      }),
      unansweredCommandReport({
        repo: TARGET,
        issue: 225,
        comment: 9,
        run: "review-225-aaaaaaaa",
      }),
    ];
  }

  it("decides nothing for a red main, a broken environment or an idle pull request", () => {
    const reports: Report[] = [
      mainRedReport(TARGET),
      environmentBrokenReport(TARGET, BROKEN)!,
      idlePullRequestReport({ repo: TARGET, pr: 123 }),
    ];
    for (const report of reports) {
      const answer = filingDecision(ask({ report, repos: SPLIT, config: DEFAULT_CONFIG }));
      expect(answer.decision).toBeNull();
      expect(answer.pending).toBeNull();
    }
  });

  it("decides each of the five factory kinds as with the switch on, in its own repository", () => {
    for (const report of factoryKinds()) {
      const on = filingDecision(ask({ report, repos: SPLIT, config: CONFIG }));
      const off = filingDecision(ask({ report, repos: SPLIT, config: DEFAULT_CONFIG }));
      expect(off).toEqual(on);
      expect(off.decision?.action).toBe("open");
      expect(off.decision?.action === "open" && off.decision.repo).toBe(REPO);
      // The issue is filed away from the repository it is about, so its text names that
      // repository's issue in code.
      expect(off.decision?.action === "open" && off.decision.title).toContain(`\`${TARGET}#`);
    }
  });

  it("reads a key recorded in the other repository as no record, so the report opens here", () => {
    const report = failure(225, TARGET);
    const keyed: KeyedIssue = {
      repo: TARGET,
      issue: 12,
      open: true,
      closedReason: null,
      closedAt: null,
    };
    const pending: PendingOpen = {
      key: reportKey(report),
      caller: CALLER,
      leaseUntil: NOW + PENDING_OPEN_LEASE_MS,
    };
    // The open issue there hides no pending open: the report opens here, and the caller's own
    // pending open is the open it gets.
    const off = filingDecision(
      ask({ report, repos: SPLIT, config: DEFAULT_CONFIG, keyed, pending }),
    );
    expect(off.decision?.action).toBe("open");
    expect(off.decision?.action === "open" && off.decision.repo).toBe(REPO);
    expect(off.pending).toEqual(pending);
    // With the switch on the record is read: the repeat comments on that issue there.
    const on = filingDecision(ask({ report, repos: SPLIT, config: CONFIG, keyed }));
    expect(on.decision).toMatchObject({ action: "comment", repo: TARGET, issue: 12 });
  });

  it("files here for a report whose own issue the factory wrote in the other repository", () => {
    const report = failure(225, TARGET);
    const off = filingDecision(ask({ report, repos: SPLIT, config: DEFAULT_CONFIG, own: OWN }));
    expect(off.decision?.action).toBe("open");
    expect(off.decision?.action === "open" && off.decision.repo).toBe(REPO);
    // With the switch on the chain comment stays, on the issue in the report's own repository.
    const on = filingDecision(ask({ report, repos: SPLIT, config: CONFIG, own: OWN }));
    expect(on.decision).toMatchObject({ action: "comment", repo: TARGET, issue: 225 });
  });

  it("keeps the chain comment on the factory's own repository's issue with the switch off", () => {
    const off = filingDecision(ask({ config: DEFAULT_CONFIG, own: OWN }));
    expect(off.decision).toMatchObject({ action: "comment", repo: REPO, issue: 225 });
  });
});

describe("filingDecision: the logs' kinds", () => {
  /** A day, as the daily checks of part 3 count their windows. */
  const DAY = 24 * 60 * 60 * 1000;
  /** The close of an issue an hour before `NOW`: inside the reopen window. */
  const CLOSED_AT = NOW - 60 * 60 * 1000;

  /** `count` runs that started at `started`, one second apart, logging `events`. */
  function runs(count: number, started: number, events: readonly string[] = []): LoggedRun[] {
    return Array.from({ length: count }, (_, index) => ({
      run: `triage-${index}-aaaaaaaa`,
      started: started + index * 1000,
      events,
    }));
  }

  /** The triage agent's `failed-run`, with `count` runs that started at `started`. */
  function failed(count = 3, started = NOW - 60_000): RepeatReport {
    return repeatErrorReport({
      repo: REPO,
      agent: "triage",
      event: FAILED_RUN_EVENT,
      runs: runs(count, started),
    });
  }

  /** A rising warning whose daily checks began at `windows`. */
  function warning(windows: readonly number[]): WarningReport {
    return risingWarningReport({
      repo: REPO,
      agent: "build",
      event: "slow-step",
      runs: 9,
      share: 0.3,
      before: 0.1,
      windows,
    });
  }

  /** A worse turn time whose daily checks began at `windows`. */
  function turn(windows: readonly number[]): TurnReport {
    return worseTurnReport({
      repo: REPO,
      agent: "build",
      measure: "turn-time",
      value: 90,
      before: 30,
      models: ["glm"],
      commits: [REV],
      windows,
    });
  }

  /** The body an open decision writes, or a throw: every test here opens or records. */
  function opened(answer: ReturnType<typeof filingDecision>): string {
    if (answer.decision?.action !== "open") throw new Error("expected an open");
    return answer.decision.body;
  }

  it("files in the factory's own repository whatever the switch says, and stores no run", () => {
    for (const report of [failed(), warning([NOW]), turn([NOW - DAY, NOW])]) {
      const answer = filingDecision(ask({ report, repos: SPLIT, config: DEFAULT_CONFIG }));
      expect(answer.decision).toMatchObject({ action: "open", repo: REPO });
      expect(reportRun(report)).toBeNull();
    }
  });

  it("writes nothing at all while the key's issue is open", () => {
    for (const report of [failed(), warning([NOW]), turn([NOW - DAY, NOW])]) {
      const answer = filingDecision(ask({ report, keyed: keyed("open") }));
      expect(answer.decision).toMatchObject({ action: "record", reason: "open" });
    }
  });

  it("takes three runs started after a close, and nothing for two", () => {
    const two = filingDecision(
      ask({ report: failed(2, CLOSED_AT + 1000), keyed: keyed("completed") }),
    );
    expect(two.decision).toMatchObject({ action: "record", reason: "few" });
    const three = filingDecision(
      ask({ report: failed(3, CLOSED_AT + 1000), keyed: keyed("completed") }),
    );
    expect(three.decision).toMatchObject({ action: "reopen", repo: REPO, issue: 12 });
  });

  it("files a new issue when the close is older than a day", () => {
    const old = keyed("old");
    const answer = filingDecision(ask({ report: failed(3, NOW - REOPEN_WINDOW_MS), keyed: old }));
    expect(answer.decision).toMatchObject({ action: "open", repo: REPO });
  });

  it("never reports an issue closed as not planned again", () => {
    const answer = filingDecision(
      ask({ report: failed(3, CLOSED_AT + 1000), keyed: keyed("not-planned") }),
    );
    expect(answer.decision).toMatchObject({ action: "record", reason: "closed" });
  });

  it("files nothing for two failed triage runs, and one issue for three", () => {
    expect(filingDecision(ask({ report: failed(2) })).decision).toMatchObject({
      action: "record",
      reason: "few",
    });
    const events = ["slow-step", "model-http-500"];
    const report = repeatErrorReport({
      repo: REPO,
      agent: "triage",
      event: FAILED_RUN_EVENT,
      runs: runs(3, NOW - 60_000, events),
    });
    const answer = filingDecision(ask({ report }));
    expect(answer.decision).toMatchObject({ action: "open", repo: REPO });
    expect(answer.decision?.action === "open" && answer.decision.title).toBe(
      "Factory: the triage agent failed 3 runs",
    );
    const body = opened(answer);
    for (const [index] of runs(3, NOW - 60_000).entries()) {
      expect(body).toContain(`run \`triage-${index}-aaaaaaaa\` at `);
    }
    // Each run's start time and the other errors it logged, and never a message or a stack.
    expect(body).toContain(new Date(NOW - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    expect(body).toContain("errors `model-http-500`, `slow-step`");
    expect(body).not.toContain("Error:");
  });

  it("files the first check once, covering every error key it lists", () => {
    const report = firstCheckReport({
      repo: REPO,
      errors: [
        { agent: "build", event: "slow-step", runs: runs(3, NOW - 60_000) },
        { agent: "worker", event: "fetch-failed", runs: runs(3, NOW - 60_000) },
      ],
    });
    const answer = filingDecision(ask({ report }));
    expect(answer.decision).toMatchObject({ action: "open", repo: REPO, firstCheck: true });
    expect(answer.decision?.action === "open" && answer.decision.keys).toEqual([
      repeatKey("build", "slow-step"),
      repeatKey("worker", "fetch-failed"),
    ]);
    expect(opened(answer)).toContain("the Worker, 3 runs");
    // The object's record of the first check ends it: a second check writes nothing.
    expect(filingDecision(ask({ report, firstCheck: 12 })).decision).toMatchObject({
      action: "record",
      reason: "filed",
    });
  });

  it("counts only the daily checks that began after a close", () => {
    const closed = keyed("completed");
    const before = filingDecision(ask({ report: warning([CLOSED_AT - DAY]), keyed: closed }));
    expect(before.decision).toMatchObject({ action: "record", reason: "few" });
    const after = filingDecision(ask({ report: warning([CLOSED_AT + 1000]), keyed: closed }));
    expect(after.decision).toMatchObject({ action: "reopen", issue: 12 });
  });

  it("takes two checks in a row after a close for a worse measure", () => {
    const closed = keyed("completed");
    const one = filingDecision(ask({ report: turn([CLOSED_AT + 1000]), keyed: closed }));
    expect(one.decision).toMatchObject({ action: "record", reason: "few" });
    const two = filingDecision(
      ask({ report: turn([CLOSED_AT + 1000, CLOSED_AT + DAY]), keyed: closed }),
    );
    expect(two.decision).toMatchObject({ action: "reopen", issue: 12 });
  });

  it("lists at most 30 runs and counts the rest, under the body's cap", () => {
    const body = opened(filingDecision(ask({ report: failed(31) })));
    const rows = body.split("\n").filter((line) => line.startsWith("- run "));
    expect(rows).toHaveLength(MAX_GROUP_ROWS);
    expect(body).toContain("- …and 1 more run.");
    expect(body.length).toBeLessThanOrEqual(MAX_GROUP_BODY_CHARS);
  });

  it("lists at most 30 errors of the first check, counting the rest", () => {
    const errors: ErrorsReport["errors"] = Array.from({ length: 31 }, (_, index) => ({
      agent: "build" as const,
      event: `error-${index}`,
      runs: runs(3, NOW - 60_000),
    }));
    const report = firstCheckReport({ repo: REPO, errors });
    const answer = filingDecision(ask({ report }));
    expect(answer.decision?.action === "open" && answer.decision.keys).toHaveLength(31);
    const body = opened(answer);
    const rows = body.split("\n").filter((line) => line.startsWith("- `"));
    expect(rows).toHaveLength(MAX_GROUP_ROWS);
    expect(body).toContain("- …and 1 more error.");
    expect(body.length).toBeLessThanOrEqual(MAX_GROUP_BODY_CHARS);
  });
});
