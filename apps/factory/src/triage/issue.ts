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
import { MAX_BODY_CHARS, MAX_COMMENTS, MAX_COMMENT_CHARS, type IssueContext } from "./context.ts";
import { IMPLEMENT_LABEL } from "../plan/webhook.ts";
import {
  SKIP_LABEL,
  STATE_LABELS,
  isTriageLabel,
  planHandOff,
  planLabel,
  staleStateLabels,
  type TriageState,
} from "./labels.ts";
import { isReportComment } from "./report.ts";
import { DEFAULT_RERUN, type RerunRules, type Trigger, type TriggerKind } from "./webhook.ts";

/** What `loadIssue` found. */
export interface LoadedIssue {
  issue: IssueContext;
  /**
   * From when a `plan:` or `implement:` label hands the issue to the plan agent (`handOffToPlan()`):
   * the issue's creation for an `opened` trigger, since the run may have waited in the queue
   * while the plan agent took and removed `plan: run`; otherwise when the run loaded the issue.
   */
  since: string;
  /**
   * The kind of run this is, as `loadIssue()` settled it: a `reply` on an issue no longer
   * `triage: needs info` goes on as a `comment` run where the repository re-runs on any comment
   * (`triage.rerun.any_comment`), since a comment's run leaves the state label alone while it
   * works, so the author's reply would otherwise be skipped. Any other trigger keeps its own kind.
   */
  kind: TriggerKind;
  /**
   * Whether the factory's earlier report is among the issue's comments, all of them: a comment's
   * run weighs the newer ones against it, and the prompt says there is none when there is none
   * (the comments it shows are only the newest `MAX_COMMENTS`).
   */
  hasReport: boolean;
}

/** How many other open issues the agent sees, for spotting duplicates. */
const OPEN_ISSUES = 100;

/**
 * Loads the issue as it is now (not as the webhook described it), or says why this run should
 * not triage it. Also creates any missing state label, and `implement: run`, which a writer adds
 * to have the plan agent build the issue (`src/plan/implement.ts`).
 */
export async function loadIssue(
  github: Octokit,
  ref: RepoRef,
  trigger: Trigger,
  loadedAt: string,
  rerun: RerunRules = DEFAULT_RERUN,
): Promise<{ skip: string } | LoadedIssue> {
  const { data: issue } = await github.rest.issues.get({ ...ref, issue_number: trigger.issue });
  if (issue.pull_request) return { skip: "it is a pull request" };
  if (issue.state !== "open") return { skip: "the issue is closed" };
  const labels = labelNames(issue.labels);
  if (hasLabel(labels, SKIP_LABEL)) return { skip: `the issue is labeled ${SKIP_LABEL}` };
  const since = trigger.kind === "opened" ? issue.created_at : loadedAt;
  const plan =
    planLabel(labels) ?? planLabel(await labelsAddedSince(github, ref, issue.number, since));
  if (plan) return { skip: `the issue was labeled ${plan}` };
  if (trigger.kind === "command") {
    const commenter = trigger.commenter ?? "";
    if (!commenter || !(await hasWriteAccess(github, ref, commenter))) {
      return { skip: `${commenter || "the commenter"} cannot push to the repository` };
    }
  }
  // The author's reply is a comment's run where the repository re-runs on any comment: a
  // comment's run sets no `triage: in progress`, so a reply to an issue no longer
  // `triage: needs info` is weighed like any other comment, rather than skipped.
  const replied = trigger.kind === "reply" && hasLabel(labels, STATE_LABELS.needsInfo.name);
  if (trigger.kind === "reply" && !replied && !rerun.any_comment) {
    return { skip: `the issue is no longer labeled ${STATE_LABELS.needsInfo.name}` };
  }
  const kind: TriggerKind = trigger.kind === "reply" && !replied ? "comment" : trigger.kind;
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
  // Read from every comment, not only the newest the prompt shows: a report older than that slice
  // is still an earlier report, which the prompt words apart from none at all.
  const hasReport = comments.some((comment) =>
    isReportComment({ bot: isBot(comment.user ?? undefined), body: comment.body ?? "" }),
  );
  return {
    since,
    kind,
    hasReport,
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
 * The labels added to the issue at or after `since` (an ISO time), from its events. Their times
 * are whole seconds, so the same second counts.
 */
async function labelsAddedSince(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  since: string,
): Promise<string[]> {
  const from = Math.floor(Date.parse(since) / 1000) * 1000;
  const events = await github.paginate(github.rest.issues.listEvents, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  return events
    .filter((event) => event.event === "labeled" && Date.parse(event.created_at) >= from)
    .map((event) => ("label" in event && event.label?.name) || "")
    .filter(Boolean);
}

/**
 * Whether a `plan:` or `implement:` label handed the issue to the plan agent: one it has now, or
 * one added at or after `since` (load-issue's `since`; null for a run whose load-issue predates
 * it). If so, removes `triage: in progress` (`planHandOff()`) and returns that label.
 */
export async function handOffToPlan(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  since: string | null,
): Promise<string | null> {
  const current = labelNames(
    await github.paginate(github.rest.issues.listLabelsOnIssue, {
      ...ref,
      issue_number: issue,
      per_page: 100,
    }),
  );
  const addedSince =
    since !== null && planLabel(current) === null
      ? await labelsAddedSince(github, ref, issue, since)
      : [];
  const handOff = planHandOff(current, addedSince);
  if (handOff === null) return null;
  await removeLabels(github, ref, issue, handOff.remove);
  return handOff.label;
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
