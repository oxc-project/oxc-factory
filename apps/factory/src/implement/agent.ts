import { QueuedSandboxAgent } from "../run-queue.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { implementAuthority, implementRunId, type ImplementTrigger } from "./webhook.ts";

/** Owns the Think conversation, sandbox and queue for one feature issue. */
export class ImplementAgent extends QueuedSandboxAgent<ImplementTrigger> {
  protected readonly snapshotName = "implement";
  protected readonly workflow = "IMPLEMENT_WORKFLOW";
  protected readonly agentName = "implement";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }
  protected repository() {
    return this.env.TRIAGE_REPO;
  }
  protected runId = implementRunId;
  protected authority = implementAuthority;
  protected describeTrigger(trigger: ImplementTrigger) {
    return { issue: trigger.issue, trigger: trigger.kind };
  }
}
