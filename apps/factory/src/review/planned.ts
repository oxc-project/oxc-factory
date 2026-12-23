/**
 * The review agent's side of a planned task (`docs/design/self-development-m2.md` §4): reading the
 * task's entry on its approved plan board for the merge rule. Called from inside workflow steps,
 * with an Octokit the step connected itself.
 */
import type { OwnLogins } from "../app-logins.ts";
import type { Octokit, RepoRef } from "../github.ts";
import { checkApprovedBoard, type BoardTask } from "../plan/board.ts";
import { readApprovedBoard } from "../plan/branch.ts";
import { STATUS_CAPS, type ReviewVerdict } from "../plan/schedule.ts";
import { STATUS_FILE, type TaskState } from "../plan/status.ts";
import { POLICY_PATH, type ParsedPolicy } from "../policy.ts";
import {
  findingSeverity,
  type BoardSource,
  type Finding,
  type Judgement,
  type PlannedTask,
  type RecordedFinding,
  type ReReview,
  type Review,
  type Verdict,
} from "./report.ts";

/**
 * Task `task` of the plan board on issue `issue`, read live from the board branch as the builder
 * reads it (`readApprovedBoard()`, then `checkApprovedBoard()` against `policy`, the policy the
 * merge is decided under): its `files` and the board's `source`, or why the factory must not merge
 * pull request `pr`. Never
 * cached: the board may have been re-planned or its approval removed since the build. Fails closed
 * on an invalid policy, a board that is missing, unapproved or fails the factory's checks, a task
 * the board no longer has, a person's task, and a pull request the approved revision's
 * `status.json` does not name for the task (`plannedTaskOf()`).
 */
export async function readPlannedTask(
  github: Octokit,
  ref: RepoRef,
  repo: string,
  planned: { issue: number; task: string; pr: number },
  policy: ParsedPolicy,
  own: OwnLogins,
): Promise<PlannedTask> {
  if (!policy.ok) {
    return { ok: false, reason: `the ${POLICY_PATH} it would be merged under is invalid` };
  }
  const read = await readApprovedBoard(github, ref, planned.issue, own);
  if (read.kind === "missing" || read.kind === "unapproved") {
    return { ok: false, reason: `issue #${planned.issue} has no approved plan board` };
  }
  if (read.kind === "problem") {
    return {
      ok: false,
      reason: `the plan board of issue #${planned.issue} fails the factory's checks`,
    };
  }
  const checked = checkApprovedBoard(
    { board: read.board, approval: read.approval, status: read.status },
    { repo, issue: planned.issue, approvedSha: read.approvedSha },
    policy.policy,
    STATUS_CAPS,
  );
  return plannedTaskOf(checked, planned);
}

/**
 * What the review prompt shows of a build pull request's approved task (`readReviewTask()`): the
 * task, and its board's `source`, which tells the weekly upgrade's task from a planned one.
 */
export type ReviewTask = Pick<BoardTask, "id" | "title" | "brief" | "done" | "files"> & {
  source: BoardSource | null;
};

/**
 * Task `task` of the approved plan board on issue `issue`, for the review prompt: the spec the
 * build pull request is checked against, now that its body no longer restates it. Read live from
 * the board branch (`readApprovedBoard()`); null when the board is missing, unapproved, fails the
 * branch's checks, or no longer has the task, in which case the review goes on without it. It
 * decides nothing: the merge reads the board again under `readPlannedTask()`.
 */
export async function readReviewTask(
  github: Octokit,
  ref: RepoRef,
  planned: { issue: number; task: string },
  own: OwnLogins,
): Promise<ReviewTask | null> {
  const read = await readApprovedBoard(github, ref, planned.issue, own);
  if (read.kind !== "approved") return null;
  return reviewTaskOf(read.board, planned.task);
}

/**
 * Task `id` of a `board.json` text, as the review prompt shows it, or null when the text holds no
 * such task in the board's shape. Only the fields the prompt shows are checked: the merge never
 * reads this. Pure, so it is unit-tested.
 */
export function reviewTaskOf(boardText: string, id: string): ReviewTask | null {
  let json: unknown;
  try {
    json = JSON.parse(boardText);
  } catch {
    return null;
  }
  const tasks = (json as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) return null;
  const strings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");
  const source = (json as { source?: unknown }).source;
  for (const task of tasks as Record<string, unknown>[]) {
    if (task?.id !== id) continue;
    const { title, brief, done, files } = task;
    if (typeof title !== "string" || typeof brief !== "string") return null;
    if (!strings(done) || !strings(files)) return null;
    return { id, title, brief, done: [...done], files: [...files], source: boardSource(source) };
  }
  return null;
}

/** A board's `source` as the prompt reads it: one of the three, or null when it names none. */
function boardSource(value: unknown): BoardSource | null {
  return value === "implement" || value === "bug" || value === "bump" ? value : null;
}

/** The states in which `status.json` names the task's open pull request. */
const OPEN_PR_STATES: readonly TaskState[] = ["in-review", "fixing", "ready"];

/**
 * The `PlannedTask` that a checked approved board gives task `planned.task` for pull request
 * `planned.pr`. The task's id ties the pull request to the task, and its entry in the approved
 * revision's `status.json` ties it to that revision: `parseStatus()` has checked the status
 * against the board's approved commit, and the scheduler records a pull request there only for a
 * build of that revision (`carryStatus()` clears it when a re-plan changes the task). So it
 * refuses unless the entry names this pull request in a state that has one, which keeps a pull
 * request built from an earlier revision from merging under the new one's `files`. A review that
 * finishes before the build's advance records the pull request is refused too; the task waits for
 * a person or another review. A task a writer's comment holds (`TaskStatus.held`, with no lift
 * yet) is refused: the factory merges no held task's pull request, and a person merges it, which
 * ends the hold (#256 Part C item 4). Pure, so it is unit-tested.
 */
export function plannedTaskOf(
  checked: ReturnType<typeof checkApprovedBoard>,
  planned: { issue: number; task: string; pr: number },
): PlannedTask {
  if (!checked.ok) {
    return {
      ok: false,
      reason: `the approved plan board of issue #${planned.issue} fails the factory's checks now`,
    };
  }
  const task = checked.board.tasks.find((candidate) => candidate.id === planned.task);
  if (!task) {
    return {
      ok: false,
      reason: `the approved plan board of issue #${planned.issue} has no task ${planned.task}`,
    };
  }
  if (task.build === "person") {
    return { ok: false, reason: `${task.id} is a person's to build, not the factory's` };
  }
  const status = checked.status?.tasks.find((candidate) => candidate.id === task.id);
  if (!status || status.pr !== planned.pr || !OPEN_PR_STATES.includes(status.state)) {
    return {
      ok: false,
      reason: `the plan board of issue #${planned.issue} does not record this pull request for ${task.id} (its ${STATUS_FILE})`,
    };
  }
  if (status.held !== undefined && status.held.outcome === null) {
    return {
      ok: false,
      reason: `${task.id} is held by a writer's comment, so a person merges its pull request`,
    };
  }
  return { ok: true, files: [...task.files], source: checked.board.source ?? null };
}

/** What the review agent records on a build pull request's reviewed commit. */
export interface RecordedVerdict {
  /** The verdict the factory acted on (`effectiveVerdict()`). */
  verdict: Verdict;
  /** The review run that posted it. */
  runId: string;
  /**
   * What a fix round is asked to address (`fixFindings()`), from the review run's own output.
   * Missing on a verdict recorded before fix rounds existed: the build refuses that round.
   */
  fix?: FixFindings;
  /**
   * How this review judged the verdict recorded on the head its round started from, when it
   * re-reviewed one (`reReviewed()`): the head, the review that posted that verdict, and a
   * judgement of each of its findings. Missing on a first review, and on every verdict recorded
   * before re-reviews existed.
   */
  previous?: {
    head: string;
    runId: string;
    judgements: Judgement[];
  };
  /**
   * The findings this review posted, by severity (`findingCounts()`), from the review run's own
   * output. Missing on every verdict recorded before the factory kept them, so a reader takes a
   * missing record as unknown, never as zero findings.
   */
  counts?: FindingCounts;
}

/** A review's findings by severity, as the scheduler's measures count them. */
export interface FindingCounts {
  blocking: number;
  suggestion: number;
  question: number;
}

/**
 * How many findings a review reports, by severity, from the review's own output: every finding it
 * posted, including a still-open previous finding a re-review reports again as its own
 * (`reReviewed()`), which counts like any other. Pure, so it is unit-tested.
 */
export function findingCounts(review: Pick<Review, "findings">): FindingCounts {
  const counts: FindingCounts = { blocking: 0, suggestion: 0, question: 0 };
  for (const finding of review.findings) counts[finding.severity] += 1;
  return counts;
}

/** A review's findings as a fix round's prompt shows them: the reviewer's own text, capped. */
export interface FixFindings {
  summary: string;
  /** The blocking findings, or every finding when none blocks. */
  findings: RecordedFinding[];
  /**
   * The review's suggestions beside the blocking findings, which a round whose review blocks still
   * sees: the fix prompt lists them after the blocking ones, as optional. Absent when the review
   * has none, and on a verdict recorded before a fix round's prompt showed them.
   */
  suggestions?: RecordedFinding[];
}

/** Findings a fix round is shown at most, and the code points kept of each text. */
export const MAX_FIX_FINDINGS = 20;
export const MAX_FIX_TEXT = 4000;

/** The first `max` code points of `text`, so a cut never splits a surrogate pair. */
function cap(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join("")}…` : text;
}

/**
 * What a fix round of a build pull request is asked to address, from the review the agent
 * returned: its summary, its blocking findings — or every finding when none blocks (a
 * `request-changes` whose reasons are only suggestions) — and, beside them, the suggestions that
 * a round whose review blocks would otherwise never see, each capped so the record stays small.
 * `comments` gives the id of the review comment each finding was posted as, by its index in
 * `review.findings` (`null` where the review kept it in its body), which the record keeps so the
 * next re-review can answer that comment (`answer.ts`). The text is the reviewer's, which read
 * the pull request's untrusted code: the fix prompt wraps it as data. Pure, so it is unit-tested.
 */
export function fixFindings(
  review: Pick<Review, "summary" | "findings">,
  comments: readonly (number | null)[] = [],
): FixFindings {
  const indexed = review.findings.map((finding, index) => ({ finding, index }));
  const blocking = indexed.filter(({ finding }) => finding.severity === "blocking");
  const chosen = (blocking.length > 0 ? blocking : indexed).slice(0, MAX_FIX_FINDINGS);
  // When nothing blocks, `chosen` already holds the suggestions, and listing them twice would say
  // they matter more than the review did.
  const suggestions =
    blocking.length === 0
      ? []
      : indexed
          .filter(({ finding }) => finding.severity === "suggestion")
          .slice(0, MAX_FIX_FINDINGS);
  return {
    summary: cap(review.summary, MAX_FIX_TEXT),
    findings: chosen.map(({ finding, index }) => recordFinding(finding, comments[index])),
    ...(suggestions.length > 0
      ? {
          suggestions: suggestions.map(({ finding, index }) =>
            recordFinding(finding, comments[index]),
          ),
        }
      : {}),
  };
}

/** A review's finding as the record keeps it: the reviewer's own text, capped. */
function recordFinding(finding: Finding, comment: number | null | undefined): RecordedFinding {
  return {
    path: cap(finding.path, 500),
    line: finding.line,
    severity: finding.severity,
    body: cap(finding.body, MAX_FIX_TEXT),
    ...(comment === undefined || comment === null ? {} : { comment }),
  };
}

/**
 * The review the factory acts on after a re-review (`ReviewAgent.verdict()` read the verdict on
 * the head the fix round started from): each previous finding the review leaves `still-open` is
 * reported again as a finding of its own, with the previous review's text and this one's reason,
 * so `effectiveVerdict()` and `fixFindings()` read it as they read any finding — a still-open
 * blocking finding keeps the review from approving. A finding the review already reports at the
 * same path, line and severity is not added twice. A judgement that names no finding the prompt
 * showed adds nothing. It fails closed (`judgedFindings()`): a blocking finding the re-review
 * left unjudged is reported again too, with the reason `not judged by the re-review`, so an
 * approval never stands without someone having confirmed the fix. Pure, so it is unit-tested.
 */
export function reReviewed(review: Review, previous: ReReview): Review {
  const open = stillOpen(previous);
  if (open.length === 0) return review;
  const reported = new Set(
    review.findings.map((finding) => `${finding.path}:${finding.line}:${finding.severity}`),
  );
  const added = open.filter(
    (finding) => !reported.has(`${finding.path}:${finding.line}:${finding.severity}`),
  );
  return added.length === 0 ? review : { ...review, findings: [...review.findings, ...added] };
}

/** The reason a blocking finding the re-review left unjudged is reported and answered with. */
export const NOT_JUDGED_REASON = "not judged by the re-review";

/**
 * How a re-review leaves one finding of the verdict recorded on the head its round started from:
 * `resolved`, or `still-open` with the reason to report it and answer its comment with.
 */
export interface JudgedFinding {
  /** The number the prompt gave the finding: its position in the verdict's findings, plus one. */
  finding: number;
  /** The finding as that verdict recorded it, with the review comment it was posted as. */
  recorded: RecordedFinding;
  state: "resolved" | "still-open";
  /** Why, from the judgement, or `NOT_JUDGED_REASON` for a blocking finding left unjudged. */
  reason: string;
}

/**
 * How a re-review left each finding of the verdict recorded on the head its round started from.
 * It walks the findings, not the judgements, and fails closed: a finding is open unless a
 * judgement marks it `resolved`, so one the re-review never judged is still open when it blocks
 * (`findingSeverity()`) and only a suggestion or a question is dropped. When two judgements name
 * the same finding, `still-open` wins, whichever order they came in; a judgement that names no
 * finding the prompt showed changes nothing. Pure, so it is unit-tested.
 */
export function judgedFindings(previous: ReReview): JudgedFinding[] {
  const judgements = new Map<number, Judgement>();
  for (const judgement of previous.judgements) {
    const before = judgements.get(judgement.finding);
    if (before?.state !== "still-open") judgements.set(judgement.finding, judgement);
  }
  const judged: JudgedFinding[] = [];
  previous.findings.forEach((recorded, index) => {
    const judgement = judgements.get(index + 1);
    if (judgement) {
      judged.push({
        finding: index + 1,
        recorded,
        state: judgement.state,
        reason: judgement.reason.trim(),
      });
    } else if (findingSeverity(recorded.severity) === "blocking") {
      judged.push({
        finding: index + 1,
        recorded,
        state: "still-open",
        reason: NOT_JUDGED_REASON,
      });
    }
  });
  return judged;
}

/** The previous findings a re-review leaves open, as findings of its own. */
function stillOpen(previous: ReReview): Finding[] {
  return judgedFindings(previous)
    .filter((one) => one.state === "still-open")
    .map((one) => ({
      path: one.recorded.path,
      line: one.recorded.line,
      severity: findingSeverity(one.recorded.severity),
      body:
        one.reason === ""
          ? one.recorded.body
          : `${one.recorded.body.trim()}\n\nStill open: ${one.reason}`,
    }));
}

/**
 * The scheduler's `ReviewVerdict` of the pull request's head from the verdict recorded on it:
 * `pending` until a review of that commit posts one, `approve` for an approval, `blocking` when
 * changes are requested, and `none` for a comment, which neither readies the task nor starts a
 * fix round, so a person decides.
 */
export function scheduleVerdict(recorded: RecordedVerdict | null): ReviewVerdict {
  if (!recorded) return "pending";
  if (recorded.verdict === "approve") return "approve";
  if (recorded.verdict === "request-changes") return "blocking";
  return "none";
}
