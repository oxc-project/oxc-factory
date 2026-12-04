/**
 * The triage workflow's GitHub reads and label writes. Called from inside workflow steps, with
 * an Octokit the step connected itself.
 */
import {
  ensureLabels,
  hasWriteAccess,
  removeLabels,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { truncateHead } from "../tools.ts";
import { hasLabel, isBot, labelNames } from "../webhook.ts";
import {
  MAX_BODY_CHARS,
  MAX_COMMENTS,
  MAX_COMMENT_CHARS,
  approverGuidance,
  type IssueContext,
} from "./context.ts";
import {
  IMPLEMENT_LABEL,
  SKIP_LABEL,
  STATE_LABELS,
  currentState,
  isTriageLabel,
  staleStateLabels,
  type TriageState,
} from "./labels.ts";
import type { Trigger } from "./webhook.ts";

/** An assignee's `triage: implement`, as GitHub has it now. */
export interface Approval {
  approver: string;
  /** What the approver wrote on the issue (see `approverGuidance`); may be empty. */
  guidance: string;
}

/** What `loadIssue` found: the issue, and for `implement` the approval. */
export interface LoadedIssue {
  issue: IssueContext;
  /** The state label before this run set `triage: in progress`, to restore when it ends. */
  previousState: TriageState | null;
  approval: Approval | null;
}

/** How many other open issues the agent sees, for spotting duplicates. */
const OPEN_ISSUES = 100;

/**
 * Loads the issue as it is now (not as the webhook described it), or says why this run should
 * not triage it. Also creates any missing state label, and `triage: implement`.
 */
export async function loadIssue(
  github: Octokit,
  ref: RepoRef,
  trigger: Trigger,
): Promise<{ skip: string } | LoadedIssue> {
  const { data: issue } = await github.rest.issues.get({ ...ref, issue_number: trigger.issue });
  if (issue.pull_request) return { skip: "it is a pull request" };
  if (issue.state !== "open") return { skip: "the issue is closed" };
  const labels = labelNames(issue.labels);
  if (hasLabel(labels, SKIP_LABEL)) return { skip: `the issue is labeled ${SKIP_LABEL}` };
  if (trigger.kind === "command") {
    const commenter = trigger.commenter ?? "";
    if (!commenter || !(await hasWriteAccess(github, ref, commenter))) {
      return { skip: `${commenter || "the commenter"} cannot push to the repository` };
    }
  }
  if (trigger.kind === "reply" && !hasLabel(labels, STATE_LABELS.needsInfo.name)) {
    return { skip: `the issue is no longer labeled ${STATE_LABELS.needsInfo.name}` };
  }
  let approver: string | null = null;
  if (trigger.kind === "implement") {
    const checked = await checkApprover(github, ref, trigger, issue, labels);
    if ("skip" in checked) return checked;
    approver = checked.approver;
  }

  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issue.number,
    per_page: 100,
  });
  const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
    ...ref,
    per_page: 100,
  });
  await ensureLabels(
    github,
    ref,
    repoLabels.map((label) => label.name),
    [...Object.values(STATE_LABELS), IMPLEMENT_LABEL],
  );
  const { data: open } = await github.rest.issues.listForRepo({
    ...ref,
    state: "open",
    sort: "created",
    direction: "desc",
    per_page: OPEN_ISSUES,
  });

  const recent = comments.slice(-MAX_COMMENTS);
  const approval: Approval | null = approver
    ? {
        approver,
        guidance: approverGuidance(
          approver,
          { author: issue.user?.login ?? "", body: issue.body ?? "" },
          comments.map((c) => ({ author: c.user?.login ?? "", body: c.body ?? "" })),
        ),
      }
    : null;
  return {
    previousState: currentState(labels),
    approval,
    issue: {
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
      repoLabels: repoLabels
        .filter((label) => !isTriageLabel(label.name))
        .map((label) => ({ name: label.name, description: label.description ?? "" })),
      openIssues: open
        .filter((other) => !other.pull_request && other.number !== issue.number)
        .map((other) => ({ number: other.number, title: other.title })),
    },
  };
}

/**
 * Checks `triage: implement` against GitHub as it is now, not as the webhook described it: the
 * issue still has the label, the last person to add it is the one the webhook named, and they
 * are assigned to the issue and can push. Only then is the feature request approved.
 */
async function checkApprover(
  github: Octokit,
  ref: RepoRef,
  trigger: Trigger,
  issue: { assignees?: { login: string }[] | null },
  labels: readonly string[],
): Promise<{ skip: string } | { approver: string }> {
  if (!hasLabel(labels, IMPLEMENT_LABEL.name)) {
    return { skip: `the issue is no longer labeled ${IMPLEMENT_LABEL.name}` };
  }
  const events = await github.paginate(github.rest.issues.listEvents, {
    ...ref,
    issue_number: trigger.issue,
    per_page: 100,
  });
  const added = events
    .filter(
      (event) =>
        event.event === "labeled" &&
        (event as { label?: { name?: string } }).label?.name?.toLowerCase() ===
          IMPLEMENT_LABEL.name,
    )
    .at(-1);
  const approver = added?.actor?.login ?? "";
  if (!approver || approver.toLowerCase() !== (trigger.commenter ?? "").toLowerCase()) {
    return { skip: `${IMPLEMENT_LABEL.name} was last added by someone else` };
  }
  const assignees = (issue.assignees ?? []).map((a) => a.login.toLowerCase());
  if (!assignees.includes(approver.toLowerCase())) {
    return { skip: `${approver} is not assigned to the issue` };
  }
  if (!(await hasWriteAccess(github, ref, approver))) {
    return { skip: `${approver} cannot push to the repository` };
  }
  return { approver };
}

/** Makes `state` the issue's only state label, reading its labels as they are now. */
export async function setState(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  state: TriageState,
): Promise<void> {
  const current = labelNames(
    await github.paginate(github.rest.issues.listLabelsOnIssue, {
      ...ref,
      issue_number: issue,
      per_page: 100,
    }),
  );
  await removeLabels(github, ref, issue, staleStateLabels(current, state));
  const name = STATE_LABELS[state].name;
  if (!hasLabel(current, name)) {
    await github.rest.issues.addLabels({ ...ref, issue_number: issue, labels: [name] });
  }
}
