/**
 * The review agent's side of a planned task (`docs/design/self-development-m2.md` §4): reading the
 * task's entry on its approved plan board for the merge rule. Called from inside workflow steps,
 * with an Octokit the step connected itself.
 */
import type { Octokit, RepoRef } from "../github.ts";
import { checkApprovedBoard } from "../plan/board.ts";
import { readApprovedBoard } from "../plan/branch.ts";
import { STATUS_CAPS, type ReviewVerdict } from "../plan/schedule.ts";
import { POLICY_PATH, type ParsedPolicy } from "../policy.ts";
import type { PlannedTask, Verdict } from "./report.ts";

/**
 * Task `task` of the plan board on issue `issue`, read live as the builder reads it
 * (`readApprovedBoard()`, then `checkApprovedBoard()` against `policy`, the policy the merge is
 * decided under): its `files`, or why the factory must not merge it. Never cached: the board may
 * have been re-planned or its approval removed since the build. Fails closed on an invalid policy,
 * a board that is missing, unapproved or fails the factory's checks, a task the board no longer
 * has, and a person's task.
 */
export async function readPlannedTask(
  github: Octokit,
  ref: RepoRef,
  repo: string,
  planned: { issue: number; task: string },
  policy: ParsedPolicy,
  botLogin: string,
): Promise<PlannedTask> {
  if (!policy.ok) {
    return { ok: false, reason: `the ${POLICY_PATH} it would be merged under is invalid` };
  }
  const read = await readApprovedBoard(github, ref, planned.issue, botLogin);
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
 * The `PlannedTask` that a checked approved board gives task `planned.task`. Pure, so it is
 * unit-tested.
 */
export function plannedTaskOf(
  checked: ReturnType<typeof checkApprovedBoard>,
  planned: { issue: number; task: string },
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
  return { ok: true, files: [...task.files] };
}

/** What the review agent records on a build pull request's reviewed commit. */
export interface RecordedVerdict {
  /** The verdict the factory acted on (`effectiveVerdict()`). */
  verdict: Verdict;
  /** The review run that posted it. */
  runId: string;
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
