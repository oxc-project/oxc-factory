/**
 * Which webhook deliveries start a review run. Pure, so it is unit-tested; `src/index.ts`
 * verifies the signature and hands the trigger to the pull request's agent.
 */
import { BUMP_DEPS_BRANCH, parseBuildBranch } from "../branches.ts";
import { CAPTAIN_COMMAND, isCaptainCommand } from "../captain/webhook.ts";
import type { RepositoryConfig } from "../environment.ts";
import { FIX_COMMAND, fixRequestText } from "../fix-command.ts";
import type { Authority } from "../run-queue-decision.ts";
import { hasLabel, isBot, labelNames, type WebhookPayload } from "../webhook.ts";

/**
 * The `/fix` command, re-exported here because a `/fix` comment on a pull request is this
 * route's. `src/commands-drift.test.ts` reads every route module's `*_COMMAND` exports, so the
 * command reference names it.
 */
export { FIX_COMMAND };

/**
 * What started a review run. `command` is checked again by the workflow; `fix-command` is a
 * writer's `/fix` comment on a build pull request, which the workflow reads live and hands to the
 * issue's plan agent (`src/fix-command.ts`); `build` is the build workflow handing over a planned
 * task's pull request, and `bump-deps` the bump-deps workflow handing over its own (which no review
 * merges yet: `mergeDecision()` in `report.ts` refuses one until its own file checks land);
 * `rebase` is the rebase queue handing over the pull request it just rebased (`src/rebase/`), whose
 * head the review refuses to merge until a person takes it over (`eligibility()` in `pr.ts`).
 */
export type TriggerKind =
  | "opened"
  | "reopened"
  | "synchronize"
  | "ready"
  | "command"
  | "fix-command"
  | "build"
  | "bump-deps"
  | "rebase";

/** A request to review one pull request; also the ReviewWorkflow's params. */
export interface Trigger {
  pr: number;
  kind: TriggerKind;
  /**
   * GitHub's `X-GitHub-Delivery`, or the hand-over id of the workflow handing it over:
   * `build-<sha>` or `bump-deps-<sha>` (`handOverId()`), or `rebase-<sha>-<entry delivery>`, the
   * rebase queue's (`handOverId()` in `src/rebase/webhook.ts`). Part of the run id, so
   * redeliveries dedupe.
   */
  deliveryId: string;
  /** Who commented, for `command` and `fix-command`. */
  commenter?: string;
  /**
   * For `fix-command`: the `/fix` comment's id. The run reads the comment live by it, never from
   * the payload, and the plan agent's scheduler re-reads it before it grants a round.
   */
  comment?: number;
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

/** What a repository asks review to handle (`review.scope` in `.agents/environment.json`). */
export type Scope = RepositoryConfig["review"]["scope"];

/** A repository that names no scope reviews every pull request, as the factory always has. */
export const DEFAULT_SCOPE: Scope = "all";

/**
 * Whether `branch` is a pull request the factory opened itself: a build branch (`buildBranch()`
 * in `branches.ts`) or bump-deps' (`BUMP_DEPS_BRANCH`). A `factory/feature-<n>` pull request is
 * not one: no run pushes to one any more, and review never merges one.
 */
export function isFactoryBranch(branch: string): boolean {
  return branch === BUMP_DEPS_BRANCH || parseBuildBranch(branch) !== null;
}

/**
 * What the route knows of the repository's review scope, and of the pull request a comment is on.
 * A comment's payload names no head branch, so `src/index.ts` reads it live and passes it here;
 * a pull request's own payload names it, and `head` is left out.
 */
export interface ScopeRules {
  /** The repository's `review.scope`; `all` when it names none. */
  scope: Scope;
  /** The head branch of the pull request a comment is on, read live; null when there is none. */
  head?: string | null;
}

/** Why a fork's pull request event starts no review on its own. */
const FORK =
  "head is not in the repository: a fork's pull request is reviewed on a writer's /review";

/** Why a scope of `factory` leaves a pull request alone. */
const NOT_FACTORY = "the repository reviews only the factory's own pull requests";

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function reviewRunId(trigger: Pick<Trigger, "pr" | "deliveryId">): string {
  return `review-${trigger.pr}-${trigger.deliveryId}`;
}

/**
 * The delivery id of a hand-over from the build or bump-deps workflow: `kind` and the head
 * commit, so a retried hand-over finds its run instead of starting another, and a new head gets
 * a new one. The rebase queue's hand-over id has the same shape, from its own `handOverId()`
 * in `src/rebase/webhook.ts`.
 */
export function handOverId(kind: "build" | "bump-deps", headSha: string): string {
  return `${kind}-${headSha.slice(0, 12)}`;
}

/**
 * How far the pull request's queue may trust a trigger (see `decide()`): a `/review` command and
 * a `/fix` request rest on a commenter, whose write access the queue checks live. Every other
 * trigger is an event: whatever starts it, a run reviews the pull request as it is then.
 */
export function reviewAuthority(trigger: Trigger): Authority {
  if (trigger.kind !== "command" && trigger.kind !== "fix-command") return { kind: "event" };
  return trigger.commenter ? { kind: "writer", login: trigger.commenter } : { kind: "unverified" };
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
 * - a pull request opened, reopened, pushed to, or marked ready for review does, when its head is
 *   in the repository (`pull_request_target`, which carries the same payload, counts too);
 * - a pull request comment that is exactly `/review` does (the workflow checks the commenter
 *   can push);
 * - a pull request comment that is a `/fix` request (`fixRequestText()`) does, as a
 *   `fix-command`: the workflow reads the pull request and the comment live, and hands the
 *   request to the issue's plan agent, whose scheduler decides whether a fix round starts.
 *
 * Bots (the factory included: build, bump-deps and the rebase queue hand their pull requests over
 * directly), drafts, closed pull requests, `review: skip` and other repositories never do, nor do
 * a fork's pull request events: a writer's `/review` comment reviews a fork's pull request. A
 * repository whose config asks for `review.scope: "factory"` reviews only the factory's own pull
 * requests (`isFactoryBranch()`), and leaves a person's alone; a comment's payload names no head
 * branch, so `src/index.ts` reads it live and passes it in `ScopeRules.head`.
 * `review: skip` keeps the factory off a pull request's reviews; a `/fix` asks for a fix round,
 * not a review, so it is routed anyway. bump-deps' pull request is reviewed like any other: its
 * workflow hands it over, and a maintainer's `/review` on it starts a run too.
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
  rules: ScopeRules = { scope: DEFAULT_SCOPE },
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
    // A fork's pull request (its head in another repository, or in one since deleted) gets no
    // automatic review: anyone can push to it. A writer's `/review` still reviews it.
    if (pr.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
      return { ignore: FORK };
    }
    if (hasLabel(labelNames(pr.labels ?? []), SKIP_LABEL))
      return { ignore: `labeled ${SKIP_LABEL}` };
    // A repository that reviews only the factory's own pull requests leaves a person's alone.
    if (rules.scope === "factory" && !isFactoryBranch(pr.head?.ref ?? "")) {
      return { ignore: NOT_FACTORY };
    }
    return { trigger: { pr: pr.number, kind, deliveryId } };
  }

  if (event === "issue_comment") {
    const issue = payload.issue;
    if (!issue || issue.pull_request === undefined) return { ignore: "not a pull request" };
    if (payload.action !== "created") return { ignore: `issue_comment.${payload.action}` };
    // The mention is the captain's alone: a request on a pull request is never a review.
    if (isCaptainCommand(payload.comment?.body)) {
      return { ignore: `comment starts with ${CAPTAIN_COMMAND}` };
    }
    if (issue.state !== "open") return { ignore: "pull request is closed" };
    const commenter = payload.comment?.user?.login;
    if (!commenter) return { ignore: "comment has no author" };
    // The payload names no head ref, and the comment can be deleted or edited before the run
    // reads it: the run reads both live, and refuses one that no longer stands.
    if (fixRequestText(payload.comment?.body) !== null) {
      const comment = payload.comment?.id;
      if (comment === undefined) return { ignore: "the /fix comment has no id" };
      return { trigger: { pr: issue.number, kind: "fix-command", deliveryId, commenter, comment } };
    }
    if (hasLabel(labelNames(issue.labels ?? []), SKIP_LABEL)) {
      return { ignore: `labeled ${SKIP_LABEL}` };
    }
    if (payload.comment?.body?.trim().toLowerCase() === REVIEW_COMMAND) {
      // The same scope as a pull request event's, on the branch the caller read live: a comment's
      // payload names none, and a command with no branch read is no reason to review.
      if (rules.scope === "factory" && !isFactoryBranch(rules.head ?? "")) {
        return { ignore: NOT_FACTORY };
      }
      return { trigger: { pr: issue.number, kind: "command", deliveryId, commenter } };
    }
    return { ignore: "comment is not /review or /fix" };
  }

  return { ignore: `event ${event}` };
}
