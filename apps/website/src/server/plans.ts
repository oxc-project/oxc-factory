/**
 * The board page's server function. It reads a plan board from GitHub without credentials, as
 * any git client would: the branch's tip from the repository's ref advertisement, then each file
 * at that commit from raw.githubusercontent.com, so all three come from the same commit.
 */
import { notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { PLAN_REPO, boardBranch, boardView, findRef, parseIssue } from "../plan-board.ts";

const USER_AGENT = "oxc-factory-website";

async function branchTip(repo: string, branch: string): Promise<string | null> {
  const url = `https://github.com/${repo}.git/info/refs?service=git-upload-pack`;
  const response = await fetch(url, { headers: { "user-agent": USER_AGENT } });
  if (!response.ok) throw new Error(`GitHub refs for ${repo}: HTTP ${response.status}`);
  // pkt-line lengths count bytes, so decode one character per byte.
  const text = new TextDecoder("latin1").decode(await response.arrayBuffer());
  return findRef(text, `refs/heads/${branch}`);
}

/** A file at `commit`, or null when the commit does not have it. */
async function fileAt(repo: string, commit: string, path: string): Promise<string | null> {
  const url = `https://raw.githubusercontent.com/${repo}/${commit}/${path}`;
  const response = await fetch(url, { headers: { "user-agent": USER_AGENT } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub ${path} at ${commit}: HTTP ${response.status}`);
  return response.text();
}

export const getBoard = createServerFn({ method: "GET" })
  .validator((data: { issue: string }) => data)
  .handler(async ({ data }) => {
    const issue = parseIssue(data.issue);
    if (issue === null) throw notFound();
    const tip = await branchTip(PLAN_REPO, boardBranch(issue));
    if (tip === null) throw notFound();
    const [board, status, approval] = await Promise.all([
      fileAt(PLAN_REPO, tip, "board.json"),
      fileAt(PLAN_REPO, tip, "status.json"),
      fileAt(PLAN_REPO, tip, "approval.json"),
    ]);
    if (board === null) throw new Error(`${boardBranch(issue)} at ${tip} has no board.json`);
    return boardView(issue, { tip, board, status, approval });
  });
