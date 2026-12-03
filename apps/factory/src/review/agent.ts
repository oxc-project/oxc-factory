import { QueuedSandboxAgent } from "../run-queue.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { reviewRunId, type Trigger } from "./webhook.ts";

/**
 * The review agent: one instance per pull request (`owner/repo#N`). Its Durable Object holds
 * the review's model conversation and sandbox, and queues the pull request's runs (see
 * `QueuedSandboxAgent`), so a push during a review runs after it.
 */
export class ReviewAgent extends QueuedSandboxAgent<Trigger> {
  protected readonly snapshotName = "review";
  protected readonly workflow = "REVIEW_WORKFLOW";
  protected readonly agentName = "review";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  protected runId(trigger: Trigger): string {
    return reviewRunId(trigger);
  }

  protected describeTrigger(trigger: Trigger): Record<string, unknown> {
    return { pr: trigger.pr, trigger: trigger.kind };
  }
}
