/**
 * The weekly dependency upgrade's issue: the `weekly` run the Monday cron and `POST /run` start
 * (`./weekly-workflow.ts`) files one for each week and repository, keyed by the week in the filing record, so a re-delivered cron adopts the issue
 * it made instead of filing a second one (#208). The issue is the factory's own — the App writes
 * it, it carries `factory: self-filed`, and its body holds the marker `filedMarker()` puts in a
 * filed body — but it is not a problem report: `src/filing/step.ts` never asks the day's budget
 * for it (`decide()`), so the weekly upgrade spends none of the issues a day may file.
 *
 * Pure: no Durable Object, no I/O, so it is unit-tested. `src/filing/step.ts` files it.
 */
import { websiteUrl } from "../build/progress.ts";
import { inlineCode } from "../markdown.ts";
import { filedMarker } from "./text.ts";

/**
 * The instance id of `repo`'s weekly run for `deliveryId`: one per repository and delivery, so
 * two repositories never share one and a re-delivered cron joins its own. Characters a Workflows
 * instance id does not take become `-`, and the id is cut to the 100 characters it allows.
 */
export function weeklyRunId(repo: string, deliveryId: string): string {
  return `weekly-${repo}-${deliveryId}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 100);
}

/**
 * The instance id of the weekly run that lists the served repositories for `deliveryId` and starts
 * each one's run (`weeklyRunId()`): one per delivery, so a re-delivered cron joins it. It never
 * names a repository's run: after `weekly-` a repository's id has its owner's name, which GitHub
 * never starts with `-`.
 */
export function weeklyListRunId(deliveryId: string): string {
  return `weekly--list-${deliveryId}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 100);
}

/** The week's issue's key: one issue per week, whatever day of it a run files. */
export function weekKey(week: string): string {
  return `bump:week:${week}`;
}

/** The week's issue's title: the same week the board's task names. */
export function weekTitle(week: string): string {
  return `Upgrade dependencies: week of ${week}`;
}

/**
 * The body of the week's issue: the marker its key is filed under, the factory's own words about
 * what it is and what a person does with it, and a link to the website when `options.website` is
 * one (`websiteUrl()`). It holds no text from anywhere else, and never a closing keyword: the
 * issue closes when its board is done, not when a pull request merges.
 */
export function weekBody(week: string, options: { website?: string | undefined } = {}): string {
  const lines = [
    filedMarker(weekKey(week)),
    `**Weekly dependency upgrade** (week of ${inlineCode(week)}).`,
    "",
    'The factory files this issue for itself each week, writes it as a one-task board, and approves that board as its own hand-off: the build moves every version `.agents/skills/bump-deps/SKILL.md` lists to its newest allowed version. A person merges the pull request unless the repository\'s policy lists every path it changes under `auto_merge["bump-deps"]`.',
    "",
    'A repository stops the weekly upgrade with `agents["bump-deps"]: false` in `.agents/environment.json`.',
  ];
  const website = websiteUrl(options.website);
  if (website !== null) lines.push("", `[The plan agent on the website](${website}/agents/plan)`);
  return lines.join("\n");
}
