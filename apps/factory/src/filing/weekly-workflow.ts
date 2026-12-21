/**
 * The weekly dependency upgrade's start (#208): one run per repository and delivery, which the
 * Monday cron and `POST /run` create and nothing else. The Worker entry only creates the instance
 * (`startWeeklyUpgrades()` in `src/index.ts`), so it holds no credential: every GitHub read and
 * write happens here, inside a step, as AGENTS.md's Security rule says.
 *
 * Steps: read-config (the repository's `agents["bump-deps"]` switch; off ends the run) →
 * file-issue (`fileWeeklyUpgrade()`: find the week's issue by its record or marker, else create
 * the `factory: self-filed` label and the issue) → start-plan (enqueue the `bump` trigger on the
 * issue's plan agent, which writes the one-task board and approves it as the factory's own
 * hand-off) → record-end.
 *
 * Each step is safe to retry: the issue is found before it is created, and the plan run's id is
 * built from the issue and the delivery id (`planRunId()`), so a second enqueue finds the run the
 * first started. The instance's own id is built from the repository and the delivery id
 * (`weeklyRunId()` in `./weekly.ts`), so a re-delivered cron creates nothing new.
 *
 * It is a plain Workflow, not an agent's: it holds no conversation and no sandbox, and the plan
 * agent the week's board runs in is named by the issue this run files.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { planAgent } from "../agents.ts";
import { readRepositoryConfig } from "../environment.ts";
import { appCredentials, connectApp, parseRepo } from "../github.ts";
import { log } from "../log.ts";
import { bumpTrigger } from "../plan/webhook.ts";
import { GITHUB_RETRY } from "../steps.ts";
import { fileWeeklyUpgrade } from "./step.ts";

/** What the cron or `POST /run` starts a weekly run with. */
export interface WeeklyParams {
  /** The repository the upgrade runs in: one `PLAN_REPO` lists. */
  repo: string;
  /** The week's date, `YYYY-MM-DD`, from the clock the run was started by. */
  week: string;
  /** The cron's date, or the manual run's id: the plan run's id is built from it. */
  deliveryId: string;
}

/** What a weekly run ends with. */
export type WeeklyResult =
  | { status: "off"; repo: string; week: string }
  | { status: "started"; repo: string; week: string; issue: number; planRun: string };

export class WeeklyWorkflow extends WorkflowEntrypoint<Env, WeeklyParams> {
  async run(event: WorkflowEvent<WeeklyParams>, step: WorkflowStep): Promise<WeeklyResult> {
    const { repo, week, deliveryId } = event.payload;
    const runId = event.instanceId;

    const enabled = await step.do("read-config", GITHUB_RETRY, async () => {
      log("weekly-start", { runId, repo, week });
      const { github } = await connectApp(appCredentials(this.env), parseRepo(repo));
      const config = await readRepositoryConfig(github, repo, runId);
      if (!config.agents["bump-deps"]) log("bump-deps-off", { runId, repo, week });
      return config.agents["bump-deps"];
    });
    if (!enabled) {
      await step.do("record-end", async () => {
        log("run-end", { runId, status: "off", repo, week });
      });
      return { status: "off", repo, week };
    }

    const issue = await step.do("file-issue", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(appCredentials(this.env), parseRepo(repo));
      return fileWeeklyUpgrade({
        env: this.env,
        github,
        botLogin,
        repo,
        week,
        website: this.env.WEBSITE_URL,
      });
    });

    const started = await step.do("start-plan", GITHUB_RETRY, async () => {
      const trigger = bumpTrigger({ issue, week, deliveryId });
      const result = await (await planAgent(this.env, repo, issue)).enqueue(trigger);
      log("bump-deps-started", { runId, repo, issue, week, trigger: trigger.kind, ...result });
      return result.id;
    });

    await step.do("record-end", async () => {
      log("run-end", { runId, status: "started", repo, week, issue, planRun: started });
    });
    return { status: "started", repo, week, issue, planRun: started };
  }
}
