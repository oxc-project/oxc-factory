/**
 * Which webhook deliveries enter a pull request in the rebase queue: the merge label a writer
 * adds to an open pull request into the default branch. Pure, so it is unit-tested; the Worker
 * verifies the signature and hands the trigger to the repository's queue, which checks the
 * labeler's write access live before it keeps an entry, and whose runs re-read everything.
 */
import { BUMP_DEPS_BRANCH, parseBuildBranch } from "../branches.ts";
import { hasLabel, isBot, labelNames, type WebhookPayload } from "../webhook.ts";

/** What started a rebase run: so far only the merge label. */
export type TriggerKind = "merge-label";

/**
 * A request to rebase one pull request and hand it to review; also the rebase Workflow's params.
 */
export interface Trigger {
  pr: number;
  kind: TriggerKind;
  /**
   * GitHub's `X-GitHub-Delivery`. Part of the run id, so redeliveries dedupe.
   */
  deliveryId: string;
  /**
   * Who added the merge label. Not trusted here: the queue checks their write access live, and
   * the run reads the pull request's own label events again.
   */
  labeler?: string;
}

export type Route = { trigger: Trigger } | { ignore: string };

/**
 * The merge label, a writer's command like `plan: run` and `implement: run`: adding it to an open
 * pull request into the default branch enters the pull request in the per-repository rebase
 * queue, which rebases it and hands it to review to merge. The factory never adds it.
 */
export const MERGE_LABEL = "merge: run";

/** Set by maintainers to keep the factory off a pull request. The factory never adds it. */
export const REBASE_SKIP_LABEL = "rebase: skip";

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function rebaseRunId(trigger: Pick<Trigger, "pr" | "deliveryId">): string {
  return `rebase-${trigger.pr}-${trigger.deliveryId}`;
}

/**
 * The delivery id of the queue's hand-over to review: the rebased head commit, so a retried
 * hand-over finds its review run instead of starting another, and a new head gets a new one.
 * Review's `rebase` trigger carries it as its delivery id.
 */
export function handOverId(headSha: string): string {
  return `rebase-${headSha.slice(0, 12)}`;
}

/**
 * Decides whether a webhook delivery enters a pull request in the rebase queue: a `pull_request`
 * or `pull_request_target` `labeled` delivery (the relay forwards `pull_request_target`, which
 * carries the same payload) that adds the merge label to an open pull request in `repo`, by
 * someone who is not a bot.
 *
 * As far as the payload shows, the queue never takes drafts, closed pull requests, heads not in
 * `repo` (forks), bases other than the default branch, bump-deps' pull request, build branches
 * (their conflicts stay with the scheduler's fix rounds) or anything labeled `rebase: skip`.
 * Each entry re-reads the pull request live before its run touches the branch, so at most a
 * stale delivery is refused here that the run would refuse anyway.
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
): Route {
  if (event !== "pull_request" && event !== "pull_request_target") {
    return { ignore: `event ${event}` };
  }
  if (payload.action !== "labeled") return { ignore: `${event}.${payload.action}` };
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const pr = payload.pull_request;
  if (!pr) return { ignore: `${event} has no pull request` };
  const label = payload.label?.name?.trim().toLowerCase();
  if (label !== MERGE_LABEL) return { ignore: `labeled ${payload.label?.name ?? "(none)"}` };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  if (pr.state !== "open") return { ignore: "pull request is closed" };
  if (pr.draft) return { ignore: "pull request is a draft" };
  if (pr.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `head is not in ${repo}` };
  }
  const defaultBranch = pr.base?.repo?.default_branch;
  if (!defaultBranch || pr.base?.ref !== defaultBranch) {
    return { ignore: `base ${pr.base?.ref ?? "(none)"} is not the default branch` };
  }
  const head = pr.head?.ref ?? "";
  if (head === BUMP_DEPS_BRANCH)
    return { ignore: "bump-deps' pull request, which the factory does not rebase" };
  if (parseBuildBranch(head))
    return { ignore: `build branch ${head}, whose conflicts stay with the scheduler's fix rounds` };
  if (hasLabel(labelNames(pr.labels ?? []), REBASE_SKIP_LABEL)) {
    return { ignore: `labeled ${REBASE_SKIP_LABEL}` };
  }
  const trigger: Trigger = { pr: pr.number, kind: "merge-label", deliveryId };
  const labeler = payload.sender?.login;
  if (labeler) trigger.labeler = labeler;
  return { trigger };
}
