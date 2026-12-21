/**
 * Which webhook deliveries start a triage run. Pure, so it is unit-tested; `src/index.ts`
 * verifies the signature and hands the trigger to the issue's agent.
 */
import { CAPTAIN_COMMAND, isCaptainCommand } from "../captain/webhook.ts";
import { DEFAULT_CONFIG, type RepositoryConfig } from "../environment.ts";
import type { Authority } from "../run-queue-decision.ts";
import { hasLabel, isBot, labelNames, type WebhookPayload } from "../webhook.ts";
import { SKIP_LABEL, STATE_LABELS, planLabel } from "./labels.ts";

/**
 * What started a triage run. `command`, `reply` and `comment` are checked again by the workflow.
 * A `comment` is any other person's comment, where the repository's `triage.rerun.any_comment`
 * asks for one.
 */
export type TriggerKind = "opened" | "reopened" | "command" | "reply" | "comment" | "manual";

/** A request to triage one issue; also the TriageWorkflow's params. */
export interface Trigger {
  issue: number;
  kind: TriggerKind;
  /** GitHub's `X-GitHub-Delivery`, or `manual-<ms>`. Part of the run id, so redeliveries dedupe. */
  deliveryId: string;
  /** Who commented, for `command`, `reply` and `comment`. */
  commenter?: string;
  /**
   * The re-run command the comment was, lowercased, for `command`: the run checks the
   * repository still names it. A trigger queued before it was kept means `/triage`.
   */
  command?: string;
}

export type Route = { trigger: Trigger } | { ignore: string };

/** The maintainer command that reruns triage, as the whole comment. */
export const TRIAGE_COMMAND = "/triage";

/**
 * Which comments re-run triage on an issue: the repository's `triage.rerun`
 * (`readRepositoryConfig()`). A repository without the key gets today's rules: a writer's
 * `/triage` and the author's reply to `triage: needs info`.
 */
export type RerunRules = RepositoryConfig["triage"]["rerun"];

/** The rules of a repository that sets none. */
export const DEFAULT_RERUN: RerunRules = DEFAULT_CONFIG.triage.rerun;

/**
 * How many runs in a row may fail on an issue before a `comment` trigger starts no more of them.
 * A run that triages the issue, or keeps its earlier triage, starts the count again; a skipped
 * run changes nothing. A writer's `/triage`, the author's reply and a reopening are never
 * stopped by it.
 */
export const MAX_FAILED_RUNS = 3;

/**
 * The issue's runs that failed in a row, newest last, after run `runId` ended (`failed` or not):
 * one that did not fail clears them, a run counts once however often its end is recorded, and
 * only the newest `MAX_FAILED_RUNS` are kept, all the cap reads.
 */
export function failedRunsAfter(
  previous: readonly string[],
  runId: string,
  failed: boolean,
): string[] {
  if (!failed) return [];
  if (previous.includes(runId)) return [...previous];
  return [...previous, runId].slice(-MAX_FAILED_RUNS);
}

/**
 * Why a comment's run stops before it starts, or null when it goes on, by the repository's
 * re-run rules as the run reads them again (`rerun`): a command it no longer names, an author's
 * reply it no longer takes, or any other comment once it no longer re-runs on one, or once the
 * issue's last `MAX_FAILED_RUNS` runs failed (`failedRuns`). Other triggers always go on.
 */
export function rerunRefusal(
  trigger: Pick<Trigger, "kind" | "command">,
  rerun: RerunRules,
  failedRuns: number,
): string | null {
  if (trigger.kind === "command") {
    const command = trigger.command ?? TRIAGE_COMMAND;
    if (rerun.commands.some((name) => name.toLowerCase() === command)) return null;
    return `the repository no longer re-runs triage on ${command}`;
  }
  if (trigger.kind === "reply") {
    return rerun.author_reply
      ? null
      : "the repository no longer re-runs triage on the author's reply";
  }
  if (trigger.kind !== "comment") return null;
  if (!rerun.any_comment) return "the repository no longer re-runs triage on any comment";
  if (failedRuns >= MAX_FAILED_RUNS) {
    return `the issue's last ${failedRuns} triage runs failed, so a comment starts no more until a run that does not fail`;
  }
  return null;
}

/**
 * Whether the route needs the repository's re-run rules for this delivery: a new comment, the
 * only delivery they decide. The caller reads them (`readRepositoryConfig()`) only then.
 */
export function readsRerunRules(event: string, payload: WebhookPayload): boolean {
  return (
    event === "issue_comment" &&
    payload.action === "created" &&
    payload.issue?.state === "open" &&
    !isBot(payload.sender)
  );
}

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function triageRunId(trigger: Pick<Trigger, "issue" | "deliveryId">): string {
  return `triage-${trigger.issue}-${trigger.deliveryId}`;
}

/**
 * How far the issue's queue may trust a trigger (see `decide()`): a `/triage` command needs
 * someone who can push, checked live; the author's reply rests on a label only the run checks,
 * and any other comment on the repository's config, which the run reads again.
 */
export function triggerAuthority(trigger: Trigger): Authority {
  if (trigger.kind === "command") {
    return trigger.commenter
      ? { kind: "writer", login: trigger.commenter }
      : { kind: "unverified" };
  }
  if (trigger.kind === "reply" || trigger.kind === "comment") return { kind: "unverified" };
  return { kind: "event" };
}

/**
 * Decides whether a webhook delivery starts a triage run:
 *
 * - `issues.opened` and `issues.reopened` always do;
 * - an issue comment that is exactly one of `rerun.commands` (`/triage` by default) does (the
 *   workflow checks the commenter can push, because webhooks report private organization members
 *   as contributors);
 * - with `rerun.author_reply` (the default), the issue author's comment does while the issue is
 *   labeled `triage: needs info`;
 * - with `rerun.any_comment`, any other person's comment on the open issue does, as a `comment`
 *   trigger: the run's model judges whether it changes the triage.
 *
 * `rerun` is the repository's `triage.rerun`; without it, today's rules (`DEFAULT_RERUN`).
 * Bots (the factory included), pull requests, closed issues and other repositories never do;
 * nor does an issue with any `plan:` or `implement:` label, which the plan agent handles
 * (`src/plan/webhook.ts`).
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
  rerun: RerunRules = DEFAULT_RERUN,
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
  const plan = planLabel(labels);
  if (plan) return { ignore: `labeled ${plan}` };

  if (event === "issues") {
    if (payload.action === "opened" || payload.action === "reopened") {
      return { trigger: { issue: issue.number, kind: payload.action, deliveryId } };
    }
    return { ignore: `issues.${payload.action}` };
  }

  if (event === "issue_comment") {
    if (payload.action !== "created") return { ignore: `issue_comment.${payload.action}` };
    if (issue.state !== "open") return { ignore: "issue is closed" };
    const commenter = payload.comment?.user?.login;
    if (!commenter) return { ignore: "comment has no author" };
    // The mention is the captain's alone: the author's mention on a `triage: needs info` issue is
    // not this route's reply.
    if (isCaptainCommand(payload.comment?.body)) {
      return { ignore: `comment starts with ${CAPTAIN_COMMAND}` };
    }
    const body = payload.comment?.body?.trim().toLowerCase();
    const command = rerun.commands.find((name) => name.toLowerCase() === body)?.toLowerCase();
    if (command !== undefined) {
      return { trigger: { issue: issue.number, kind: "command", deliveryId, commenter, command } };
    }
    if (
      rerun.author_reply &&
      commenter === issue.user?.login &&
      hasLabel(labels, STATE_LABELS.needsInfo.name)
    ) {
      return { trigger: { issue: issue.number, kind: "reply", deliveryId, commenter } };
    }
    if (rerun.any_comment) {
      return { trigger: { issue: issue.number, kind: "comment", deliveryId, commenter } };
    }
    return { ignore: "comment is no re-run command, and not a reply the repository re-runs on" };
  }

  return { ignore: `event ${event}` };
}
