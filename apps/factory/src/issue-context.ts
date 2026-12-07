import type { Octokit } from "./github.ts";
import { truncateHead } from "./tools.ts";
import {
  MAX_BODY_CHARS,
  MAX_COMMENTS,
  MAX_COMMENT_CHARS,
  type IssueContext,
} from "./triage/context.ts";
import { isBot, labelNames } from "./webhook.ts";

/** Shared issue text for triage and the standalone implementer. */
export function issueContext(
  issue: Awaited<ReturnType<Octokit["rest"]["issues"]["get"]>>["data"],
  comments: Awaited<ReturnType<Octokit["rest"]["issues"]["listComments"]>>["data"],
): IssueContext {
  const labels = labelNames(issue.labels);
  const recent = comments.slice(-MAX_COMMENTS);
  return {
    number: issue.number,
    url: issue.html_url,
    title: issue.title,
    author: issue.user?.login ?? "ghost",
    association: issue.author_association ?? "NONE",
    createdAt: issue.created_at,
    labels,
    body: truncateHead(issue.body ?? "", MAX_BODY_CHARS),
    comments: recent.map((comment) => ({
      author: comment.user?.login ?? "ghost",
      association: comment.author_association,
      bot: isBot(comment.user ?? undefined),
      createdAt: comment.created_at,
      body: truncateHead(comment.body ?? "", MAX_COMMENT_CHARS),
    })),
    omittedComments: comments.length - recent.length,
    repoLabels: [],
    openIssues: [],
  };
}
