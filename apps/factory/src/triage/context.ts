/**
 * The issue as the triage agent sees it. Loaded by the workflow's `load-issue` step (and so
 * persisted as step output: truncated, public data only), rendered into the prompt here.
 */

export const MAX_BODY_CHARS = 20_000;
export const MAX_COMMENT_CHARS = 4_000;
export const MAX_COMMENTS = 50;

export interface IssueComment {
  author: string;
  /** GitHub's author association: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ... */
  association: string;
  bot: boolean;
  createdAt: string;
  body: string;
}

export interface IssueContext {
  number: number;
  url: string;
  title: string;
  author: string;
  association: string;
  createdAt: string;
  labels: string[];
  body: string;
  /** The newest MAX_COMMENTS comments, oldest first. */
  comments: IssueComment[];
  omittedComments: number;
  /** The repository's labels the agent may choose from (not the factory's own). */
  repoLabels: { name: string; description: string }[];
  /** Other open issues, newest first, for spotting duplicates. */
  openIssues: { number: number; title: string }[];
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... ${text.length - max} more characters truncated ...]`;
}

/**
 * Keeps untrusted text from closing the tags it is wrapped in, so it cannot pass itself off
 * as the factory's own prompt.
 */
export function escapeWrapperTags(text: string): string {
  return text.replace(/<(\/?)(issue|comment|body|open-issues)\b/gi, "<​$1$2");
}

function oneLine(text: string): string {
  return escapeWrapperTags(text.replaceAll(/\s+/g, " ").trim());
}

/** The issue and its thread, wrapped and marked as untrusted, for the investigate prompt. */
export function renderIssue(issue: IssueContext): string {
  const lines: string[] = [];
  lines.push(
    `<issue number="${issue.number}" author="${issue.author}" association="${issue.association}" created="${issue.createdAt}">`,
    `Title: ${oneLine(issue.title)}`,
    `Labels: ${issue.labels.length > 0 ? issue.labels.join(", ") : "(none)"}`,
    "<body>",
    escapeWrapperTags(issue.body.trim() || "(empty)"),
    "</body>",
  );
  if (issue.omittedComments > 0) {
    lines.push(`(${issue.omittedComments} older comments omitted)`);
  }
  for (const comment of issue.comments) {
    lines.push(
      `<comment author="${comment.author}" association="${comment.association}"${comment.bot ? ' bot="true"' : ""} created="${comment.createdAt}">`,
      escapeWrapperTags(comment.body.trim()),
      "</comment>",
    );
  }
  lines.push("</issue>");
  return lines.join("\n");
}

export function renderOpenIssues(issue: IssueContext): string {
  if (issue.openIssues.length === 0) return "<open-issues>\n(none)\n</open-issues>";
  return [
    "<open-issues>",
    ...issue.openIssues.map((other) => `#${other.number}: ${oneLine(other.title)}`),
    "</open-issues>",
  ].join("\n");
}

export function renderRepoLabels(issue: IssueContext): string {
  if (issue.repoLabels.length === 0) return "(the repository has no labels)";
  return issue.repoLabels
    .map(
      (label) => `- \`${label.name}\`${label.description ? `: ${oneLine(label.description)}` : ""}`,
    )
    .join("\n");
}
