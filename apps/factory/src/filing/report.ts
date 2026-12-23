/**
 * What a report is: one problem the factory found, named by its kind and its source, and the
 * fixed list of problems q2 names as fileable. A report holds only the factory's own facts
 * — a kind, the issue, task, pull request, revision and run or comment it is about, and the
 * structured failure — never text copied from an issue, a pull request or a log. Pure: no
 * Durable Object, no I/O, so it is unit-tested.
 *
 * The key is on the kind and the source, and on the issue, task, pull request and revision the
 * report is about: task ids such as `t01` repeat on every board, and a new revision of a board is
 * a new problem. `text.ts` writes a report out, `budget.ts` keeps the day's notes, and
 * `decide.ts` puts the three together.
 */
import type { FailureWhy } from "../build/progress.ts";
import type { BuildFailure } from "../environment.ts";
import { PLANNER_STEPS, type FailureCause } from "../plan/report.ts";
import type { IncompleteReviewWhy } from "../review/report.ts";
import { hasSelfFiledLabel } from "./labels.ts";

/** The kinds of report the filing step knows, one per problem it can find. */
export const REPORT_KINDS = [
  "build",
  "plan",
  "review",
  "main",
  "stuck",
  "idle",
  "command",
  "env",
  "errors",
  "repeat",
  "warning",
  "turn",
] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

/**
 * The build failures q2 names as fileable: `gate`, a lost sandbox, an error, no report. A `gate`
 * failure is judged by the base's CI first (`buildFailureReport()`), so it files as `main:red` or
 * as nothing, never as a `build:gate` report of its own.
 */
export const FILEABLE_BUILD_WHY = ["gate", "sandbox-lost", "error", "no-report"] as const;
export type FileableBuildWhy = (typeof FILEABLE_BUILD_WHY)[number];
/** The build failures a report can hold: the fileable ones alone, so no reason can reach it. */
export type FileableWhy = Extract<FailureWhy, { kind: FileableBuildWhy }>;

/**
 * Every `kind:source` q2 names as fileable, the logs' four kinds by their kind alone, and nothing
 * else. Triage files nothing: its investigation is a comment on the issue a person wrote, not a
 * problem with the factory. The first group is what q2 files once the scheduler has given up on
 * the task; `main:red` and `env:broken` are what the base's own checks and the environment's
 * record file; the next is what a scheduled sweep finds. The logs' four kinds (`errors`, `repeat`,
 * `warning` and `turn`) have no fixed source (an event's name or a measure), so they are listed by
 * their kind alone. A `gate` failure is not here: `buildFailureReport()` judges it by the
 * base's CI first, so it becomes `main:red` when the base is red, and the task's own gate failure
 * on a green base files nothing. Its key (`build:gate`) stays, so the judgement is read and
 * written under one name.
 */
export const FILEABLE_REPORTS = [
  "build:sandbox-lost",
  "build:error",
  "build:no-report",
  "plan:planner",
  "review:post-incomplete",
  "main:red",
  "env:broken",
  "stuck:stuck",
  "idle:idle",
  "command:unanswered",
  "errors",
  "repeat",
  "warning",
  "turn",
] as const;

/**
 * The source of a report within its kind. A log report's source is the event's name or the
 * measure, so `reportSource()` answers a string: every fixed source above, and those two.
 */
export type ReportSource =
  | FileableBuildWhy
  | "planner"
  | "post-incomplete"
  | "red"
  | "broken"
  | "stuck"
  | "idle"
  | "unanswered"
  | "first"
  | TurnMeasure;

/** The agents whose runs have a page on the website (`apps/website/src/agents.ts`). */
export const RUN_AGENTS = ["build", "plan", "review", "rebase", "triage"] as const;
export type RunAgent = (typeof RUN_AGENTS)[number];

/**
 * The agents the factory's logs name: every run id prefix of the Worker's Workflows
 * (`RUN_ID_PREFIXES` in `scripts/logs.ts`), the sweep's own `sweep`, and `worker` for the
 * Worker's own line, which holds no run id. Not `RUN_AGENTS`: the captain, the weekly upgrade and
 * the sweep have no page on the website, and `worker` is not a run at all.
 */
export const LOG_AGENTS = [
  "build",
  "plan",
  "review",
  "rebase",
  "triage",
  "captain",
  "weekly",
  "sweep",
  "worker",
] as const;
export type LogAgent = (typeof LOG_AGENTS)[number];

/** The event the factory writes for a run that failed: part 2's one fixed event. */
export const FAILED_RUN_EVENT = "failed-run";

/** The most characters an event name may hold. */
export const MAX_EVENT_CHARS = 64;

/** An event name's characters: lowercase letters, digits and hyphens, as `log()` writes them. */
const EVENT_NAME = /^[a-z0-9-]+$/;

/**
 * Whether `event` is a name the factory's `log()` may write: lowercase letters, digits and
 * hyphens, at least one character and at most `MAX_EVENT_CHARS`. Every event name a report holds
 * is checked here first, so a body or a key never carries text the logs did not write.
 */
export function isEventName(event: string): boolean {
  return event.length > 0 && event.length <= MAX_EVENT_CHARS && EVENT_NAME.test(event);
}

/** The two repositories the filing step knows: the factory's own, and the one a run worked on. */
export interface FilingRepos {
  /** The repository whose issues the factory files. */
  factory: string;
  /** The repository the run worked on. */
  target: string;
}

/**
 * The repository each kind files in. A problem in the target repository (a red main, a broken
 * environment, an idle App pull request) files there, where that repository's writers see it. A
 * problem in the factory itself (a build's own failure, a planner failure, a review that posted
 * nothing, a stuck run, a command with no answer) files in the factory's own repository, which
 * holds only the factory's own facts about it. The two are the same repository until #225 routes
 * by repository.
 */
const FILING_REPO: Readonly<Record<ReportKind, keyof FilingRepos>> = {
  build: "factory",
  plan: "factory",
  review: "factory",
  main: "target",
  stuck: "factory",
  idle: "target",
  command: "factory",
  env: "target",
  errors: "factory",
  repeat: "factory",
  warning: "factory",
  turn: "factory",
};

/** The repository a report of `kind` files its issue in (`FILING_REPO`). */
export function filingRepo(kind: ReportKind, repos: FilingRepos): string {
  return repos[FILING_REPO[kind]];
}

/**
 * Whether a report of `kind` files in the repository the run worked on, and so needs that
 * repository's `agents.self_filing`: `main`, `env` and `idle` do. Every other kind files in the
 * factory's own repository, whatever the switch says — the logs' four kinds too, which are about
 * the factory's own Worker and need no switch of their own.
 */
export function filesInTarget(kind: ReportKind): boolean {
  return FILING_REPO[kind] === "target";
}

/** A build's failure on a task of a direction issue's board. */
export interface BuildReport {
  kind: "build";
  /** The repository whose board holds the task. */
  repo: string;
  /** The direction issue whose board holds the task. */
  issue: number;
  /** The task on that board, e.g. `t01`; ids repeat on every board, so the key names the issue too. */
  task: string;
  /** The commit the run built: a new revision of the board files anew. */
  rev: string;
  /** The run's id, for the website. */
  run: string;
  why: FileableWhy;
}

/** A plan run that failed in the planner's own steps (`PLANNER_STEPS`). */
export interface PlanReport {
  kind: "plan";
  repo: string;
  /** The direction issue the run planned. */
  issue: number;
  /** The default branch's head the run read. */
  rev: string;
  run: string;
  cause: FailureCause;
}

/**
 * A review that posted no verdict (`post-incomplete`): every turn's sandbox stopped, or every
 * turn's report had no usable assessment (`IncompleteReviewWhy`).
 */
export interface ReviewReport {
  kind: "review";
  repo: string;
  /** The pull request the review was for. */
  pr: number;
  /** The head commit the review read. */
  rev: string;
  run: string;
  /** Why the run posted no review, which its fixed phrase reads. */
  why: IncompleteReviewWhy;
}

/** A default branch whose own checks are red: every build would fail the same way. */
export interface MainReport {
  kind: "main";
  repo: string;
}

/**
 * A repository whose environment build failed twice in a row: every run in it waits for the
 * environment, so its writers must fix the setup before any build can go on.
 */
export interface EnvReport {
  kind: "env";
  repo: string;
}

/** A run the scheduler has given up on that is still where it was: nothing will finish it. */
export interface StuckReport {
  kind: "stuck";
  repo: string;
  issue: number;
  task: string;
  run: string;
  /** The agent whose run is stuck, for the website's page. */
  agent: RunAgent;
  /**
   * The stage the run sits in (`RunProgress.stage`), which its group's cause names
   * (`reportCause()` in `./group.ts`); not part of the key. Absent from a report made before.
   */
  stage?: string | undefined;
}

/**
 * The factory's own pull request that has sat a day with no push, review or comment by a person,
 * and that waits on no person: a task in review that no review answered. One that waits for a
 * person's merge, and a bump-deps pull request that touches a path a person merges, are idle by
 * design and never filed.
 */
export interface IdleReport {
  kind: "idle";
  repo: string;
  pr: number;
}

/**
 * A writer's command that has had no answer from the factory: one a review, captain or rebase
 * queue recorded, whose run is past the run's own timeouts and has not ended.
 */
export interface UnansweredReport {
  kind: "command";
  repo: string;
  issue: number;
  /** The comment that gave it, by its GitHub id; null when it names none, as a `/review` does. */
  comment: number | null;
  /** The run the queue started for it: what the key names when the command has no comment. */
  run: string;
  /**
   * The queue that took it (`review`, `captain` or `rebase`), which its group's cause names
   * (`reportCause()` in `./group.ts`); not part of the key. Absent from a report made before.
   */
  agent?: string | undefined;
}

/**
 * One run a part-2 report counts: its id, when it started, and the other error events it logged.
 * The factory's own facts alone: no message, no error and no stack.
 */
export interface LoggedRun {
  /** The run's id. */
  run: string;
  /** When the run started, in epoch milliseconds. */
  started: number;
  /**
   * The other error events the same run logged, oldest first. A failed run's issue lists them; the
   * texts drop every name that is not an event name (`isEventName()`).
   */
  events?: readonly string[] | undefined;
}

/**
 * A repeating error in the factory's logs: one agent's event, and the runs that logged it. Part 2
 * files one issue per agent and event, and a run that failed is this kind with the fixed event
 * `FAILED_RUN_EVENT`.
 */
export interface RepeatReport {
  kind: "repeat";
  /** The factory's own repository: a report about the Worker is never about another repository. */
  repo: string;
  agent: LogAgent;
  /** The event that repeats, `FAILED_RUN_EVENT` for a run that failed; checked by `isEventName()`. */
  event: string;
  /** The runs it counts, oldest first: three after a close (`REPEAT_RUNS` in `./decide.ts`). */
  runs: readonly LoggedRun[];
}

/** One error the logs' first check found: the agent, the event, and the runs that logged it. */
export interface FoundError {
  agent: LogAgent;
  event: string;
  runs: readonly LoggedRun[];
}

/**
 * The logs' first check: every repeating error the factory found the first time it looked, filed
 * as one issue. Every error's key maps to that issue (`coveredKeys()`), so each follows the
 * repeat rule on its own once it closes.
 */
export interface ErrorsReport {
  kind: "errors";
  repo: string;
  /** The errors it found, oldest first: the issue lists `MAX_GROUP_ROWS` and counts the rest. */
  errors: readonly FoundError[];
}

/** A warning event that took a larger share of an agent's runs than the day before. */
export interface WarningReport {
  kind: "warning";
  repo: string;
  agent: LogAgent;
  /** The warning event, checked by `isEventName()`. */
  event: string;
  /** The day's runs that logged it. */
  runs: number;
  /** The share of the day's runs that logged it, from 0 to 1. */
  share: number;
  /** The share of the runs the day before. */
  before: number;
  /** The UTC midnights the daily checks it counts began at, oldest first. */
  windows: readonly number[];
}

/** The measures a turn can get worse in. */
export const TURN_MEASURES = [
  "turn-time",
  "input-tokens",
  "failed-model-calls",
  "tool-call-errors",
] as const;
export type TurnMeasure = (typeof TURN_MEASURES)[number];

/** A turn measure that got worse than the day before, on one agent. */
export interface TurnReport {
  kind: "turn";
  repo: string;
  agent: LogAgent;
  measure: TurnMeasure;
  /** The measure at the latest check it counts. */
  value: number;
  /** The measure at the check before it. */
  before: number;
  /** The models the agent's turns ran on, as the logs name them. */
  models: readonly string[];
  /** The commits deployed between the two values, oldest first. */
  commits: readonly string[];
  /** The UTC midnights the daily checks it counts began at, oldest first: two in a row. */
  windows: readonly number[];
}

/**
 * The kinds the logs' checks file, parts 2 and 3 of #381. They are about the factory's own
 * Worker, so they file in its own repository whatever `agents.self_filing` says, they never join a
 * cause group (`GROUPED_KINDS`), and they never store a run (`reportRun()`): a stored run would
 * hide the runs a later check has to count.
 */
export const LOG_KINDS = ["errors", "repeat", "warning", "turn"] as const;
export type LogReport = ErrorsReport | RepeatReport | WarningReport | TurnReport;

/** Whether `report` is one of the logs' kinds (`LOG_KINDS`). */
export function isLogReport(report: Report): report is LogReport {
  return (LOG_KINDS as readonly string[]).includes(report.kind);
}

/** One problem the factory found, as the filing step handles it. */
export type Report =
  | BuildReport
  | PlanReport
  | ReviewReport
  | MainReport
  | StuckReport
  | IdleReport
  | UnansweredReport
  | EnvReport
  | LogReport;

/** The fileable build failures, for the check below. */
const FILEABLE_BUILD = new Set<string>(FILEABLE_BUILD_WHY);

/**
 * Whether a build failure of `why` is one of the fixed list. A `gate` failure is judged by the
 * base's CI first, so it files as `main:red` or as nothing, never as a `build:gate` report of its
 * own.
 */
export function filesBuildFailure(why: FailureWhy): why is FileableWhy {
  return FILEABLE_BUILD.has(why.kind);
}

/**
 * The source of `report` within its kind, as its key and title name it. A log report's source is
 * its event's name (`unknown` when that is not an event name, so the key stays plain) or its
 * measure.
 */
export function reportSource(report: Report): string {
  switch (report.kind) {
    case "build":
      return report.why.kind;
    case "plan":
      return "planner";
    case "review":
      return "post-incomplete";
    case "main":
      return "red";
    case "stuck":
      return "stuck";
    case "idle":
      return "idle";
    case "command":
      return "unanswered";
    case "env":
      return "broken";
    case "errors":
      return "first";
    case "repeat":
    case "warning":
      return isEventName(report.event) ? report.event : "unknown";
    case "turn":
      return report.measure;
  }
}

/**
 * The key a repeating error of `agent`'s `event` is filed under: part 2 keys one issue per agent
 * and event, and the logs' first check maps every error it lists to its own issue by this key.
 */
export function repeatKey(agent: LogAgent, event: string): string {
  return `repeat:${isEventName(event) ? event : "unknown"}:${agent}`;
}

/**
 * The key of `report`: its kind and source, and the issue, task, pull request and revision it is
 * about, e.g. `build:gate:oxc-project/oxc-factory#225/t01@<rev>`. Two reports with the same key
 * are the same problem, so a repeat comments on the issue the first one filed. The key holds
 * only letters, digits and `. _ ~ : / @ # -`, so `text.ts` can put it in a marker.
 */
export function reportKey(report: Report): string {
  const source = reportSource(report);
  switch (report.kind) {
    case "build":
      return `build:${source}:${report.repo}#${report.issue}/${report.task}@${report.rev}`;
    case "plan":
      return `plan:${source}:${report.repo}#${report.issue}@${report.rev}`;
    case "review":
      return `review:${source}:${report.repo}#${report.pr}@${report.rev}`;
    case "main":
      return `${report.kind}:${source}:${report.repo}`;
    case "stuck":
      return `stuck:${source}:${report.repo}#${report.issue}/${report.task}@${report.run}`;
    case "idle":
      return `idle:${source}:${report.repo}#${report.pr}`;
    case "command":
      return `command:${source}:${report.repo}#${report.issue}@${report.comment ?? report.run}`;
    case "env":
      return `${report.kind}:${source}:${report.repo}`;
    case "errors":
      return `${report.kind}:${source}:${report.repo}`;
    case "repeat":
    case "warning":
    case "turn":
      return `${report.kind}:${source}:${report.agent}`;
  }
}

/**
 * The keys a report's issue covers besides its own: the logs' first check maps every error it
 * lists to its issue, so a repeat of any of them is that error's own repeat once it closes.
 */
export function coveredKeys(report: Report): readonly string[] {
  return report.kind === "errors"
    ? report.errors.map((error) => repeatKey(error.agent, error.event))
    : [];
}

/**
 * The run a report names, which the filing step stores in the factory's filing object so a later
 * check counts it once. Null for a kind that names none, and for the logs' kinds, which never
 * store a run: a stored run would hide the runs a later check has to count.
 */
export function reportRun(report: Report): string | null {
  switch (report.kind) {
    case "build":
    case "plan":
    case "review":
    case "stuck":
    case "command":
      return report.run;
    case "main":
    case "idle":
    case "env":
    case "errors":
    case "repeat":
    case "warning":
    case "turn":
      return null;
  }
}

/** Whether a check on the base is green, red, or unknown because it could not be read. */
export type CheckState = "green" | "red" | "unknown";

/** The base a build's failed gate is judged against: the default branch's own CI on its head. */
export interface GateBase {
  /** The default branch's own CI on the head the build was based on. */
  ci: CheckState;
}

/** Whose failure a build's failed gate is, or null when the base cannot say. */
export type GateFault = "main" | "task";

/**
 * Whose failure a build's failed gate is: `main` when the base's own CI is red, and `task` when
 * that CI is green. The factory reads no check of its own here: a green base that fails the gate
 * is the task's own failure, which its fix rounds and re-plan handle. Null when the base's CI
 * cannot be read, since a report filed on a guess would blame the wrong thing.
 */
export function gateFault(base: GateBase | null): GateFault | null {
  if (base === null) return null;
  if (base.ci === "red") return "main";
  return base.ci === "green" ? "task" : null;
}

/**
 * The report a build's failure files, or null when q2 files none. A gate failure is judged by
 * `gateFault()` against the base's CI, which the caller reads first: a red base files `main:red`,
 * and a green base files nothing, because the task's own gate failure is what its fix rounds and
 * re-plan handle. A base whose CI cannot be read files nothing either: a report on a guess would
 * blame the wrong thing. Every other failure of the fixed list (`FILEABLE_BUILD_WHY`) files as
 * itself; a `forbidden`, `area` or `package-manager` failure, a refusal, and every other kind file
 * nothing.
 */
export function buildFailureReport(input: {
  repo: string;
  issue: number;
  task: string;
  rev: string;
  run: string;
  why: FailureWhy;
  /** The base's CI: read first, so a gate failure is judged. */
  base: GateBase | null;
}): Report | null {
  const { repo, issue, task, rev, run, why } = input;
  const build = (fileable: FileableWhy): BuildReport => ({
    kind: "build",
    repo,
    issue,
    task,
    rev,
    run,
    why: fileable,
  });
  if (why.kind === "gate") {
    const fault = gateFault(input.base);
    return fault === "main" ? { kind: "main", repo } : null;
  }
  return filesBuildFailure(why) ? build(why) : null;
}

/**
 * The report a plan run's failure files, or null when q2 files none: only a failure in the
 * planner's own steps (`PLANNER_STEPS`) is the planner's, and the rest is the repository's or the
 * factory's, which the run's own status comment shows.
 */
export function planFailureReport(input: {
  repo: string;
  issue: number;
  rev: string;
  run: string;
  cause: FailureCause;
}): PlanReport | null {
  const { cause } = input;
  if (cause.step === null || !PLANNER_STEPS.has(cause.step)) return null;
  return {
    kind: "plan",
    repo: input.repo,
    issue: input.issue,
    rev: input.rev,
    run: input.run,
    cause,
  };
}

/**
 * The report a review that posted no verdict files: `post-incomplete`, for the reason the run
 * gave (`why`).
 */
export function incompleteReviewReport(input: {
  repo: string;
  pr: number;
  rev: string;
  run: string;
  why: IncompleteReviewWhy;
}): ReviewReport {
  return { kind: "review", ...input };
}

/**
 * How many environment builds in a row must fail before the environment itself is the problem:
 * two, since one may be a flake of the setup or the platform.
 */
export const ENV_BROKEN_COUNT = 2;

/**
 * The report a repository's stored environment failure files, or null when it does not say
 * `env:broken`. The record's `count` is the failures in a row for one key
 * (`recordBuildFailure()` in `../environment.ts`), so a count of two is two failed builds in a
 * row with the environment's inputs unchanged. A successful build clears the record
 * (`SnapshotRegistry.deleteBuildFailure()`), so a record that is gone files nothing.
 */
export function environmentBrokenReport(
  repo: string,
  failure: BuildFailure | null,
): EnvReport | null {
  if (failure === null || failure.count < ENV_BROKEN_COUNT) return null;
  return { kind: "env", repo };
}

/** The report a sweep files for a default branch whose own checks are red. */
export function mainRedReport(repo: string): MainReport {
  return { kind: "main", repo };
}

/** The report a sweep files for a run that has not moved and will not finish. */
export function stuckRunReport(input: {
  repo: string;
  issue: number;
  task: string;
  run: string;
  agent: RunAgent;
  stage?: string | undefined;
}): StuckReport {
  return { kind: "stuck", ...input };
}

/**
 * The report a sweep files for the factory's own pull request that has sat a day with no push,
 * review or comment by a person, and that waits on no person (`sweep/idle.ts`): a task in review
 * that no review answered. A pull request that waits for a person's merge, and a bump-deps one
 * that touches a path a person merges, is idle by design and never filed.
 */
export function idlePullRequestReport(input: { repo: string; pr: number }): IdleReport {
  return { kind: "idle", ...input };
}

/**
 * The report a sweep files for a writer's command that has had no answer: one a queue recorded,
 * whose run is two hours past its own timeouts and has not ended (`filing/command.ts`).
 */
export function unansweredCommandReport(input: {
  repo: string;
  issue: number;
  comment: number | null;
  run: string;
  agent?: string | undefined;
}): UnansweredReport {
  return { kind: "command", ...input };
}

/**
 * The report a repeating error files: one agent's event, and the runs that logged it. A run that
 * failed is this kind with `event` set to `FAILED_RUN_EVENT`.
 */
export function repeatErrorReport(input: {
  repo: string;
  agent: LogAgent;
  event: string;
  runs: readonly LoggedRun[];
}): RepeatReport {
  return { kind: "repeat", ...input };
}

/** The report the logs' first check files: every repeating error it found, in one issue. */
export function firstCheckReport(input: {
  repo: string;
  errors: readonly FoundError[];
}): ErrorsReport {
  return { kind: "errors", ...input };
}

/** The report a warning event that rose over the day before files. */
export function risingWarningReport(input: {
  repo: string;
  agent: LogAgent;
  event: string;
  runs: number;
  share: number;
  before: number;
  windows: readonly number[];
}): WarningReport {
  return { kind: "warning", ...input };
}

/** The report a turn measure that got worse than the day before files. */
export function worseTurnReport(input: {
  repo: string;
  agent: LogAgent;
  measure: TurnMeasure;
  value: number;
  before: number;
  models: readonly string[];
  commits: readonly string[];
  windows: readonly number[];
}): TurnReport {
  return { kind: "turn", ...input };
}

/** What a step read about an issue: its labels, and whether the App wrote it. */
export interface IssueFacts {
  labels: readonly string[];
  /** Whether the issue's author is the App (`<slug>[bot]`), never a person. */
  app: boolean;
}

/**
 * The issue a report comments on instead of filing a new one, by the no-chains rule: the issue it
 * came from, when the App wrote that issue and it carries the factory's label
 * (`hasSelfFiledLabel()`). Null when the report has no issue of its own (a review, a red main, an
 * idle pull request), its issue is a person's, or its issue is not the factory's own.
 */
export function chainIssue(report: Report, issue: IssueFacts | null): number | null {
  if (issue === null || !issue.app || !hasSelfFiledLabel(issue.labels)) return null;
  switch (report.kind) {
    case "build":
    case "plan":
    case "stuck":
    case "command":
      return report.issue;
    case "review":
    case "main":
    case "idle":
    case "env":
    case "errors":
    case "repeat":
    case "warning":
    case "turn":
      return null;
  }
}
