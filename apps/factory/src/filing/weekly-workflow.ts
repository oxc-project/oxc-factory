/**
 * The weekly dependency upgrade's start (#208), which the Monday cron and `POST /run` create and
 * nothing else. The Worker entry only creates the instance (`startWeeklyUpgrades()` in
 * `src/index.ts`), so it holds no credential: every GitHub read and write happens here, inside a
 * step, as AGENTS.md's Security rule says.
 *
 * A run is one of two kinds. The entry creates the list run, which names no repository
 * (`weeklyListRunId()`): list-repositories (`listServedRepositories()`: every repository the
 * factory serves with `agents["bump-deps"]` on) → start:<repo> for each, which creates that
 * repository's run → record-end. A repository's run (`weeklyRunId()`): read-config (the
 * repository's `agents["bump-deps"]` switch, read again; off ends the run) → file-issue
 * (`fileWeeklyUpgrade()`: find the week's issue by its record or marker, else create the
 * `factory: self-filed` label and the issue) → start-plan (enqueue the `bump` trigger on the
 * issue's plan agent, which writes the one-task board and approves it as the factory's own
 * hand-off) → record-end.
 *
 * Each step is safe to retry: a repository's run is created under an id built from the repository
 * and the delivery id, the issue is found before it is created, and the plan run's id is built
 * from the issue and the delivery id (`planRunId()`), so a second enqueue finds the run the first
 * started. The list run's own id is built from the delivery id, so a re-delivered cron creates
 * nothing new.
 *
 * It is a plain Workflow, not an agent's: it holds no conversation and no sandbox, and the plan
 * agent the week's board runs in is named by the issue this run files.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { planAgent } from "../agents.ts";
import { appCredentials, connectApp, parseRepo } from "../github.ts";
import { describeError, log } from "../log.ts";
import { bumpTrigger } from "../plan/webhook.ts";
import { agentServes, listServedRepositories } from "../served.ts";
import { GITHUB_RETRY } from "../steps.ts";
import { fileWeeklyUpgrade } from "./step.ts";
import { weeklyRunId } from "./weekly.ts";

/** What the cron or `POST /run` starts a weekly run with. */
export interface WeeklyParams {
  /**
   * The repository the upgrade runs in, one the factory serves; left out for the list run, which
   * starts one run per served repository.
   */
  repo?: string;
  /** The week's date, `YYYY-MM-DD`, from the clock the run was started by. */
  week: string;
  /** The cron's date, or the manual run's id: the plan run's id is built from it. */
  deliveryId: string;
}

/** What a weekly run ends with. */
export type WeeklyResult =
  /** The list run: the repositories' runs it created or joined. */
  | { status: "listed"; week: string; runs: { repo: string; id: string }[] }
  | { status: "off"; repo: string; week: string }
  | { status: "started"; repo: string; week: string; issue: number; planRun: string };

export class WeeklyWorkflow extends WorkflowEntrypoint<Env, WeeklyParams> {
  async run(event: WorkflowEvent<WeeklyParams>, step: WorkflowStep): Promise<WeeklyResult> {
    const { repo, week, deliveryId } = event.payload;
    const runId = event.instanceId;
    if (repo === undefined) return await this.#list(week, deliveryId, runId, step);

    const enabled = await step.do("read-config", GITHUB_RETRY, async () => {
      log("weekly-start", { runId, repo, week });
      const { github } = await connectApp(appCredentials(this.env), parseRepo(repo));
      const on = await agentServes(github, this.env, repo, "bump-deps", runId);
      if (!on) log("bump-deps-off", { runId, repo, week });
      return on;
    });
    if (!enabled) {
      await step.do("record-end", async () => {
        log("run-end", { runId, status: "off", repo, week });
      });
      return { status: "off", repo, week };
    }

    const issue = await step.do("file-issue", GITHUB_RETRY, async () => {
      const { github, ownLogins } = await connectApp(appCredentials(this.env), parseRepo(repo));
      return fileWeeklyUpgrade({
        env: this.env,
        github,
        ownLogins,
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

  /**
   * The list run: one run per repository the factory serves with the upgrade on, each created
   * under its own id (`weeklyRunId()`), so a step that runs again joins the run it created. A
   * repository whose start fails is logged and left to the next week; the others start.
   */
  async #list(
    week: string,
    deliveryId: string,
    runId: string,
    step: WorkflowStep,
  ): Promise<WeeklyResult> {
    const repos = await step.do("list-repositories", GITHUB_RETRY, async () => {
      log("weekly-list", { runId, week });
      return await listServedRepositories(this.env, "bump-deps", runId);
    });
    const runs: { repo: string; id: string }[] = [];
    for (const repo of repos) {
      const id = weeklyRunId(repo, deliveryId);
      const started = await step
        .do(`start:${repo}`, async () => {
          const params: WeeklyParams = { repo, week, deliveryId };
          try {
            await this.env.WEEKLY_WORKFLOW.create({ id, params });
            log("weekly-started", { runId: id, repo, week, list: runId });
          } catch (error) {
            // A step that runs again: the instance already exists, and the run it started goes on.
            if (error instanceof Error && /already exists/i.test(error.message)) {
              log("weekly-joined", { runId: id, repo, week, list: runId });
              return true;
            }
            log("weekly-start-failed", { runId: id, repo, week, ...describeError(error) }, "error");
            throw error;
          }
          return true;
        })
        // The step's own error is recorded with the run; the other repositories still start.
        .catch(() => false);
      if (started) runs.push({ repo, id });
    }
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "listed", week, runs });
    });
    return { status: "listed", week, runs };
  }
}
