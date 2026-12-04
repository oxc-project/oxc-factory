/**
 * Which webhook deliveries start a triage run. Pure, so it is unit-tested; `src/index.ts`
 * verifies the signature and hands the trigger to the issue's agent.
 */
import { hasLabel, isBot, labelNames, type WebhookPayload } from "../webhook.ts";
import { DIRECTION_LABEL, isPlanCommandComment } from "../plan/webhook.ts";
import type { Authority } from "../run-queue-decision.ts";
import { IMPLEMENT_LABEL, SKIP_LABEL, STATE_LABELS } from "./labels.ts";

/**
 * What started a triage run. `command`, `reply` and `implement` are checked again by the
 * workflow.
 */
export type TriggerKind = "opened" | "reopened" | "command" | "reply" | "implement" | "manual";

/** A request to triage one issue; also the TriageWorkflow's params. */
export interface Trigger {
  issue: number;
  kind: TriggerKind;
  /** GitHub's `X-GitHub-Delivery`, or `manual-<ms>`. Part of the run id, so redeliveries dedupe. */
  deliveryId: string;
  /** Who commented, for `command` and `reply`; who added the label, for `implement`. */
  commenter?: string;
}

export type Route = { trigger: Trigger } | { ignore: string };

/** The maintainer command that reruns triage, as the whole comment. */
export const TRIAGE_COMMAND = "/triage";

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function triageRunId(trigger: Pick<Trigger, "issue" | "deliveryId">): string {
  return `triage-${trigger.issue}-${trigger.deliveryId}`;
}

/**
 * How far the issue's queue may trust a trigger (see `decide()`): a `/triage` command and a
 * `triage: implement` label need someone who can push, checked live; the author's reply rests
 * on a label only the run checks.
 */
export function triggerAuthority(trigger: Trigger): Authority {
  if (trigger.kind === "command" || trigger.kind === "implement") {
    return trigger.commenter
      ? { kind: "writer", login: trigger.commenter }
      : { kind: "unverified" };
  }
  if (trigger.kind === "reply") return { kind: "unverified" };
  return { kind: "event" };
}

/**
 * Decides whether a webhook delivery starts a triage run:
 *
 * - `issues.opened` and `issues.reopened` always do;
 * - an issue comment that is exactly `/triage` does (the workflow checks the commenter can
 *   push, because webhooks report private organization members as contributors);
 * - the issue author's comment does while the issue is labeled `triage: needs info`;
 * - adding `triage: implement` does (the workflow checks, live, that an assignee who can push
 *   added it, and implements the feature request).
 *
 * Bots (the factory included), pull requests, closed issues and other repositories never do;
 * nor does an issue labeled `direction`, which the plan agent handles, or a comment whose first
 * word is `/plan` or `/approve`, a plan command (`src/plan/webhook.ts`).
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
  const issue = payload.issue;
  if (!issue) return { ignore: `${event} has no issue` };
  if (issue.pull_request !== undefined) return { ignore: "pull request" };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  const labels = labelNames(issue.labels ?? []);
  if (hasLabel(labels, SKIP_LABEL)) return { ignore: `labeled ${SKIP_LABEL}` };
  if (hasLabel(labels, DIRECTION_LABEL.name)) return { ignore: `labeled ${DIRECTION_LABEL.name}` };

  if (event === "issues") {
    if (payload.action === "opened" || payload.action === "reopened") {
      return { trigger: { issue: issue.number, kind: payload.action, deliveryId } };
    }
    if (payload.action === "labeled") {
      if (payload.label?.name?.toLowerCase() !== IMPLEMENT_LABEL.name) {
        return { ignore: `labeled ${payload.label?.name ?? "(none)"}` };
      }
      if (issue.state !== "open") return { ignore: "issue is closed" };
      const commenter = payload.sender?.login;
      if (!commenter) return { ignore: "label has no sender" };
      return { trigger: { issue: issue.number, kind: "implement", deliveryId, commenter } };
    }
    return { ignore: `issues.${payload.action}` };
  }

  if (event === "issue_comment") {
    if (payload.action !== "created") return { ignore: `issue_comment.${payload.action}` };
    if (issue.state !== "open") return { ignore: "issue is closed" };
    const commenter = payload.comment?.user?.login;
    if (!commenter) return { ignore: "comment has no author" };
    if (isPlanCommandComment(payload.comment?.body ?? "")) return { ignore: "plan command" };
    if (payload.comment?.body?.trim().toLowerCase() === TRIAGE_COMMAND) {
      return { trigger: { issue: issue.number, kind: "command", deliveryId, commenter } };
    }
    if (commenter === issue.user?.login && hasLabel(labels, STATE_LABELS.needsInfo.name)) {
      return { trigger: { issue: issue.number, kind: "reply", deliveryId, commenter } };
    }
    return { ignore: "comment is neither /triage nor the author's reply to needs info" };
  }

  return { ignore: `event ${event}` };
}
