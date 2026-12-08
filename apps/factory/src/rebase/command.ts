/**
 * The `/merge` command as the factory reads it back: the comment a queue entry names, live. The
 * rebase run (load-pr) and review (`personInstructsMerge()`) both require it to stand for a
 * writer's merge instruction, as the merge label's events and adder do for a label entry.
 */
import { hasWriteAccess, httpStatus, type Octokit, type RepoRef } from "../github.ts";
import { isBot, type User } from "../webhook.ts";
import { isMergeCommand, MERGE_COMMAND } from "./webhook.ts";

/** The comment as the API lists it: what `commandProblem()` reads. */
export interface ListedComment {
  body?: string | null;
  /** `…/issues/<n>`: the issue or pull request the comment is on. */
  issue_url: string;
  user: User | null;
}

/**
 * Why `comment`, as GitHub has it now, does not stand for a `/merge` on pull request `pr`, or
 * null if it does: it is on that pull request, still exactly `/merge`, and written by a person.
 * Whether the person can push is checked separately (`mergeCommandProblem()`).
 */
export function commandProblem(comment: ListedComment | null, pr: number): string | null {
  if (!comment) return `the ${MERGE_COMMAND} comment was deleted`;
  if (!comment.issue_url.endsWith(`/issues/${pr}`)) {
    return `the ${MERGE_COMMAND} comment is not on this pull request`;
  }
  if (!isMergeCommand(comment.body ?? "")) {
    return `the ${MERGE_COMMAND} comment was edited and no longer says ${MERGE_COMMAND}`;
  }
  if (!comment.user || isBot(comment.user)) {
    return `the ${MERGE_COMMAND} comment has no person as its author`;
  }
  return null;
}

/**
 * Reads the `/merge` comment `commentId` live and says why it does not stand for a writer's
 * merge instruction on pull request `pr`, or null if it does: `commandProblem()`, and its author
 * passes `hasWriteAccess`. A deleted comment (404) is a problem; any other read error is thrown,
 * so a failed check never counts as yes.
 */
export async function mergeCommandProblem(
  github: Octokit,
  ref: RepoRef,
  pr: number,
  commentId: number | undefined,
): Promise<string | null> {
  if (commentId === undefined) return `the run does not name its ${MERGE_COMMAND} comment`;
  const comment = await github.rest.issues.getComment({ ...ref, comment_id: commentId }).then(
    ({ data }) => data as ListedComment,
    (error: unknown) => {
      if (httpStatus(error) === 404) return null;
      throw error;
    },
  );
  const problem = commandProblem(comment, pr);
  if (problem) return problem;
  const author = comment!.user!.login;
  if (!(await hasWriteAccess(github, ref, author))) {
    return `${author}, who commented ${MERGE_COMMAND}, cannot push to the repository`;
  }
  return null;
}
