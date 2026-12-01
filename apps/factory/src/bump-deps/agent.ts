import { SandboxAgent } from "../sandbox-agent.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";

/**
 * The bump-deps agent. One instance (and sandbox) per target repository; its Durable Object
 * starts the weekly run and owns the sandbox the run works in.
 */
export class BumpAgent extends SandboxAgent {
  protected readonly snapshotName = "bump-deps";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  /**
   * Starts (or joins) a run. The cron passes only the date, so a re-delivered cron joins that
   * day's run; manual runs pass their own `id`.
   */
  async startRun(date: string, id = `bump-${date}`): Promise<string> {
    try {
      return await this.runWorkflow("BUMP_WORKFLOW", { date }, { id });
    } catch (error) {
      // Re-delivered cron for the same day: the instance already exists.
      if (error instanceof Error && /already exists/i.test(error.message)) return id;
      throw error;
    }
  }
}
