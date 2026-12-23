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
import { isOwnLogin, type OwnLogins } from "./app-logins.ts";
import { httpStatus, type FileChange, type Octokit, type RepoRef } from "./github.ts";
import { isLinkChange, type PathChange } from "./protected.ts";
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

/** The paths in `entries` that `fileMode` refuses: submodules and anything else not a file. */
export function unsupportedPaths(entries: readonly RawDiffEntry[]): string[] {
  return entries
    .filter((entry) =>
      [entry.oldMode, entry.newMode].some((mode) => mode !== null && !FILE_MODES.has(mode)),
    )
    .map((entry) => entry.path);
}

/** Whether `error` is `fileMode`'s refusal, which no retry changes. */
export function isUnsupportedModeError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(UNSUPPORTED_MODE);
}

/** Whether `file` writes, removes or replaces a symbolic link: `isLinkChange` for a `FileChange`. */
export function isLinkFileChange(file: FileChange): boolean {
  return file.wasLink === true || isLinkChange(file.mode);
}

/** The paths in `files` that `forbidden` rejects, with `D ` before deleted ones. */
export function policyViolations(
  files: readonly FileChange[],
  forbidden: (change: PathChange) => boolean,
): string[] {
  return files
    .filter((file) => forbidden({ path: file.path, link: isLinkFileChange(file) }))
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

/** Where a run moved its branch: from `from` (null: the branch did not exist) to `to`. */
export interface HeadMove {
  from: string | null;
  to: string;
}

/** The object id that, as a ref's old value, says the ref does not exist, and as its new value
 * deletes it. */
export const NO_REF = "0".repeat(40);

/** The `refUpdates` entry that moves `branch` from `from` to `to`; null means no branch. */
export function refUpdate(branch: string, from: string | null, to: string | null) {
  return {
    name: `refs/heads/${branch}`,
    beforeOid: from ?? NO_REF,
    afterOid: to ?? NO_REF,
    force: true,
  };
}

/**
 * Points `branch` at `to` (null: deletes it), but only if it still points at `from` (null: only
 * if it does not exist), so a push made since `from` was read is never dropped. Throws when the
 * branch moved; read it again before retrying. `repositoryId` is the repository's node id.
 */
export async function moveBranch(
  github: Octokit,
  options: { repositoryId: string; branch: string; from: string | null; to: string | null },
): Promise<void> {
  // REST cannot compare and swap a ref; GraphQL's updateRefs can, atomically. It was once
  // behind the update-refs preview; the header is ignored where it no longer is.
  await github.graphql(
    `mutation ($repositoryId: ID!, $refUpdates: [RefUpdate!]!) {
      updateRefs(input: { repositoryId: $repositoryId, refUpdates: $refUpdates }) {
        clientMutationId
      }
    }`,
    {
      headers: { accept: "application/vnd.github.update-refs-preview+json" },
      repositoryId: options.repositoryId,
      refUpdates: [refUpdate(options.branch, options.from, options.to)],
    },
  );
}

/** A commit as GitHub lists it: its author's and committer's accounts, null when none match. */
export interface ListedCommit {
  sha: string;
  author: { login?: string } | null;
  committer: { login?: string } | null;
  commit: { verification?: { verified: boolean } | null };
  parents?: readonly { sha: string }[];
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
 * Whether `commit` may be a merge GitHub made of the default branch into the branch, as the
 * "Update branch" button does: committed and signed by GitHub, with two parents, the second on
 * the default branch (not among `listed`, the commits the branch holds that it does not). The
 * conflict editor makes the same kind of commit, with whatever its resolution holds, so such a
 * merge counts only once `contentFreeMerges` proves it brings nothing of its own.
 */
function isBaseMergeCandidate(commit: ListedCommit, listed: ReadonlySet<string>): boolean {
  const parents = commit.parents ?? [];
  return (
    parents.length === 2 &&
    !listed.has(parents[1]!.sha) &&
    commit.committer?.login === GITHUB_COMMITTER &&
    commit.commit.verification?.verified === true
  );
}

/** The merges among `listed` that `contentFreeMerges` must check: `[sha, ours, theirs]`. */
export function baseMergeCandidates(listed: readonly ListedCommit[]): [string, string, string][] {
  const shas = new Set(listed.map((commit) => commit.sha));
  return listed
    .filter((commit) => isBaseMergeCandidate(commit, shas))
    .map((commit) => [commit.sha, commit.parents![0]!.sha, commit.parents![1]!.sha]);
}

/**
 * Whether `commit` is one the factory's App (any of `own`, the current one or a former one) or a
 * tolerated bot made through the API: `isAppCommit()` for each login. A formatter bot's commit on
 * a build or bump-deps branch is not someone else's.
 */
function isToleratedCommit(
  commit: ListedCommit,
  own: OwnLogins,
  formatterBots: readonly string[],
): boolean {
  return [...own, ...formatterBots].some((login) => isAppCommit(commit, login));
}

/**
 * The commits on a branch that neither the App nor a tolerated bot (`formatterBots`) made, given
 * the commits it holds that the default branch does not (`listed`, of `total`). A merge of the
 * default branch into it does not count if it is in `contentFree` (from
 * `contentFreeMerges`). Commits GitHub did not list count as foreign, so a branch too long to
 * read is never overwritten.
 */
export function foreignCommits(
  listed: readonly ListedCommit[],
  total: number,
  own: OwnLogins,
  formatterBots: readonly string[] = [],
  contentFree: ReadonlySet<string> = new Set(),
): string[] {
  const shas = new Set(listed.map((commit) => commit.sha));
  const foreign = listed
    .filter(
      (commit) =>
        !isToleratedCommit(commit, own, formatterBots) &&
        !(isBaseMergeCandidate(commit, shas) && contentFree.has(commit.sha)),
    )
    .map((commit) => commit.sha);
  if (total > listed.length) foreign.push(`${total - listed.length} commits not listed`);
  return foreign;
}

/** The paths a compare changed (both names of a rename), or null if it may not list them all. */
export type ChangedPaths = ReadonlySet<string> | null;

/**
 * Whether a merge holds only what its parents hold, from the paths each side changed since their
 * merge base (`ours`, `theirs`) and the paths where the merge differs from each parent
 * (`fromOurs`, `fromTheirs`). With no path changed on both sides, an automatic merge takes each
 * path from the side that changed it; the merge matches that if it differs from ours only where
 * theirs changed, and from theirs only where ours changed. A path both sides changed cannot be
 * checked without merging its content, so it, or a list that may be incomplete, proves nothing.
 */
export function isContentFreeMerge(changed: {
  ours: ChangedPaths;
  theirs: ChangedPaths;
  fromOurs: ChangedPaths;
  fromTheirs: ChangedPaths;
}): boolean {
  const { ours, theirs, fromOurs, fromTheirs } = changed;
  if (!ours || !theirs || !fromOurs || !fromTheirs) return false;
  return (
    [...ours].every((path) => !theirs.has(path)) &&
    [...fromOurs].every((path) => theirs.has(path)) &&
    [...fromTheirs].every((path) => ours.has(path))
  );
}

/** GitHub lists at most this many files in a compare. */
const COMPARE_FILE_LIMIT = 300;

/** The paths `base...head` changed, or null if GitHub may not list them all or cannot compare. */
async function changedPaths(
  github: Octokit,
  ref: RepoRef,
  base: string,
  head: string,
): Promise<ChangedPaths> {
  let files: readonly { filename: string; previous_filename?: string }[] | undefined;
  try {
    ({
      data: { files },
    } = await github.rest.repos.compareCommitsWithBasehead({
      ...ref,
      basehead: `${base}...${head}`,
      per_page: 1,
    }));
  } catch (error) {
    if (httpStatus(error) === 404) return null;
    throw error;
  }
  if (!files || files.length >= COMPARE_FILE_LIMIT) return null;
  return new Set(
    files.flatMap((file) =>
      file.previous_filename ? [file.filename, file.previous_filename] : [file.filename],
    ),
  );
}

/**
 * The merges among `candidates` (from `baseMergeCandidates`) that `isContentFreeMerge` proves
 * bring nothing but their parents' content: four compares each.
 */
export async function contentFreeMerges(
  github: Octokit,
  ref: RepoRef,
  candidates: readonly [string, string, string][],
): Promise<Set<string>> {
  const proven = new Set<string>();
  for (const [sha, ours, theirs] of candidates) {
    const [oursChanged, theirsChanged, fromOurs, fromTheirs] = await Promise.all([
      changedPaths(github, ref, theirs, ours),
      changedPaths(github, ref, ours, theirs),
      changedPaths(github, ref, ours, sha),
      changedPaths(github, ref, theirs, sha),
    ]);
    if (isContentFreeMerge({ ours: oursChanged, theirs: theirsChanged, fromOurs, fromTheirs })) {
      proven.add(sha);
    }
  }
  return proven;
}

/** A branch as the factory found it before force-updating it. */
export interface BranchState {
  /** The commit the branch points at, or null if there is no such branch. */
  tip: string | null;
  /** Its commits that are not on the base branch, that neither the App nor a tolerated bot made,
   * and that no merged pull request took. */
  foreign: string[];
}

/**
 * Reads `branch`: where it points, and its commits that are not on `base`, that neither the App
 * (any of `ownLogins`) nor a tolerated bot (`formatterBots`) made, and that no merged pull request from
 * it took (`unmergedSince`). Check this before moving the branch (`moveBranch`, from `tip`).
 */
export async function branchState(
  github: Octokit,
  ref: RepoRef,
  options: {
    branch: string;
    base: string;
    ownLogins: OwnLogins;
    /** Bots whose commits the branch tolerates beside the App's, such as a formatter bot's. */
    formatterBots?: readonly string[];
  },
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
  let foreign: string[];
  try {
    const { data } = await github.rest.repos.compareCommitsWithBasehead({
      ...ref,
      basehead: `${options.base}...${tip}`,
      per_page: 100,
    });
    const contentFree = await contentFreeMerges(github, ref, baseMergeCandidates(data.commits));
    foreign = foreignCommits(
      data.commits,
      data.total_commits,
      options.ownLogins,
      options.formatterBots ?? [],
      contentFree,
    );
  } catch (error) {
    // The branch exists, so a 404 means it shares no history with `base`: nothing on it is
    // known to be the App's.
    if (httpStatus(error) === 404) {
      return { tip, foreign: [`${tip} (no history in common with ${options.base})`] };
    }
    throw error;
  }
  if (foreign.length === 0) return { tip, foreign };
  return { tip, foreign: await unmergedSince(github, ref, { ...options, tip, foreign }) };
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
  options: {
    branch: string;
    base: string;
    ownLogins: OwnLogins;
    formatterBots?: readonly string[];
    tip: string;
    foreign: string[];
  },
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
    return withoutMerged(
      options.foreign,
      data.commits,
      data.total_commits,
      options.ownLogins,
      options.formatterBots ?? [],
    );
  } catch (error) {
    // 404: the merged head is gone (garbage-collected after a force-push); nothing is known.
    if (httpStatus(error) === 404) return options.foreign;
    throw error;
  }
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/**
 * What remains of `foreign` (from `branchState`) once a merged pull request took its head's
 * commits: the commits of `sinceMerge`, those the branch holds that the merged head did not
 * (`total` in all), that neither the App nor a tolerated bot made and that `foreign` lists.
 * When `foreign` also counts unlisted commits, every commit of `sinceMerge` they did not make
 * stays, listed or not. When GitHub did not list every commit since the merge, nothing is dropped.
 */
export function withoutMerged(
  foreign: readonly string[],
  sinceMerge: readonly ListedCommit[],
  total: number,
  own: OwnLogins,
  formatterBots: readonly string[] = [],
): string[] {
  if (total > sinceMerge.length) return [...foreign];
  const partial = foreign.some((entry) => !COMMIT_SHA.test(entry));
  const listed = new Set(foreign);
  return sinceMerge
    .filter(
      (commit) =>
        !isToleratedCommit(commit, own, formatterBots) && (partial || listed.has(commit.sha)),
    )
    .map((commit) => commit.sha);
}

/** Where `branch` points, or null if there is no such branch. */
export async function branchTip(
  github: Octokit,
  ref: RepoRef,
  branch: string,
): Promise<string | null> {
  try {
    const { data } = await github.rest.git.getRef({ ...ref, ref: `heads/${branch}` });
    return data.object.sha;
  } catch (error) {
    if (httpStatus(error) === 404) return null;
    throw error;
  }
}

/**
 * Points `branch` at `sha` from `from`, the tip `branchState` read (null: creates it), and
 * returns the move. `from` is exact: a push since the read fails the move, and a retry reads
 * that push.
 */
export async function forceBranch(
  github: Octokit,
  options: { repositoryId: string; branch: string; from: string | null; sha: string },
): Promise<HeadMove> {
  const { from, sha } = options;
  if (from !== sha) await moveBranch(github, { ...options, from, to: sha });
  return { from, to: sha };
}

/** What undoing a move does, given the branch's tip now (`current`, null: it is gone). */
export type RestorePlan =
  | { kind: "update"; sha: string }
  | { kind: "delete" }
  | { kind: "leave"; reason: "moved" | "gone" | "unchanged" };

/**
 * How to undo `move`: back to `from`, or delete the branch if the move created it, but only
 * while the branch still points at the App's commit (`to`). A branch that moved since (`moved`)
 * holds someone's push, and one that is gone (`gone`) was deleted by someone: both are left as
 * they are.
 */
export function restorePlan(current: string | null, move: HeadMove): RestorePlan {
  if (move.from === move.to) return { kind: "leave", reason: "unchanged" };
  if (current === null) return { kind: "leave", reason: "gone" };
  if (current !== move.to) return { kind: "leave", reason: "moved" };
  return move.from === null ? { kind: "delete" } : { kind: "update", sha: move.from };
}

/** How an undone move ended: the plan's kind, or `left-<reason>`. */
export type RestoreOutcome = "restored" | "deleted" | "left-moved" | "left-gone" | "left-unchanged";

/**
 * Undoes `move` on `branch` with a compare-and-swap from `move.to` (`moveBranch`): back to
 * `move.from`, or deleting the branch if the move created it. When the swap is refused, the
 * branch is read again: if it no longer points at the App's commit, someone pushed to it or
 * deleted it, and it is left as they made it (`restorePlan`); otherwise the refusal is real and
 * is thrown.
 */
export async function restoreBranch(
  github: Octokit,
  ref: RepoRef,
  options: { repositoryId: string; branch: string; move: HeadMove },
): Promise<RestoreOutcome> {
  const { repositoryId, branch, move } = options;
  const plan = restorePlan(move.to, move);
  if (plan.kind === "leave") return `left-${plan.reason}`;
  try {
    await moveBranch(github, { repositoryId, branch, from: move.to, to: move.from });
    return plan.kind === "delete" ? "deleted" : "restored";
  } catch (error) {
    const outcome = refusedRestoreOutcome(await branchTip(github, ref, branch), move);
    if (outcome === null) throw error;
    return outcome;
  }
}

/**
 * What a refused restore of `move` (`restoreBranch`) did, from the branch's tip read after the
 * refusal (`current`, null: gone): at `move.from` already, the restore took effect and only its
 * answer was lost; away from the App's commit, someone moved or deleted the branch
 * (`left-moved`, `left-gone`); still at the App's commit, the refusal was real (null).
 */
export function refusedRestoreOutcome(
  current: string | null,
  move: HeadMove,
): RestoreOutcome | null {
  if (current === move.from) return current === null ? "deleted" : "restored";
  const plan = restorePlan(current, move);
  return plan.kind === "leave" ? `left-${plan.reason}` : null;
}

/** Who opened a pull request, as `pulls.list` reports it; `null` for a deleted account. */
export interface PullRequestAuthor {
  user: { login: string } | null;
}

/**
 * Which open pull request from the factory's branch a run may update: the App's own (the current
 * App's or a former App's, `own`), unless anyone else has one open from that branch (`theirs`),
 * which the run must leave alone. A pull request with no author (a deleted account) counts as
 * someone else's.
 */
export function choosePullRequest<P extends PullRequestAuthor>(
  open: readonly P[],
  own: OwnLogins,
): { kind: "theirs"; pull: P } | { kind: "ours"; pull: P } | { kind: "none" } {
  const theirs = open.find((pull) => !isOwnLogin(own, pull.user?.login));
  if (theirs) return { kind: "theirs", pull: theirs };
  const ours = open[0];
  return ours ? { kind: "ours", pull: ours } : { kind: "none" };
}

/**
 * Whether the factory's App opened `pull`, the current App's or a former one's: `choosePullRequest()`'s
 * own check for one pull request. A pull request the App opened itself (a build's, a triage fix's)
 * is the factory's, and gets a status comment; a person's is theirs, and gets none (Q9 a).
 */
export function factoryPullRequest<P extends PullRequestAuthor>(pull: P, own: OwnLogins): boolean {
  return choosePullRequest([pull], own).kind === "ours";
}

/** How undoing a move ended, or `failed: <error>` when the restore itself threw. */
export type RestoreResult = RestoreOutcome | `failed: ${string}`;

/** Runs `restore`, turning a throw into `failed: <its message>`. */
async function tryRestore(restore: () => Promise<RestoreOutcome>): Promise<RestoreResult> {
  try {
    return await restore();
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export type PullRequestOutcome =
  | { status: "opened" | "updated"; number: number; node_id: string; html_url: string }
  | { status: "human-pr"; url: string; restore?: RestoreResult };

/**
 * Moves `head` (through `moveHead`) and opens a pull request from it into `base`, or updates
 * the App's open one from it: its title, its body, and its base, in case someone retargeted
 * it. Looking it up by `base` would miss a retargeted one, and creating a second pull request
 * from the same head fails.
 *
 * Someone else's open pull request from `head` is theirs: moving the branch would put the App's
 * commit on their pull request, and updating would retitle it. So it returns `human-pr` for it
 * before moving the branch. One opened while the branch moved is found by a second check, before
 * any update; then the move is undone (`restoreHead`), and `restore` reports how. The restore
 * is best effort: it leaves a branch someone pushed to or deleted since, and it can fail, and in
 * those cases the App's commit stays on their pull request for a person to remove. A failed
 * restore is reported as `failed: <error>`, not thrown: a retry would find their pull request
 * before moving and no longer know the tip to restore.
 *
 * For the same reason, when anything after the move throws, the move is undone first and the
 * error is thrown after it, so the retry starts from the branch as it was.
 */
export async function openOrUpdatePullRequest(
  github: Octokit,
  ref: RepoRef,
  options: {
    head: string;
    base: string;
    title: string;
    body: string;
    ownLogins: OwnLogins;
    moveHead: () => Promise<HeadMove>;
    restoreHead: (move: HeadMove) => Promise<RestoreOutcome>;
  },
): Promise<PullRequestOutcome> {
  const { head, base, title, body, ownLogins, moveHead, restoreHead } = options;
  const choose = async () => {
    const { data: open } = await github.rest.pulls.list({
      ...ref,
      state: "open",
      head: `${ref.owner}:${head}`,
    });
    return choosePullRequest(open, ownLogins);
  };
  const before = await choose();
  if (before.kind === "theirs") return { status: "human-pr", url: before.pull.html_url };
  const move = await moveHead();
  try {
    const choice = await choose();
    if (choice.kind === "theirs") {
      const restore = await tryRestore(() => restoreHead(move));
      return { status: "human-pr", url: choice.pull.html_url, restore };
    }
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
  } catch (error) {
    await tryRestore(() => restoreHead(move));
    throw error;
  }
}
