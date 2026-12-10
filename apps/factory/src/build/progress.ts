/**
 * A task's build progress comment on its direction issue: one comment per task, which every run
 * of the task (each attempt and fix round) edits as it goes, with a line per run. Pure, so it is
 * unit-tested; the build agent keeps the runs (`BuildAgent.updateProgress()`), and the build
 * Workflow renders them and writes the comment in a best-effort step.
 *
 * The comment holds only the factory's fixed phrases, times, numbers, the task's title as the
 * approved board has it (through `neutralize()`), paths the factory checked (through
 * `inlineCode()`), and the implementer's stated reason for not building a task, cut to one line in
 * an inline code span, so nothing in it renders: never an error's text or a command's output.
 */
import { inlineCode, neutralize } from "../markdown.ts";
import { parseTurnFailure, type TurnFailure } from "../turn-error.ts";
import type { LegacyBuildTrigger } from "./trigger.ts";

/** Where a run is, in the order a run goes through them. */
export const PROGRESS_STAGES = [
  "preparing",
  "implementing",
  "verifying",
  "fixing-gate",
  "verifying-again",
  "opening-pr",
  "drafting",
] as const;
export type ProgressStage = (typeof PROGRESS_STAGES)[number];

/** Why a run failed, as the factory checked it: a fixed phrase each, with paths or numbers. */
export type FailureWhy =
  | { kind: "board" }
  | { kind: "policy" }
  | { kind: "skill" }
  | { kind: "merge-base" }
  /**
   * The implementer returned `implemented: false`, with its stated reason, one line, cut to
   * `MAX_REASON_CHARS` (`implementerReason()`). Agent text: shown in an inline code span, so no
   * link, image or HTML in it renders. Runs recorded before the reason was kept have none.
   */
  | { kind: "not-implemented"; reason?: string }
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
  /** `vp run ready` failed in verify and again after the fix-gate turn. */
  | { kind: "gate"; exitCode: number | null }
  | { kind: "other-pr" }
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
  | { kind: "failed"; retry: boolean; why: FailureWhy };

/** One run of the task, as the build agent keeps it. Times are epoch milliseconds. */
export interface RunProgress {
  runId: string;
  attempt: number;
  /** The fix round, for a fix run. */
  round: number | null;
  /** What a fix round fixes: a review's findings, a merge conflict, or a writer's `/fix`. */
  cause: "review" | "conflict" | "writer" | null;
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
/** The runs the comment shows, newest last; older ones are counted. */
export const MAX_SHOWN_RUNS = 30;
/** The runs the agent keeps. */
export const MAX_KEPT_RUNS = 50;
/** The progress comment's budget: GitHub's comment cap, less a margin for its escapes. */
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

/** The progress comment's marker, by which a write finds it again. */
export function progressMarker(issue: number, task: string): string {
  return `<!-- oxc-factory:build-progress issue=${issue} task=${task} -->`;
}

/** The task's id in a progress comment's marker, or null when `body` holds none for `issue`. */
export function progressTask(body: string, issue: number): string | null {
  const match = new RegExp(
    `<!-- oxc-factory:build-progress issue=${issue} task=(t\\d{2,3}) -->`,
  ).exec(body);
  return match?.[1] ?? null;
}

/**
 * The build progress comments among `comments` on `issue`, by task id: only the App's (`botLogin`),
 * the newest for each task, as a write finds it (`upsertProgressComment()`), so a duplicate a
 * retried write created is the one linked and edited.
 */
export function progressComments(
  comments: readonly { id: number; user?: { login: string } | null; body?: string | null }[],
  botLogin: string,
  issue: number,
): Map<string, number> {
  const found = new Map<string, number>();
  for (const comment of comments) {
    if (comment.user?.login !== botLogin) continue;
    const task = progressTask(comment.body ?? "", issue);
    if (task !== null && comment.id > (found.get(task) ?? -1)) found.set(task, comment.id);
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
    startedAt: number;
    now: number;
    update: ProgressUpdate;
  },
): TaskProgress | null {
  const { trigger, runId, approvedSha, title, startedAt, now, update } = input;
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
  runs[index] =
    "stage" in update
      ? { ...run, stage: update.stage, stageAt: now, updatedAt: now }
      : { ...run, end: update.end, endedAt: now, updatedAt: now };
  return {
    approvedSha: approvedSha ?? current?.approvedSha ?? null,
    title: title ?? current?.title ?? "",
    commentId: current?.commentId ?? null,
    runs: runs.slice(-MAX_KEPT_RUNS),
  };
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

/** The fixed phrase for `why`. */
export function failurePhrase(why: FailureWhy): string {
  switch (why.kind) {
    case "board":
      return "the approved board no longer allows this build";
    case "policy":
      return "the repository's policy file is invalid";
    case "skill":
      return "the build skill is missing or invalid";
    case "merge-base":
      return "the pull request's merge base is not in the clone";
    case "not-implemented": {
      const reason = why.reason ? implementerReason(why.reason) : "";
      return reason
        ? `the implementer said the task cannot be built as approved: ${inlineCode(reason, { comment: true })}`
        : "the implementer said the task cannot be built as approved";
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
    case "gate":
      if (why.exitCode === 124 || why.exitCode === 137) {
        return "`vp run ready` ran out of time, after one round fixing it";
      }
      return why.exitCode === null
        ? "`vp run ready` failed, and again after one round fixing it"
        : `\`vp run ready\` failed with exit code ${why.exitCode}, and again after one round fixing it`;
    case "other-pr":
      return "someone else has a pull request open from its branch";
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

/**
 * The progress comment for `task` of `issue` at `now`. `website` (from `websiteUrl()`) adds links
 * to the board page and each run's page there.
 */
export function renderProgress(input: {
  repo: string;
  issue: number;
  task: string;
  progress: TaskProgress;
  now: number;
  website: string | null;
}): string {
  for (let shown = MAX_SHOWN_RUNS; ; shown--) {
    const body = renderRuns(input, shown);
    if (body.length <= MAX_PROGRESS_CHARS || shown <= 1) return body;
  }
}

/** `renderProgress()` with the newest `shown` runs. */
function renderRuns(input: Parameters<typeof renderProgress>[0], shown: number): string {
  const { repo, issue, task, progress, now, website } = input;
  const title = neutralize(progress.title.replaceAll(/\s+/g, " "), { comment: true });
  const lines = [progressMarker(issue, task), `### Build of ${inlineCode(task)}: ${title}`, ""];
  const runs = progress.runs.slice(-shown);
  const hidden = progress.runs.length - runs.length;
  if (hidden > 0) lines.push(`${hidden} earlier runs are not shown.`, "");
  for (const run of runs) {
    const page = website ? ` ([log](${website}/agents/build/runs/${run.runId}))` : "";
    const state =
      run.end !== null
        ? endPhrase(repo, issue, run, run.end)
        : `${stagePhrase(run)} since ${clock(run.stageAt)}; ${duration(run.updatedAt - run.startedAt)} in at ${clock(run.updatedAt)}.`;
    lines.push(`- **${runLabel(run)}**, started ${utc(run.startedAt)}${page}: ${state}`);
  }
  lines.push(
    "",
    `The factory edits this comment as each run of ${inlineCode(task)} goes: preparing the sandbox, implementing, verifying (the task's area, the policy, then \`vp run ready\`), and opening the pull request. Last updated ${utc(now)}.${website ? ` The [board page](${website}/plans/${issue}) shows every task.` : ""}`,
  );
  return lines.join("\n");
}
