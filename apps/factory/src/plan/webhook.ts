/**
 * Which webhook deliveries start a plan run or an approval. Pure, so it is unit-tested;
 * `src/index.ts` verifies the signature, tries this route before triage's for issue events, and
 * hands the trigger to the issue's plan agent.
 */
import type { Authority } from "../run-queue-decision.ts";
import { isBot, type WebhookPayload } from "../webhook.ts";

/**
 * The plan labels. Writers add `plan: run` (plan, or plan again) and `plan: approved` (approve
 * the board); the factory removes `plan: run` when the run starts, and sets `plan: ready` when
 * it publishes a board. Triage skips every issue with a `plan:` label.
 */
export const PLAN_LABELS = {
  run: {
    name: "plan: run",
    color: "5319e7",
    description: "A writer adds this to have the factory plan this direction (again)",
  },
  ready: {
    name: "plan: ready",
    color: "c5def5",
    description: "The factory published a plan; a writer adds plan: approved to approve it",
  },
  approved: {
    name: "plan: approved",
    color: "0e8a16",
    description: "A writer adds this to approve the plan the factory published",
  },
} as const;

/** Whether `name` is one of the plan agent's labels, or any other `plan:` label. */
export function isPlanLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith("plan:");
}

/**
 * What started a plan agent's run:
 * - `plan`: `plan: run` was added; the run plans (or plans again);
 * - `approve`: `plan: approved` was added; the run records the approval of the board.
 */
export type PlanTriggerKind = "plan" | "approve";

/** A request to the issue's plan agent; also the PlanWorkflow's params. */
export interface PlanTrigger {
  issue: number;
  kind: PlanTriggerKind;
  /** GitHub's `X-GitHub-Delivery`. Part of the run id, so redeliveries dedupe. */
  deliveryId: string;
  /**
   * Who added the trigger's label, as the webhook's sender. Never trusted as is: the queue
   * checks their write access live, and the run refuses unless the issue's events name them as
   * the label's last adder and they can push (`checkLabeler()`).
   */
  labeler?: string;
}

/** The label whose addition is `kind`'s trigger. */
export function triggerLabel(kind: PlanTriggerKind): string {
  return kind === "plan" ? PLAN_LABELS.run.name : PLAN_LABELS.approved.name;
}

export type PlanRoute = { trigger: PlanTrigger } | { ignore: string };

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function planRunId(trigger: Pick<PlanTrigger, "issue" | "kind" | "deliveryId">): string {
  const prefix = trigger.kind === "approve" ? "approve" : "plan";
  return `${prefix}-${trigger.issue}-${trigger.deliveryId}`;
}

/**
 * How far the issue's queue may trust a trigger (see `decide()`): the webhook's sender must be
 * able to push, checked live. A trigger with no sender is never trusted.
 */
export function planAuthority(trigger: PlanTrigger): Authority {
  return trigger.labeler ? { kind: "writer", login: trigger.labeler } : { kind: "unverified" };
}

/**
 * Decides whether a webhook delivery starts a plan or approval run: an `issues.labeled` adding
 * `plan: run` or `plan: approved` to an open issue (not a pull request) in `repo`, by someone
 * who is not a bot. Everything else is ignored here, and goes on to triage's route. Who added
 * the label is read from the issue's events by the queue and again by the run, never taken from
 * the payload.
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
): PlanRoute {
  if (event !== "issues") return { ignore: `event ${event}` };
  if (payload.action !== "labeled") return { ignore: `issues.${payload.action}` };
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const issue = payload.issue;
  if (!issue) return { ignore: `${event} has no issue` };
  if (issue.pull_request !== undefined) return { ignore: "pull request" };
  const label = payload.label?.name?.trim().toLowerCase();
  const kind: PlanTriggerKind | null =
    label === PLAN_LABELS.run.name
      ? "plan"
      : label === PLAN_LABELS.approved.name
        ? "approve"
        : null;
  if (!kind) return { ignore: `labeled ${payload.label?.name ?? "(none)"}` };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  if (issue.state !== "open") return { ignore: "issue is closed" };
  const labeler = payload.sender?.login;
  return { trigger: { issue: issue.number, kind, deliveryId, ...(labeler ? { labeler } : {}) } };
}
