/**
 * The comment that closes a task's pull request when the default branch already covers the task: a
 * run that ended `already-on-main` (`BuildResult`) has nothing to merge, so the factory closes the
 * round's open pull request and names the commits that cover the task. Pure, so it is unit-tested;
 * the build Workflow writes it in its `close-covered` step, which finds the comment it wrote by its
 * marker, so a retried step never writes it twice.
 *
 * Every piece of board text reaches GitHub through `src/markdown.ts`: the task's title through
 * `neutralize()`, the ids and commits through `inlineCode()`.
 */
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import { inlineCode, neutralize } from "../markdown.ts";

/** The comment's marker, by which a retried write finds it again. */
export function coveredMarker(pr: number): string {
  return `<!-- oxc-factory:build-covered pr=${pr} -->`;
}

/**
 * The id of the App's comment (any of `own`, the current App's or a former one's) with `pr`'s
 * marker among `comments` on the pull request, or null: the oldest, so a duplicate a retried write
 * created is never written again. Only read, to post none twice: nothing edits it.
 */
export function coveredComment(
  comments: readonly { id: number; user?: { login: string } | null; body?: string | null }[],
  own: OwnLogins,
  pr: number,
): number | null {
  const marker = coveredMarker(pr);
  let found: number | null = null;
  for (const comment of comments) {
    if (!isOwnLogin(own, comment.user?.login)) continue;
    if (!(comment.body ?? "").startsWith(marker)) continue;
    if (found === null || comment.id < found) found = comment.id;
  }
  return found;
}

/** What the close comment says, from the run that ended `already-on-main`. */
export interface CoveredInput {
  issue: number;
  task: { id: string; title: string };
  pr: number;
  /** How the factory found the task done (`BuildResult`). */
  by: "exact" | "reported";
  /** The commits since the board's base that cover the task, at most `MAX_COVERING_COMMITS`. */
  commits: readonly string[];
  runId: string;
}

/**
 * The comment that closes pull request `pr`: why the factory closed it, and the commits that
 * cover the task, so a person can read the work it does instead. The task's title is data, shown
 * neutralized; a run that could name no commit says so rather than show an empty list.
 */
export function renderCovered(input: CoveredInput): string {
  const { issue, task, pr, by, commits, runId } = input;
  const title = neutralize(task.title.replaceAll(/\s+/g, " ").trim(), { comment: true });
  const how =
    by === "exact"
      ? "the change this pull request holds is already on the default branch: it leaves the default branch's tree as it is"
      : "the implementer showed that the task's done conditions already hold there, and the factory's check of that claim passed";
  const lines = [
    coveredMarker(pr),
    `### Closed: the default branch already holds ${inlineCode(task.id)}`,
    "",
    `The factory compared the approved board's base with the default branch's head, and found the task already done there: ${how}. So it closed this pull request: the task needs no merge, and its build is done.`,
    "",
    `**${inlineCode(task.id)}** ${title}`,
    "",
  ];
  if (commits.length === 0) {
    lines.push(
      "The factory could not name the commits that cover it; read the task's build log for the paths it checked.",
    );
  } else {
    lines.push("The commits since the board's base that cover it:", "");
    for (const sha of commits) {
      lines.push(`- ${inlineCode(sha.slice(0, 7), { comment: true })}`);
    }
  }
  lines.push("", `<sub>Run ${inlineCode(runId)}, for #${issue}</sub>`);
  return lines.join("\n");
}
