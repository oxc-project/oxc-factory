import { isPlanLabel } from "../plan/webhook.ts";
import type { Authority } from "../run-queue-decision.ts";
import { isBot, labelNames, type WebhookPayload } from "../webhook.ts";
import { RUN_LABEL } from "./labels.ts";

export type ImplementTrigger = { issue: number; deliveryId: string } & (
  | { kind: "run"; labeler: string }
  | { kind: "closed"; pull: number }
);

export function implementRunId(trigger: ImplementTrigger): string {
  return `implement-${trigger.issue}-${trigger.deliveryId}`;
}

export function implementAuthority(trigger: ImplementTrigger): Authority {
  // The close is checked live by the workflow. It must never displace a writer's request.
  return trigger.kind === "run"
    ? { kind: "writer", login: trigger.labeler }
    : { kind: "unverified" };
}

/** null means this is not an implementation event; a refusal is not sent to triage or review. */
export function routeImplement(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
): { trigger: ImplementTrigger } | { ignore: string } | null {
  const pull = payload.pull_request;
  const closed =
    (event === "pull_request" || event === "pull_request_target") &&
    payload.action === "closed" &&
    pull
      ? /^factory\/feature-([1-9]\d*)$/.exec(pull.head?.ref ?? "")
      : null;
  const run =
    event === "issues" &&
    payload.action === "labeled" &&
    payload.label?.name?.toLowerCase() === RUN_LABEL;
  if (!closed && !run) return null;
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase())
    return { ignore: "wrong repository" };
  if (closed && pull) {
    const issue = Number(closed[1]);
    if (
      !Number.isSafeInteger(issue) ||
      !Number.isSafeInteger(pull.number) ||
      pull.number < 1 ||
      pull.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() ||
      !isBot(pull.user)
    ) {
      return { ignore: "not a factory feature pull request" };
    }
    return { trigger: { kind: "closed", issue, pull: pull.number, deliveryId } };
  }
  const issue = payload.issue;
  if (
    !issue ||
    issue.pull_request !== undefined ||
    issue.state !== "open" ||
    !Number.isSafeInteger(issue.number) ||
    issue.number < 1
  )
    return { ignore: "not an open issue" };
  if (labelNames(issue.labels ?? []).some(isPlanLabel))
    return { ignore: "plan issues are implemented through their board" };
  const labeler = payload.sender?.login;
  if (!labeler || isBot(payload.sender)) return { ignore: "not a human labeler" };
  return { trigger: { kind: "run", issue: issue.number, labeler, deliveryId } };
}
