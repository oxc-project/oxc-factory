/**
 * The eval's build and triage cases: what the implement turn is asked, what its report says, and
 * what the review that follows reads. Pure, so a test runs it with no model and no clone: the
 * runner injects the model, the tools, the diff and the `vp run ready` run, and this module only
 * shapes the agent's own prompts (`buildPrompt()`, `reviewPrompt()`),
 * its own step budget (`implementStepBudget()`), its own report schemas and its own verdict
 * (`effectiveVerdict()`), so the eval and the factory cannot drift apart.
 *
 * A build case runs the implement turn of a task on an approved board, under the step budget the
 * task's size gets (`implementStepBudget()`); a case that records a fix round runs that round
 * instead (`CaseFix`), at the head a review asked to change, and its review is a re-review of the
 * findings the review recorded. A triage case runs what the factory now does with a
 * bug the triage agent confirmed: the implement turn of the one task on the board its hand-off
 * writes (`caseBugBoard()`, `bugBoard()`). The case records only the issue, so the investigation
 * the board's brief carries is the issue's own report.
 */
import { implementStepBudget } from "../build/budget.ts";
import {
  buildPrompt,
  type FixRequest,
  SYSTEM_PROMPT as BUILD_SYSTEM_PROMPT,
} from "../build/prompt.ts";
import { buildSchema } from "../build/report.ts";
import type { Board, BoardTask } from "../plan/board.ts";
import { bugBoard } from "../plan/implement.ts";
import type { ChangedFile } from "../review/merge.ts";
import { reReviewed } from "../review/planned.ts";
import type { PullRequestContext } from "../review/pr.ts";
import { reviewPrompt, SYSTEM_PROMPT as REVIEW_SYSTEM_PROMPT } from "../review/prompt.ts";
import {
  effectiveVerdict,
  reviewSchema,
  type PreviousReview,
  type ReReview,
  type Review,
  type Verdict,
} from "../review/report.ts";
import type { SkillIndexEntry } from "../skills.ts";
import { isFixCase, type CaseFix, type ChangeCase, type FixCase } from "./case.ts";
import { readToolInput } from "./tools.ts";

/**
 * The branch the review reads the change from: the clone's `origin/<CHANGE_BASE_REF>` is the
 * case's commit, so the review prompt's `git diff origin/<baseRef>...HEAD` shows exactly what the
 * turn left. The eval makes no branch of its own, so the head the prompt shows is a name only.
 */
export const CHANGE_BASE_REF = "eval-base";
export const CHANGE_HEAD_REF = "eval";

/**
 * The system prompt the case's turn runs under: the build agent's own, unchanged, for a triage
 * case too, since the build agent fixes a bug the triage agent hands over.
 */
export function changeSystemPrompt(): string {
  return BUILD_SYSTEM_PROMPT;
}

/** The task a triage case's bug board holds (`bugBoard()`). */
const BUG_TASK = "t01";

/**
 * The board a triage case builds: the one the plan agent writes from the triage agent's hand-off
 * of the case's bug (`bugBoard()`). The case records the issue, not the investigation the triage
 * agent made of it, so the hand-off's summary is the issue's body, and nothing is claimed that
 * the case did not record: no reproduction, root cause or files. The direction pin is never read
 * by the turn's prompt, so its hash is left empty.
 */
export function caseBugBoard(entry: ChangeCase): Board {
  const { repo, issue, title, body } = entry.input;
  return bugBoard({
    repo,
    issue,
    url: `https://github.com/${repo}/issues/${issue}`,
    title,
    body,
    direction: { title, sha256: "", updated_at: "" },
    baseSha: entry.commit,
    runId: entry.id,
    plannedAt: "",
    bug: { summary: body, steps: "", evidence: "", rootCause: "", files: [], approved: false },
  });
}

/** The task the case's turn builds: a build case's own, or a triage case's bug board's. */
function caseTask(entry: ChangeCase): string | undefined {
  return entry.agent === "triage" ? BUG_TASK : entry.input.task;
}

/** The task a build case builds, or null when the board has none by that id. */
export function boardTask(board: Board, id: string | undefined): BoardTask | null {
  return board.tasks.find((task) => task.id === id) ?? null;
}

/**
 * The board's shortcut, when it has one (`source`): an `implement: run` board's, a bug
 * hand-off's or a bump board's, whose area is the whole repository.
 */
function shortcutSource(board: Board): "implement" | "bug" | "bump" | undefined {
  return board.source === "implement" || board.source === "bug" || board.source === "bump"
    ? board.source
    : undefined;
}

/**
 * The step budget the case's turn runs under, as the factory sets the turn's `maxSteps`: the
 * implement budget of the task's size on the board (the largest for an `implement: run` board, a
 * bug board or a bump board, whose area is the whole repository, `implementStepBudget()`), or,
 * for a case whose board is missing, the case's cap.
 */
export function changeStepBudget(entry: ChangeCase, board: Board | null): number {
  if (board === null) return entry.caps.steps;
  const task = boardTask(board, caseTask(entry));
  if (task === null) return entry.caps.steps;
  // A case that records a fix round runs a review's round, under its budget.
  const fix = isFixCase(entry) ? "review" : null;
  return implementStepBudget(task, shortcutSource(board) !== undefined, fix);
}

export type ChangePrompt = { ok: true; prompt: string } | { ok: false; error: string };

/**
 * The fix round the case's turn runs, as the build agent's fix round gets it (`FixRequest`): the
 * review's findings on the recorded head, wrapped as data by the build prompt. The implementer's
 * own report and the earlier round are the build agent's own records in its Durable Object, which
 * a case does not hold, so the prompt shows neither.
 */
function caseFixRequest(fix: CaseFix): FixRequest {
  return {
    cause: "review",
    pr: fix.pullRequest,
    head: fix.head,
    review: fix.review,
    report: null,
    earlier: null,
  };
}

/**
 * The case's turn's prompt: the implement step's, with the board's summary and the task (a
 * triage case's from its bug board, `caseBugBoard()`), or, for a case that records a fix round,
 * that round's prompt, at the head the review asked to change. A case whose board has no task by
 * its id cannot be run, and says so instead.
 */
export function changePrompt(input: {
  entry: ChangeCase;
  /** The repository's build skill at the case's commit, as the prompt shows it. */
  skill: string;
  /**
   * The skills the turn may load with `load_skill`, as the `<skills>` block lists them: the
   * case's, and the extras at its clone (`turnSkills()` in `./skills.ts`). Absent when it has
   * none, so a prompt with no extras reads as it did before.
   */
  index?: readonly SkillIndexEntry[];
  /** The board the case builds: a build case's approved board, or a triage case's bug board. */
  board: Board | null;
  /** The turn's step budget, which the implement prompt states. */
  steps: number;
}): ChangePrompt {
  const { entry, skill, index, board, steps } = input;
  const id = caseTask(entry);
  const task = board === null ? null : boardTask(board, id);
  if (board === null || task === null) {
    return { ok: false, error: `the case's board has no task ${id ?? "(none)"}` };
  }
  const source = shortcutSource(board);
  const fix = entry.agent === "build" ? entry.fix : undefined;
  return {
    ok: true,
    prompt: buildPrompt({
      repo: entry.input.repo,
      // A fix round's workspace is the head the review asked to change; a build's is the case's commit.
      headSha: fix?.head ?? entry.commit,
      skill,
      ...(index === undefined ? {} : { index }),
      issue: entry.input.issue,
      summary: board.summary,
      task,
      ...(source ? { source } : {}),
      ...(fix === undefined ? {} : { fix: caseFixRequest(fix) }),
      steps,
    }),
  };
}

/** What a change turn's report says, as `score.ts` reads it. */
export type ChangeReport =
  | { ok: true; built: boolean; reason: string }
  | { ok: false; error: string };

/**
 * Reads the report the case's turn returned with the build agent's own schema, as the step's
 * structured output would: the build report's `implemented` and its reason.
 */
export function readChangeReport(input: unknown): ChangeReport {
  const read = readToolInput(buildSchema, input);
  return read.ok ? { ok: true, built: read.input.implemented, reason: read.input.reason } : read;
}

/** What a command the runner runs in the clone answered. */
export interface CommandRun {
  passed: boolean;
  /** The tail of its output, for the report and the CLI. */
  log: string;
}

/**
 * The change a turn left, as the review reads it: the files it changed, and the commits around
 * them. The runner's clone holds the change as a commit on top of the case's commit
 * (`CHANGE_BASE_REF` points at that one), so the change has the base and the head the review
 * prompt names, and its file list is the diff's.
 */
export interface ChangeDiff {
  files: ChangedFile[];
  /** The commit the change starts from: the case's commit. */
  baseSha: string;
  /** The commit the turn's change is in: `baseSha` when the turn left none. */
  headSha: string;
  /** The branch `origin/<baseRef>` points at `baseSha` (`CHANGE_BASE_REF`). */
  baseRef: string;
}

/**
 * The pull request the review reads: the change the turn left, in the case's repository. The
 * case's issue is its number and its title and body are the description. `eligibility` is what
 * the factory's merge decision reads, which the eval never makes; it names the kind of change the
 * case is, so the review sees a pull request shaped like the one the agent reviews in production.
 */
export function changePullRequest(entry: ChangeCase, diff: ChangeDiff): PullRequestContext {
  const task = caseTask(entry);
  return {
    number: entry.input.issue,
    url: `https://github.com/${entry.input.repo}/issues/${entry.input.issue}`,
    title: entry.input.title,
    body: entry.input.body,
    author: "oxc-factory",
    association: "NONE",
    ownPullRequest: true,
    headSha: diff.headSha,
    headRef: CHANGE_HEAD_REF,
    baseRef: diff.baseRef,
    labels: [],
    files: diff.files,
    eligibility:
      task !== undefined
        ? { eligible: true, as: "planned-task", issue: entry.input.issue, task }
        : { eligible: false, reason: "the case names no task" },
  };
}

/** What the review call after a change is given: the review agent's system prompt and prompt. */
export interface ReviewCallInput {
  system: string;
  prompt: string;
}

/**
 * The review agent's call for a change: its system prompt, and its prompt over the diff, which the
 * review reads in the clone with `run_command` (`REVIEW_TOOLS`). A fix-round case's call is a
 * re-review: the prompt shows the findings the case records, and asks the review to judge each.
 */
export function reviewCallInput(input: {
  entry: ChangeCase;
  /** The repository's review skill at the case's commit, as the prompt shows it. */
  skill: string;
  diff: ChangeDiff;
}): ReviewCallInput {
  const { entry, skill, diff } = input;
  const previous = casePreviousReview(entry);
  return {
    system: REVIEW_SYSTEM_PROMPT,
    prompt: reviewPrompt({
      repo: entry.input.repo,
      baseSha: diff.baseSha,
      skill,
      pr: changePullRequest(entry, diff),
      ...(previous === null ? {} : { previous }),
    }),
  };
}

/**
 * The review run id a fix-round case's re-review names: the eval's review is not a factory run, so
 * the case labels it by the head it reads, as a prompt names the run that posted a verdict.
 */
function caseReviewRun(head: string): string {
  return `review-${head.slice(0, 12)}`;
}

/**
 * The verdict a fix-round case records on the head its round starts from, as the re-review's prompt
 * shows it: the head, the label above, and the findings to judge (`PreviousReview`).
 */
export function casePreviousReview(entry: ChangeCase): PreviousReview | null {
  const fix = entry.agent === "build" ? entry.fix : undefined;
  if (fix === undefined) return null;
  return {
    head: fix.head,
    runId: caseReviewRun(fix.head),
    findings: fix.review.findings,
  };
}

/**
 * The re-review a fix-round case's review is judged against (`ReReview`): the findings the case
 * records, and how the review the model returned judged them. `reReviewed()` and
 * `judgedFindings()` read it as the factory reads a round's re-review.
 */
export function caseReReview(entry: FixCase, review: Review): ReReview {
  const fix = entry.fix;
  return {
    head: fix.head,
    runId: caseReviewRun(fix.head),
    findings: fix.review.findings,
    judgements: review.previous ?? [],
  };
}

/** The review a review call returned, with the verdict the factory would act on. */
export type ReviewRead =
  | { ok: true; verdict: Verdict; review: Review }
  | { ok: false; error: string };

/**
 * Reads the review a call returned with the review agent's schema, and takes the verdict the
 * factory acts on (`effectiveVerdict()`: an approval with a blocking finding is not one).
 */
export function readReview(input: unknown): ReviewRead {
  const read = readToolInput(reviewSchema, input);
  if (!read.ok) return read;
  return { ok: true, verdict: effectiveVerdict(read.input), review: read.input };
}

/**
 * Reads a fix-round case's re-review: the review the call returned, the verdict the factory acts on
 * after `reReviewed()` re-reports each finding the review left open, and the review the case's fix
 * criteria read. A review the schema refuses records nothing, as a first review's does.
 */
export function readFixReview(entry: FixCase, input: unknown): ReviewRead {
  const read = readToolInput(reviewSchema, input);
  if (!read.ok) return read;
  const review = reReviewed(read.input, caseReReview(entry, read.input));
  return { ok: true, verdict: effectiveVerdict(review), review };
}

/** GitHub's word for a `git diff --name-status` letter, as the review prompt lists it. */
const DIFF_STATUS: Readonly<Record<string, string>> = {
  A: "added",
  M: "modified",
  D: "removed",
  T: "modified",
};

/**
 * The files a change touched, from `git diff --name-status --no-renames` and
 * `git diff --numstat --no-renames`: each path with its status, and the lines it added and
 * removed (a binary file's `-` counts as none). Renames are off in both, so a rename is the old
 * path's removal and the new path's addition, as the diff itself shows it.
 */
export function changedFiles(nameStatus: string, numstat: string): ChangedFile[] {
  const counts = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstat.split("\n")) {
    const [added, deleted, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (path === "") continue;
    counts.set(path, { additions: lines(added), deletions: lines(deleted) });
  }
  const files: ChangedFile[] = [];
  for (const line of nameStatus.split("\n")) {
    const [status, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (status === undefined || status === "" || path === "") continue;
    const counted = counts.get(path) ?? { additions: 0, deletions: 0 };
    files.push({ path, status: DIFF_STATUS[status] ?? "modified", ...counted });
  }
  return files;
}

/** A `git diff --numstat` count, or none for a binary file's `-`. */
function lines(text: string | undefined): number {
  const value = Number(text);
  return Number.isInteger(value) && value > 0 ? value : 0;
}
