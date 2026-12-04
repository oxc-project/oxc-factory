/**
 * The board branch, `factory/plan-<n>`: a history of board revisions only. Each revision is a
 * commit whose tree holds `board.json` alone (plus `approval.json` once approved); the first has
 * no parent, and each later one has the previous tip as its only parent. With no `.github/` in
 * any tree, a push to it runs no workflow, and with no history in common with the default branch,
 * no pull request can merge it.
 */
import { branchTip, isAppCommit, moveBranch, type ListedCommit } from "../changes.ts";
import { decodeBase64Utf8, type Octokit, type RepoRef } from "../github.ts";
import { APPROVAL_FILE, BOARD_FILE } from "./board.ts";

/** The board branch of direction issue `issue`. */
export function planBranch(issue: number): string {
  return `factory/plan-${issue}`;
}

/** Most revisions read from a board branch; a longer history is refused, not partly trusted. */
export const MAX_REVISIONS = 100;

/**
 * Why the board branch's history, as GitHub lists it from the tip (`commits`, newest first), is
 * not the App's own board history, or null if it is: every commit is the App's (`isAppCommit`),
 * each has the next one as its only parent, and the oldest has none. A history that may be
 * longer than the list (`complete` false) is refused.
 */
export function boardHistoryProblem(
  commits: readonly ListedCommit[],
  botLogin: string,
  complete: boolean,
): string | null {
  if (commits.length === 0) return "the branch lists no commits";
  for (const [index, commit] of commits.entries()) {
    if (!isAppCommit(commit, botLogin)) return `${commit.sha} is not a commit the factory made`;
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
  | { tip: string; problem: null; board: string | null; approved: boolean };

/**
 * Reads the board branch: its tip, whether its history is the App's own
 * (`boardHistoryProblem`), and the `board.json` at the tip.
 */
export async function readBoardBranch(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  botLogin: string,
): Promise<BoardBranch> {
  const tip = await branchTip(github, ref, planBranch(issue));
  if (tip === null) return { tip: null };
  const { data: commits } = await github.rest.repos.listCommits({
    ...ref,
    sha: tip,
    per_page: MAX_REVISIONS,
  });
  // The list starts at the tip only if no push came between the two reads.
  if (commits[0]?.sha !== tip) throw new Error(`${planBranch(issue)} moved while it was read`);
  const problem = boardHistoryProblem(commits, botLogin, commits.length < MAX_REVISIONS);
  if (problem) return { tip, problem };
  const files = await treeFiles(github, ref, tip);
  return {
    tip,
    problem: null,
    board: files.has(BOARD_FILE) ? await blobText(github, ref, files.get(BOARD_FILE)!) : null,
    approved: files.has(APPROVAL_FILE),
  };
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
