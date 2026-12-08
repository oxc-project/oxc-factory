/**
 * Recreating a rebased history through the Git Data API.
 *
 * A rebase run reads the commits its sandbox produced, each with the files it changed, base64
 * contents included (`SandboxAgent.commitHistory`), and turns them into a plan here
 * (`commitPlan`). The pipeline (`recreateCommits`) then writes the plan on GitHub, one commit
 * at a time: the commit's blobs, a tree over the previous commit's tree, then the commit on
 * the previous one, the first on the default head the run rebased onto, so whatever reached the
 * default branch since is never reverted. Each commit keeps its author, author date and message,
 * so the pull request keeps both its history and the diff its review saw, and the head commit
 * alone carries the rebase trailer (`src/rebase/marker.ts`), which the review agent matches
 * against its own record of the rebase. No branch moves here; the caller does, and only by
 * compare-and-swap from the head it read.
 *
 * The plan is pure and refuses a history it cannot express exactly, because a recreation that
 * differs from the history the sandbox verified is not that history: a merge commit, a chain
 * that does not run parent by parent from the default head, or a change the factory does not
 * commit (`fileMode` in `src/changes.ts`, which refuses a submodule among the rest).
 */
import { fileMode, treeEntries } from "../changes.ts";
import type { FileChange, Octokit, RepoRef } from "../github.ts";
import type { RawDiffEntry } from "../tools.ts";
import { withRebaseTrailer } from "./marker.ts";

/** A commit's author, as the sandbox read it and the recreation keeps it. */
export interface CommitAuthor {
  name: string;
  email: string;
  /** The author date, ISO 8601: as git's `%aI` prints it and the Git Data API takes it back. */
  date: string;
}

/** One path a commit of the history changed: git's raw diff entry, with the content read. */
export interface HistoryFile extends RawDiffEntry {
  /**
   * The path's content at the commit, base64 (a symbolic link's target); null when the commit
   * deleted the path, and for a change the factory does not commit, whose mode the plan refuses.
   */
  contentBase64: string | null;
}

/** One commit between the base and HEAD, as `SandboxAgent.commitHistory()` reads it. */
export interface HistoryCommit {
  /** The commit's sha in the rebased history. */
  sha: string;
  /** Its parents, first parent first; a merge commit has more than one. */
  parents: readonly string[];
  author: CommitAuthor;
  /** The commit's message as it is; the trailer is not part of it yet. */
  message: string;
  /** The paths it changed against its first parent. */
  files: readonly HistoryFile[];
}

/** One commit of the plan: what `recreateCommits` creates for it. */
export interface PlannedCommit {
  /** The commit's message; the head commit's names the rebase run. */
  message: string;
  author: CommitAuthor;
  /** The files it writes over its parent's tree, as the Git Data API takes them. */
  files: readonly FileChange[];
}

/** What recreating a rebased history takes: the base it runs from, and the commits in order. */
export interface CommitPlan {
  /** The default head the run rebased onto: the first recreated commit's parent. */
  base: string;
  /** The commits to recreate, oldest first, the head commit last. */
  commits: readonly PlannedCommit[];
}

/**
 * The `FileChange` writing `file`: its mode, by `fileMode`, which throws for a submodule or any
 * other change the factory does not commit; and the flag the policy checks read, for a path
 * that was a symbolic link and no longer is.
 */
function toFileChange(file: HistoryFile): FileChange {
  const mode = fileMode(file);
  const wasLink = file.oldMode === "120000" && mode !== "120000" ? { wasLink: true as const } : {};
  return file.newMode === null || file.blob === null
    ? { path: file.path, contentBase64: null, mode }
    : { path: file.path, contentBase64: file.contentBase64, mode, ...wasLink };
}

/**
 * The plan for recreating `history`, the commits a rebase produced in its sandbox, on
 * `options.base`, the default head the run rebased onto, with the head commit's message ending
 * in the trailer naming `options.runId`.
 *
 * Refuses a history it cannot express exactly:
 *
 * - a commit with other than one parent (a merge commit, or a root): the pipeline writes every
 *   commit on the previous one, the first on the base, so a history that does not run that
 *   way, parent by parent from the base, is refused;
 * - a change the factory does not commit (`toFileChange`, through `fileMode`): a submodule, or
 *   any mode but a file, an executable or a symbolic link.
 */
export function commitPlan(
  history: readonly HistoryCommit[],
  options: { base: string; runId: string },
): CommitPlan {
  const commits: PlannedCommit[] = history.map((commit, index) => {
    const parent = commit.parents.length === 1 ? commit.parents[0] : null;
    const expected = index === 0 ? options.base : history[index - 1].sha;
    if (parent === null) {
      throw new Error(
        `Cannot recreate ${commit.sha}: it has ${commit.parents.length} parents, and the factory recreates a linear history only.`,
      );
    }
    if (parent !== expected) {
      throw new Error(`Cannot recreate ${commit.sha}: it sits on ${parent}, not on ${expected}.`);
    }
    return {
      message:
        index === history.length - 1
          ? withRebaseTrailer(commit.message, options.runId)
          : commit.message,
      author: commit.author,
      files: commit.files.map(toFileChange),
    };
  });
  return { base: options.base, commits };
}

/**
 * Writes `plan` through the Git Data API, and returns the recreated commits, oldest first, so
 * the last is the rebased head. Each commit's blobs go first, then a tree over the previous
 * commit's tree (the plan's base for the first), then the commit itself on the previous one,
 * keeping the commit's author, author date and message. The committer is left out for GitHub
 * to fill in, which is why nothing may trust it (`src/rebase/marker.ts`).
 */
export async function recreateCommits(
  github: Octokit,
  ref: RepoRef,
  plan: CommitPlan,
): Promise<string[]> {
  if (plan.commits.length === 0) return [];
  const { data: base } = await github.rest.git.getCommit({ ...ref, commit_sha: plan.base });
  let parent = { sha: plan.base, tree: base.tree.sha };
  const shas: string[] = [];
  for (const commit of plan.commits) {
    const blobs = new Map<string, string>();
    for (const file of commit.files) {
      if (file.contentBase64 === null) continue;
      const { data } = await github.rest.git.createBlob({
        ...ref,
        content: file.contentBase64,
        encoding: "base64",
      });
      blobs.set(file.path, data.sha);
    }
    const { data: tree } = await github.rest.git.createTree({
      ...ref,
      base_tree: parent.tree,
      tree: treeEntries(commit.files, blobs),
    });
    const { data: created } = await github.rest.git.createCommit({
      ...ref,
      message: commit.message,
      tree: tree.sha,
      parents: [parent.sha],
      author: {
        name: commit.author.name,
        email: commit.author.email,
        date: commit.author.date,
      },
    });
    shas.push(created.sha);
    parent = { sha: created.sha, tree: created.tree.sha };
  }
  return shas;
}
