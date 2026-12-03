/**
 * The change pipeline: how an agent's sandbox work becomes a commit and a pull request.
 *
 * 1. The sandbox lists its changes against the commit prepare() cloned (`headSha`), not its
 *    HEAD, which the agent or a dependency script can move (`SandboxAgent.changedFiles`).
 * 2. The workflow checks every changed path against the agent's policy (`policyViolations`),
 *    reading any "before" content it needs from GitHub at `headSha`, never from the sandbox.
 * 3. `commitChanges` commits exactly those files on `headSha` through the Git Data API, keeping
 *    modes and symbolic links, so whatever reached main since is never reverted: the pull
 *    request merges it, or conflicts.
 * 4. Nothing is opened when there is no change, or when the default branch already has it.
 *
 * Every entry the commit writes is one the policy saw, so lying to the listing in the sandbox
 * (rewriting its Git objects, say) can only leave a file out, which leaves it as on GitHub.
 */
import { httpStatus, type FileChange, type Octokit, type RepoRef } from "./github.ts";
import type { FileMode, RawDiffEntry } from "./tools.ts";

const FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755", "120000"]);

/** The mode of a changed path, or an error for what the factory does not commit (submodules). */
export function fileMode(entry: RawDiffEntry): FileMode | null {
  if (entry.newMode === null) return null;
  if (!FILE_MODES.has(entry.newMode)) {
    throw new Error(
      `${entry.path} has mode ${entry.newMode}; the factory commits only files and symbolic links.`,
    );
  }
  return entry.newMode as FileMode;
}

/** The paths in `files` that `forbidden` rejects, with `D ` before deleted ones. */
export function policyViolations(
  files: readonly FileChange[],
  forbidden: (path: string) => boolean,
): string[] {
  return files
    .filter((file) => forbidden(file.path))
    .map((file) => (file.contentBase64 === null ? `D ${file.path}` : file.path));
}

/** The paths of `files` for the log, with `D ` before deleted ones and modes that are not 100644. */
export function describeChanges(files: readonly FileChange[]): string[] {
  return files.map((file) => {
    if (file.contentBase64 === null) return `D ${file.path}`;
    return file.mode === "100644" ? file.path : `${file.path} (${file.mode})`;
  });
}

/** An entry of a Git Data API tree. `sha: null` deletes the path. */
export interface TreeEntry {
  path: string;
  mode: FileMode;
  type: "blob";
  sha: string | null;
}

/** The tree entries writing `files`, given the blob SHA of each file that is not deleted. */
export function treeEntries(
  files: readonly FileChange[],
  blobs: ReadonlyMap<string, string>,
): TreeEntry[] {
  return files.map((file) => {
    if (file.contentBase64 === null) {
      return { path: file.path, mode: "100644", type: "blob", sha: null };
    }
    const sha = blobs.get(file.path);
    if (!sha || !file.mode) throw new Error(`No blob for ${file.path}`);
    return { path: file.path, mode: file.mode, type: "blob", sha };
  });
}

export interface Commit {
  sha: string;
  /** The tree entries the commit wrote over its parent's tree. */
  entries: TreeEntry[];
}

/**
 * Commits `files` on top of `base`, or returns null if that changes nothing. Only the listed
 * paths change; every other path keeps its content at `base`. No branch moves.
 */
export async function commitChanges(
  github: Octokit,
  ref: RepoRef,
  options: { base: string; files: readonly FileChange[]; message: string },
): Promise<Commit | null> {
  const blobs = new Map<string, string>();
  for (const file of options.files) {
    if (file.contentBase64 === null) continue;
    const { data } = await github.rest.git.createBlob({
      ...ref,
      content: file.contentBase64,
      encoding: "base64",
    });
    blobs.set(file.path, data.sha);
  }
  const entries = treeEntries(options.files, blobs);
  const { data: parent } = await github.rest.git.getCommit({ ...ref, commit_sha: options.base });
  const { data: tree } = await github.rest.git.createTree({
    ...ref,
    base_tree: parent.tree.sha,
    tree: entries,
  });
  if (tree.sha === parent.tree.sha) return null;
  const { data: commit } = await github.rest.git.createCommit({
    ...ref,
    message: options.message,
    tree: tree.sha,
    parents: [options.base],
  });
  return { sha: commit.sha, entries };
}

/**
 * Whether branch `branch` already has every entry of a commit: writing them over its tree
 * changes nothing. When GitHub refuses the tree (deleting a path the branch no longer has),
 * the answer is no, and the pull request shows what is left.
 */
export async function alreadyOnBranch(
  github: Octokit,
  ref: RepoRef,
  branch: string,
  entries: TreeEntry[],
): Promise<boolean> {
  const { data } = await github.rest.repos.getBranch({ ...ref, branch });
  const head = data.commit.commit.tree.sha;
  try {
    const { data: tree } = await github.rest.git.createTree({
      ...ref,
      base_tree: head,
      tree: entries,
    });
    return tree.sha === head;
  } catch (error) {
    if (httpStatus(error) === 422) return false;
    throw error;
  }
}

/** A commit as GitHub lists it: its author's and committer's accounts, null when none match. */
export interface ListedCommit {
  sha: string;
  author: { login?: string } | null;
  committer: { login?: string } | null;
  commit: { verification?: { verified: boolean } | null };
}

/** The account GitHub names as the committer of the commits it creates and signs itself. */
export const GITHUB_COMMITTER = "web-flow";

/**
 * Whether the App made `commit` through the API: authored by `botLogin`, committed and signed
 * by GitHub. Authorship alone is not enough, because anyone can amend or rebase a commit and
 * keep its author; the committer then becomes them, and the signature is theirs or none.
 */
export function isAppCommit(commit: ListedCommit, botLogin: string): boolean {
  return (
    commit.author?.login === botLogin &&
    commit.committer?.login === GITHUB_COMMITTER &&
    commit.commit.verification?.verified === true
  );
}

/**
 * The commits on a branch that the App did not make (`isAppCommit`), given the commits it holds
 * that the default branch does not (`listed`, of `total`). Commits GitHub did not list count as
 * foreign, so a branch too long to read is never overwritten.
 */
export function foreignCommits(
  listed: readonly ListedCommit[],
  total: number,
  botLogin: string,
): string[] {
  const foreign = listed
    .filter((commit) => !isAppCommit(commit, botLogin))
    .map((commit) => commit.sha);
  if (total > listed.length) foreign.push(`${total - listed.length} commits not listed`);
  return foreign;
}

/** A branch as the factory found it before force-updating it. */
export interface BranchState {
  /** The commit the branch points at, or null if there is no such branch. */
  tip: string | null;
  /** Its commits that are not on the base branch, that the App did not make, and that no merged
   * pull request took. */
  foreign: string[];
}

/**
 * Reads `branch`: where it points, and its commits that are not on `base`, that the App
 * (`botLogin`) did not make, and that no merged pull request from it took (`unmergedSince`). Check this before moving the branch (`moveBranch`, from `tip`).
 */
export async function branchState(
  github: Octokit,
  ref: RepoRef,
  options: { branch: string; base: string; botLogin: string },
): Promise<BranchState> {
  let tip: string;
  try {
    const { data } = await github.rest.git.getRef({ ...ref, ref: `heads/${options.branch}` });
    tip = data.object.sha;
  } catch (error) {
    // 404: no such branch.
    if (httpStatus(error) === 404) return { tip: null, foreign: [] };
    throw error;
  }
  try {
    const { data } = await github.rest.repos.compareCommitsWithBasehead({
      ...ref,
      basehead: `${options.base}...${tip}`,
      per_page: 100,
    });
    const foreign = foreignCommits(data.commits, data.total_commits, options.botLogin);
    if (foreign.length === 0) return { tip, foreign };
    return { tip, foreign: await unmergedSince(github, ref, { ...options, tip, foreign }) };
  } catch (error) {
    // The branch exists, so a 404 means it shares no history with `base`: nothing on it is
    // known to be the App's.
    if (httpStatus(error) === 404) {
      return { tip, foreign: [`${tip} (no history in common with ${options.base})`] };
    }
    throw error;
  }
}

/**
 * `foreign` without the commits a pull request from `branch` into `base` already merged.
 * A squash or rebase merge leaves the branch's own commits off `base`, so a maintainer's
 * commit on a merged fix branch would otherwise block the issue's next fix for good. Only
 * the commits pushed after the latest merged head (`head.sha` when it merged) still count.
 */
async function unmergedSince(
  github: Octokit,
  ref: RepoRef,
  options: { branch: string; base: string; tip: string; foreign: string[] },
): Promise<string[]> {
  const { data: closed } = await github.rest.pulls.list({
    ...ref,
    state: "closed",
    head: `${ref.owner}:${options.branch}`,
    base: options.base,
    sort: "updated",
    direction: "desc",
    per_page: 100,
  });
  const merged = closed
    .filter((pr) => pr.merged_at !== null)
    .sort((a, b) => Date.parse(b.merged_at ?? "") - Date.parse(a.merged_at ?? ""))[0];
  if (!merged) return options.foreign;
  if (merged.head.sha === options.tip) return [];
  try {
    const { data } = await github.rest.repos.compareCommitsWithBasehead({
      ...ref,
      basehead: `${merged.head.sha}...${options.tip}`,
      per_page: 100,
    });
    return withoutMerged(options.foreign, data.commits, data.total_commits);
  } catch (error) {
    // 404: the merged head is gone (garbage-collected after a force-push); nothing is known.
    if (httpStatus(error) === 404) return options.foreign;
    throw error;
  }
}

/**
 * The entries of `foreign` (from `branchState`) that are among `sinceMerge`, the commits the
 * branch holds that a merged pull request's head did not (`total` in all). Entries that are not
 * commits (the count of unlisted ones) stay. When GitHub did not list every commit since the
 * merge, nothing is dropped.
 */
export function withoutMerged(
  foreign: readonly string[],
  sinceMerge: readonly { sha: string }[],
  total: number,
): string[] {
  if (total > sinceMerge.length) return [...foreign];
  const unmerged = new Set(sinceMerge.map((commit) => commit.sha));
  return foreign.filter((entry) => !/^[0-9a-f]{40}$/.test(entry) || unmerged.has(entry));
}

/** Points `branch` at `sha`, creating it or force-updating it. */
export async function forceBranch(
  github: Octokit,
  ref: RepoRef,
  branch: string,
  sha: string,
): Promise<void> {
  try {
    await github.rest.git.updateRef({ ...ref, ref: `heads/${branch}`, sha, force: true });
  } catch (error) {
    // 422: no such branch yet.
    if (httpStatus(error) !== 422 && httpStatus(error) !== 404) throw error;
    await github.rest.git.createRef({ ...ref, ref: `refs/heads/${branch}`, sha });
  }
}

/** The object id that, as a ref's old value, says the ref does not exist yet. */
const NO_REF = "0".repeat(40);

/**
 * Points `branch` at `to`, but only if it still points at `from` (null: only if it does not
 * exist), so a push made since `from` was read is never dropped. Throws when the branch moved;
 * read it again (`branchState`) before retrying. `repositoryId` is the repository's node id.
 */
export async function moveBranch(
  github: Octokit,
  options: { repositoryId: string; branch: string; from: string | null; to: string },
): Promise<void> {
  // REST cannot compare and swap a ref; GraphQL's updateRefs can, atomically.
  await github.graphql(
    `mutation ($repositoryId: ID!, $refUpdates: [RefUpdate!]!) {
      updateRefs(input: { repositoryId: $repositoryId, refUpdates: $refUpdates }) {
        clientMutationId
      }
    }`,
    {
      repositoryId: options.repositoryId,
      refUpdates: [
        {
          name: `refs/heads/${options.branch}`,
          beforeOid: options.from ?? NO_REF,
          afterOid: options.to,
          force: true,
        },
      ],
    },
  );
}

/** Opens a pull request from `head` into `base`, or updates the title and body of the open one. */
export async function openOrUpdatePullRequest(
  github: Octokit,
  ref: RepoRef,
  options: { head: string; base: string; title: string; body: string },
): Promise<{ number: number; node_id: string; html_url: string }> {
  const { data: open } = await github.rest.pulls.list({
    ...ref,
    state: "open",
    head: `${ref.owner}:${options.head}`,
    base: options.base,
  });
  const existing = open[0];
  const { data } = existing
    ? await github.rest.pulls.update({
        ...ref,
        pull_number: existing.number,
        title: options.title,
        body: options.body,
      })
    : await github.rest.pulls.create({ ...ref, ...options });
  return { number: data.number, node_id: data.node_id, html_url: data.html_url };
}
