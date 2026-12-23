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
import { plannerStepOf, type FailureCause } from "../plan/report.ts";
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
 * Every `kind:source` q2 names as fileable, and nothing else. Triage files nothing: its
 * investigation is a comment on the issue a person wrote, not a problem with the factory. The
 * first group is what q2 files once the scheduler has given up on the task; `main:red` and
 * `env:broken` are what the base's own checks and the environment's record file; the last is what
 * a scheduled sweep finds. A `gate` failure is not here: `buildFailureReport()` judges it by the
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
] as const;

/** The source of a report within its kind. */
export type ReportSource =
  | FileableBuildWhy
  | "planner"
  | "post-incomplete"
  | "red"
  | "broken"
  | "stuck"
  | "idle"
  | "unanswered";

/** The agents whose runs have a page on the website (`apps/website/src/agents.ts`). */
export const RUN_AGENTS = ["build", "plan", "review", "rebase", "triage"] as const;
export type RunAgent = (typeof RUN_AGENTS)[number];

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
};

/** The repository a report of `kind` files its issue in (`FILING_REPO`). */
export function filingRepo(kind: ReportKind, repos: FilingRepos): string {
  return repos[FILING_REPO[kind]];
}

/**
 * Whether a report of `kind` files in the repository the run worked on, and so needs that
 * repository's `agents.self_filing`: `main`, `env` and `idle` do. Every other kind files in the
 * factory's own repository, whatever the switch says.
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

/** A plan run that failed in the planner's own steps (`plannerStepOf()`). */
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

/** One problem the factory found, as the filing step handles it. */
export type Report =
  | BuildReport
  | PlanReport
  | ReviewReport
  | MainReport
  | StuckReport
  | IdleReport
  | UnansweredReport
  | EnvReport;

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

/** The source of `report` within its kind, as its key and title name it. */
export function reportSource(report: Report): ReportSource {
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
  }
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
 * planner's own steps (`plannerStepOf()`, which reads a turn's asks and later fix turns as the
 * turn's own) is the planner's, and the rest is the repository's or the factory's, which the
 * run's own status comment shows.
 */
export function planFailureReport(input: {
  repo: string;
  issue: number;
  rev: string;
  run: string;
  cause: FailureCause;
}): PlanReport | null {
  const { cause } = input;
  if (cause.step === null || plannerStepOf(cause.step) === null) return null;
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
      return null;
  }
}
