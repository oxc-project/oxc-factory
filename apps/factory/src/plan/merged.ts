/**
 * The fan-out a pull request merged into the plan repository's default branch does: every open
 * approved board that is not finished, not a shortcut's, not the merged pull request's own, and
 * whose queue is idle starts an `advance` run, so a task planned before the merge reads the board
 * again instead of redoing work that already landed in the default branch.
 *
 * Some merges wake nothing through the webhook: a merge by the App (`review/workflow.ts` runs
 * this fan-out after `hand-back-merge`) and a merge queue's are a bot's, which every route drops.
 * So `src/index.ts` runs it
 * after the webhook's primary route, on both of that route's paths, and the review workflow runs
 * it after its merge; both are best effort, since a board this fan-out misses loses nothing: its
 * own next advance reads the board and the default branch again.
 *
 * This module holds the reads and the fan-out. The route that decides a delivery is a merge is
 * `routeDefaultBranchMerged()` (`plan/webhook.ts`); the advance it starts carries the issue, the
 * delivery id and the merged pull request's number, and no paths: the run reads everything else.
 */
import { parseBuildBranch } from "../branches.ts";
import { fileAt, parseRepo, type Octokit, type RepoRef } from "../github.ts";
import { describeError, log } from "../log.ts";
import type { IdleDisposition } from "../run-queue.ts";
import { APPROVAL_FILE, BOARD_FILE } from "./board.ts";
import { STATUS_FILE } from "./status.ts";
import { personBuildLine, type MergedPull, type PlanTrigger } from "./webhook.ts";

/** A board branch, `factory/plan-<n>` (`planBranch()`), as one of the repository's head refs. */
const PLAN_REF = /^refs\/heads\/factory\/plan-([1-9]\d{0,9})$/;
/** Refs per page of the board branch list. */
const REF_PAGE = 100;

/** One open board branch, with the tip its files are read at. */
export interface BoardTip {
  issue: number;
  tip: string;
}

/**
 * What one fan-out did: the boards it started (`started`), found busy (`busy`), left alone
 * (`left`: finished, unapproved, a shortcut's, or the merged pull request's own), and could not
 * wake (`failed`). Callers log it; nothing else acts on it.
 */
export interface FanOut {
  started: number[];
  busy: number[];
  left: number[];
  failed: number[];
}

/** A JSON object read from a board branch, or null: the fan-out reads a few fields, not a schema. */
function jsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether `status.json`'s text says the board is finished (`done`: every task merged), so no
 * advance can do anything. The fan-out reads this file first, so a finished board costs one read.
 */
export function finishedStatus(text: string | null): boolean {
  return jsonObject(text)?.state === "done";
}

/** The pull requests `status.json`'s text names on its tasks: the board's own builds and fixes. */
export function statusPulls(text: string | null): number[] {
  const tasks = jsonObject(text)?.tasks;
  if (!Array.isArray(tasks)) return [];
  const pulls: number[] = [];
  for (const task of tasks) {
    const pr = task !== null && typeof task === "object" ? (task as { pr?: unknown }).pr : null;
    if (typeof pr === "number" && Number.isSafeInteger(pr)) pulls.push(pr);
  }
  return pulls;
}

/**
 * Why the fan-out leaves the board of `issue` alone, or null when it wakes it: the board is not
 * the one shape an approved board has (`board.json` and `approval.json`), the merged pull request
 * is its own — its `status.json` names the pull request, its body's `Builds #<issue> <task>` line
 * names the board's issue, or its head is the board's build branch — or a shortcut wrote the
 * board (`source`, whose area and build are the issue's own, so a merge elsewhere says nothing
 * about it). A finished board is skipped before this, on its `status.json` alone.
 */
export function leftAloneReason(facts: {
  issue: number;
  board: string | null;
  approval: string | null;
  status: string | null;
  merged: MergedPull;
}): string | null {
  const { issue, board, approval, status, merged } = facts;
  if (board === null) return `no ${BOARD_FILE}`;
  if (approval === null) return "not approved";
  if (statusPulls(status).includes(merged.number)) return "its own pull request merged";
  if (personBuildLine(merged.body)?.issue === issue) return "its own pull request merged";
  if (parseBuildBranch(merged.headRef)?.issue === issue) return "its own pull request merged";
  const source = jsonObject(board)?.source;
  if (source !== undefined && source !== null) return "a shortcut wrote the board";
  return null;
}

/**
 * The open board branches of `ref` and their tips. The list is GitHub's, so a branch someone else
 * pushed is read too: its files are what the fan-out trusts, and one that does not look like an
 * approved board is left alone.
 */
export async function boardTips(github: Octokit, ref: RepoRef): Promise<BoardTip[]> {
  const tips: BoardTip[] = [];
  for (let page = 1; ; page++) {
    const { data } = await github.rest.git.listMatchingRefs({
      ...ref,
      ref: "heads/factory/plan-",
      per_page: REF_PAGE,
      page,
    });
    for (const entry of data) {
      const match = PLAN_REF.exec(entry.ref);
      if (match && entry.object.type === "commit") {
        tips.push({ issue: Number(match[1]), tip: entry.object.sha });
      }
    }
    if (data.length < REF_PAGE) return tips;
  }
}

export interface FanOutOptions {
  github: Octokit;
  /** The plan repository, `owner/repo`, whose boards the merge wakes. */
  repo: string;
  /** The merged pull request: its number, its head ref and its body. */
  merged: MergedPull;
  /** What the advances carry, so a redelivery starts nothing twice. */
  deliveryId: string;
  /** Starts one board's advance when its queue is idle, or says the queue is busy. */
  wake: (trigger: PlanTrigger) => Promise<IdleDisposition>;
}

/**
 * Starts an advance on every board a merge into the default branch may have changed, or leaves it
 * alone. Each board's `status.json` is read first, and the board's other files only after it, in
 * parallel with each other and with every other board's reads; a board's queue is asked once, by
 * `wake`, which starts the run or reports the queue busy in one decision.
 */
export async function fanOutMerged(options: FanOutOptions): Promise<FanOut> {
  const { github, repo, merged, deliveryId, wake } = options;
  const ref = parseRepo(repo);
  const tips = await boardTips(github, ref);
  const fanOut: FanOut = { started: [], busy: [], left: [], failed: [] };
  await Promise.all(
    tips.map(async ({ issue, tip }) => {
      const status = await fileAt(github, ref, STATUS_FILE, tip);
      if (finishedStatus(status)) {
        fanOut.left.push(issue);
        return;
      }
      const [board, approval] = await Promise.all([
        fileAt(github, ref, BOARD_FILE, tip),
        fileAt(github, ref, APPROVAL_FILE, tip),
      ]);
      const left = leftAloneReason({ issue, board, approval, status, merged });
      if (left !== null) {
        log("plan-fan-out-left", { repo, issue, reason: left });
        fanOut.left.push(issue);
        return;
      }
      const trigger: PlanTrigger = {
        issue,
        kind: "advance",
        reason: "default-branch-merged",
        pr: merged.number,
        deliveryId,
      };
      try {
        if ((await wake(trigger)) === "busy") fanOut.busy.push(issue);
        else fanOut.started.push(issue);
      } catch (error) {
        fanOut.failed.push(issue);
        log("plan-fan-out-wake-failed", { repo, issue, ...describeError(error) }, "error");
      }
    }),
  );
  return fanOut;
}
