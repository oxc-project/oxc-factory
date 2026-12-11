/**
 * The review agent's answers to the previous round's inline comments (`answer-previous` in
 * `workflow.ts`): the hidden marker that lets a retried step find its own reply, the reply's text,
 * and the thread a finding's comment starts. A re-review's judgement shows only in its own review
 * body, so a person reading the pull request cannot tell which earlier comments were fixed; the
 * step replies to each one and resolves the thread of a resolved finding. Pure, so it is
 * unit-tested; the step that calls GitHub lives in the workflow.
 */
import { agentMarkdown, inlineCode } from "../markdown.ts";

/** One review thread of the pull request, as the answer step reads it. */
export interface ReviewThread {
  id: string;
  isResolved: boolean;
  /** Its comments, oldest first: the finding's own, then the replies. */
  comments: readonly { databaseId: number | null; body: string }[];
}

/** A thread as the GraphQL `reviewThreads` query returns it. */
export interface ReviewThreadNode {
  id: string;
  isResolved: boolean;
  comments: { nodes: readonly { databaseId: number | null; body: string }[] };
}

/** The threads of a GraphQL `reviewThreads` connection. */
export function threadsOf(nodes: readonly ReviewThreadNode[]): ReviewThread[] {
  return nodes.map((node) => ({
    id: node.id,
    isResolved: node.isResolved,
    comments: node.comments.nodes.map((comment) => ({
      databaseId: comment.databaseId,
      body: comment.body,
    })),
  }));
}

/**
 * Identifies this run's answer to the review comment `comment`, so a retried step finds its own
 * reply by listing the thread's comments and posts no answer twice. Only this marker is read back
 * from a thread: never a comment's text, which the step has no use for.
 */
export function answerMarker(runId: string, comment: number): string {
  return `<!-- oxc-factory:review-answer run=${runId} comment=${comment} -->`;
}

/**
 * The thread the review comment `comment` starts: the one whose first comment it is, or null when
 * no thread on the pull request holds it (the comment or its thread was deleted).
 */
export function threadOf(threads: readonly ReviewThread[], comment: number): ReviewThread | null {
  return threads.find((thread) => thread.comments[0]?.databaseId === comment) ?? null;
}

/** Whether `thread` already holds this run's answer to `comment`. */
export function answered(thread: ReviewThread, marker: string): boolean {
  return thread.comments.some((one) => one.body.includes(marker));
}

/** What the answer step replies to a previous finding's comment. */
export interface AnswerInput {
  runId: string;
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string;
  /** The head the re-review reviewed, which a resolved answer names. */
  headSha: string;
  /** The review comment the previous review posted the finding as. */
  comment: number;
  state: "resolved" | "still-open";
  /** The model's reason, which is untrusted text and goes through `agentMarkdown()`. */
  reason: string;
}

/**
 * The reply to a previous finding's comment: `Resolved in <head>: <reason>` for a finding the
 * round fixed, `Still open: <reason>` for one it left open, after the marker that makes a retried
 * step find it. The reason is the review agent's text, which read the pull request's untrusted
 * code, so it is neutralized as a comment's Markdown, never trusted.
 */
export function renderAnswer(input: AnswerInput): string {
  const why = input.reason.trim();
  const reason =
    why === "" ? "" : `: ${agentMarkdown(why, input.repo, input.headSha, { comment: true })}`;
  const text =
    input.state === "resolved"
      ? `Resolved in ${inlineCode(input.headSha.slice(0, 7), { comment: true })}${reason}`
      : `Still open${reason}`;
  return `${answerMarker(input.runId, input.comment)}\n${text}`;
}
