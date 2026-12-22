/**
 * The board branch, `factory/plan-<n>`: a history of board revisions only. Each revision is a
 * commit whose tree holds `board.json` alone (plus `approval.json` once approved, and
 * `status.json` once the scheduler tracks the approved board's build); the first has no parent, and each later one has the previous tip as its only parent. With no `.github/` in
 * any tree, a push to it runs no workflow, and with no history in common with the default branch,
 * no pull request can merge it.
 */
import { branchTip, isAppCommit, moveBranch, type ListedCommit } from "../changes.ts";
import type { OwnLogins } from "../app-logins.ts";
import { decodeBase64Utf8, type Octokit, type RepoRef } from "../github.ts";
import type { RepoPolicy } from "../policy.ts";
import {
  APPROVAL_FILE,
  BOARD_FILE,
  checkApprovedBoard,
  parseApproval,
  sortedKeys,
  type ApprovalRecord,
} from "./board.ts";
import { amendBoardErrors } from "./carry.ts";
import { STATUS_CAPS } from "./schedule.ts";
import { STATUS_FILE, type BuildStatus } from "./status.ts";

/** The board branch of direction issue `issue`. */
export function planBranch(issue: number): string {
  return `factory/plan-${issue}`;
}

/**
 * Most revisions read from a board branch; a longer history is refused, not partly trusted. The
 * scheduler commits every change to `status.json`, so a board that builds needs room for many.
 */
export const MAX_REVISIONS = 500;
/** Commits per page of the history. */
const HISTORY_PAGE = 100;

/**
 * Why the board branch's history, as GitHub lists it from the tip (`commits`, newest first), is
 * not the App's own board history, or null if it is: every commit is the App's (`isAppCommit`, for
 * any of `own`: a board a former App wrote, and the current App wrote on since, is still one),
 * each has the next one as its only parent, and the oldest has none. A history that may be
 * longer than the list (`complete` false) is refused.
 */
export function boardHistoryProblem(
  commits: readonly ListedCommit[],
  own: OwnLogins,
  complete: boolean,
): string | null {
  if (commits.length === 0) return "the branch lists no commits";
  for (const [index, commit] of commits.entries()) {
    if (!own.some((login) => isAppCommit(commit, login)))
      return `${commit.sha} is not a commit the factory made`;
    const parents = (commit.parents ?? []).map((parent) => parent.sha);
    const next = commits[index + 1];
    if (next) {
      if (parents.length !== 1 || parents[0] !== next.sha) {
        return `${commit.sha} does not have ${next.sha} as its only parent`;
      }
    } else if (parents.length > 0) {
      return complete
        ? `the oldest commit, ${commit.sha}, has a parent`
        : `the branch has more than ${MAX_REVISIONS} revisions`;
    }
  }
  return null;
}

/**
 * Whether the branch's tip (`tip`: its parents' SHAs and its tree) is the revision a step is
 * writing: `tree`, on top of `parent` (null: the first revision, with no parent). Only then may a
 * retried step take the tip as its own commit instead of writing a second one; a tip with that
 * tree on any other parent is someone else's revision.
 */
export function isOwnRevision(
  tip: { parents: readonly string[]; tree: string },
  expected: { parent: string | null; tree: string },
): boolean {
  if (tip.tree !== expected.tree) return false;
  return expected.parent === null
    ? tip.parents.length === 0
    : tip.parents.length === 1 && tip.parents[0] === expected.parent;
}

/** The board branch as GitHub has it now. */
export type BoardBranch =
  | { tip: null }
  | { tip: string; problem: string }
  | {
      tip: string;
      problem: null;
      board: string | null;
      approved: boolean;
      /**
       * `approval.json`'s record, when the branch holds one: the approval a re-plan reads, whose
       * `recommended` answers became the approver's `accepted` ones. Null when it holds none.
       */
      approval: ApprovalRecord | null;
    };

/**
 * Reads the board branch's history from `tip`, newest first, up to `MAX_REVISIONS`, and whether
 * that is all of it. It reads until a short page or past the cap, so a history of exactly
 * `MAX_REVISIONS` commits is complete.
 */
export async function readHistory(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  tip: string,
): Promise<{ commits: ListedCommit[]; complete: boolean }> {
  const commits: ListedCommit[] = [];
  for (let page = 1; ; page++) {
    const { data } = await github.rest.repos.listCommits({
      ...ref,
      sha: tip,
      per_page: HISTORY_PAGE,
      page,
    });
    commits.push(...data);
    const complete = commits.length <= MAX_REVISIONS;
    if (!complete || data.length < HISTORY_PAGE) {
      // The list starts at the tip only if no push came between the two reads.
      if (commits[0]?.sha !== tip) throw new Error(`${planBranch(issue)} moved while it was read`);
      return { commits: commits.slice(0, MAX_REVISIONS), complete };
    }
  }
}

/**
 * Reads the board branch: its tip, whether its history is the App's own
 * (`boardHistoryProblem`), the `board.json` at the tip, and `approval.json`'s record when the
 * branch holds one (`approval`, parsed; null when it holds none). A re-plan reads that record to
 * settle the approved board's recommendations as its approver's `accepted` answers.
 */
export async function readBoardBranch(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  own: OwnLogins,
): Promise<BoardBranch> {
  const read = await readCheckedBranch(github, ref, issue, own);
  if (read.tip === null || read.problem !== null) return read;
  const { tip, files } = read;
  const approvalBlob = files.get(APPROVAL_FILE);
  return {
    tip,
    problem: null,
    board: files.has(BOARD_FILE) ? await blobText(github, ref, files.get(BOARD_FILE)!) : null,
    approved: approvalBlob !== undefined,
    approval:
      approvalBlob === undefined ? null : parseApproval(await blobText(github, ref, approvalBlob)),
  };
}

/** The tip, its App-only history (newest first) and the files at the tip, or why not. */
async function readCheckedBranch(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  own: OwnLogins,
): Promise<
  | { tip: null }
  | { tip: string; problem: string }
  | { tip: string; problem: null; history: string[]; files: Map<string, string> }
> {
  const tip = await branchTip(github, ref, planBranch(issue));
  if (tip === null) return { tip: null };
  const { commits, complete } = await readHistory(github, ref, issue, tip);
  const problem = boardHistoryProblem(commits, own, complete);
  if (problem) return { tip, problem };
  return {
    tip,
    problem: null,
    history: commits.map((commit) => commit.sha),
    files: await treeFiles(github, ref, tip),
  };
}

/**
 * The commit that recorded the approval of `approvedSha`: its child in the board branch's linear
 * history (`history`, newest first, checked by `boardHistoryProblem()`), or null if `approvedSha`
 * is not in it or is the tip.
 */
export function approvalCommitOf(history: readonly string[], approvedSha: string): string | null {
  const index = history.indexOf(approvedSha);
  return index > 0 ? history[index - 1]! : null;
}

/**
 * Why the trees of an approved board branch (files name → blob SHA, from `treeFiles()`) are not
 * the ones the factory writes, or null if they are: the approved commit holds `board.json` alone,
 * the approval commit on top of it the same `board.json` and `approval.json`, and the tip that
 * `approval.json` blob, `board.json`, plus `status.json` once the scheduler wrote one, and nothing
 * else. The tip's `board.json` may differ from the approved one only when it holds `status.json`
 * beside it: an amend writes both in one commit, and `readApprovedBoard()` then checks the board
 * against the approved one (`amendBoardErrors()`).
 */
export function approvedTreeProblem(trees: {
  approved: ReadonlyMap<string, string>;
  approval: ReadonlyMap<string, string>;
  tip: ReadonlyMap<string, string>;
}): string | null {
  const names = (files: ReadonlyMap<string, string>) => [...files.keys()].sort().join(", ");
  const board = trees.approved.get(BOARD_FILE);
  if (trees.approved.size !== 1 || board === undefined) {
    return `the approved commit holds ${names(trees.approved)}, not ${BOARD_FILE} alone`;
  }
  const approval = trees.approval.get(APPROVAL_FILE);
  if (trees.approval.size !== 2 || approval === undefined) {
    return `the approval commit holds ${names(trees.approval)}, not ${BOARD_FILE} and ${APPROVAL_FILE}`;
  }
  if (trees.approval.get(BOARD_FILE) !== board) {
    return `the approval commit changed ${BOARD_FILE}`;
  }
  for (const [name, blob] of trees.tip) {
    if (name === APPROVAL_FILE && blob !== approval) {
      return `${APPROVAL_FILE} changed since it was recorded`;
    }
    if (name !== BOARD_FILE && name !== APPROVAL_FILE && name !== STATUS_FILE) {
      return `the tip holds ${name}, which the factory never writes`;
    }
  }
  if (!trees.tip.has(BOARD_FILE) || !trees.tip.has(APPROVAL_FILE)) {
    return `the tip holds ${names(trees.tip)}, without the approved board`;
  }
  if (trees.tip.get(BOARD_FILE) !== board && !trees.tip.has(STATUS_FILE)) {
    return `${BOARD_FILE} changed since its approval, without a ${STATUS_FILE} beside it`;
  }
  return null;
}

/** An approved board branch as GitHub has it now, with its files' text, unchecked. */
export interface ApprovedBranch {
  tip: string;
  /** The approved board revision: `approval.json`'s `approved_sha`. */
  approvedSha: string;
  /** The commit that recorded the approval, on top of `approvedSha`. */
  approvalCommit: string;
  /** The board at the tip: the approved board, plus the amends its record lists. */
  board: string;
  /** The board at the approved commit: what the tip is checked against. */
  approvedBoard: string;
  approval: string;
  status: string | null;
  boardBlob: string;
  approvalBlob: string;
}

export type ApprovedBranchRead =
  | { kind: "missing" }
  | { kind: "problem"; tip: string; problem: string }
  | { kind: "unapproved"; tip: string }
  | ({ kind: "approved" } & ApprovedBranch);

/**
 * Reads an approved board branch for the scheduler or a builder: the App's own history
 * (`boardHistoryProblem()`), the approval at the tip, and the trees of the approved commit, the
 * approval commit and the tip, which must be the ones the factory writes
 * (`approvedTreeProblem()`), with the tip's `board.json` the approved one plus the amends its
 * record lists (`amendBoardErrors()`). Commits between the approval commit and the tip are the
 * App's, but only the tip's content is read and used. The caller checks the text with
 * `checkApprovedBoard()`.
 */
export async function readApprovedBoard(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  own: OwnLogins,
): Promise<ApprovedBranchRead> {
  const read = await readCheckedBranch(github, ref, issue, own);
  if (read.tip === null) return { kind: "missing" };
  const { tip } = read;
  if (read.problem !== null) return { kind: "problem", tip, problem: read.problem };
  const approvalBlob = read.files.get(APPROVAL_FILE);
  if (approvalBlob === undefined) return { kind: "unapproved", tip };
  const approval = await blobText(github, ref, approvalBlob);
  const record: ApprovalRecord | null = parseApproval(approval);
  if (record === null)
    return { kind: "problem", tip, problem: `${APPROVAL_FILE} is not well-formed` };
  const approvalCommit = approvalCommitOf(read.history, record.approved_sha);
  if (approvalCommit === null) {
    return {
      kind: "problem",
      tip,
      problem: `${record.approved_sha}, the approved commit, is not below the tip`,
    };
  }
  const approvedTree = await treeFiles(github, ref, record.approved_sha);
  const problem = approvedTreeProblem({
    approved: approvedTree,
    approval: await treeFiles(github, ref, approvalCommit),
    tip: read.files,
  });
  if (problem) return { kind: "problem", tip, problem };
  const boardBlob = read.files.get(BOARD_FILE)!;
  const approvedBoardBlob = approvedTree.get(BOARD_FILE)!;
  const board = await blobText(github, ref, boardBlob);
  const approvedBoard =
    boardBlob === approvedBoardBlob ? board : await blobText(github, ref, approvedBoardBlob);
  const drift = amendBoardErrors(approvedBoard, board);
  if (drift.length > 0) {
    return {
      kind: "problem",
      tip,
      problem: `the tip's ${BOARD_FILE} is not the approved board plus its amends: ${drift.join("; ")}`,
    };
  }
  const statusBlob = read.files.get(STATUS_FILE);
  return {
    kind: "approved",
    tip,
    approvedSha: record.approved_sha,
    approvalCommit,
    board,
    approvedBoard,
    approval,
    status: statusBlob === undefined ? null : await blobText(github, ref, statusBlob),
    boardBlob,
    approvalBlob,
  };
}

/**
 * `status.json`'s text, with every object's keys sorted: equal statuses always give the same
 * blob, however they were built, so a retry writes no other.
 */
export function statusText(status: BuildStatus): string {
  return `${JSON.stringify(sortedKeys(status), null, 2)}\n`;
}

/** The blob SHA of each regular file at the root of `commit`'s tree. */
export async function treeFiles(
  github: Octokit,
  ref: RepoRef,
  commit: string,
): Promise<Map<string, string>> {
  const { data: parsed } = await github.rest.git.getCommit({ ...ref, commit_sha: commit });
  const { data: tree } = await github.rest.git.getTree({ ...ref, tree_sha: parsed.tree.sha });
  const files = new Map<string, string>();
  for (const entry of tree.tree) {
    // Anything but a regular file makes the tree something the factory did not write.
    if (entry.type !== "blob" || entry.mode !== "100644" || !entry.path || !entry.sha) {
      files.set(`(${entry.type ?? "entry"} ${entry.path ?? ""})`, "");
      continue;
    }
    files.set(entry.path, entry.sha);
  }
  return files;
}

/** A blob's content as UTF-8 text. */
export async function blobText(github: Octokit, ref: RepoRef, sha: string): Promise<string> {
  const { data } = await github.rest.git.getBlob({ ...ref, file_sha: sha });
  return decodeBase64Utf8(data.content);
}

/**
 * Commits a revision whose tree holds exactly `files` (name → text, or `{ sha }` of an existing
 * blob), with `from` as its only parent (null: the first revision, with none), and moves the
 * board branch there from `from` by compare-and-swap, so a push in between fails the step.
 * `parent` is the tip the step meant to write on, read before any attempt: when `from` is
 * already this very revision on top of it (`isOwnRevision`, a retry after the move), `from` is
 * kept and nothing is written. Returns the branch's new tip.
 */
export async function writeRevision(
  github: Octokit,
  ref: RepoRef,
  options: {
    repositoryId: string;
    issue: number;
    from: string | null;
    parent: string | null;
    files: Record<string, string | { sha: string }>;
    message: string;
  },
): Promise<string> {
  const { data: tree } = await github.rest.git.createTree({
    ...ref,
    tree: Object.entries(options.files).map(([path, file]) =>
      typeof file === "string"
        ? { path, mode: "100644" as const, type: "blob" as const, content: file }
        : { path, mode: "100644" as const, type: "blob" as const, sha: file.sha },
    ),
  });
  if (options.from !== null) {
    const { data: tip } = await github.rest.git.getCommit({ ...ref, commit_sha: options.from });
    const parents = tip.parents.map((commit) => commit.sha);
    if (
      isOwnRevision({ parents, tree: tip.tree.sha }, { parent: options.parent, tree: tree.sha })
    ) {
      return options.from;
    }
  }
  const { data: commit } = await github.rest.git.createCommit({
    ...ref,
    message: options.message,
    tree: tree.sha,
    parents: options.from === null ? [] : [options.from],
  });
  // Throws when the branch moved since `from` was read; a retried step reads it again.
  await moveBranch(github, {
    repositoryId: options.repositoryId,
    branch: planBranch(options.issue),
    from: options.from,
    to: commit.sha,
  });
  return commit.sha;
}

/**
 * Writes `status` as the approved board's `status.json`, on top of `read.tip` by compare-and-swap
 * (`writeRevision()`), keeping the approved `board.json` and `approval.json` blobs as they are.
 * `parent` is the tip the step meant to write on, read before any attempt, so a retry after the
 * move keeps its own commit. The status is checked with the files it is committed beside, as the
 * next read will check it: `checkApprovedBoard()` over `read`'s own `board.json` and
 * `approval.json`, against `policy` (the default branch's now). A status that fails is refused
 * before anything is written. Returns the branch's new tip.
 */
export async function writeStatus(
  github: Octokit,
  ref: RepoRef,
  options: {
    repositoryId: string;
    issue: number;
    read: ApprovedBranch;
    parent: string;
    policy: RepoPolicy;
    status: BuildStatus;
    message: string;
  },
): Promise<string> {
  const text = statusText(options.status);
  const checked = checkApprovedBoard(
    { board: options.read.board, approval: options.read.approval, status: text },
    {
      repo: `${ref.owner}/${ref.repo}`,
      issue: options.issue,
      approvedSha: options.read.approvedSha,
    },
    options.policy,
    STATUS_CAPS,
  );
  if (!checked.ok) {
    throw new Error(`Refusing to write ${STATUS_FILE}: ${checked.errors.join("; ")}`);
  }
  return writeRevision(github, ref, {
    repositoryId: options.repositoryId,
    issue: options.issue,
    from: options.read.tip,
    parent: options.parent,
    files: {
      [BOARD_FILE]: { sha: options.read.boardBlob },
      [APPROVAL_FILE]: { sha: options.read.approvalBlob },
      [STATUS_FILE]: text,
    },
    message: options.message,
  });
}

/**
 * Publishes an amend: `board` as the approved board's new `board.json` and `status` as its
 * `status.json`, in one commit on top of `read.tip` by compare-and-swap (`writeRevision()`), which
 * keeps the approved `approval.json` blob as it is. `parent` is the tip the step meant to write on,
 * read before any attempt, so a retry after the move keeps its own commit. The commit is the
 * amend's own revision, and the tip it replaced is the one a task's status can name for its runs:
 * `status.json` cannot name the commit it is written in.
 *
 * Both files are checked before anything is written, as the next read will check them: `board` and
 * `status` with `read`'s own `approval.json` (`checkApprovedBoard()`, against `policy`, the default
 * branch's now), and `board` against the approved one (`amendBoardErrors()`), so only the amends the
 * board's own record lists may differ from what was approved. A board that changes nothing but its
 * amend record and its `/plan` mark passes both: a refused comment advances the mark alone. Returns
 * the branch's new tip.
 */
export async function writeAmend(
  github: Octokit,
  ref: RepoRef,
  options: {
    repositoryId: string;
    issue: number;
    read: ApprovedBranch;
    parent: string;
    policy: RepoPolicy;
    board: string;
    status: BuildStatus;
    message: string;
  },
): Promise<string> {
  const text = statusText(options.status);
  const checked = checkApprovedBoard(
    { board: options.board, approval: options.read.approval, status: text },
    {
      repo: `${ref.owner}/${ref.repo}`,
      issue: options.issue,
      approvedSha: options.read.approvedSha,
    },
    options.policy,
    STATUS_CAPS,
  );
  if (!checked.ok) {
    throw new Error(`Refusing to write ${BOARD_FILE}: ${checked.errors.join("; ")}`);
  }
  const drift = amendBoardErrors(options.read.approvedBoard, options.board);
  if (drift.length > 0) {
    throw new Error(`Refusing to write ${BOARD_FILE}: ${drift.join("; ")}`);
  }
  return writeRevision(github, ref, {
    repositoryId: options.repositoryId,
    issue: options.issue,
    from: options.read.tip,
    parent: options.parent,
    files: {
      [BOARD_FILE]: options.board,
      [APPROVAL_FILE]: { sha: options.read.approvalBlob },
      [STATUS_FILE]: text,
    },
    message: options.message,
  });
}
