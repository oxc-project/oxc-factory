/**
 * Where the owner's sections send a reader: the website's pages, each naming its repository, and
 * the page the count line links for the whole board. The website's own forms
 * (`apps/website/src/links.ts`): a board as `/plans/<owner>/<repository>/<issue>`, one task's brief
 * as that page plus `#tNN`, and a run as `/agents/<agent>/runs/<run-id>`. One deployment serves
 * every repository of the factory's owner, so a board link always names its repository.
 */
import { blobLink } from "../markdown.ts";

/**
 * Which comment the owner keeps: the plan agent's on an issue, the review agent's on a pull
 * request. `agents.ts` keys both (`planAgent()`, `reviewAgent()`), so the owner is one of those two
 * Durable Objects and needs no binding of its own.
 */
export interface StatusOwnerRef {
  kind: "issue" | "pull-request";
  /** The repository the issue or pull request is in, `owner/name`. */
  repo: string;
  /** The issue's or the pull request's number. */
  number: number;
}

/** `/plans/<owner>/<repository>/<issue>`: the board page, which reads that repository's board. */
export function boardPath(repository: string, issue: number): string {
  const [owner = "", name = ""] = repository.split("/");
  return `/plans/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${issue}`;
}

/** `<boardPath>#tNN`: one task's brief on its board, where the page gives the task that id. */
export function briefPath(repository: string, issue: number, task: string): string {
  return `${boardPath(repository, issue)}#${encodeURIComponent(task)}`;
}

/** `/agents/<agent>/runs/<runId>`: a run's page, which resolves a run whichever repository it ran in. */
export function runPath(agent: string, runId: string): string {
  return `/agents/${encodeURIComponent(agent)}/runs/${encodeURIComponent(runId)}`;
}

/** `path` on the website, or null when the deployment sets no website URL (`websiteUrl()`). */
export function websiteLink(website: string | null, path: string): string | null {
  return website === null ? null : `${website}${path}`;
}

/** A page the count line links, as markdown: what it calls the page, and where it is. */
export interface BoardLink {
  link: string;
}

/**
 * The page the count line links for everything the comment leaves out: the website's board page
 * when the deployment has one, else `board.json` at the revision the comment shows (a file link,
 * so `blobLink()` writes it), and the pull request on GitHub for a pull request's owner, which has
 * no board. Null when none of them is known, and the count line then names no page.
 */
export function boardUrl(
  owner: StatusOwnerRef,
  website: string | null,
  sha: string | null,
): BoardLink | null {
  if (owner.kind === "pull-request") {
    return { link: `[pull request](https://github.com/${owner.repo}/pull/${owner.number})` };
  }
  const page = websiteLink(website, boardPath(owner.repo, owner.number));
  if (page !== null) return { link: `[board page](${page})` };
  if (sha === null) return null;
  return { link: blobLink(owner.repo, sha, "board.json") };
}

/**
 * A board revision as a short link to its commit: what a plan run's Planning line names, which is
 * no `Board revision:` line, so the comment's shown revision stays the board's own.
 */
export function revisionLink(repository: string, sha: string): string {
  return `[\`${sha.slice(0, 7)}\`](https://github.com/${repository}/commit/${sha})`;
}
