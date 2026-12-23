/**
 * What the filing step does with one report: open a new issue, comment on the issue its key or
 * the no-chains rule names, reopen an issue closed as completed within a day, wait while another
 * caller holds the key's open, or record nothing new when the issue already took today's comment
 * or reopen. It puts `report.ts`'s keys and rules, `budget.ts`'s day notes and `text.ts`'s words
 * together, and does no I/O: `./agent.ts` stores the ledger and the pending open, and `./step.ts`
 * reads GitHub and writes.
 *
 * No cap limits how many new issues a day opens: one key opens one issue, and a repeat of the key
 * comments or reopens, at most once a day per issue. A report of a kind that groups
 * (`./group.ts`) whose key has no issue yet joins the open issue of its cause's group instead of
 * opening one: the step edits that issue's run list, and posts no comment. That day's note is not part of the decision:
 * the step records it through `filing.filed()` once its write succeeded, so a write that fails is
 * tried again rather than counted as done. `agents.self_filing` (off by default) gates only the
 * kinds that open in the repository the run worked on — `main`, `env` and `idle`; the five that
 * file in the factory's own repository (`build`, `plan`, `review`, `stuck` and `command`) always
 * decide, and with the switch off write only there.
 *
 * The logs' kinds (`LOG_KINDS`, parts 2 and 3 of #381) are the factory's own too, so they need no
 * switch, and they follow rules of their own (`logDecision()`): an issue that is open takes
 * nothing at all, one closed as not planned is never reported again, and one closed as completed
 * takes only the runs or the daily checks that began after its close — three for a repeating
 * error, one for a rising warning, two in a row for a worse turn measure — reopening it within a
 * day of the close and filing a new one later.
 */
import type { RepositoryConfig } from "../environment.ts";
import { notedKey, notedToday, rollLedger, type FilingLedger, type NotedIssue } from "./budget.ts";
import {
  chainIssue,
  coveredKeys,
  filingRepo,
  filesInTarget,
  isLogReport,
  reportKey,
  type FilingRepos,
  type IssueFacts,
  type LogReport,
  type Report,
} from "./report.ts";
import {
  groupAlive,
  groupCause,
  hasMember,
  joinGroup,
  leasedToOther,
  GROUP_LEASE_MS,
  startGroup,
  type FilingGroup,
  type GroupIssueRead,
  type GroupedReport,
} from "./group.ts";
import { groupBody, groupTitle, reportBody, reportTitle } from "./text.ts";

/** How long a decided open belongs to the caller that asked for it, in ms. */
export const PENDING_OPEN_LEASE_MS = 5 * 60 * 1000;

/** How long a decided comment or reopen of an issue belongs to the caller that asked for it, in ms. */
export const PENDING_NOTE_LEASE_MS = PENDING_OPEN_LEASE_MS;

/** How long after an issue closed as completed a repeat reopens it instead of filing anew. */
export const REOPEN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How many runs that began after a repeating error's issue closed it takes to report it again. */
export const REPEAT_RUNS = 3;

/** How many daily checks in a row a worse turn measure needs after its issue closed. */
export const TURN_CHECKS = 2;

/** How many daily checks a rising warning needs after its issue closed: the one that rose. */
export const WARNING_CHECKS = 1;

/** Who asks the object for a decision: a run, and the step of its Workflow. */
export interface FilingCaller {
  /** The run's id. */
  run: string;
  /** The step's name, so a step retry is the same caller. */
  step: string;
}

/** An open the object has handed out and no step has reported the issue of yet. */
export interface PendingOpen {
  /** The report's key (`reportKey()`). */
  key: string;
  /** The caller that holds the open. */
  caller: FilingCaller;
  /** When the lease ends, in epoch milliseconds: after it, the next caller takes the open. */
  leaseUntil: number;
}

/**
 * A comment or a reopen the object has handed out on an issue, and no step has reported yet: the
 * day's note waits for the write, so without it two callers could both be told to comment and
 * both post a marked comment.
 */
export interface PendingNote {
  /** The issue, as the ledger's notes name it (`notedKey()`). */
  issue: string;
  /** The caller that holds the write. */
  caller: FilingCaller;
  /** When the lease ends, in epoch milliseconds: after it, the next caller takes the write. */
  leaseUntil: number;
}

/** The key's recorded issue, and the live state a step read for it. */
export interface KeyedIssue {
  /** The repository the issue is in: the one the object recorded, which may be either. */
  repo: string;
  issue: number;
  /** Whether the issue is open now. */
  open: boolean;
  /** Why it closed, as GitHub's `state_reason` names it, or null when it is open. */
  closedReason: "completed" | "not-planned" | "other" | null;
  /** When it closed, in epoch milliseconds, or null. */
  closedAt: number | null;
}

/** The group an open starts or takes over: its cause, its id, and how many members the body shows. */
export interface OpenedGroup {
  cause: string;
  id: string;
  shown: number;
}

/** What the filing step does with a report, and the ledger after it. */
export type FilingDecision =
  /**
   * Open a new issue, titled and written by the factory, in `repo`. For a report that groups, the
   * issue is its cause's group's (`group`): the step reports it back with the group, and edits
   * the body again when members joined while it was being created.
   */
  | {
      action: "open";
      key: string;
      repo: string;
      title: string;
      body: string;
      ledger: FilingLedger;
      group?: OpenedGroup | undefined;
      /**
       * The other keys this issue covers: the logs' first check maps every error it lists to it
       * (`coveredKeys()`). Absent for every other open.
       */
      keys?: readonly string[] | undefined;
      /** Whether this is the logs' first check, which the object records once (`filed()`). */
      firstCheck?: boolean | undefined;
    }
  /**
   * Add the report to its cause's open group, whose issue is `issue` in `repo` (null while another
   * caller is still creating it). `sync` says this caller holds the group's lease and edits the
   * issue's run list; without it another caller does, and its edit lists this member too. No
   * comment: the once-a-day comment stays a repeat's.
   */
  | {
      action: "join";
      key: string;
      repo: string;
      issue: number | null;
      group: string;
      sync: boolean;
      ledger: FilingLedger;
    }
  /**
   * Add a repeat to the one comment on `issue` in `repo`: the issue the key already filed or
   * commented on, or the factory-filed issue the report came from (in its own repository).
   */
  | { action: "comment"; key: string; repo: string; issue: number; ledger: FilingLedger }
  /** Reopen `issue`, closed as completed within a day, with the repeat comment. */
  | { action: "reopen"; key: string; repo: string; issue: number; ledger: FilingLedger }
  /**
   * Write nothing: the key's issue already took today's comment or reopen (`noted`), the logs'
   * issue is open (`open`), its close was followed by too few runs or checks (`few`), it closed as
   * not planned (`closed`), or the logs' first check has already run (`filed`).
   */
  | {
      action: "record";
      key: string;
      reason: "noted" | "open" | "few" | "closed" | "filed";
      ledger: FilingLedger;
    }
  /**
   * Write nothing: another caller holds this key's open (`pending`), or the comment or reopen of
   * its issue (`noting`), and its lease has not passed.
   */
  | { action: "wait"; key: string; reason: "pending" | "noting"; ledger: FilingLedger };

/** What the object answers: the decision (null with self filing off), and the pending open after. */
export interface FilingAnswer {
  /**
   * Null when the report's kind files nothing: a `main`, `env` or `idle` report in a repository
   * with `agents.self_filing` off. The factory's own kinds always decide.
   */
  decision: FilingDecision | null;
  /** The key's pending open after this ask: set by an open, cleared by everything else. */
  pending: PendingOpen | null;
  /**
   * The lease a comment or a reopen takes on its issue, for the object to store; null when the
   * decision writes no repeat, or waits on another caller's lease.
   */
  note: PendingNote | null;
  /**
   * The report's group after this ask, for the object to store; absent when the decision changed
   * no group.
   */
  group?: FilingGroup | undefined;
}

/** Everything a decision needs, read by the step before it asks. */
export interface FilingAsk {
  report: Report;
  /** The factory's own repository, and the one the run worked on (`filingRepo()`). */
  repos: FilingRepos;
  /** The repository's `.agents/environment.json`: whether to file. */
  config: Pick<RepositoryConfig, "agents">;
  /** The key's recorded issue, and its live state; null when the key has none. */
  keyed: KeyedIssue | null;
  /** The labels on the report's own issue and its author, when it has one; else null. */
  own: IssueFacts | null;
  /** The caller: its run and step. */
  caller: FilingCaller;
  /** The key's pending open as the object holds it, or null. */
  pending: PendingOpen | null;
  /** The comment and reopen leases the object holds, by issue (`notedKey()`). */
  notes?: Readonly<Record<string, PendingNote>> | undefined;
  ledger: FilingLedger;
  now: number;
  /** The website's URL (`websiteUrl()`), for the body's link. */
  website?: string | undefined;
  /** The report's group as the object holds it (`groupCause()`), or null. */
  group?: FilingGroup | null | undefined;
  /** What the step read of that group's issue before it asked, or null when it read none. */
  groupIssue?: GroupIssueRead | null | undefined;
  /** The caller that joined the key to its group, as the object recorded it, or null. */
  keyedBy?: FilingCaller | null | undefined;
  /**
   * The issue the logs' first check filed, or null when it has not run (`FilingAgent.firstCheck()`).
   * The object reads it; no caller passes it.
   */
  firstCheck?: number | null | undefined;
  /** The models `FACTORY_MODELS` allows, for a report that names one (`modelLabel()` in `text.ts`). */
  models?: readonly string[] | undefined;
}

/**
 * Whether the repository lets the factory open issues in it (`agents.self_filing`): the
 * `main:red`, `env:broken` and `idle` reports, which open there. The factory's own failures
 * (`build`, `plan`, `review`, `stuck`, `command`) file in its own repository whatever it says.
 */
export function filingEnabled(config: Pick<RepositoryConfig, "agents">): boolean {
  return config.agents.self_filing;
}

/** Whether two callers are the same run's same step, so a retry is not a second caller. */
export function sameCaller(one: FilingCaller, other: FilingCaller): boolean {
  return one.run === other.run && one.step === other.step;
}

/**
 * Whether a repeat of the key's closed issue reopens it: closed as completed, within
 * `REOPEN_WINDOW_MS` of `now`. An issue closed as not planned, or closed longer ago, is gone: the
 * same problem recurring is a new issue.
 */
export function reopens(issue: KeyedIssue, now: number): boolean {
  if (issue.open || issue.closedReason !== "completed" || issue.closedAt === null) return false;
  const age = now - issue.closedAt;
  return age >= 0 && age <= REOPEN_WINDOW_MS;
}

/**
 * A comment or a reopen of `issue`, or a wait while another caller's lease on it holds. The
 * caller takes the issue's lease, which the step clears once its write succeeded
 * (`filing.filed()`), so two callers never both post a marked comment; a step retry is the same
 * caller and gets the write again.
 */
function noteDecision(
  ask: FilingAsk,
  key: string,
  ledger: FilingLedger,
  action: "comment" | "reopen",
  issue: NotedIssue,
): FilingAnswer {
  const { now } = ask;
  const held = ask.notes?.[notedKey(issue)];
  if (held !== undefined && held.leaseUntil > now && !sameCaller(held.caller, ask.caller)) {
    return {
      decision: { action: "wait", key, reason: "noting", ledger },
      pending: null,
      note: null,
    };
  }
  const note: PendingNote =
    held !== undefined && held.leaseUntil > now
      ? held
      : { issue: notedKey(issue), caller: ask.caller, leaseUntil: now + PENDING_NOTE_LEASE_MS };
  return {
    decision: { action, key, repo: issue.repo, issue: issue.issue, ledger },
    pending: null,
    note,
  };
}

/**
 * How many runs or daily checks `report` needs after its issue closed before it reports again:
 * part 2's three runs for a repeating error, part 3's one check for a rising warning and two in a
 * row for a worse turn measure. The first check never files again: its record holds.
 */
function neededAfterClose(report: LogReport): number {
  switch (report.kind) {
    case "errors":
      return Number.POSITIVE_INFINITY;
    case "repeat":
      return REPEAT_RUNS;
    case "warning":
      return WARNING_CHECKS;
    case "turn":
      return TURN_CHECKS;
  }
}

/**
 * How many runs or daily checks `report` counts at all: the runs it lists, or the daily checks it
 * counts. The first check counts none: it files every error it found, however few.
 */
function countedIn(report: LogReport): number {
  switch (report.kind) {
    case "errors":
      return 0;
    case "repeat":
      return report.runs.length;
    case "warning":
    case "turn":
      return report.windows.length;
  }
}

/**
 * How many of the runs or daily checks `report` counts began after `closedAt`: part 2 counts the
 * runs that started after the close, and part 3 the checks whose 24 hours began after it, which
 * is what `windows` holds.
 */
function countedAfter(report: LogReport, closedAt: number): number {
  switch (report.kind) {
    case "errors":
      return 0;
    case "repeat":
      return report.runs.filter((run) => run.started > closedAt).length;
    case "warning":
    case "turn":
      return report.windows.filter((window) => window > closedAt).length;
  }
}

/**
 * The decision for one of the logs' kinds (`LOG_KINDS`), which follow their own rules:
 *
 * - the first check's issue, when the object holds no record of it (`firstCheck`), covering every
 *   error it lists (`coveredKeys()`); once recorded, the first check writes nothing at all;
 * - a new issue when the key has none;
 * - nothing while the key's issue is open, and nothing ever again when it closed as not planned;
 * - nothing when the report counts too few runs or daily checks: `REPEAT_RUNS` for a repeating
 *   error, `WARNING_CHECKS` for a rising warning, `TURN_CHECKS` in a row for a worse turn measure;
 * - nothing when too few of them began after the issue closed;
 * - else a reopen of that issue while it closed within `REOPEN_WINDOW_MS`, with the repeat's
 *   comment, and a new issue after that.
 *
 * A log report is about the factory's own Worker, so it always files in the factory's own
 * repository (`FILING_REPO`) whatever `agents.self_filing` says, and never groups or stores a run.
 */
function logDecision(
  ask: FilingAsk,
  report: LogReport,
  key: string,
  ledger: FilingLedger,
): FilingAnswer {
  const { now } = ask;
  const nothing = (reason: "open" | "few" | "closed" | "filed"): FilingAnswer => ({
    decision: { action: "record", key, reason, ledger },
    pending: null,
    note: null,
  });
  if (report.kind === "errors" && ask.firstCheck !== null && ask.firstCheck !== undefined) {
    return nothing("filed");
  }
  const open = (): FilingAnswer => {
    const repo = filingRepo(report.kind, ask.repos);
    return {
      decision: {
        action: "open",
        key,
        repo,
        title: reportTitle(report, repo),
        body: reportBody(report, { website: ask.website, filedIn: repo, models: ask.models }),
        ledger,
        ...(report.kind === "errors" ? { keys: coveredKeys(report), firstCheck: true } : {}),
      },
      pending: null,
      note: null,
    };
  };
  // A repeating error needs three runs, a rising warning one daily check and a worse turn measure
  // two in a row, before any of them files at all.
  const needed = neededAfterClose(report);
  if (needed !== Number.POSITIVE_INFINITY && countedIn(report) < needed) return nothing("few");
  const keyed = ask.keyed;
  if (keyed === null) return open();
  if (keyed.open) return nothing("open");
  if (keyed.closedReason === "not-planned" || keyed.closedAt === null) return nothing("closed");
  if (countedAfter(report, keyed.closedAt) < needed) return nothing("few");
  if (!reopens(keyed, now)) return open();
  return noteDecision(ask, key, ledger, "reopen", { repo: keyed.repo, issue: keyed.issue });
}

/**
 * The decision for `ask`:
 *
 * - nothing at all, for `main`, `env` and `idle`, when the repository has `agents.self_filing`
 *   off, since those are the kinds that open in the repository the run worked on;
 * - the open it already handed this caller again, when the key's pending open is this caller's;
 *   a `wait` when the pending open is another caller's and its lease holds; a caller whose lease
 *   has passed takes the open. This holds for every open, also
 *   one that replaces the key's closed issue, so two callers never both create;
 * - a comment on the key's issue, when it is open and has not taken a comment or a reopen today
 *   (its ledger's `noted`, which the step writes after its own write succeeded). A comment or a
 *   reopen takes the issue's lease (`PendingNote`) for this caller; another caller waits while it
 *   holds, so two never both post a marked comment;
 * - a reopen of the key's issue, when it closed as completed within `REOPEN_WINDOW_MS`;
 * - else the issue the report came from, when the App wrote it and it is factory-filed
 *   (`chainIssue()`): a comment there, in the report's own repository;
 * - else a new issue, and the pending open for this caller.
 *
 * The five kinds that file in the factory's own repository (`build`, `plan`, `review`, `stuck` and
 * `command`) decide whatever the switch says. With it off they write only there: a key recorded to
 * an issue in the other repository is read as if the key had none, and `chainIssue()` is honoured
 * only when the report's own repository is the factory's own, so a failure on an issue the factory
 * opened elsewhere opens a new issue here instead of commenting there.
 */
export function filingDecision(ask: FilingAsk): FilingAnswer {
  const enabled = filingEnabled(ask.config);
  // `main`, `env` and `idle` open in the repository the run worked on: without its switch they
  // write nothing at all.
  if (!enabled && filesInTarget(ask.report.kind)) {
    return { decision: null, pending: ask.pending, note: null };
  }
  const key = reportKey(ask.report);
  // With the switch off, the factory's own failures write only in the factory's own repository: a
  // recorded issue, or the issue a report came from, in the other repository is read as if it
  // were not there, so the report opens here instead of writing there.
  const elsewhere = (repo: string): boolean => !enabled && repo !== ask.repos.factory;
  const keyed = ask.keyed !== null && elsewhere(ask.keyed.repo) ? null : ask.keyed;
  const { now } = ask;
  const ledger = rollLedger(ask.ledger, now);
  const report = ask.report;
  if (isLogReport(report)) return logDecision(ask, report, key, ledger);
  const wait = (reason: "pending" | "noting", pending: PendingOpen | null): FilingAnswer => ({
    decision: { action: "wait", key, reason, ledger },
    pending,
    note: null,
  });
  // A comment or a reopen of `issue`: this caller takes the issue's lease, unless another caller
  // holds it and it has not passed; a step retry is the same caller and gets the write again.
  const write = (action: "comment" | "reopen", issue: NotedIssue): FilingAnswer =>
    noteDecision(ask, key, ledger, action, issue);
  const cause = groupCause(ask.report);
  const current = cause !== null && ask.group?.cause === cause ? ask.group : null;
  const alive = current !== null && groupAlive(current, ask.groupIssue ?? null, now);
  // An open of a report that groups opens its group's issue: written from the group's record,
  // with this caller holding the group's lease until it reports the issue back.
  const openGroup = (group: FilingGroup, pending: PendingOpen | null): FilingAnswer => ({
    decision: {
      action: "open",
      key,
      repo: group.repo,
      title: groupTitle(group, group.repo),
      body: groupBody(group, { website: ask.website, filedIn: group.repo }),
      ledger,
      group: { cause: group.cause, id: group.id, shown: group.count },
    },
    pending,
    note: null,
    group,
  });
  const open = (spent: FilingLedger, pending: PendingOpen | null): FilingAnswer => {
    // The issue opens in the repository its kind files in, and its text names the issue in code
    // when that is not the repository the report is about.
    const repo = filingRepo(ask.report.kind, ask.repos);
    if (cause !== null) {
      const member = { key, report: ask.report as GroupedReport, at: now };
      if (!alive) {
        return openGroup(startGroup({ cause, repo, member, caller: ask.caller, now }), pending);
      }
      if (current.issue !== null || leasedToOther(current, ask.caller, now, sameCaller)) {
        return join(current);
      }
      // The group's open is this caller's, or its lease passed: take it, with every member.
      const joined = hasMember(current, key) ? current : joinGroup(current, member, ask.caller);
      return openGroup(
        { ...joined, lease: { caller: ask.caller, leaseUntil: now + GROUP_LEASE_MS } },
        pending,
      );
    }
    return {
      decision: {
        action: "open",
        key,
        repo,
        title: reportTitle(ask.report, repo),
        body: reportBody(ask.report, { website: ask.website, filedIn: repo, models: ask.models }),
        ledger: spent,
      },
      pending,
      note: null,
    };
  };
  // A join of the report's live group: listed, and the run list's edit taken by this caller
  // unless another holds the group's lease. A step retry of the same join (`again`, or a key the
  // group already lists) adds nothing twice.
  const join = (group: FilingGroup, again = false): FilingAnswer => {
    const joined =
      again || hasMember(group, key)
        ? group
        : joinGroup(group, { key, report: ask.report as GroupedReport, at: now }, ask.caller);
    const other = leasedToOther(group, ask.caller, now, sameCaller);
    const next: FilingGroup = other
      ? joined
      : { ...joined, lease: { caller: ask.caller, leaseUntil: now + GROUP_LEASE_MS } };
    return {
      decision: {
        action: "join",
        key,
        repo: group.repo,
        issue: group.issue,
        group: group.cause,
        sync: !other && group.issue !== null,
        ledger,
      },
      pending: null,
      note: null,
      group: next,
    };
  };

  // The map is the truth: while the key's issue still takes a comment or a reopen, a pending open
  // is only a leftover. An open that replaces a closed issue is guarded like any other, so two
  // callers of the same key never both create.
  const mayOpen = keyed === null || !(keyed.open || reopens(keyed, now));
  const pending = mayOpen && ask.pending?.key === key ? ask.pending : null;
  if (pending !== null) {
    if (pending.leaseUntil <= now) {
      // The lease passed: this caller takes the open over.
      return open(ledger, { key, caller: ask.caller, leaseUntil: now + PENDING_OPEN_LEASE_MS });
    }
    if (!sameCaller(pending.caller, ask.caller)) return wait("pending", pending);
    return open(ledger, pending);
  }

  const recorded = keyed;
  if (recorded !== null) {
    const { repo, issue } = recorded;
    // A step that joined the key to its group and is asking again (its edit failed, or it died
    // after the join) is the same join, not a repeat: it gets the join again, and no comment.
    if (
      alive &&
      recorded.open &&
      current.issue === issue &&
      current.repo === repo &&
      ask.keyedBy != null &&
      sameCaller(ask.keyedBy, ask.caller)
    ) {
      return join(current, true);
    }
    if (recorded.open || reopens(recorded, now)) {
      if (notedToday(ledger, recorded, now)) {
        return {
          decision: { action: "record", key, reason: "noted", ledger },
          pending: null,
          note: null,
        };
      }
      // The day's note waits for the write: the step records it through `filing.filed()`, which
      // also clears the issue's lease.
      return write(recorded.open ? "comment" : "reopen", { repo, issue });
    }
  } else if (!elsewhere(ask.report.repo)) {
    const chained = chainIssue(ask.report, ask.own);
    if (chained !== null) {
      const own = { repo: ask.report.repo, issue: chained };
      if (notedToday(ledger, own, now)) {
        return {
          decision: { action: "record", key, reason: "noted", ledger },
          pending: null,
          note: null,
        };
      }
      return write("comment", own);
    }
  }

  return open(ledger, {
    key,
    caller: ask.caller,
    leaseUntil: now + PENDING_OPEN_LEASE_MS,
  });
}
