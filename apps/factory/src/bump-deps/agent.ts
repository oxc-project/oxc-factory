import { ownRepository } from "../captain/config.ts";
import { SandboxAgent } from "../sandbox-agent.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";

/**
 * The bump-deps agent. One instance (and sandbox) per repository of `TARGET_REPO`, named after
 * it (`bumpAgent()`); its Durable Object starts the weekly run and owns the sandbox the run
 * works in.
 */
export class BumpAgent extends SandboxAgent {
  protected readonly snapshotName = "bump-deps";

  override getSystemPrompt() {
    return SYSTEM_PROMPT;
  }

  /**
   * The repository this run bumps, `owner/repo`: its instance's own, since `bumpAgent()` names
   * the agent after it. Public, so the run it started reads it from the agent, which is the only
   * place a deployment of several repositories keeps it.
   *
   * An agent whose name is no `owner/repo` bumps the factory's own repository, as a deployment
   * of one repository always did; nothing else names a bump-deps agent, so a name that is no
   * repository is no repository to bump.
   */
  repository(): string {
    return this.name.includes("/") ? this.name : ownRepository(this.env);
  }

  /**
   * The id a cron's run of this repository gets for `date`. It names the repository, since one
   * deployment bumps each repository it lists: two repositories' runs of the same day never
   * share a Workflows instance, and a re-delivered cron joins that day's run of its own
   * repository. Manual runs pass their own `id`.
   */
  runId(date: string): string {
    return `bump-${this.repository().replace("/", "-")}-${date}`;
  }

  /**
   * Starts (or joins) a run. The cron passes only the date, so a re-delivered cron joins that
   * day's run of the same repository (`runId()`); manual runs pass their own `id`.
   */
  async startRun(date: string, id = this.runId(date)): Promise<string> {
    try {
      return await this.runWorkflow("BUMP_WORKFLOW", { date }, { id });
    } catch (error) {
      // Re-delivered cron for the same day: the instance already exists.
      if (error instanceof Error && /already exists/i.test(error.message)) return id;
      throw error;
    }
  }
}
