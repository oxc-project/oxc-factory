/**
 * The rebase agent's output schema and what the factory writes from it: the comment that
 * reports a finished rebase — what conflicted and how each file was resolved — and the
 * wordings that end a queue entry's run: rebased and handed to review, skipped, superseded,
 * failed. Pure, so it is unit-tested; the rebase workflow posts the comments. Every piece of
 * agent text reaches GitHub through `src/markdown.ts`.
 */
import { z } from "zod";
import { agentMarkdown, inlineCode } from "../markdown.ts";
import { MERGE_COMMAND, MERGE_LABEL } from "./webhook.ts";

/** What the agent returns after rebasing. Every field is required; see the sentinels. */
export const rebaseSchema = z.object({
  finished: z
    .boolean()
    .describe(
      "Whether the workspace now holds the finished rebase: every conflict resolved, verification passing",
    ),
  reason: z.string().describe("If not finished: why. Otherwise empty"),
  conflicts: z
    .array(
      z.object({
        path: z.string().describe("File path relative to the repository root"),
        resolution: z
          .string()
          .describe(
            "Markdown: how you resolved this file's conflict and why, keeping both sides' intent",
          ),
      }),
    )
    .describe("Each file that conflicted, in the order you resolved it. Empty if none conflicted"),
  checks: z
    .array(z.string())
    .describe("The commands you ran to check the rebased change, such as tests. Empty if none"),
});

export type Rebase = z.infer<typeof rebaseSchema>;

/** Identifies a run's comment, so a retried step updates it instead of posting a second one. */
export function commentMarker(runId: string): string {
  return `<!-- oxc-factory:rebase run=${runId} -->`;
}

/** The footer of a comment the rebase agent posts: who wrote it, at what commit, and which run. */
function footer(runId: string, sha: string): string {
  return `<sub>Automated rebase by the oxc-factory **rebase** agent at ${sha.slice(0, 7)}, run \`${runId}\`. It is a language model and can be wrong.</sub>`;
}

/** The paths and checks of a finished rebase, as the comment on the pull request shows them. */
export interface RebaseCommentInput {
  runId: string;
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string;
  /** The default branch, whose head the rebase landed on. */
  baseRef: string;
  /** The default branch's head the rebase landed on. */
  baseSha: string;
  /** The rebased head the run pushed. */
  headSha: string;
  report: Rebase;
}

/**
 * The comment a run posts on the pull request it rebased — the "rebased and handed to review"
 * run end: what conflicted, how the agent resolved each file and why, which checks it ran, and
 * that the rebased head is with review. Agent text goes through `agentMarkdown()`, paths and
 * checks through `inlineCode()`, so nothing it writes closes an issue or mentions anyone. Carries
 * `commentMarker()`, so a retried comment step updates the comment instead of posting a second
 * one.
 */
export function renderRebaseComment(input: RebaseCommentInput): string {
  const { report } = input;
  const agentText = (text: string) =>
    agentMarkdown(text, input.repo, input.headSha, { comment: true });
  const count = report.conflicts.length;
  const headline =
    count === 0
      ? "replayed without conflicts"
      : `${count} conflict${count === 1 ? "" : "s"} resolved`;
  const lines: string[] = [
    commentMarker(input.runId),
    `### Rebase: ${headline}`,
    "",
    `I rebased this pull request onto ${inlineCode(input.baseRef, { comment: true })} at ${input.baseSha.slice(0, 7)} and pushed the rebased commits; its head is now ${input.headSha.slice(0, 7)}.`,
  ];
  if (count > 0) {
    lines.push("", "#### How each conflict was resolved", "");
    for (const conflict of report.conflicts) {
      lines.push(
        `- ${inlineCode(conflict.path, { comment: true })}: ${agentText(conflict.resolution.trim())}`,
      );
    }
  }
  if (report.checks.length > 0) {
    lines.push("", "#### Checks I ran", "");
    for (const check of report.checks)
      lines.push(`- ${inlineCode(check.trim(), { comment: true })}`);
  }
  lines.push(
    "",
    "I handed the rebased head to the review agent, which reviews it like any other change and merges this pull request under the factory's rules.",
    "",
    "---",
    footer(input.runId, input.headSha),
  );
  return lines.join("\n");
}

/** What a run-end comment shows: which run, where, why it ended, and how to enter it again. */
export interface EndCommentInput {
  runId: string;
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string;
  /** The head the run read: the pull request's own, before any rebase. */
  headSha: string;
  /** Why the run ended, in the factory's or the agent's own words. */
  reason: string;
  /**
   * How the writer entered the pull request: the merge label, whose removal and re-adding the
   * comment names, or the `/merge` command, which a writer comments again.
   */
  via: "label" | "command";
}

/** How a writer puts the pull request back in the queue, the way it entered. */
function enterAgain(input: EndCommentInput): string {
  return input.via === "command"
    ? `someone who can push comments ${inlineCode(MERGE_COMMAND, { comment: true })}`
    : `someone who can push adds the ${inlineCode(MERGE_LABEL, { comment: true })} label again, removing it first if it is still there`;
}

/**
 * A run-end comment's reason: agent or factory text, neutralized for a comment, with the
 * comment's own text right after it.
 */
function endReason(input: EndCommentInput): string {
  return agentMarkdown(input.reason.trim(), input.repo, input.headSha, {
    comment: true,
    ownTextAfter: true,
  });
}

/**
 * The comment that ends a queue entry whose pull request no longer qualifies — the "skipped"
 * run end: it names why, and that the run removed the merge label, so the queue moves on and
 * the pull request enters it again only once a writer labels it again.
 */
export function renderSkippedComment(input: EndCommentInput): string {
  return [
    commentMarker(input.runId),
    input.via === "command"
      ? `I took this pull request out of the merge queue: ${endReason(input)}. To enter it again, someone who can push comments ${inlineCode(MERGE_COMMAND, { comment: true })}.`
      : `I took this pull request out of the merge queue and removed the ${inlineCode(MERGE_LABEL, { comment: true })} label: ${endReason(input)}.`,
    "",
    footer(input.runId, input.headSha),
  ].join("\n");
}

/**
 * The comment a run ends with when a newer push superseded it: the factory moved no branch —
 * the compare-and-swap from the head it read found another one — and the new head enters the
 * queue only once the label is added again.
 */
export function renderSupersededComment(input: EndCommentInput): string {
  return [
    commentMarker(input.runId),
    `Someone pushed to this pull request while I was rebasing it, so I stopped and moved nothing: ${endReason(input)}. To put the new head in the merge queue, ${enterAgain(input)}.`,
    "",
    footer(input.runId, input.headSha),
  ].join("\n");
}

/**
 * The comment a run ends with when the rebase failed: what happened, and that a writer can put
 * the pull request back in the queue to try again.
 */
export function renderFailedComment(input: EndCommentInput): string {
  return [
    commentMarker(input.runId),
    `I could not rebase this pull request: ${endReason(input)}. To try again, ${enterAgain(input)}.`,
    "",
    footer(input.runId, input.headSha),
  ].join("\n");
}
