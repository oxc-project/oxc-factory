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

/**
 * Starts the error for a path the factory does not commit. Errors cross RPC from the sandbox's
 * Durable Object as plain `Error`s, so a Workflow tells this one from a transient failure by
 * its message (`isUnsupportedModeError`) and fails without retrying.
 */
const UNSUPPORTED_MODE = "Unsupported change:";

/**
 * The mode of a changed path: its new mode, or for a deleted path the mode it had. Throws for
 * what the factory does not commit: submodules (gitlinks), added, changed or deleted.
 */
export function fileMode(entry: RawDiffEntry): FileMode {
  for (const mode of [entry.oldMode, entry.newMode]) {
    if (mode !== null && !FILE_MODES.has(mode)) {
      throw new Error(
        `${UNSUPPORTED_MODE} ${entry.path} has mode ${mode}; the factory commits only files and symbolic links.`,
      );
    }
  }
  const mode = entry.newMode ?? entry.oldMode;
  if (mode === null) throw new Error(`${UNSUPPORTED_MODE} ${entry.path} has no mode.`);
  return mode as FileMode;
}

/** Whether `error` is `fileMode`'s refusal, which no retry changes. */
export function isUnsupportedModeError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(UNSUPPORTED_MODE);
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
      return { path: file.path, mode: file.mode, type: "blob", sha: null };
    }
    const sha = blobs.get(file.path);
    if (!sha) throw new Error(`No blob for ${file.path}`);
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

/** Points `branch` at `sha`, creating it or force-updating it. */
export async function forceBranch(
  github: Octokit,
  ref: RepoRef,
  branch: string,
  sha: string,
): Promise<void> {
  try {
    await github.rest.git.getRef({ ...ref, ref: `heads/${branch}` });
  } catch (error) {
    if (httpStatus(error) !== 404) throw error;
    await github.rest.git.createRef({ ...ref, ref: `refs/heads/${branch}`, sha });
    return;
  }
  // Any error here is real (a protected branch, say), not a missing branch.
  await github.rest.git.updateRef({ ...ref, ref: `heads/${branch}`, sha, force: true });
}

/** Who opened a pull request, as `pulls.list` reports it; `null` for a deleted account. */
export interface PullRequestAuthor {
  user: { login: string } | null;
}

/**
 * Which open pull request from the factory's branch a run may update: the App's own, unless
 * anyone else has one open from that branch (`theirs`), which the run must leave alone. A pull
 * request with no author (a deleted account) counts as someone else's.
 */
export function choosePullRequest<P extends PullRequestAuthor>(
  open: readonly P[],
  botLogin: string,
): { kind: "theirs"; pull: P } | { kind: "ours"; pull: P } | { kind: "none" } {
  const theirs = open.find((pull) => pull.user?.login !== botLogin);
  if (theirs) return { kind: "theirs", pull: theirs };
  const ours = open[0];
  return ours ? { kind: "ours", pull: ours } : { kind: "none" };
}

export type PullRequestOutcome =
  | { status: "opened" | "updated"; number: number; node_id: string; html_url: string }
  | { status: "human-pr"; url: string };

/**
 * Moves `head` (through `moveHead`) and opens a pull request from it into `base`, or updates
 * the App's open one from it: its title, its body, and its base, in case someone retargeted
 * it. Looking it up by `base` would miss a retargeted one, and creating a second pull request
 * from the same head fails.
 *
 * Someone else's open pull request from `head` is theirs: moving the branch would replace their
 * head and updating would retitle it, and the review agent would judge the App's change by their
 * authorship. So it returns `human-pr` for it, before moving the branch, and again before any
 * update if one was opened while the branch moved. REST has no compare-and-swap across the two,
 * so a pull request opened in that window can still see the move, but never a retitle.
 */
export async function openOrUpdatePullRequest(
  github: Octokit,
  ref: RepoRef,
  options: {
    head: string;
    base: string;
    title: string;
    body: string;
    botLogin: string;
    moveHead: () => Promise<void>;
  },
): Promise<PullRequestOutcome> {
  const { head, base, title, body, botLogin, moveHead } = options;
  const choose = async () => {
    const { data: open } = await github.rest.pulls.list({
      ...ref,
      state: "open",
      head: `${ref.owner}:${head}`,
    });
    return choosePullRequest(open, botLogin);
  };
  const before = await choose();
  if (before.kind === "theirs") return { status: "human-pr", url: before.pull.html_url };
  await moveHead();
  const choice = await choose();
  if (choice.kind === "theirs") return { status: "human-pr", url: choice.pull.html_url };
  const { data } =
    choice.kind === "ours"
      ? await github.rest.pulls.update({
          ...ref,
          pull_number: choice.pull.number,
          title,
          body,
          base,
        })
      : await github.rest.pulls.create({ ...ref, head, base, title, body });
  return {
    status: choice.kind === "ours" ? "updated" : "opened",
    number: data.number,
    node_id: data.node_id,
    html_url: data.html_url,
  };
}
