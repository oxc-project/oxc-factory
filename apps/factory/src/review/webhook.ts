/**
 * Which webhook deliveries start a review run. Pure, so it is unit-tested; `src/index.ts`
 * verifies the signature and hands the trigger to the pull request's agent.
 */
import { BUMP_DEPS_BRANCH } from "../branches.ts";
import { hasLabel, isBot, labelNames, type WebhookPayload } from "../webhook.ts";

/**
 * What started a review run. `command` is checked again by the workflow; `fix` is the triage
 * workflow handing over the fix pull request it just pushed, `build` the build workflow handing
 * over a planned task's, and `rebase` the rebase queue handing over the pull request it just
 * rebased (`src/rebase/`), whose head the review refuses to merge until a person takes it over
 * (`eligibility()` in `pr.ts`).
 */
export type TriggerKind =
  | "opened"
  | "reopened"
  | "synchronize"
  | "ready"
  | "command"
  | "fix"
  | "build"
  | "rebase";

/** A request to review one pull request; also the ReviewWorkflow's params. */
export interface Trigger {
  pr: number;
  kind: TriggerKind;
  /**
   * GitHub's `X-GitHub-Delivery`, or the hand-over id of the workflow handing it over:
   * `fix-<sha>` or `build-<sha>` (`handOverId()`), or `rebase-<sha>-<entry delivery>`, the rebase queue's
   * (`handOverId()` in `src/rebase/webhook.ts`). Part of the run id, so redeliveries dedupe.
   */
  deliveryId: string;
  /** Who commented, for `command`. */
  commenter?: string;
  /**
   * For `rebase`: the id of the writer's `/merge` comment the queue entry came from, when it
   * came from one rather than the merge label. Review reads it live as the merge instruction
   * (`personInstructsMerge()` in `pr.ts`). Set only by the rebase queue's hand-over.
   */
  mergeCommand?: number;
}

export type Route = { trigger: Trigger } | { ignore: string };

/** The maintainer command that reruns review, as the whole comment. */
export const REVIEW_COMMAND = "/review";

/** Set by maintainers to keep the factory off a pull request. The factory never adds it. */
export const SKIP_LABEL = "review: skip";

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function reviewRunId(trigger: Pick<Trigger, "pr" | "deliveryId">): string {
  return `review-${trigger.pr}-${trigger.deliveryId}`;
}

/**
 * The delivery id of a hand-over from the triage and build workflows: `kind` and the head
 * commit, so a retried hand-over finds its run instead of starting another, and a new head gets
 * a new one. The rebase queue's hand-over id has the same shape, from its own `handOverId()`
 * in `src/rebase/webhook.ts`.
 */
export function handOverId(kind: "fix" | "build", headSha: string): string {
  return `${kind}-${headSha.slice(0, 12)}`;
}

const PR_ACTIONS: Record<string, TriggerKind> = {
  opened: "opened",
  reopened: "reopened",
  synchronize: "synchronize",
  ready_for_review: "ready",
};

/** Whether a delivery is about a pull request, and so for review rather than triage. */
export function isPullRequestEvent(event: string, payload: WebhookPayload): boolean {
  return (
    event === "pull_request" ||
    event === "pull_request_target" ||
    (event === "issue_comment" && payload.issue?.pull_request !== undefined)
  );
}

/**
 * Decides whether a webhook delivery starts a review run:
 *
 * - a pull request opened, reopened, pushed to, or marked ready for review does (the relay
 *   forwards `pull_request`; `pull_request_target`, which carries the same payload, counts too);
 * - a pull request comment that is exactly `/review` does (the workflow checks the commenter
 *   can push).
 *
 * Bots (the factory included: triage, build and the rebase queue hand their pull requests over
 * directly), drafts, closed pull requests, `review: skip`, bump-deps' pull request and other
 * repositories never do.
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
): Route {
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };

  if (event === "pull_request" || event === "pull_request_target") {
    const pr = payload.pull_request;
    if (!pr) return { ignore: `${event} has no pull request` };
    const kind = PR_ACTIONS[payload.action ?? ""];
    if (!kind) return { ignore: `${event}.${payload.action}` };
    if (pr.state !== "open") return { ignore: "pull request is closed" };
    if (pr.draft) return { ignore: "pull request is a draft" };
    if (hasLabel(labelNames(pr.labels ?? []), SKIP_LABEL))
      return { ignore: `labeled ${SKIP_LABEL}` };
    if (pr.head?.ref === BUMP_DEPS_BRANCH)
      return { ignore: "bump-deps' pull request, which the factory does not review" };
    return { trigger: { pr: pr.number, kind, deliveryId } };
  }

  if (event === "issue_comment") {
    const issue = payload.issue;
    if (!issue || issue.pull_request === undefined) return { ignore: "not a pull request" };
    if (payload.action !== "created") return { ignore: `issue_comment.${payload.action}` };
    if (issue.state !== "open") return { ignore: "pull request is closed" };
    if (hasLabel(labelNames(issue.labels ?? []), SKIP_LABEL)) {
      return { ignore: `labeled ${SKIP_LABEL}` };
    }
    const commenter = payload.comment?.user?.login;
    if (!commenter) return { ignore: "comment has no author" };
    if (payload.comment?.body?.trim().toLowerCase() === REVIEW_COMMAND) {
      return { trigger: { pr: issue.number, kind: "command", deliveryId, commenter } };
    }
    return { ignore: "comment is not /review" };
  }

  return { ignore: `event ${event}` };
}
