/**
 * Which webhook deliveries start a plan run or an approval. Pure, so it is unit-tested;
 * `src/index.ts` verifies the signature, tries this route before triage's for issue events, and
 * hands the trigger to the issue's plan agent.
 */
import type { Authority } from "../run-queue-decision.ts";
import { isBot, type WebhookPayload } from "../webhook.ts";

/** The label a direction issue carries; the plan run applies it, and triage skips it. */
export const DIRECTION_LABEL = {
  name: "direction",
  color: "5319e7",
  description: "A direction for the factory to plan; see /plan",
} as const;

/** The command that asks for a plan, as the whole comment. */
export const PLAN_COMMAND = "/plan";

/** The command that approves a board revision, followed by its full commit SHA. */
export const APPROVE_COMMAND = "/approve";

/** `/approve <40 hex>`, the whole comment once trimmed; the SHA in group 1. */
const APPROVE = /^\/approve ([0-9a-f]{40})$/i;

/**
 * What started a plan agent's run:
 * - `plan`: a `/plan` comment; the run plans (or plans again);
 * - `approve`: an `/approve <sha>` comment; the run records the approval of that board;
 * - `manual`: `POST /plan`, a plan run for end-to-end tests.
 */
export type PlanTriggerKind = "plan" | "approve" | "manual";

/** A request to the issue's plan agent; also the PlanWorkflow's params. */
export interface PlanTrigger {
  issue: number;
  kind: PlanTriggerKind;
  /** GitHub's `X-GitHub-Delivery`, or `manual-<ms>`. Part of the run id, so redeliveries dedupe. */
  deliveryId: string;
  /** Who commented, for `plan` and `approve`. The run checks them again, live. */
  commenter?: string;
  /** The comment's id, which the run reads again: it must still exist, unedited. */
  commentId?: number;
  /** For `approve`: the board commit the comment names, lower-cased. */
  sha?: string;
}

export type PlanRoute = { trigger: PlanTrigger } | { ignore: string };

/** What a comment body asks for: `/plan`, `/approve <sha>`, or nothing. */
export type PlanCommand = { kind: "plan" } | { kind: "approve"; sha: string } | null;

/** Parses a whole comment body (trimmed, the command in any case) as a plan command. */
export function parseCommand(body: string): PlanCommand {
  const text = body.trim();
  if (text.toLowerCase() === PLAN_COMMAND) return { kind: "plan" };
  const approve = APPROVE.exec(text);
  if (approve) return { kind: "approve", sha: approve[1]!.toLowerCase() };
  return null;
}

/**
 * Whether a comment's first word is a plan command, `/plan` or `/approve`, whether or not the
 * rest of it parses. Triage ignores such comments, so a malformed `/approve` starts nothing.
 */
export function isPlanCommandComment(body: string): boolean {
  const first = body.trim().split(/\s/, 1)[0]!.toLowerCase();
  return first === PLAN_COMMAND || first === APPROVE_COMMAND;
}

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function planRunId(trigger: Pick<PlanTrigger, "issue" | "kind" | "deliveryId">): string {
  const prefix = trigger.kind === "approve" ? "approve" : "plan";
  return `${prefix}-${trigger.issue}-${trigger.deliveryId}`;
}

/**
 * How far the issue's queue may trust a trigger (see `decide()`): `/plan` and `/approve` need
 * someone who can push, checked live; a manual run is its own authority.
 */
export function planAuthority(trigger: PlanTrigger): Authority {
  if (trigger.kind === "manual") return { kind: "event" };
  return trigger.commenter ? { kind: "writer", login: trigger.commenter } : { kind: "unverified" };
}

/**
 * Decides whether a webhook delivery starts a plan or approval run: an `issue_comment.created`
 * on an open issue (not a pull request) in `repo`, from someone who is not a bot, whose whole
 * body is `/plan` or `/approve <full SHA>`. Everything else is ignored here, and goes on to
 * triage's route. Who commented is checked live by the queue and again by the run, never taken
 * from the payload.
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
): PlanRoute {
  if (event !== "issue_comment") return { ignore: `event ${event}` };
  if (payload.action !== "created") return { ignore: `issue_comment.${payload.action}` };
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const issue = payload.issue;
  if (!issue) return { ignore: `${event} has no issue` };
  if (issue.pull_request !== undefined) return { ignore: "pull request" };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  const command = parseCommand(payload.comment?.body ?? "");
  if (!command) return { ignore: "comment is neither /plan nor /approve <sha>" };
  if (issue.state !== "open") return { ignore: "issue is closed" };
  const commenter = payload.comment?.user?.login;
  if (!commenter) return { ignore: "comment has no author" };
  if (isBot(payload.comment?.user)) return { ignore: `commenter ${commenter} is a bot` };
  const commentId = (payload.comment as { id?: unknown } | undefined)?.id;
  if (typeof commentId !== "number" || !Number.isSafeInteger(commentId) || commentId < 1) {
    return { ignore: "comment has no id" };
  }
  const base = { issue: issue.number, deliveryId, commenter, commentId };
  return command.kind === "plan"
    ? { trigger: { ...base, kind: "plan" } }
    : { trigger: { ...base, kind: "approve", sha: command.sha } };
}
