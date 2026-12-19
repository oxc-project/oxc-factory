import { repositoryOf } from "../agents.ts";
import type { Authority } from "../run-queue-decision.ts";
import { QueuedSandboxAgent } from "../run-queue.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { rebaseRunId, type Trigger } from "./webhook.ts";

/**
 * The rebase agent: one instance per pull request (`owner/repo#N`). Its Durable Object holds
 * the rebase's model conversation and sandbox, and queues the pull request's runs (see
 * `QueuedSandboxAgent`), so a label that arrives while a rebase runs waits for it.
 *
 * When a run starts is the rebase queue's to say (`src/rebase/queue.ts`, one per repository):
 * it hands the trigger to this agent only when the pull request's entry reaches the queue's
 * head, one entry at a time, so each rebase lands on the default head that includes the
 * previous entry's merge.
 */
export class RebaseAgent extends QueuedSandboxAgent<Trigger> {
  protected readonly snapshotName = "rebase";
  protected readonly workflow = "REBASE_WORKFLOW";
  protected readonly agentName = "rebase";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  /**
   * The repository this pull request's runs work on: its instance's own, since the agent is
   * named `${repository}#${pr}` (`rebaseAgent()`). Public, so the run it started reads it from
   * the agent, which is the only place a deployment of several repositories keeps it.
   */
  override repository(): string {
    return repositoryOf(this.name);
  }

  protected runId(trigger: Trigger): string {
    return rebaseRunId(trigger);
  }

  /**
   * The queue checked the labeler's write access live before it kept the pull request's entry,
   * and the run re-reads the pull request — the label included — before it touches the branch,
   * so the trigger is an event like a push: whatever it says, the run decides on live data.
   */
  protected authority(_trigger: Trigger): Authority {
    return { kind: "event" };
  }

  protected describeTrigger(trigger: Trigger): Record<string, unknown> {
    return { pr: trigger.pr, trigger: trigger.kind };
  }
}
