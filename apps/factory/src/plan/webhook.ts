/**
 * Which webhook deliveries start a plan run or an approval. Pure, so it is unit-tested;
 * `src/index.ts` verifies the signature, tries this route before triage's for issue events, and
 * hands the trigger to the issue's plan agent.
 */
import type { Authority } from "../run-queue-decision.ts";
import { isBot, labelNames, type WebhookPayload } from "../webhook.ts";
import { hasQuoteAnswer, shownRevision, tickChanges, type Tick } from "./answers.ts";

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

/** Marks the one status comment of a direction, which every run updates. */
export function statusMarker(issue: number): string {
  return `<!-- oxc-factory:direction issue=${issue} -->`;
}

/** Whether `name` is one of the plan agent's labels, or any other `plan:` label. */
export function isPlanLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith("plan:");
}

/**
 * What started a plan agent's run:
 * - `plan`: `plan: run` was added; the run plans (or plans again);
 * - `approve`: `plan: approved` was added; the run records the approval of the board;
 * - `answer`: someone ticked a box in the status comment, or commented a quote-reply of a
 *   question; the run records the answers of writers and plans again.
 */
export type PlanTriggerKind = "plan" | "approve" | "answer";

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
  /**
   * An `answer` trigger's webhook sender: who edited the status comment or wrote the comment.
   * Checked live like `labeler`.
   */
  sender?: string;
  /**
   * An `answer` trigger from an edit of the status comment: the boxes the edit ticked and the
   * board revision the comment showed before it, from the event's `changes`, and when.
   */
  edit?: { comment: number; revision: string | null; ticks: Tick[]; at: string };
  /**
   * An `answer` trigger from a new comment: its id. The run reads every unread quote-reply, but
   * notes only this comment's ignored answers, so an older one is not noted again on every run.
   */
  comment?: number;
}

/** The trigger kinds a label's addition starts. */
export type LabelKind = Exclude<PlanTriggerKind, "answer">;

/** A trigger started by a label's addition. */
export type LabelTrigger = PlanTrigger & { kind: LabelKind };

/** The label whose addition is `kind`'s trigger (`answer` has none). */
export function triggerLabel(kind: LabelKind): string {
  return kind === "plan" ? PLAN_LABELS.run.name : PLAN_LABELS.approved.name;
}

export type PlanRoute = { trigger: PlanTrigger } | { ignore: string };

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function planRunId(trigger: Pick<PlanTrigger, "issue" | "kind" | "deliveryId">): string {
  return `${trigger.kind}-${trigger.issue}-${trigger.deliveryId}`;
}

/**
 * How far the issue's queue may trust a trigger (see `decide()`): the webhook's sender must be
 * able to push, checked live. A trigger with no sender is never trusted.
 */
export function planAuthority(trigger: PlanTrigger): Authority {
  const login = trigger.kind === "answer" ? trigger.sender : trigger.labeler;
  return login ? { kind: "writer", login } : { kind: "unverified" };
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
  if (event === "issue_comment") return routeAnswer(payload, repo, deliveryId);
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

/**
 * Decides whether an `issue_comment` delivery may answer a plan's questions, on an open issue
 * (not a pull request) in `repo` with a `plan:` label, by someone who is not a bot:
 * - `edited`, of a bot's comment carrying the issue's status marker, where the edit ticked at
 *   least one box (`tickChanges()` of the event's `changes.body.from` and the new body);
 * - `created`, a comment that quote-replies a question line (`hasQuoteAnswer()`).
 * Everything else is ignored here, and goes on to triage's route, which skips issues with a
 * `plan:` label. The run checks the sender's write access, and that the comment is the App's
 * status comment, live.
 */
export function routeAnswer(payload: WebhookPayload, repo: string, deliveryId: string): PlanRoute {
  const action = payload.action;
  if (action !== "edited" && action !== "created") return { ignore: `issue_comment.${action}` };
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const issue = payload.issue;
  const comment = payload.comment;
  if (!issue || !comment) return { ignore: "issue_comment has no issue or comment" };
  if (issue.pull_request !== undefined) return { ignore: "pull request" };
  if (!labelNames(issue.labels ?? []).some(isPlanLabel)) return { ignore: "no plan label" };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  if (issue.state !== "open") return { ignore: "issue is closed" };
  const sender = payload.sender?.login;
  const base = { issue: issue.number, kind: "answer" as const, deliveryId, sender };
  if (action === "created") {
    if (!hasQuoteAnswer(comment.body ?? "")) return { ignore: "comment quotes no question" };
    return { trigger: comment.id === undefined ? base : { ...base, comment: comment.id } };
  }
  if (!isBot(comment.user) || comment.id === undefined) {
    return { ignore: "edit of a comment that is not the factory's" };
  }
  if (!(comment.body ?? "").includes(statusMarker(issue.number))) {
    return { ignore: "edit of a comment that is not the plan's status" };
  }
  const from = payload.changes?.body?.from;
  if (from === undefined) return { ignore: "edit that did not change the body" };
  const ticks = tickChanges(from, comment.body ?? "");
  if (ticks.length === 0) return { ignore: "edit ticked no box" };
  // When the box was ticked: without it, the answer has no time to record.
  if (!comment.updated_at) return { ignore: "edit with no time" };
  return {
    trigger: {
      ...base,
      edit: {
        comment: comment.id,
        revision: shownRevision(from),
        ticks,
        at: comment.updated_at,
      },
    },
  };
}
