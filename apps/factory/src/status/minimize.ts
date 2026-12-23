/**
 * The status comments the owner no longer writes, minimized as outdated: the comments a task
 * stops writing join `MINIMIZE_TESTS` in the task that stops writing it (t03, t04, t05), and every
 * write hides what the factory left behind. Each entry is a small test of a comment's body, not a
 * marker: a run marker alone cannot say which run note stopped, and a failure notice carries the
 * run's own marker. The owner never minimizes an ask: a comment whose `askKind()` is not null
 * stays, and `minimizeSupersededAsks()` in `plan/asks.ts` keeps handling those. Only the factory's
 * own comments are touched, at most `MAX_MINIMIZED` per write, and a closed issue or pull request
 * is left as it is: a closed one moves on no event (Q2 a).
 */
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import { BUILDS_MARKER_PREFIX, PROGRESS_MARKER_PREFIX } from "../build/progress.ts";
import type { Octokit } from "../github.ts";
import { MAX_MINIMIZED, askKind } from "../plan/asks.ts";
import { isFailureNoticeComment, isProblemComment, isRunNoteComment } from "../plan/report.ts";

/**
 * One comment the factory stopped writing, as a test of a comment's body: true when the body is
 * such a comment. Plain functions, so a later task adds the one it stops writing, and a test reads
 * the list as it is.
 */
export type MinimizeTest = (body: string) => boolean;

/**
 * The comments the owner no longer writes, one test per comment the factory stopped writing:
 * - the scheduler's on-hold comment (`problemMarker()`, `renderProblem()`), whole;
 * - a run-note comment: an answer run's notes (`runMarker(`${runId}-answers`)`) and its
 *   tasks-not-started note, and only those run ids;
 * - a failure notice, which a run posted in its own comment before the status comment and a short
 *   ask carried it.
 *
 * A refusal (`renderRefused()`), a `renderPlanInvalid()` comment, a hand-off comment and a
 * `/fix` refusal carry a plain run marker too, and `askKind()` is null for them: none matches.
 */
export const MINIMIZE_TESTS: readonly MinimizeTest[] = [
  isProblemComment,
  isRunNoteComment,
  isFailureNoticeComment,
  isBuildsComment,
  isProgressComment,
];

/**
 * The issue's builds comment, which the build stopped writing when it reported to the issue's
 * owner instead (t04): its rows and fix-round lines are the owner's now. Its marker carries the
 * issue, so the test is its prefix.
 */
function isBuildsComment(body: string): boolean {
  return body.startsWith(BUILDS_MARKER_PREFIX);
}

/**
 * A per-task progress comment, which the build stopped writing before the builds comment. Its
 * marker carries the issue and the task, so the test is its prefix.
 */
function isProgressComment(body: string): boolean {
  return body.startsWith(PROGRESS_MARKER_PREFIX);
}

/** The parts of a comment a write reads: who wrote it, what it holds, and its ids. */
export interface StatusComment {
  id: number;
  node_id: string;
  body: string | null;
  user: { login: string } | null;
}

/** What a write may minimize, and what it must leave alone. */
export interface MinimizeRequest {
  /** The issue's or pull request's comments, as the write just read them. */
  comments: readonly StatusComment[];
  /** Every login the factory's own objects carry (`OwnLogins`): the current App's first. */
  own: OwnLogins;
  /** The tests of the dead comments; `MINIMIZE_TESTS` when the caller names none. */
  tests?: readonly MinimizeTest[];
  /** The comment this write just wrote or edited: never minimized. */
  keep: number | null;
  /** Whether the issue or pull request is open; a closed one stays untouched. */
  open: boolean;
}

/**
 * The node ids of the comments to minimize as outdated: the factory's own, matching one of
 * `tests`, never an ask (`askKind()`), not the one this write made, and the newest
 * `MAX_MINIMIZED` of them. Empty for a closed issue or pull request, and when no test matches.
 * Pure, so it is unit-tested.
 */
export function minimizableComments(request: MinimizeRequest): string[] {
  if (!request.open) return [];
  const tests = request.tests ?? MINIMIZE_TESTS;
  if (tests.length === 0) return [];
  const found = request.comments.filter((comment) => {
    if (comment.id === request.keep) return false;
    if (!isOwnLogin(request.own, comment.user?.login)) return false;
    const body = comment.body ?? "";
    if (askKind(body) !== null) return false;
    return tests.some((test) => test(body));
  });
  return found.slice(-MAX_MINIMIZED).map((comment) => comment.node_id);
}

/**
 * Minimizes the comments `nodeIds` name as outdated, skipping the ones GitHub already shows
 * minimized, and answers how many it minimized. The caller runs it in its write's step: an error
 * fails that step, which then writes again (`StatusOwner.writeStatusComment()`).
 */
export async function minimizeComments(
  github: Octokit,
  nodeIds: readonly string[],
): Promise<number> {
  if (nodeIds.length === 0) return 0;
  const { nodes } = await github.graphql<{
    nodes: ({ id: string; isMinimized?: boolean } | null)[];
  }>(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on IssueComment { id isMinimized } } }`, {
    ids: nodeIds,
  });
  const open = nodes.filter((node) => node !== null && node.isMinimized === false);
  for (const node of open) {
    await github.graphql(
      `mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: OUTDATED }) { minimizedComment { isMinimized } } }`,
      { id: node!.id },
    );
  }
  return open.length;
}
