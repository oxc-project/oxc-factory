/**
 * The open pull request that closes an issue, if one exists.
 *
 * Two runs ask this before they act: the triage hand-off approves a board for a bug with no
 * writer in between, and the build's pull-request step opens the task's pull request. A person's
 * open pull request whose body closes the issue (`Closes #43`, and GitHub's other closing
 * keywords) means the work is already under way, so the factory waits instead of competing with
 * it. The rule reads GitHub live: a pull request closed, or a body edited, since the last read
 * counts as it is now.
 *
 * The factory's own build pull request is not that pull request: the body of a board's last task
 * ends with `Closes #<issue>` (`closingLine()` in `build/report.ts`), and a fix round must not
 * stop itself. Only a pull request whose head is this issue's build branch
 * (`parseBuildBranch()`) in this repository is left out. A fork's branch of the same name is a
 * person's, and a head repository GitHub no longer reports proves nothing, so both count. The
 * author is never the rule: a former App's pull request counts like anyone else's.
 */
import { parseBuildBranch } from "./branches.ts";
import type { Octokit, RepoRef } from "./github.ts";

/** The closing keywords, `close`/`closes`/`closed`, `fix`/`fixes`/`fixed`, `resolve`/`resolves`/`resolved`. */
const KEYWORD = "close[sd]?|fix(?:e[sd])?|resolve[sd]?";

/** Pull requests per page of the open list. */
const PULL_PAGE = 100;

/**
 * A pull request as the closing check reads it: `pulls.list`'s number, body and state, its head
 * branch, and the repository the head lives in (null when that repository is gone).
 */
export interface ClosingPull {
  number: number;
  body: string | null;
  state: string;
  head: { ref: string; repo: { full_name: string } | null };
}

/** `text` with every regex metacharacter escaped, for a repository's owner and name. */
function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The pattern that finds a closing reference to `issue` of `repo` in a body: a closing keyword,
 * an optional colon, then the number (`#43`), this repository's `owner/repo#43`, `GH-43`, or the
 * issue's URL. The keyword must not end another word (`prefixes #43`), and a reference must not
 * run into a longer number (`#430`) or name another repository's issue (`other/repo#43`, or
 * another repository's URL), which GitHub reads as a different issue.
 */
function closingPattern(repo: string, issue: number): RegExp {
  const slug = escaped(repo);
  const references = [
    `#${issue}(?!\\d)`,
    `${slug}#${issue}(?!\\d)`,
    `GH-${issue}(?!\\d)`,
    `https?://(?:www\\.)?github\\.com/${slug}/issues/${issue}(?!\\d)`,
  ];
  return new RegExp(`(?:^|[^\\w/.-])(?:${KEYWORD}):?[ \\t]*(?:${references.join("|")})`, "i");
}

/**
 * Whether `pull` closes the issue its pattern was built for. Only an open pull request counts: a
 * closed or merged one has already done what its body says.
 */
function closesWith(pull: ClosingPull, pattern: RegExp): boolean {
  return pull.state === "open" && pattern.test(pull.body ?? "");
}

/**
 * Whether `pull`'s body closes `issue` of `repo` with a closing keyword, such as `Closes #43` or
 * `Fixes oxc-project/oxc-factory#43`.
 */
export function closesIssue(pull: ClosingPull, repo: string, issue: number): boolean {
  return closesWith(pull, closingPattern(repo, issue));
}

/**
 * Whether `pull` is this issue's own build pull request: its head is `factory/build-<issue>-<task>`
 * (`parseBuildBranch()`) in this repository, so a fix round never stops itself.
 */
export function ownBuildPull(pull: ClosingPull, repo: string, issue: number): boolean {
  return (
    parseBuildBranch(pull.head.ref)?.issue === issue &&
    pull.head.repo?.full_name.toLowerCase() === repo.toLowerCase()
  );
}

/**
 * The open pull request among `pulls` that closes `issue` of `repo` and is not the issue's own
 * build pull request, or null. `pulls` is a `pulls.list` read, newest first, so the newest one
 * wins.
 */
export function closingPullOf(
  pulls: readonly ClosingPull[],
  repo: string,
  issue: number,
): ClosingPull | null {
  const pattern = closingPattern(repo, issue);
  return (
    pulls.find((pull) => closesWith(pull, pattern) && !ownBuildPull(pull, repo, issue)) ?? null
  );
}

/**
 * The repository's open pull requests, every page of `pulls.list` with `state: "open"`, reduced to
 * what `closesIssue()` reads.
 */
export async function openPulls(github: Octokit, ref: RepoRef): Promise<ClosingPull[]> {
  const listed = await github.paginate(github.rest.pulls.list, {
    ...ref,
    state: "open",
    per_page: PULL_PAGE,
  });
  return listed.map((pull) => ({
    number: pull.number,
    body: pull.body ?? null,
    state: pull.state,
    head: {
      ref: pull.head.ref,
      repo: pull.head.repo === null ? null : { full_name: pull.head.repo.full_name },
    },
  }));
}

/**
 * The repository's open pull request that closes `issue` and is not the issue's own build pull
 * request (`closingPullOf()`), or null: one read for the triage hand-off and the build's
 * pull-request step.
 */
export async function openClosingPull(
  github: Octokit,
  ref: RepoRef,
  issue: number,
): Promise<ClosingPull | null> {
  return closingPullOf(await openPulls(github, ref), `${ref.owner}/${ref.repo}`, issue);
}
