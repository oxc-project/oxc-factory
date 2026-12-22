/**
 * The cap on unfinished fast-path boards (`triage.fast_path_max_open`): how many of the
 * repository's `factory/plan-<n>` branches hold a board the bug hand-off approved that is not
 * finished yet, whose issue is still open.
 *
 * It is the fast path's last rule, counted only after every other rule passed (`fastPathCap()` in
 * `./report.ts`), so a repository at the cap costs a few reads. The pure halves are here, with
 * their tests: `boardCounts()` decides one board, and `countOpenBoards()` batches the reads and
 * stops at the cap. `openFastPathBoards()` is the read itself, which the Workflow runs in a step
 * of its own.
 *
 * A board is the branch `factory/plan-<n>` (`planBranch()`), never the old bot's pull requests:
 * those are no board at all, so they never count.
 */
import { fileAt, httpStatus, type Octokit, type RepoRef } from "../github.ts";
import { log } from "../log.ts";
import { APPROVAL_FILE, parseApproval } from "../plan/board.ts";
import { BUG_HAND_OFF } from "../plan/implement.ts";
import { boardTips, finishedStatus, type BoardTip } from "../plan/merged.ts";
import { STATUS_FILE } from "../plan/status.ts";

/** Most boards whose files are read at once: a batch, and then the count says whether to stop. */
export const BOARD_BATCH = 5;

/** What `boardCounts()` reads of one board: its `approval.json`, its `status.json` and its issue. */
export interface BoardFacts {
  /** `approval.json` at the board's tip, or null when it has none. */
  approval: string | null;
  /** `status.json` at the board's tip, or null when the build has not written one yet. */
  status: string | null;
  /** Whether the board's issue is still open. */
  issueOpen: boolean;
}

/**
 * Whether one board counts against the cap: only a board the bug hand-off approved (a writer's
 * approval and a bump board's are other names, so those never count), whose `status.json` does not
 * say `done` (a board with none counts, as unfinished), and whose issue is still open. A board
 * stopped on a person counts too: its build waits, and the cap is about unfinished boards, not
 * busy ones.
 */
export function boardCounts(facts: BoardFacts): boolean {
  if (!facts.issueOpen) return false;
  if (facts.approval === null) return false;
  if (parseApproval(facts.approval)?.by !== BUG_HAND_OFF) return false;
  return !finishedStatus(facts.status);
}

/**
 * How many of `tips` count against the cap: `read` says whether one board does. The boards are
 * read in batches of `BOARD_BATCH`, in parallel within a batch, and the count stops after the
 * batch that reaches `maxOpen`, so a repository at the cap costs one batch and no more.
 */
export async function countOpenBoards(
  tips: readonly BoardTip[],
  maxOpen: number,
  read: (tip: BoardTip) => Promise<boolean>,
): Promise<number> {
  let open = 0;
  for (let start = 0; start < tips.length; start += BOARD_BATCH) {
    const counted = await Promise.all(tips.slice(start, start + BOARD_BATCH).map(read));
    open += counted.filter(Boolean).length;
    if (open >= maxOpen) break;
  }
  return open;
}

/**
 * Whether the board at `tip` counts, read as cheaply as it can be: `approval.json` decides most
 * boards on its own, so a writer's board or a bump board costs one read, and the issue is read
 * only for a board that still looks like one the cap counts.
 */
async function countsTip(github: Octokit, ref: RepoRef, tip: BoardTip): Promise<boolean> {
  const approval = await fileAt(github, ref, APPROVAL_FILE, tip.tip);
  if (parseApproval(approval ?? "")?.by !== BUG_HAND_OFF) return false;
  const [status, issueOpen] = await Promise.all([
    fileAt(github, ref, STATUS_FILE, tip.tip),
    isIssueOpen(github, ref, tip.issue),
  ]);
  return boardCounts({ approval, status, issueOpen });
}

/** Whether the board's issue is still open; an issue that is gone counts as closed. */
async function isIssueOpen(github: Octokit, ref: RepoRef, issue: number): Promise<boolean> {
  try {
    const { data } = await github.rest.issues.get({ ...ref, issue_number: issue });
    return data.state === "open";
  } catch (error) {
    // GitHub answers 410 for a deleted issue.
    const status = httpStatus(error);
    if (status === 404 || status === 410) return false;
    throw error;
  }
}

/**
 * How many of the repository's boards count against `triage.fast_path_max_open`, up to the cap:
 * the read the fast path's last rule makes, in the step that runs it. The log names what the
 * count found, so a shadow run's count shows too, and a repository at the cap reads one batch.
 */
export async function openFastPathBoards(
  github: Octokit,
  ref: RepoRef,
  maxOpen: number,
): Promise<number> {
  const tips = await boardTips(github, ref);
  const open = await countOpenBoards(tips, maxOpen, (tip) => countsTip(github, ref, tip));
  log("fast-path-boards", {
    repo: `${ref.owner}/${ref.repo}`,
    boards: tips.length,
    open,
    maxOpen,
  });
  return open;
}
