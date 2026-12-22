/**
 * Reading a repository's guides (`AGENTS.md`, the root's and the nested ones) at one commit,
 * through the GitHub API: one recursive listing of the commit's tree, and one blob for each guide
 * a run may hold. The rules are `guides.ts`'s.
 *
 * Nothing here reads a sandbox or a pull request's head: the caller passes the commit it already
 * trusts, the one it reads its skills at.
 *
 * The log events, all carrying `runId`: at info, `guides-read` with the commit, the paths and the
 * sizes; at warn, `guide-left-out` for each guide the run does not hold, with its path and reason,
 * and for the whole listing when GitHub cut it. A guide's text is never logged.
 */
import { decodeBase64Utf8, type Octokit, type RepoRef } from "./github.ts";
import { type Guide, listGuides } from "./guides.ts";
import { log } from "./log.ts";

/** How many blobs are read at once. */
const READS_AT_ONCE = 5;

/** What `readGuides()` reads. */
export interface GuidesReadInput {
  github: Octokit;
  ref: RepoRef;
  /** The commit the caller already trusts, never a pull request's head. */
  sha: string;
  runId: string;
}

/**
 * The guides at commit `sha`, the root's first. A listing GitHub cuts still gives the guides it
 * holds, with a warning; a request error is thrown, for the step's retry.
 */
export async function readGuides(input: GuidesReadInput): Promise<Guide[]> {
  const { github, ref, sha, runId } = input;
  const { data } = await github.rest.git.getTree({ ...ref, tree_sha: sha, recursive: "1" });
  if (data.truncated === true) {
    log(
      "guide-left-out",
      { runId, at: sha, path: "", reason: "the tree is too large to list whole" },
      "warn",
    );
  }
  const listed = listGuides(data.tree);
  const read = async (guide: (typeof listed)[number]): Promise<Guide> => {
    const { path, bytes } = guide;
    if (guide.sha === null) {
      return { path, bytes, text: null, problem: guide.problem ?? "not a regular file" };
    }
    const blob = await github.rest.git.getBlob({ ...ref, file_sha: guide.sha });
    return { path, bytes, text: decodeBase64Utf8(blob.data.content) };
  };
  const guides: Guide[] = [];
  for (let from = 0; from < listed.length; from += READS_AT_ONCE) {
    guides.push(...(await Promise.all(listed.slice(from, from + READS_AT_ONCE).map(read))));
  }
  const held = guides.filter((guide) => guide.text !== null);
  log("guides-read", {
    runId,
    at: sha,
    paths: held.map((guide) => guide.path),
    sizes: held.map((guide) => guide.bytes),
  });
  for (const guide of guides) {
    if (guide.text !== null) continue;
    log(
      "guide-left-out",
      { runId, at: sha, path: guide.path, bytes: guide.bytes, reason: guide.problem },
      "warn",
    );
  }
  return guides;
}
