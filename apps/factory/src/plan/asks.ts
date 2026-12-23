/**
 * The plan agent's asks on a direction issue: the run comments that need a writer (a board to
 * approve, a build's notices), each posted new so it notifies. Once a newer ask replaces one, or
 * an approval answers it, the factory minimizes the old one as outdated (GraphQL
 * `minimizeComment`), so the issue shows the current asks while every comment stays readable.
 * Only the App's own comments are touched.
 */
import type { IssueComment, Octokit, RepoRef } from "../github.ts";
import type { Notice } from "./schedule.ts";
import type { BuildStatus } from "./status.ts";

/** Most asks one run minimizes, so a long issue costs a bounded number of calls. */
export const MAX_MINIMIZED = 20;

/**
 * Which asks a run supersedes: a board's (approve it), a build's notices, or a board on hold,
 * which posts again only when its text differs from the last one's. A run's own ask (`run-note`: it
 * failed, or did not record an answer, or could not start the tasks run) is superseded by none: the
 * build's notices do not repeat it, so no run minimizes it.
 */
export type AskKind = "plan-ready" | "notices" | "on-hold" | "run-note";

/** The first words of a run's own asks (`failureNotice()`, `answerNotesAsk()`, `tasksNotStartedAsk()`). */
const RUN_NOTES = [
  "Needs a writer: this plan run failed",
  "Needs a writer: this amend run failed",
  "Needs a writer: some answers or task feedback were not recorded",
  "Needs a writer: every design question has an answer, but",
] as const;

/** The kind of the ask `body` is, or null when it is none; read from the factory's own words. */
export function askKind(body: string): AskKind | null {
  // The run marker (`runMarker()`), the alert an ask starts with (not before it had one), then
  // the factory's first words, bold or not.
  const after = /^<!-- oxc-factory:plan run=[^>]*-->\n(?:> \[!IMPORTANT\]\n> )?(?:\*\*)?/.exec(
    body,
  );
  if (!after) return null;
  const rest = body.slice(after[0].length);
  if (rest.startsWith("Plan ready:")) return "plan-ready";
  // A bug hand-off's board waiting for its approval (`renderBugReady()`).
  if (
    rest.startsWith("The triage agent confirmed and reproduced this bug, so the factory wrote it")
  ) {
    return "plan-ready";
  }
  // A board on hold (`onHoldAsk()` in `report.ts`), which the advance posts only when its text
  // differs from the last one's.
  if (rest.startsWith("Needs a writer: the factory cannot build this plan")) return "on-hold";
  if (RUN_NOTES.some((words) => rest.startsWith(words))) return "run-note";
  if (rest.startsWith("Needs a writer") || rest.startsWith("The plan's build needs attention")) {
    return "notices";
  }
  return null;
}

/**
 * The App's ask comments of `kinds` that `keep` (the comment just posted, if any) supersedes:
 * every one but it, oldest first, at most `MAX_MINIMIZED` of the newest. Pure, so it is
 * unit-tested.
 */
export function supersededAsks(
  comments: readonly Pick<IssueComment, "id" | "node_id" | "body" | "user">[],
  botLogin: string,
  kinds: readonly AskKind[],
  keep: number | null,
): string[] {
  const found = comments.filter((comment) => {
    if (comment.id === keep || comment.user?.login !== botLogin) return false;
    const kind = askKind(comment.body ?? "");
    return kind !== null && kinds.includes(kind);
  });
  return found.slice(-MAX_MINIMIZED).map((comment) => comment.node_id);
}

/** The comment id an issue comment's URL ends with, or null. */
export function commentIdOf(url: string): number | null {
  const match = /#issuecomment-(\d+)$/.exec(url);
  return match ? Number(match[1]) : null;
}

/**
 * Minimizes as outdated the App's ask comments of `kinds` on `issue` but `keep`, skipping those
 * GitHub already shows minimized. Returns how many it minimized. The caller runs it in its own
 * step and treats a failure as a log line: hiding an old ask is a courtesy, never a gate.
 */
export async function minimizeSupersededAsks(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  botLogin: string,
  kinds: readonly AskKind[],
  keep: number | null,
): Promise<number> {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  const ids = supersededAsks(comments, botLogin, kinds, keep);
  if (ids.length === 0) return 0;
  const { nodes } = await github.graphql<{
    nodes: ({ id: string; isMinimized?: boolean } | null)[];
  }>(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on IssueComment { id isMinimized } } }`, {
    ids,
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

/**
 * Everything a writer must act on in the build as `status` stands, as notices: each pull request
 * ready to merge, each task that needs a person, failed, is drafted or is a person's to build,
 * each waiting task the default branch changed the area of since the board was planned
 * (`TaskStatus.stale`), and a stopped board. A done board asks no one: the advance closes the
 * issue itself. The notices comment lists these, not only what this advance
 * changed, so minimizing the earlier one hides no ask that is still open. Pure, so it is
 * unit-tested.
 */
export function openAsks(status: BuildStatus): Notice[] {
  const asks: Notice[] = [];
  const people: string[] = [];
  // The marks, one notice per pull request that made them, so a merge that woke the board is
  // named once: a mark made on another advance names none.
  const stale = new Map<number | null, string[]>();
  for (const task of status.tasks) {
    if (task.state !== "waiting" || task.stale === undefined) continue;
    const ids = stale.get(task.stale.pr) ?? [];
    ids.push(task.id);
    stale.set(task.stale.pr, ids);
  }
  for (const [pr, ids] of stale) asks.push({ kind: "stale", tasks: ids, pr });
  for (const task of status.tasks) {
    switch (task.state) {
      case "ready":
        if (task.pr !== null) asks.push({ kind: "ready", task: task.id, pr: task.pr });
        break;
      case "needs-person":
        asks.push({ kind: "needs-person", task: task.id, reason: task.reason ?? "" });
        break;
      case "failed":
        asks.push({ kind: "failed", task: task.id, reason: task.reason ?? "" });
        break;
      case "drafted":
        asks.push({ kind: "drafted", task: task.id });
        break;
      case "person-builds":
        people.push(task.id);
        break;
    }
  }
  if (people.length > 0) asks.unshift({ kind: "person-builds", tasks: people });
  if (status.state === "stopped" && status.stopped !== null) {
    asks.push({ kind: "stopped", reason: status.stopped });
  }
  return asks;
}
