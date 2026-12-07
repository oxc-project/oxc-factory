import { featureBranch } from "../branches.ts";
import {
  ensureLabels,
  hasWriteAccess,
  removeLabels,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { issueContext } from "../issue-context.ts";
import { isPlanLabel } from "../plan/webhook.ts";
import { approverGuidance } from "../triage/context.ts";
import { hasLabel, labelNames } from "../webhook.ts";
import { RUN_LABEL, STATES, staleStates, type State } from "./labels.ts";

type Issue = Awaited<ReturnType<Octokit["rest"]["issues"]["get"]>>["data"];
type Pull = Awaited<ReturnType<Octokit["rest"]["pulls"]["get"]>>["data"];

export interface Approval {
  approver: string;
  guidance: string;
}

/** This guard also runs immediately before publishing, after the run label was consumed. */
export async function implementationProblem(
  github: Octokit,
  ref: RepoRef,
  issue: Issue,
  login: string,
): Promise<string | null> {
  if (issue.pull_request || issue.state !== "open") return "not an open issue";
  if (labelNames(issue.labels).some(isPlanLabel))
    return "plan issues are implemented through their board";
  if (!issue.assignees?.some((assignee) => assignee.login.toLowerCase() === login.toLowerCase())) {
    return "the labeler is not assigned to the issue";
  }
  if (!(await hasWriteAccess(github, ref, login)))
    return "the labeler cannot push to the repository";
  return null;
}

/** Checks the live issue and latest label event, not permissions from the webhook. No writes. */
export async function loadImplementation(
  github: Octokit,
  ref: RepoRef,
  number: number,
  labeler: string,
): Promise<{ skip: string } | { issue: ReturnType<typeof issueContext>; approval: Approval }> {
  const { data: issue } = await github.rest.issues.get({ ...ref, issue_number: number });
  if (!hasLabel(labelNames(issue.labels), RUN_LABEL))
    return { skip: `the issue no longer has ${RUN_LABEL}` };
  const problem = await implementationProblem(github, ref, issue, labeler);
  if (problem) return { skip: problem };
  const events = await github.paginate(github.rest.issues.listEvents, {
    ...ref,
    issue_number: number,
    per_page: 100,
  });
  const added = events
    .filter(
      (event) =>
        event.event === "labeled" &&
        (event as { label?: { name?: string } }).label?.name?.toLowerCase() === RUN_LABEL,
    )
    .at(-1);
  const approver = added?.actor?.login;
  if (!approver || approver.toLowerCase() !== labeler.toLowerCase())
    return { skip: "the latest label event does not match the sender" };

  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: number,
    per_page: 100,
  });
  return {
    issue: issueContext(issue, comments),
    approval: {
      approver,
      guidance: approverGuidance(
        approver,
        { author: issue.user?.login ?? "", body: issue.body ?? "" },
        comments.map((comment) => ({
          author: comment.user?.login ?? "",
          body: comment.body ?? "",
        })),
      ),
    },
  };
}

/** Changes only the factory's implementation state labels; it never consumes a pending request. */
export async function setImplementState(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  state: State | null,
): Promise<void> {
  const params = { ...ref, issue_number: issue };
  const labels = await github.paginate(github.rest.issues.listLabelsOnIssue, {
    ...params,
    per_page: 100,
  });
  const current = labelNames(labels);
  if (state && !hasLabel(current, STATES[state].name)) {
    const available = await github.paginate(github.rest.issues.listLabelsForRepo, {
      ...ref,
      per_page: 100,
    });
    await ensureLabels(github, ref, labelNames(available), [STATES[state]]);
    await github.rest.issues.addLabels({ ...params, labels: [STATES[state].name] });
  }
  await removeLabels(github, ref, issue, staleStates(current, state));
}

/** Ignore closed events from forks, other authors, and older PRs for the same issue. */
export async function currentClosedPull(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  number: number,
  botLogin: string,
): Promise<Pull | null> {
  const { data: pull } = await github.rest.pulls.get({ ...ref, pull_number: number });
  const repo = `${ref.owner}/${ref.repo}`.toLowerCase();
  if (
    pull.state !== "closed" ||
    pull.user?.login !== botLogin ||
    pull.head.ref !== featureBranch(issue) ||
    pull.head.repo?.full_name.toLowerCase() !== repo ||
    pull.base.repo.full_name.toLowerCase() !== repo
  )
    return null;
  const { data: newer } = await github.rest.pulls.list({
    ...ref,
    state: "all",
    head: `${ref.owner}:${pull.head.ref}`,
    sort: "created",
    direction: "desc",
    per_page: 1,
  });
  return newer[0]?.number === number ? pull : null;
}
