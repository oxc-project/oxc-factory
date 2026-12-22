/**
 * Groups: one issue for every report with the same cause, so one outage files one issue and not
 * one per run that died of it. A group is the factory's record of that issue and the runs it
 * covers; the filing object (`./agent.ts`) keeps one per cause and repository, and the decision
 * (`./decide.ts`) adds a new report to it instead of opening another issue while it is alive.
 *
 * - **The same cause** is the report's kind and the failure's own facts that say why, never the
 *   run, the issue, the task or the revision (`reportCause()`): a build's `error` groups by the
 *   step it failed in (numbered steps such as `implement-turn-2` count as one,
 *   `stepCategory()`), whether it timed out and what the turn recorded; a plan by the planner's
 *   step and detail; a review by why it posted nothing; a stuck run by its agent and stage; an
 *   unanswered command by the queue that took it. Two `build:error` failures in different steps
 *   are two causes.
 * - **Only the run reports group** (`GROUPED_KINDS`): `main:red` and `env:broken` already file one
 *   issue per repository, an idle pull request is its own problem, and the logs' kinds
 *   (`LOG_KINDS`) file one issue per agent and event, or per agent and measure.
 * - **A group ends** when no report joined it for `GROUP_WINDOW_MS`, or when its issue is closed
 *   or gone (`groupAlive()`): the next report of that cause opens a new issue, so a new outage is
 *   a new issue.
 * - **A new member edits the issue's body** (its run list), never comments: the once-a-day comment
 *   stays for a repeat of one key. Each member's own key still maps to the issue, so a repeat of a
 *   member's key is that key's repeat, as before.
 * - **The body is bounded**: it lists the first `MAX_GROUP_ROWS` runs and counts the rest.
 *
 * Pure: no Durable Object, no I/O, so it is unit-tested.
 */
import type { TurnFailure } from "../turn-error.ts";
import type { FailureCause, PlannerCause } from "../plan/report.ts";
import type { FilingCaller } from "./decide.ts";
import type {
  BuildReport,
  PlanReport,
  Report,
  ReviewReport,
  StuckReport,
  UnansweredReport,
} from "./report.ts";

/** The kinds whose reports group by cause: a run's own failure, which one outage repeats. */
export const GROUPED_KINDS = ["build", "plan", "review", "stuck", "command"] as const;

/** A report of a kind that groups. */
export type GroupedReport =
  | BuildReport
  | PlanReport
  | ReviewReport
  | StuckReport
  | UnansweredReport;

/**
 * How long a group stays open with no new member: six hours. A report of the same cause after
 * that opens a new issue, since the outage that grouped the others is likely over.
 */
export const GROUP_WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * The most runs a group keeps and its body lists, oldest first. Later members are counted, and
 * their keys still map to the issue, but they add no row: the body stays far below GitHub's
 * 65,536 characters.
 */
export const MAX_GROUP_ROWS = 30;

/** How long a group's write (its issue's create, or an edit of its body) belongs to one caller. */
export const GROUP_LEASE_MS = 5 * 60 * 1000;

/** One report a group covers: its key, the report, and when it joined. */
export interface GroupMember {
  /** The report's own key (`reportKey()`). */
  key: string;
  report: GroupedReport;
  /** When it joined, in epoch milliseconds. */
  at: number;
}

/** A member that joined while the group's issue was still being opened, by the caller that asked. */
export interface WaitingMember {
  key: string;
  caller: FilingCaller;
}

/** The caller that writes the group's issue now: its create, or an edit of its body. */
export interface GroupLease {
  caller: FilingCaller;
  leaseUntil: number;
}

/** One cause's group, as the filing object stores it. */
export interface FilingGroup {
  /** The cause and the repository it is for (`groupCause()`): one group at a time per cause. */
  cause: string;
  /** This group's own id, `<cause>@<started>`, whose hash marks its issue's body. */
  id: string;
  /** The repository the issue is in. */
  repo: string;
  /** The issue, once the step that opened it reported it; null while it is being opened. */
  issue: number | null;
  /** When the group started, in epoch milliseconds. */
  started: number;
  /** When the last member joined: the window counts from here. */
  last: number;
  /** How many reports joined, the rows and the ones past the cap together. */
  count: number;
  /** The first `MAX_GROUP_ROWS` members, oldest first. */
  rows: GroupMember[];
  /** How many members the issue's body shows: `count` once every edit is done. */
  shown: number;
  /** Members that joined before the issue was known: their keys are mapped once it is. */
  waiting: WaitingMember[];
  /** Who writes the issue now, or null when nobody does. */
  lease: GroupLease | null;
}

/** What a step read about the group's issue before it asked: the number, and its live state. */
export interface GroupIssueRead {
  /** The issue the step read, as the group named it then; null when it named none. */
  issue: number | null;
  /** Whether that issue is open; null when GitHub answered that it is gone. */
  open: boolean | null;
}

/** Whether `report` is of a kind that groups. */
export function isGrouped(report: Report): report is GroupedReport {
  return (GROUPED_KINDS as readonly string[]).includes(report.kind);
}

/**
 * The factory's name for a step, as a cause reads it: each number between dashes as `N`, so
 * `implement-turn-2` and `implement-turn-3` are one cause, and no step is `between-steps`.
 */
export function stepCategory(step: string | null): string {
  if (step === null || step === "") return "between-steps";
  return step.replace(/-\d+(?=-|$)/g, "-N");
}

/** A turn's recorded failure, as a cause reads it: its kind, and the status of a model's HTTP error. */
function turnTag(failure: TurnFailure | PlannerCause | { kind: string } | undefined): string {
  if (failure === undefined) return "none";
  if (failure.kind === "model-http" && "status" in failure) return `model-http-${failure.status}`;
  return failure.kind;
}

/** A plan failure's detail, as a cause reads it: GitHub's status, an exit code, or the turn's cause. */
function planDetailTag(cause: FailureCause): string {
  const detail = cause.detail ?? null;
  if (detail === null) return "none";
  switch (detail.kind) {
    case "github":
      return `github-${detail.status}`;
    case "exit":
      return `exit-${detail.code}`;
    case "planner":
      return `planner-${turnTag(detail.cause)}`;
  }
}

/**
 * The cause of `report`: the kind and the failure's own facts that say why, never the run, the
 * issue, the task, the pull request or the revision. Null for a kind that does not group.
 */
export function reportCause(report: Report): string | null {
  switch (report.kind) {
    case "build": {
      const why = report.why;
      switch (why.kind) {
        case "sandbox-lost":
          return "build:sandbox-lost";
        case "no-report":
          return `build:no-report:${why.outOfTime === true ? "out-of-time" : "no-time-limit"}`;
        case "error":
          return `build:error:${stepCategory(why.step)}:${why.timeout ? "timeout" : "threw"}:${turnTag(why.cause)}`;
        case "gate":
          return `build:gate:${why.exitCode ?? "none"}`;
      }
      return null;
    }
    case "plan":
      return `plan:planner:${stepCategory(report.cause.step)}:${report.cause.timedOut ? "timeout" : "threw"}:${planDetailTag(report.cause)}`;
    case "review":
      return `review:post-incomplete:${report.why}`;
    case "stuck":
      return `stuck:${report.agent}:${report.stage ?? "unknown"}`;
    case "command":
      return `command:unanswered:${report.agent ?? "unknown"}`;
    case "main":
    case "idle":
    case "env":
    // The logs' kinds (`LOG_KINDS`) are one issue per agent and event, or per agent and measure:
    // they never join a cause group.
    case "errors":
    case "repeat":
    case "warning":
    case "turn":
      return null;
  }
}

/**
 * The group `report` belongs to: its cause in its own repository (the filing object is the
 * repository's), or null for a kind that does not group.
 */
export function groupCause(report: Report): string | null {
  const cause = reportCause(report);
  return cause === null ? null : `group:${cause}@${report.repo}`;
}

/**
 * Whether `group` still takes members at `now`: a member joined within `GROUP_WINDOW_MS`, and its
 * issue is still being opened or is open. `read` is what the step read of the issue before it
 * asked: when it read another issue than the group names now (the group's issue was reported in
 * between), the new issue is taken as open, since it was opened moments ago.
 */
export function groupAlive(group: FilingGroup, read: GroupIssueRead | null, now: number): boolean {
  if (now - group.last > GROUP_WINDOW_MS) return false;
  if (group.issue === null) return true;
  if (read === null || read.issue !== group.issue) return true;
  return read.open === true;
}

/** A new group for `member`, opened by `caller` in `repo`, which holds its lease. */
export function startGroup(input: {
  cause: string;
  repo: string;
  member: GroupMember;
  caller: FilingCaller;
  now: number;
}): FilingGroup {
  return {
    cause: input.cause,
    id: `${input.cause}@${input.now}`,
    repo: input.repo,
    issue: null,
    started: input.now,
    last: input.now,
    count: 1,
    rows: [input.member],
    shown: 0,
    waiting: [{ key: input.member.key, caller: input.caller }],
    lease: { caller: input.caller, leaseUntil: input.now + GROUP_LEASE_MS },
  };
}

/** Whether `key` already joined `group`: a step's retry joins nothing twice. */
export function hasMember(group: FilingGroup, key: string): boolean {
  return group.rows.some((row) => row.key === key) || group.waiting.some((one) => one.key === key);
}

/**
 * `group` with `member` added by `caller`: counted, listed while the rows are under
 * `MAX_GROUP_ROWS`, and waiting for its key's mapping while the issue is not known yet. The
 * window starts again from the member.
 */
export function joinGroup(
  group: FilingGroup,
  member: GroupMember,
  caller: FilingCaller,
): FilingGroup {
  return {
    ...group,
    last: Math.max(group.last, member.at),
    count: group.count + 1,
    rows: group.rows.length < MAX_GROUP_ROWS ? [...group.rows, member] : group.rows,
    waiting: group.issue === null ? [...group.waiting, { key: member.key, caller }] : group.waiting,
  };
}

/** Whether `group`'s lease is held at `now` by a caller other than `caller`. */
export function leasedToOther(
  group: FilingGroup,
  caller: FilingCaller,
  now: number,
  same: (one: FilingCaller, other: FilingCaller) => boolean,
): boolean {
  return group.lease !== null && group.lease.leaseUntil > now && !same(group.lease.caller, caller);
}
