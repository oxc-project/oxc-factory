/**
 * A draft task's comment on its direction issue: the change a `build: "draft"` task's build made
 * under `.github/`, as a diff for a person to apply. The factory never commits or pushes it: a
 * workflow on a pushed branch runs with the repository's secrets before anyone reviews it. Pure,
 * so it is unit-tested; the build Workflow posts it in its draft step.
 *
 * Every piece of board or agent text reaches GitHub through `src/markdown.ts`: the title through
 * `neutralize()`, the implementer's summary through `agentMarkdown()`, and the diff verbatim in a
 * `verbatimFence()`, so it applies as shown; the draft step refuses one with a factory marker
 * (`hasFactoryMarker()`).
 */
import { agentMarkdown, inlineCode, neutralize, verbatimFence } from "../markdown.ts";

/**
 * The longest draft comment the factory posts, under GitHub's 65,536-character limit with room to
 * spare. A diff that does not fit fails the attempt: a person builds a task that big.
 */
export const MAX_DRAFT_CHARS = 60_000;

/** The implementer's summary, cut to this many characters. */
const MAX_SUMMARY_CHARS = 4_000;

/** The draft comment's marker, by which a retried write finds it again. */
export function draftMarker(issue: number, task: string): string {
  return `<!-- oxc-factory:build-draft issue=${issue} task=${task} -->`;
}

/** The task's id in a draft comment's marker, or null when `body` holds none for `issue`. */
export function draftTask(body: string, issue: number): string | null {
  const match = new RegExp(`<!-- oxc-factory:build-draft issue=${issue} task=(t\\d{2,3}) -->`).exec(
    body,
  );
  return match?.[1] ?? null;
}

/**
 * The draft comments among `comments` on `issue`, by task id: only those of `logins`, the newest
 * for each task, as the draft step finds it, so a duplicate a retried write created is the one
 * linked and edited. A task with comments of more than one login takes the one of the login that
 * comes first in `logins`: the draft step, which edits, passes the current App's alone, and the
 * status links pass every own login (`OwnLogins`), the current App's first.
 */
export function draftComments(
  comments: readonly { id: number; user?: { login: string } | null; body?: string | null }[],
  logins: readonly string[],
  issue: number,
): Map<string, number> {
  const found = new Map<string, number>();
  // The last login first, so an earlier one's comment replaces it.
  for (const login of [...logins].reverse()) {
    const own = new Map<string, number>();
    for (const comment of comments) {
      if (comment.user?.login !== login) continue;
      const task = draftTask(comment.body ?? "", issue);
      if (task !== null && comment.id > (own.get(task) ?? -1)) own.set(task, comment.id);
    }
    for (const [task, id] of own) found.set(task, id);
  }
  return found;
}

/**
 * Whether `text` holds an HTML comment that starts like one of the factory's markers: a draft's
 * diff is shown verbatim (`verbatimFence()`), so it must not make the App's comment pass for a
 * status, progress or draft comment.
 */
export function hasFactoryMarker(text: string): boolean {
  return /<!--\s*oxc-factory/i.test(text);
}

/** The first `max` code points of `text`, so a cut never splits a surrogate pair. */
function truncate(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max).join("")}…`;
}

export interface DraftInput {
  repo: string;
  issue: number;
  task: { id: string; title: string };
  /** The implementer's summary of its change: agent text. */
  summary: string;
  /**
   * `git diff` of the change against `baseSha`: agent output, shown verbatim inside a fence, and
   * free of factory markers (`hasFactoryMarker()`).
   */
  diff: string;
  /** The approved board revision the run built. */
  approvedSha: string;
  /** The default branch's commit the change was made on. */
  baseSha: string;
  runId: string;
}

/**
 * The draft comment, or null when it would be longer than `MAX_DRAFT_CHARS`. The diff is shown
 * whole or not at all: a cut diff would not apply.
 */
export function renderDraft(input: DraftInput): string | null {
  const { repo, issue, task, approvedSha, baseSha, runId } = input;
  const title = neutralize(task.title.replaceAll(/\s+/g, " ").trim(), { comment: true });
  const summary =
    agentMarkdown(truncate(input.summary.trim(), MAX_SUMMARY_CHARS), repo, baseSha) ||
    "_No summary._";
  const body = [
    draftMarker(issue, task.id),
    `### Drafted change for ${inlineCode(task.id)}: ${title}`,
    "",
    "> [!IMPORTANT]",
    "> The factory commits nothing under `.github/`, so someone who can push applies this diff in a pull request of their own (`git apply` at the repository's root) and ticks the task's box in the plan once it is merged. Use only a version of this comment the factory wrote (GitHub shows who edited it). Review it like a change from a stranger.",
    "",
    summary,
    "",
    "#### Diff",
    "",
    verbatimFence(input.diff, "diff"),
    "",
    `<sub>Run ${inlineCode(runId)}, approved revision ${inlineCode(approvedSha.slice(0, 7))}, on ${inlineCode(baseSha.slice(0, 7))}</sub>`,
  ].join("\n");
  return body.length <= MAX_DRAFT_CHARS ? body : null;
}
