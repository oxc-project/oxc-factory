import { repositoryOf } from "../agents.ts";
import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import { REVIEW_QUEUED } from "../status/events.ts";
import type { RecordedVerdict } from "./planned.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { reviewAuthority, reviewRunId, type Trigger } from "./webhook.ts";

/** Durable Object storage: the verdict posted on each reviewed commit, by its SHA. */
const VERDICT_PREFIX = "verdict:";

/** Durable Object storage: the rebase run that wrote each head commit, by its SHA. */
const REBASE_PREFIX = "rebase:";

/**
 * The longest a review run may take before a command it answers is overdue: its review turn
 * (`review/workflow.ts`'s 60-minute prompt) and the merge wait it may make
 * (`QUEUE_WAIT_MINUTES`, 60 minutes).
 */
const REVIEW_RUN_MS = 2 * 60 * 60_000;

/** The longest a command waits in the queue behind the pull request's other run. */
const REVIEW_QUEUE_WAIT_MS = 60 * 60_000;

/**
 * The review agent: one instance per pull request (`owner/repo#N`). Its Durable Object holds
 * the review's model conversation and sandbox, and queues the pull request's runs (see
 * `QueuedSandboxAgent`), so a push during a review runs after it.
 */
export class ReviewAgent extends QueuedSandboxAgent<Trigger> {
  protected readonly snapshotName = "review";
  protected readonly workflow = "REVIEW_WORKFLOW";
  protected readonly agentName = "review";
  /** A writer's command is recorded, so the sweep files one whose run never answered it. */
  protected readonly commandLimitMs = REVIEW_RUN_MS + REVIEW_QUEUE_WAIT_MS;

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  /**
   * Records the verdict a run posted on the pull request's commit `headSha`, for the plan board's
   * scheduler (`Builder.review()`). Called from the run's workflow, in a step.
   */
  async recordVerdict(headSha: string, verdict: RecordedVerdict): Promise<void> {
    await this.ctx.storage.put(`${VERDICT_PREFIX}${headSha}`, verdict);
  }

  /** The verdict recorded on commit `headSha`, or null when no review of it posted one. */
  async verdict(headSha: string): Promise<RecordedVerdict | null> {
    return (await this.ctx.storage.get<RecordedVerdict>(`${VERDICT_PREFIX}${headSha}`)) ?? null;
  }

  /**
   * Records the rebase run that wrote the pull request's head `headSha`, keyed by exactly that
   * head: review's eligibility (`loadPullRequest()` in `pr.ts`) refuses a head whose trailer
   * names the run recorded for it, so a push past the rebase, which moves the head, ends the
   * refusal by itself. Called from the rebase run's workflow, in its push step.
   */
  async recordRebase(headSha: string, runId: string): Promise<void> {
    await this.ctx.storage.put(`${REBASE_PREFIX}${headSha}`, runId);
  }

  /** The rebase run recorded on commit `headSha`, or null when no rebase of the factory's wrote it. */
  async rebase(headSha: string): Promise<string | null> {
    return (await this.ctx.storage.get<string>(`${REBASE_PREFIX}${headSha}`)) ?? null;
  }

  /**
   * The repository this pull request's runs work on: its instance's own, since the agent is
   * named `${repository}#${pr}` (`reviewAgent()`). Public, so the run it started reads it from
   * the agent, which is the only place a deployment of several repositories keeps it.
   */
  override repository(): string {
    return repositoryOf(this.name);
  }

  protected runId(trigger: Trigger): string {
    return reviewRunId(trigger);
  }

  /**
   * A `/review` command and a `/fix` request need a commenter who can push, checked live. Pushes
   * and the rest are events: whatever triggers it, a run reviews the pull request's head as it
   * is then.
   */
  protected authority(trigger: Trigger): Authority {
    return reviewAuthority(trigger);
  }

  protected describeTrigger(trigger: Trigger): Record<string, unknown> {
    return { pr: trigger.pr, trigger: trigger.kind };
  }

  /**
   * A review waiting for a slot shows as waiting on the pull request's status comment, so it never
   * reads as no review at all (t06). A writer's `/fix` starts no review — its run answers the
   * request or hands it to the plan agent — so it records no such line.
   */
  protected override queuedStatus(trigger: Trigger): { agent: string; phase: string } | null {
    return trigger.kind === "fix-command" ? null : { agent: "review", phase: REVIEW_QUEUED };
  }

  /**
   * The commands this queue records: a writer's `/fix` request and `/review` command. A push or
   * the factory's own hand-over is no command, so it is never recorded. A `/review` carries no
   * comment id in its trigger, so its record names the run alone.
   */
  protected override commandOf(trigger: Trigger): { issue: number; comment: number | null } | null {
    if (trigger.kind !== "fix-command" && trigger.kind !== "command") return null;
    return { issue: trigger.pr, comment: trigger.comment ?? null };
  }
}
