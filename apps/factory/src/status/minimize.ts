/**
 * The status comments the owner no longer writes, minimized as outdated: the markers a task stops
 * writing join `MINIMIZE_MARKERS` in the task that stops writing it (t03, t04, t05), and every
 * write hides what the factory left behind. The owner never minimizes an ask: a comment whose
 * `askKind()` is not null stays, and `minimizeSupersededAsks()` in `plan/asks.ts` keeps handling
 * those. Only the factory's own comments are touched, at most `MAX_MINIMIZED` per write, and a
 * closed issue or pull request is left as it is: a closed one moves on no event (Q2 a).
 */
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import type { Octokit } from "../github.ts";
import { MAX_MINIMIZED, askKind } from "../plan/asks.ts";

/**
 * The markers of the status comments the owner no longer writes, one per comment the factory
 * stopped writing. Empty today: this module ships before any owner stops writing a comment, and
 * each later task adds the marker it leaves behind.
 */
export const MINIMIZE_MARKERS: readonly string[] = [];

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
  /** The markers of the dead comments; `MINIMIZE_MARKERS` when the caller names none. */
  markers?: readonly string[];
  /** The comment this write just wrote or edited: never minimized. */
  keep: number | null;
  /** Whether the issue or pull request is open; a closed one stays untouched. */
  open: boolean;
}

/**
 * The node ids of the comments to minimize as outdated: the factory's own, holding one of
 * `markers`, never an ask (`askKind()`), not the one this write made, and the newest
 * `MAX_MINIMIZED` of them. Empty for a closed issue or pull request, and when no marker matches.
 * Pure, so it is unit-tested.
 */
export function minimizableComments(request: MinimizeRequest): string[] {
  if (!request.open) return [];
  const markers = request.markers ?? MINIMIZE_MARKERS;
  if (markers.length === 0) return [];
  const found = request.comments.filter((comment) => {
    if (comment.id === request.keep) return false;
    if (!isOwnLogin(request.own, comment.user?.login)) return false;
    const body = comment.body ?? "";
    if (askKind(body) !== null) return false;
    return markers.some((marker) => body.includes(marker));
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
