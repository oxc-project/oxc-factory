/**
 * What the filing step does with one report: open a new issue, comment on the issue its key or
 * the no-chains rule names, reopen an issue closed as completed within a day, wait while another
 * caller holds the key's open, or keep it as a record when the day's budget is spent. It puts
 * `report.ts`'s keys and rules, `budget.ts`'s cap and `text.ts`'s words together, and does no
 * I/O: `./agent.ts` stores the ledger and the pending open, and `./step.ts` reads GitHub and
 * writes.
 *
 * The budget is the repository's own, cut to the deployment's (`filedPerDay()`); a comment or a
 * reopen spends nothing, and happens at most once a day per issue. That day's note is not part of
 * the decision: the step records it through `filing.filed()` once its write succeeded, so a write
 * that fails is tried again rather than counted as done. A repository that does not ask the
 * factory to file (`agents.self_filing`, off by default) gets no decision at all.
 */
import type { DeploymentCaps, RepositoryConfig } from "../environment.ts";
import { filedPerDay } from "../environment.ts";
import {
  admitReport,
  keepReport,
  notedKey,
  notedToday,
  rollLedger,
  type FilingLedger,
  type NotedIssue,
} from "./budget.ts";
import {
  chainIssue,
  filingRepo,
  reportKey,
  type FilingRepos,
  type IssueFacts,
  type Report,
} from "./report.ts";
import { reportBody, reportTitle } from "./text.ts";

/** How long a decided open belongs to the caller that asked for it, in ms. */
export const PENDING_OPEN_LEASE_MS = 5 * 60 * 1000;

/** How long a decided comment or reopen of an issue belongs to the caller that asked for it, in ms. */
export const PENDING_NOTE_LEASE_MS = PENDING_OPEN_LEASE_MS;

/** How long after an issue closed as completed a repeat reopens it instead of filing anew. */
export const REOPEN_WINDOW_MS = 24 * 60 * 60 * 1000;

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

/** What the filing step does with a report, and the ledger after it. */
export type FilingDecision =
  /** Open a new issue, titled and written by the factory, in `repo`. */
  | { action: "open"; key: string; repo: string; title: string; body: string; ledger: FilingLedger }
  /**
   * Add a repeat to the one comment on `issue` in `repo`: the issue the key already filed or
   * commented on, or the factory-filed issue the report came from (in its own repository).
   */
  | { action: "comment"; key: string; repo: string; issue: number; ledger: FilingLedger }
  /** Reopen `issue`, closed as completed within a day, with the repeat comment. */
  | { action: "reopen"; key: string; repo: string; issue: number; ledger: FilingLedger }
  /** Keep the report as a record: the day's budget is spent, or the issue already took today's. */
  | { action: "record"; key: string; reason: "cap" | "noted"; ledger: FilingLedger }
  /**
   * Do nothing but keep the report as a record: another caller holds this key's open (`pending`),
   * or the comment or reopen of its issue (`noting`), and its lease has not passed.
   */
  | { action: "wait"; key: string; reason: "pending" | "noting"; ledger: FilingLedger };

/** What the object answers: the decision (null with self filing off), and the pending open after. */
export interface FilingAnswer {
  /** Null when the repository has `agents.self_filing` off: the factory files nothing at all. */
  decision: FilingDecision | null;
  /** The key's pending open after this ask: set by an open, cleared by everything else. */
  pending: PendingOpen | null;
  /**
   * The lease a comment or a reopen takes on its issue, for the object to store; null when the
   * decision writes no repeat, or waits on another caller's lease.
   */
  note: PendingNote | null;
}

/** Everything a decision needs, read by the step before it asks. */
export interface FilingAsk {
  report: Report;
  /** The factory's own repository, and the one the run worked on (`filingRepo()`). */
  repos: FilingRepos;
  /** The repository's `.agents/environment.json`: whether to file, and the day's cap key. */
  config: Pick<RepositoryConfig, "agents" | "self_filing_max_per_day">;
  /** The deployment's caps, which cut the repository's cap (`filedPerDay()`). */
  caps: DeploymentCaps;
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
}

/** Whether the repository asks the factory to file its finds itself (`agents.self_filing`). */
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
 * The decision for `ask`:
 *
 * - nothing at all, when the repository has `agents.self_filing` off;
 * - the open it already handed this caller, without spending the budget again, when the key's
 *   pending open is this caller's; a `wait` when the pending open is another caller's and its
 *   lease holds; a caller whose lease has passed takes the open. This holds for every open, also
 *   one that replaces the key's closed issue, so two callers never both create;
 * - a comment on the key's issue, when it is open and has not taken a comment or a reopen today
 *   (its ledger's `noted`, which the step writes after its own write succeeded). A comment or a
 *   reopen takes the issue's lease (`PendingNote`) for this caller; another caller waits while it
 *   holds, so two never both post a marked comment;
 * - a reopen of the key's issue, when it closed as completed within `REOPEN_WINDOW_MS`;
 * - else the issue the report came from, when the App wrote it and it is factory-filed
 *   (`chainIssue()`): a comment there, in the report's own repository;
 * - else a new issue, when the day's budget has room: it spends the budget, and records the
 *   pending open for this caller;
 * - else a kept record, never dropped. A `wait` keeps its report as a record too.
 */
export function filingDecision(ask: FilingAsk): FilingAnswer {
  if (!filingEnabled(ask.config)) return { decision: null, pending: ask.pending, note: null };
  const key = reportKey(ask.report);
  const { now } = ask;
  const ledger = rollLedger(ask.ledger, now);
  const wait = (reason: "pending" | "noting", pending: PendingOpen | null): FilingAnswer => ({
    decision: { action: "wait", key, reason, ledger: keepReport(ledger, ask.report, now) },
    pending,
    note: null,
  });
  // A comment or a reopen of `issue`: this caller takes the issue's lease, unless another caller
  // holds it and it has not passed; a step retry is the same caller and gets the write again.
  const write = (action: "comment" | "reopen", issue: NotedIssue): FilingAnswer => {
    const held = ask.notes?.[notedKey(issue)];
    if (held !== undefined && held.leaseUntil > now && !sameCaller(held.caller, ask.caller)) {
      return wait("noting", null);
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
  };
  const open = (spent: FilingLedger, pending: PendingOpen | null): FilingAnswer => ({
    decision: {
      action: "open",
      key,
      repo: filingRepo(ask.report.kind, ask.repos),
      title: reportTitle(ask.report),
      body: reportBody(ask.report, { website: ask.website }),
      ledger: spent,
    },
    pending,
    note: null,
  });

  // The map is the truth: while the key's issue still takes a comment or a reopen, a pending open
  // is only a leftover. An open that replaces a closed issue is guarded like any other, so two
  // callers of the same key never both create.
  const mayOpen = ask.keyed === null || !(ask.keyed.open || reopens(ask.keyed, now));
  const pending = mayOpen && ask.pending?.key === key ? ask.pending : null;
  if (pending !== null) {
    if (pending.leaseUntil <= now) {
      // The lease passed: this caller takes the open over, without spending the budget again.
      return open(ledger, { key, caller: ask.caller, leaseUntil: now + PENDING_OPEN_LEASE_MS });
    }
    if (!sameCaller(pending.caller, ask.caller)) return wait("pending", pending);
    return open(ledger, pending);
  }

  const recorded = ask.keyed;
  if (recorded !== null) {
    const { repo, issue } = recorded;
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
  } else {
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

  const admitted = admitReport(ledger, ask.report, now, filedPerDay(ask.config, ask.caps));
  if (!admitted.filed) {
    return {
      decision: { action: "record", key, reason: "cap", ledger: admitted.ledger },
      pending: null,
      note: null,
    };
  }
  return open(admitted.ledger, {
    key,
    caller: ask.caller,
    leaseUntil: now + PENDING_OPEN_LEASE_MS,
  });
}
