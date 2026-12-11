/**
 * The eval's build and triage cases: what the implement turn is asked, what its report says, and
 * what the review that follows reads. Pure, so a test runs it with no model and no clone: the
 * runner injects the model, the tools, the diff and the `vp run ready` run, and this module only
 * shapes the agent's own prompts (`buildPrompt()`, `reviewPrompt()`),
 * its own step budget (`implementStepBudget()`), its own report schemas and its own verdict
 * (`effectiveVerdict()`), so the eval and the factory cannot drift apart.
 *
 * A build case runs the implement turn of a task on an approved board, under the step budget the
 * task's size gets (`implementStepBudget()`). A triage case runs what the factory now does with a
 * bug the triage agent confirmed: the implement turn of the one task on the board its hand-off
 * writes (`caseBugBoard()`, `bugBoard()`). The case records only the issue, so the investigation
 * the board's brief carries is the issue's own report.
 */
import { implementStepBudget } from "../build/budget.ts";
import { buildPrompt, SYSTEM_PROMPT as BUILD_SYSTEM_PROMPT } from "../build/prompt.ts";
import { buildSchema } from "../build/report.ts";
import type { Board, BoardTask } from "../plan/board.ts";
import { bugBoard } from "../plan/implement.ts";
import type { ChangedFile } from "../review/merge.ts";
import type { PullRequestContext } from "../review/pr.ts";
import { reviewPrompt, SYSTEM_PROMPT as REVIEW_SYSTEM_PROMPT } from "../review/prompt.ts";
import { effectiveVerdict, reviewSchema, type Review, type Verdict } from "../review/report.ts";
import type { ChangeCase } from "./case.ts";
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
 * The board's shortcut, when it has one (`source`): an `implement: run` board's or a bug
 * hand-off's, whose area is the whole repository.
 */
function shortcutSource(board: Board): "implement" | "bug" | undefined {
  return board.source === "implement" || board.source === "bug" ? board.source : undefined;
}

/**
 * The step budget the case's turn runs under, as the factory sets the turn's `maxSteps`: the
 * implement budget of the task's size on the board (the largest for an `implement: run` board or
 * a bug board, whose area is the whole repository, `implementStepBudget()`), or, for a case whose
 * board is missing, the case's cap.
 */
export function changeStepBudget(entry: ChangeCase, board: Board | null): number {
  if (board === null) return entry.caps.steps;
  const task = boardTask(board, caseTask(entry));
  if (task === null) return entry.caps.steps;
  return implementStepBudget(task, shortcutSource(board) !== undefined);
}

export type ChangePrompt = { ok: true; prompt: string } | { ok: false; error: string };

/**
 * The case's turn's prompt: the implement step's, with the board's summary and the task (a
 * triage case's from its bug board, `caseBugBoard()`). A case whose board has no task by its id
 * cannot be run, and says so instead.
 */
export function changePrompt(input: {
  entry: ChangeCase;
  /** The repository's build skill at the case's commit, as the prompt shows it. */
  skill: string;
  /** The board the case builds: a build case's approved board, or a triage case's bug board. */
  board: Board | null;
  /** The turn's step budget, which the implement prompt states. */
  steps: number;
}): ChangePrompt {
  const { entry, skill, board, steps } = input;
  const id = caseTask(entry);
  const task = board === null ? null : boardTask(board, id);
  if (board === null || task === null) {
    return { ok: false, error: `the case's board has no task ${id ?? "(none)"}` };
  }
  const source = shortcutSource(board);
  return {
    ok: true,
    prompt: buildPrompt({
      repo: entry.input.repo,
      headSha: entry.commit,
      skill,
      issue: entry.input.issue,
      summary: board.summary,
      task,
      ...(source ? { source } : {}),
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
 * The review agent's call for a change: its system prompt, and its prompt over the diff. The eval
 * asks it in one call, with the review's report tool alone (`REVIEW_TOOLS`), so the review reads
 * the change through the prompt's file list rather than by running the clone's git.
 */
export function reviewCallInput(input: {
  entry: ChangeCase;
  /** The repository's review skill at the case's commit, as the prompt shows it. */
  skill: string;
  diff: ChangeDiff;
}): ReviewCallInput {
  const { entry, skill, diff } = input;
  return {
    system: REVIEW_SYSTEM_PROMPT,
    prompt: reviewPrompt({
      repo: entry.input.repo,
      baseSha: diff.baseSha,
      skill,
      pr: changePullRequest(entry, diff),
    }),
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
