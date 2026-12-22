/**
 * The builds comment on a direction issue: one comment per issue, with a section per task and a
 * line per run (each attempt and fix round), which every run of every task edits as it goes.
 * Pure, so it is unit-tested; each task's build agent keeps its runs
 * (`BuildAgent.updateProgress()`), and the build Workflow renders every task's and writes the
 * comment in a best-effort step.
 *
 * The comment holds only the factory's fixed phrases, times, numbers, the task's title as the
 * approved board has it (through `neutralize()`), paths the factory checked (through
 * `inlineCode()`), and the implementer's stated reason for not building a task, cut to one line in
 * an inline code span, so nothing in it renders: never an error's text or a command's output.
 */
import { inlineCode, neutralize } from "../markdown.ts";
import { parseTurnFailure, type TurnFailure } from "../turn-error.ts";
import type { DoneProblem } from "./base-diff.ts";
import type { BumpRule } from "./bump.ts";
import type { LegacyBuildTrigger } from "./trigger.ts";

/** Where a run is, in the order a run goes through them. */
export const PROGRESS_STAGES = [
  "preparing",
  "implementing",
  "verifying",
  "fixing-gate",
  "verifying-again",
  "self-reviewing",
  "opening-pr",
  "drafting",
] as const;
export type ProgressStage = (typeof PROGRESS_STAGES)[number];

/** Why a run failed, as the factory checked it: a fixed phrase each, with paths or numbers. */
export type FailureWhy =
  | { kind: "board" }
  | { kind: "policy" }
  /**
   * A skill the run reads from the default branch is missing or invalid: `path` names it, since
   * a bump task reads the bump-deps skill beside the build skill. Absent in a run recorded before.
   */
  | { kind: "skill"; path?: string }
  | { kind: "merge-base" }
  /**
   * The implementer returned `implemented: false`, with its stated reason, one line, cut to
   * `MAX_REASON_CHARS` (`implementerReason()`). Agent text: shown in an inline code span, so no
   * link, image or HTML in it renders. Runs recorded before the reason was kept have none.
   */
  | { kind: "not-implemented"; reason?: string }
  /**
   * The implementer claimed the task's done conditions already hold on the default branch
   * (`already_done`), and the factory's check of the claim failed (`checkAlreadyDone()`).
   * `problem` names the check it failed, `reason` is the claim's why-line (agent text: shown in an
   * inline code span, one line, cut to `MAX_REASON_CHARS`), and `paths` the paths it cited.
   */
  | { kind: "already-done-unchecked"; problem: DoneProblem; reason: string; paths: PathList }
  /** Every implement turn, the first and each continuation, ran out of steps (`afterImplementTurn()`). */
  | { kind: "too-big"; turns: number; outOfTime?: boolean }
  /** The last implement turn, and each before it, ended without a report (`afterImplementTurn()`). */
  | {
      kind: "no-report";
      turns: number;
      outOfSteps?: number;
      /** Of the turns, those that refused the task without credibility (`credibleRefusal()`). */
      refused?: number;
      outOfTime?: boolean;
    }
  | { kind: "moved-head" }
  /** An agent tool found the sandbox gone during a turn (`SandboxAgent.sandboxLost()`). */
  | { kind: "sandbox-lost" }
  | { kind: "no-changes" }
  | { kind: "unsupported" }
  | { kind: "area"; outside: PathList; links: PathList }
  | { kind: "forbidden"; paths: PathList }
  | { kind: "sensitive"; paths: PathList }
  /** It changed the package manager's settings (`checkBuildManifestChange()`) in these files. */
  | { kind: "package-manager"; paths: PathList }
  /**
   * A bump task's change broke bump-deps' own rules (`build/bump.ts`): `rule` names the check,
   * and `paths` the files it refused.
   */
  | { kind: "bump"; rule: BumpRule; paths: PathList }
  /** `vp run ready` failed in verify and again after the fix-gate turn. */
  | { kind: "gate"; exitCode: number | null }
  | { kind: "other-pr" }
  /**
   * A fast-path board's change went outside `triage.fast_path_paths`, the paths a bug hand-off's
   * board may touch (`withinPattern()` in `src/policy.ts`): the run opens no pull request, and the
   * task waits for a person.
   */
  | { kind: "fast-path-paths"; paths: PathList }
  /**
   * Someone assigned the fast-path issue while its build ran: the fix is that person's, so the run
   * opens no pull request. The logins, as GitHub read them live, never agent text.
   */
  | { kind: "assigned"; assignees: PathList }
  /**
   * Another open pull request closes the fast-path issue, so the work is already under way: the
   * run opens none of its own. `pr` is that pull request's number.
   */
  | { kind: "closing-pr"; pr: number }
  | { kind: "other-commits" }
  | { kind: "incomplete-files" }
  | { kind: "already-on-default" }
  /** A draft whose comment would be longer than GitHub allows (`MAX_DRAFT_CHARS`). */
  | { kind: "draft-too-big" }
  /** A draft that changes a file that is not text, which a diff in a comment cannot carry. */
  | { kind: "draft-binary"; paths: PathList }
  /** A draft whose diff holds the factory's comment markers, which it shows verbatim. */
  | { kind: "draft-markers" }
  /** A draft that changed paths outside `.github/` or ones the policy forbids. */
  | { kind: "draft-outside"; paths: PathList }
  /** The run threw: in step `step` (the factory's own step name), or between steps. */
  | { kind: "error"; step: string | null; timeout: boolean; cause?: PromptCause }
  /** A failure recorded without a reason the comment can name (a run started before this module). */
  | { kind: "unknown" };

/**
 * Why a `step.prompt` step failed: the class of the Workflow's own `ThinkPrompt*Error`, or, for the
 * base class (the turn ended in an error), the agent's record of it (`TurnFailure`). Never the
 * error's text.
 */
export type PromptCause =
  | TurnFailure
  | { kind: "schema" }
  | { kind: "aborted" }
  | { kind: "skipped" };

/** The `ThinkPrompt*Error` subclasses, by name, that say why on their own. */
const PROMPT_ERRORS: Readonly<Record<string, PromptCause>> = {
  ThinkPromptValidationError: { kind: "schema" },
  ThinkPromptAbortedError: { kind: "aborted" },
  ThinkPromptSkippedError: { kind: "skipped" },
};

/**
 * The cause of a prompt step's error named `name`: a subclass's own, or for `ThinkPromptError`,
 * `turn`, what the agent recorded for its submission (`SandboxAgent.turnFailure()`), checked again
 * here. Null when neither says more than "failed".
 */
export function promptCause(name: unknown, turn: unknown): PromptCause | null {
  if (typeof name !== "string") return null;
  if (Object.hasOwn(PROMPT_ERRORS, name)) return PROMPT_ERRORS[name] ?? null;
  if (name !== "ThinkPromptError") return null;
  const failure = parseTurnFailure(turn);
  return failure === null || failure.kind === "other" ? null : failure;
}

/** A prompt step's cause as the comment shows it, a fixed phrase per kind, or "". */
function causePhrase(cause: PromptCause): string {
  switch (cause.kind) {
    case "model-http":
      return Number.isInteger(cause.status) ? `the model API returned ${cause.status}` : "";
    case "model":
      return "the model API call failed";
    case "context-overflow":
      return "the conversation outgrew the model's context window";
    case "no-output":
      return "the model ended its turn without returning its report";
    case "output-too-large":
      return "the report was too large to return";
    case "interrupted":
      return "the turn was interrupted and could not resume";
    case "stalled":
      return "the model's stream stalled";
    case "schema":
      return "the report did not match its schema";
    case "aborted":
      return "the turn was aborted";
    case "skipped":
      return "the turn was skipped";
    default:
      return "";
  }
}

/** Up to `MAX_SHOWN_PATHS` paths, each cut to `MAX_PATH_CHARS`, and how many there were. */
export interface PathList {
  shown: string[];
  total: number;
}

/** How a run ended, for its line. */
export type ProgressEnd =
  | { kind: "pr-opened"; pr: number }
  /** A draft task's diff, posted as the issue's comment `comment`. */
  | { kind: "drafted"; comment: number }
  | { kind: "superseded" }
  | { kind: "failed"; retry: boolean; why: FailureWhy }
  /**
   * The default branch already holds the task's change, so the run opened no pull request: `by`
   * is how the factory found it (`BuildResult`), and `commits` the commits since the board's base
   * that cover it.
   */
  | { kind: "already-on-main"; by: "exact" | "reported"; commits: string[] };

/** One run of the task, as the build agent keeps it. Times are epoch milliseconds. */
export interface RunProgress {
  runId: string;
  attempt: number;
  /** The fix round, for a fix run. */
  round: number | null;
  /** What a fix round fixes: a review's findings, a merge conflict, or a writer's `/fix`. */
  cause: "review" | "conflict" | "writer" | null;
  /**
   * The commit the run was based on, once prepare read it: the default branch's head for a new
   * build or a conflict round, and the pull request's merge base for a review's or a writer's
   * round (`build/workflow.ts`). The scheduler judges a gate failure by that commit's own checks
   * (`RunOutcome.failed.base` in `plan/schedule.ts`). Absent in a run recorded before it was kept.
   */
  baseSha?: string | null;
  startedAt: number;
  stage: ProgressStage | null;
  stageAt: number;
  updatedAt: number;
  end: ProgressEnd | null;
  endedAt: number | null;
}

/** What a step reports: the stage it starts, or how the run ended. */
export type ProgressUpdate = { stage: ProgressStage } | { end: ProgressEnd };

/**
 * The task's record in the build agent: the approved board revision its runs build, its title,
 * the comment, and its runs, oldest first.
 */
export interface TaskProgress {
  /** Absent in a record written before it existed. */
  approvedSha?: string | null;
  title: string;
  commentId: number | null;
  runs: RunProgress[];
}

/** The most of the implementer's stated reason a failure keeps and shows. */
export const MAX_REASON_CHARS = 300;

/**
 * The implementer's stated reason, as a `not-implemented` failure keeps it: its whitespace
 * collapsed to one line and cut to `MAX_REASON_CHARS` code points, before `inlineCode()` wraps it
 * where it is shown, so a cut never splits what wrapping adds.
 */
export function implementerReason(text: string): string {
  return Array.from(text.replaceAll(/\s+/g, " ").trim()).slice(0, MAX_REASON_CHARS).join("");
}

export const MAX_SHOWN_PATHS = 10;
export const MAX_PATH_CHARS = 200;
/** The runs the agent keeps. */
export const MAX_KEPT_RUNS = 50;
/** The builds comment's budget: GitHub's comment cap, less a margin for its escapes. */
export const MAX_PROGRESS_CHARS = 60_000;
/** The longest website URL the factory links (`websiteUrl()`), so the status comment's bound holds. */
export const MAX_WEBSITE_URL_CHARS = 200;

/** `paths`, capped for the comment and storage. */
export function pathList(paths: readonly string[]): PathList {
  return {
    shown: paths
      .slice(0, MAX_SHOWN_PATHS)
      .map((path) => (path.length > MAX_PATH_CHARS ? `${path.slice(0, MAX_PATH_CHARS)}…` : path)),
    total: paths.length,
  };
}

/**
 * A per-task progress comment's marker, as the factory wrote one before the builds comment
 * (`buildsMarker()`); `progressComments()` still links one for a task the builds comment does not
 * show yet.
 */
export function progressMarker(issue: number, task: string): string {
  return `<!-- oxc-factory:build-progress issue=${issue} task=${task} -->`;
}

/** The marker of the issue's one builds comment, by which a write finds it again. */
export function buildsMarker(issue: number): string {
  return `<!-- oxc-factory:builds issue=${issue} -->`;
}

/** The marker of a task's section in the builds comment, by which `progressComments()` links it. */
export function buildsTaskMarker(task: string): string {
  return `<!-- oxc-factory:builds-task task=${task} -->`;
}

/** The tasks whose sections `body`, the builds comment of `issue`, shows; empty for any other. */
export function buildsTasks(body: string, issue: number): string[] {
  if (!body.startsWith(buildsMarker(issue))) return [];
  return [...body.matchAll(/^<!-- oxc-factory:builds-task task=(t\d{2,3}) -->$/gm)].map(
    (match) => match[1]!,
  );
}

/**
 * The App's builds comment among `comments` on `issue`: the oldest, so when two runs created one
 * at once, every writer settles on the same one (`upsertBuildsComment()` deletes the other).
 * Only comments of `logins`, the first login's when it has one: the writer, which edits, passes
 * the current App's alone, and the status links pass every own login (`OwnLogins`).
 */
export function buildsComment(
  comments: readonly { id: number; user?: { login: string } | null; body?: string | null }[],
  logins: readonly string[],
  issue: number,
): { id: number; body: string } | null {
  for (const login of logins) {
    let found: { id: number; body: string } | null = null;
    for (const comment of comments) {
      if (comment.user?.login !== login) continue;
      const body = comment.body ?? "";
      if (!body.startsWith(buildsMarker(issue))) continue;
      if (found === null || comment.id < found.id) found = { id: comment.id, body };
    }
    if (found !== null) return found;
  }
  return null;
}

/** The task's id in a progress comment's marker, or null when `body` holds none for `issue`. */
export function progressTask(body: string, issue: number): string | null {
  const match = new RegExp(
    `<!-- oxc-factory:build-progress issue=${issue} task=(t\\d{2,3}) -->`,
  ).exec(body);
  return match?.[1] ?? null;
}

/**
 * Where each task's build progress shows among `comments` on `issue`, by task id: the App's
 * builds comment for each task its sections show (`buildsComment()`), else, for a task built
 * before it, the newest per-task progress comment. Every own login counts (`own`), the current
 * App's first: after a switch of Apps, a task the current App's builds comment shows links there,
 * and one only a former App's shows links to that.
 */
export function progressComments(
  comments: readonly { id: number; user?: { login: string } | null; body?: string | null }[],
  own: readonly string[],
  issue: number,
): Map<string, number> {
  const found = new Map<string, number>();
  for (const comment of comments) {
    if (!own.some((login) => login === comment.user?.login)) continue;
    const task = progressTask(comment.body ?? "", issue);
    if (task !== null && comment.id > (found.get(task) ?? -1)) found.set(task, comment.id);
  }
  // The last login first, so the current App's builds comment wins a task both show.
  for (const login of [...own].reverse()) {
    const builds = buildsComment(comments, [login], issue);
    if (builds) for (const task of buildsTasks(builds.body, issue)) found.set(task, builds.id);
  }
  return found;
}

/**
 * The website's base URL from the `WEBSITE_URL` binding, or null when it is unset, too long, or
 * not a plain `https` URL, so a link never carries anything but a host and a path.
 */
export function websiteUrl(value: string | undefined): string | null {
  const url = (value ?? "").trim().replace(/\/+$/, "");
  if (url.length === 0 || url.length > MAX_WEBSITE_URL_CHARS) return null;
  return /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)*$/.test(url) ? url : null;
}

/**
 * The task's record after `update` to run `trigger`'s `runId` at `now`. A run is added at its
 * first stage, started at `startedAt` (the Workflow event's time, so a replay keeps it); an end
 * for a run that never reached a stage (refused or superseded in load-task) changes nothing and
 * returns null, so a repeated dispatch never posts a comment.
 */
export function applyProgress(
  current: TaskProgress | null,
  input: {
    trigger: LegacyBuildTrigger;
    runId: string;
    /** The approved board revision, once load-task read it. */
    approvedSha: string | null;
    /** The task's title, once load-task read it; else the recorded one. */
    title: string | null;
    /** The commit the run is based on, once prepare read it; else the recorded one. */
    baseSha?: string | null;
    startedAt: number;
    now: number;
    update: ProgressUpdate;
  },
): TaskProgress | null {
  const { trigger, runId, approvedSha, title, baseSha, startedAt, now, update } = input;
  // A re-plan's task reuses the id: start its record afresh.
  // A record written before `approvedSha` existed is kept.
  const fresh =
    approvedSha !== null &&
    typeof current?.approvedSha === "string" &&
    current.approvedSha !== approvedSha;
  const runs = fresh ? [] : [...(current?.runs ?? [])];
  let index = runs.findIndex((run) => run.runId === runId);
  const found = index >= 0 ? runs[index]! : null;
  if (found !== null && found.startedAt !== startedAt) {
    // Another Workflow instance by the same name (a re-plan's task): its first stage starts a new
    // line, and its end without one changes nothing.
    if ("end" in update) return null;
    runs.splice(index, 1);
    index = -1;
  } else if (found !== null && "stage" in update) {
    // A timed-out write of this run landing late, after its end or a later stage, changes nothing.
    const behind =
      found.end !== null ||
      (found.stage !== null &&
        PROGRESS_STAGES.indexOf(update.stage) < PROGRESS_STAGES.indexOf(found.stage));
    if (behind) return current;
  }
  if (index < 0) {
    if ("end" in update) return null;
    runs.push({
      runId,
      attempt: trigger.attempt,
      round: trigger.kind === "fix" ? trigger.round : null,
      cause: trigger.kind === "fix" ? trigger.cause : null,
      ...(baseSha === undefined ? {} : { baseSha }),
      startedAt,
      stage: null,
      stageAt: now,
      updatedAt: now,
      end: null,
      endedAt: null,
    });
    index = runs.length - 1;
  }
  const run = runs[index]!;
  // The base is read once, after prepare: a later update keeps what the run recorded.
  const based = baseSha === undefined ? run : { ...run, baseSha };
  runs[index] =
    "stage" in update
      ? { ...based, stage: update.stage, stageAt: now, updatedAt: now }
      : { ...based, end: update.end, endedAt: now, updatedAt: now };
  return {
    approvedSha: approvedSha ?? current?.approvedSha ?? null,
    title: title ?? current?.title ?? "",
    commentId: current?.commentId ?? null,
    runs: runs.slice(-MAX_KEPT_RUNS),
  };
}

/**
 * The commit a run is based on, which `build/workflow.ts` records once prepare read it
 * (`RunProgress.baseSha`): the default branch's head `head`, which prepare cloned, for a new
 * build or a conflict round, and the pull request's merge base `mergeBase` for a review's or a
 * writer's round, which the compare API read. Null when that read was refused, so the run records
 * no base and the scheduler reads a gate failure as it always did.
 */
export function runBase(input: {
  onPullRequest: boolean;
  head: string;
  mergeBase: string | null;
}): string | null {
  return input.onPullRequest ? input.mergeBase : input.head;
}

/**
 * The commit the run `runId` of `progress` was based on, or null when the record holds no such
 * run or the run recorded none (a run started before the base was kept). The scheduler judges a
 * gate failure by that commit's own checks (`RunOutcome.failed.base`).
 */
export function runBaseOf(progress: TaskProgress | null, runId: string): string | null {
  return progress?.runs.find((run) => run.runId === runId)?.baseSha ?? null;
}

/** A UTC time, `2026-12-08 10:02 UTC`. */
function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** A UTC clock time, `10:02 UTC`. */
function clock(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

/** A duration, `45 s`, `12 min` or `1 h 05 min`. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

const STAGE_PHRASES: Record<ProgressStage, string> = {
  preparing: "preparing the sandbox",
  implementing: "implementing the task",
  verifying: "verifying the change (area, policy, `vp run ready`)",
  "fixing-gate": "fixing what `vp run ready` reported",
  "verifying-again": "verifying the change again",
  "self-reviewing": "reviewing its own change",
  "opening-pr": "opening the pull request",
  drafting: "posting the drafted diff",
};

function stagePhrase(run: RunProgress): string {
  if (run.stage === "implementing" && run.cause === "review") return "fixing the review's findings";
  if (run.stage === "implementing" && run.cause === "writer") {
    return "fixing what a writer asked for";
  }
  if (run.stage === "implementing" && run.cause === "conflict") {
    return "building the task again on the default branch's head";
  }
  if (run.stage === "opening-pr" && run.round !== null) return "pushing to the pull request";
  return run.stage === null ? "starting" : STAGE_PHRASES[run.stage];
}

function paths(list: PathList): string {
  const shown = list.shown.map((path) => inlineCode(path, { comment: true })).join(", ");
  const more = list.total - list.shown.length;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** Why an implement phase that kept running out of steps failed; also its recorded reason. */
export function tooBigPhrase(turns: number, outOfTime = false): string {
  const ran = `ran out of steps after ${turns} ${turns === 1 ? "turn" : "turns"}`;
  const left = outOfTime ? ", with too little time left for another" : "";
  return `${ran}${left}; the task is likely too big for one build: split it with task feedback or build it yourself`;
}

/** Why an implement phase whose turns kept ending without a report failed; also its reason. */
export function noReportPhrase(
  turns: number,
  outOfTime = false,
  outOfSteps = 0,
  refused = 0,
): string {
  const left = outOfTime ? ", with too little time left for another" : "";
  if (refused === turns) {
    const each = turns === 1 ? "" : ` in each of ${turns} turns`;
    return `the implementer refused the task${each} without enough work or a real reason${left}`;
  }
  if (outOfSteps > 0 || refused > 0) {
    const ended = turns - outOfSteps - refused;
    const parts = [
      ...(ended > 0 ? [`${ended} ended without a report`] : []),
      ...(refused > 0 ? [`${refused} refused the task without enough work or a real reason`] : []),
      ...(outOfSteps > 0 ? [`${outOfSteps} ran out of steps`] : []),
    ];
    const listed =
      parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
    return `the implementer's ${turns} turns fell short: ${listed}${left}`;
  }
  const ended = turns === 1 ? "its turn" : `${turns} turns in a row`;
  return `the model ended ${ended} without returning its report${left}`;
}

/** The fixed phrase for the check an `already_done` claim failed. */
export function doneProblemPhrase(problem: DoneProblem): string {
  switch (problem) {
    case "incomplete":
      return "the list of what changed since the board's base is not complete";
    case "source":
      return "the board was written by a shortcut, with no planner's file list";
    case "empty-changes":
      return "the task names no changed file";
    case "uncited":
      return "the claim cites no path";
    case "unlisted":
      return "a cited path is not in the list";
    case "sibling":
      return "a cited path was changed by this board's own task";
    case "uncovered":
      return "the task's changed files are not all in the list";
  }
}

/** What a bump task's change did that bump-deps' rules refuse, in words, after "it changed". */
function bumpRulePhrase(rule: BumpRule): string {
  switch (rule) {
    case "floor":
      return "paths the factory never commits";
    case "patched":
      return "a path `patchedDependencies` names, which only a person changes";
    case "manifest":
      return "a package manager file in a way that is not a registry version";
    case "pin":
      return "an action pin that is not the commit its tag names";
    case "unread":
      return "a file the factory could not check";
  }
}

/** The fixed phrase for `why`. */
export function failurePhrase(why: FailureWhy): string {
  switch (why.kind) {
    case "board":
      return "the approved board no longer allows this build";
    case "policy":
      return "the repository's policy file is invalid";
    case "skill": {
      if (!why.path) return "the build skill is missing or invalid";
      return `the skill ${inlineCode(why.path, { comment: true })} is missing or invalid`;
    }
    case "merge-base":
      return "the pull request's merge base is not in the clone";
    case "not-implemented": {
      const reason = why.reason ? implementerReason(why.reason) : "";
      return reason
        ? `the implementer said the task cannot be built as approved: ${inlineCode(reason, { comment: true })}`
        : "the implementer said the task cannot be built as approved";
    }
    case "already-done-unchecked": {
      const reason = why.reason ? implementerReason(why.reason) : "";
      const said = reason ? `: ${inlineCode(reason, { comment: true })}` : "";
      const cited = why.paths.total > 0 ? `; it cited ${paths(why.paths)}` : "";
      return `the implementer said the task is already done on the default branch, and the factory's check failed (${doneProblemPhrase(why.problem)})${said}${cited}`;
    }
    case "too-big":
      return tooBigPhrase(why.turns, why.outOfTime);
    case "no-report":
      return noReportPhrase(why.turns, why.outOfTime, why.outOfSteps, why.refused);
    case "moved-head":
      return "the workspace moved off the cloned commit";
    case "sandbox-lost":
      return "its sandbox stopped during the implementer's turn, taking the workspace with it";
    case "no-changes":
      return "the change was empty";
    case "unsupported":
      return "it changed something that is not a file or a symbolic link";
    case "area": {
      const parts: string[] = [];
      if (why.outside.total > 0) parts.push(`paths outside the task's area: ${paths(why.outside)}`);
      if (why.links.total > 0) parts.push(`symbolic links: ${paths(why.links)}`);
      return `area check: it changed ${parts.join("; ")}`;
    }
    case "forbidden":
      return `it changed paths the factory never commits: ${paths(why.paths)}`;
    case "sensitive":
      return `it changed files that run in CI or at deploy time, which an \`implement: run\` build never commits: ${paths(why.paths)}`;
    case "package-manager":
      return `it changed the package manager's settings, which a build never changes: ${paths(why.paths)}`;
    case "bump":
      return `it changed ${bumpRulePhrase(why.rule)}: ${paths(why.paths)}`;
    case "gate":
      if (why.exitCode === 124 || why.exitCode === 137) {
        return "`vp run ready` ran out of time, after one round fixing it";
      }
      return why.exitCode === null
        ? "`vp run ready` failed, and again after one round fixing it"
        : `\`vp run ready\` failed with exit code ${why.exitCode}, and again after one round fixing it`;
    case "other-pr":
      return "someone else has a pull request open from its branch";
    case "fast-path-paths":
      return `it changed paths outside the fast path's area: ${paths(why.paths)}`;
    case "assigned":
      return `someone assigned the issue during the build: ${paths(why.assignees)}`;
    case "closing-pr":
      return `pull request #${why.pr} closes the issue`;
    case "other-commits":
      return "someone else committed to its branch";
    case "incomplete-files":
      return "GitHub's file list of the pull request may be incomplete";
    case "already-on-default":
      return "the default branch already has the same change";
    case "draft-too-big":
      return "its diff is too long for a comment, so a person builds it";
    case "draft-markers":
      return "its diff holds the factory's comment markers, which a drafted diff cannot show";
    case "draft-outside":
      return `it changed paths a draft may not change (outside \`.github/\`, or ones the policy forbids): ${paths(why.paths)}`;
    case "draft-binary":
      return `it changed files that are not text, which a drafted diff cannot carry: ${paths(why.paths)}`;
    case "error": {
      if (why.step === null) return "the run failed between steps";
      if (why.timeout) return `the ${inlineCode(why.step)} step timed out`;
      const cause = why.cause ? causePhrase(why.cause) : "";
      return `the ${inlineCode(why.step)} step failed${cause ? ` (${cause})` : ""}`;
    }
    case "unknown":
      return "the run failed";
  }
}

function runLabel(run: RunProgress): string {
  if (run.round === null) return `Attempt ${run.attempt}`;
  const cause =
    run.cause === "conflict"
      ? "merge conflict"
      : run.cause === "writer"
        ? "a writer's request"
        : "review findings";
  return `Attempt ${run.attempt}, fix round ${run.round} (${cause})`;
}

function endPhrase(repo: string, issue: number, run: RunProgress, end: ProgressEnd): string {
  const took = `after ${duration((run.endedAt ?? run.updatedAt) - run.startedAt)}`;
  switch (end.kind) {
    case "pr-opened": {
      const link = `[#${end.pr}](https://github.com/${repo}/pull/${end.pr})`;
      return run.round === null
        ? `**Opened** ${link} ${took}; the review agent reviews it next.`
        : `**Pushed** to ${link} ${took}; the review agent reviews it next.`;
    }
    case "drafted": {
      const link = `https://github.com/${repo}/issues/${issue}#issuecomment-${end.comment}`;
      return `**Drafted** ${took}: [the diff](${link}) waits for a person to apply it; the factory commits nothing under \`.github/\`.`;
    }
    case "superseded":
      return `**Superseded** ${took}: the board no longer names this run.`;
    case "already-on-main": {
      const commits = end.commits
        .map((sha) => inlineCode(sha.slice(0, 7), { comment: true }))
        .join(", ");
      const named = commits === "" ? "" : ` (commits ${commits})`;
      const how =
        end.by === "exact"
          ? "the run's own change is already on the default branch"
          : "the implementer showed the task's done conditions already hold on the default branch";
      return `**Already on main** ${took}: ${how}${named}. The factory opened no pull request; the task is done.`;
    }
    case "failed": {
      // The scheduler retries an attempt only while it has retries left, and follows a review's
      // or a conflict's round with another only while it has rounds left and its pull request
      // still needs one, which the run does not know; a writer's round, or a failure a retry
      // cannot change, goes to a person.
      const next =
        run.round !== null
          ? end.retry && run.cause !== "writer"
            ? "The scheduler starts another fix round if the task has one left and still needs it; otherwise the task goes to a person."
            : "The task goes to a person."
          : end.retry
            ? "The scheduler starts another attempt if the task has one left."
            : "Another attempt would fail the same way; a person decides.";
      return `**Failed** ${took}: ${failurePhrase(end.why)}. ${next}`;
    }
  }
}

/** The runs each task's section shows at most, newest last; older ones are counted. */
export const MAX_SHOWN_RUNS_PER_TASK = 5;

/** One task's progress, as the builds comment shows it. */
export interface TaskBuilds {
  task: string;
  progress: TaskProgress;
}

/**
 * The issue's builds comment at `now`: a section per task that has run, in board order, each with
 * its newest runs. `website` (from `websiteUrl()`) adds a link to each run's page there. Fewer
 * runs show per task until it fits `MAX_PROGRESS_CHARS`: with `MAX_TASKS` tasks of one run each,
 * a run's line at its longest (`MAX_SHOWN_PATHS` paths of `MAX_PATH_CHARS`, a reason of
 * `MAX_REASON_CHARS`) still fits.
 */
export function renderBuilds(input: {
  repo: string;
  issue: number;
  tasks: readonly TaskBuilds[];
  now: number;
  website: string | null;
}): string {
  for (let shown = MAX_SHOWN_RUNS_PER_TASK; ; shown--) {
    const body = renderBuildsShowing(input, shown);
    if (body.length <= MAX_PROGRESS_CHARS || shown <= 1) return body;
  }
}

/** `renderBuilds()` with the newest `shown` runs of each task. */
function renderBuildsShowing(input: Parameters<typeof renderBuilds>[0], shown: number): string {
  const { repo, issue, now, website } = input;
  const lines = [buildsMarker(issue), "### Builds", ""];
  for (const { task, progress } of input.tasks) {
    if (progress.runs.length === 0) continue;
    const title = neutralize(progress.title.replaceAll(/\s+/g, " "), { comment: true });
    lines.push(buildsTaskMarker(task), `**${inlineCode(task)}** ${title}`, "");
    const runs = progress.runs.slice(-shown);
    const hidden = progress.runs.length - runs.length;
    if (hidden > 0) lines.push(`- ${hidden} earlier runs`);
    for (const run of runs) {
      const page = website ? ` ([log](${website}/agents/build/runs/${run.runId}))` : "";
      const state =
        run.end !== null
          ? endPhrase(repo, issue, run, run.end)
          : `${stagePhrase(run)} since ${clock(run.stageAt)}; ${duration(run.updatedAt - run.startedAt)} in at ${clock(run.updatedAt)}.`;
      lines.push(`- **${runLabel(run)}**, started ${utc(run.startedAt)}${page}: ${state}`);
    }
    lines.push("");
  }
  lines.push(`<sub>Updated ${utc(now)}</sub>`);
  return lines.join("\n");
}

/**
 * What a builds comment rendered from `tasks` shows, as a key: a writer renders again when the
 * key it rendered is no longer the agents' (another task's run wrote in between).
 */
export function buildsVersion(tasks: readonly TaskBuilds[]): string {
  return JSON.stringify(
    tasks.map(({ task, progress }) => {
      const last = progress.runs.at(-1);
      return [task, progress.runs.length, last?.updatedAt ?? 0, last?.endedAt ?? 0];
    }),
  );
}
