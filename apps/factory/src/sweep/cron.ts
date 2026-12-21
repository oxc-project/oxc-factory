/**
 * What each of the Worker's cron triggers starts, and the sweep's run id. The Worker has two
 * crons: the sweep's, every hour of every day (`q3`: a Worker cron has no working hours), and the
 * weekly dependency upgrade's, Mondays at 02:00 UTC (bump-deps' cron, which `WeeklyWorkflow`
 * serves since #208). `scheduled()` dispatches on `controller.cron`, so an hourly tick starts the
 * sweep and nothing else: the weekly upgrade runs once a week, never every hour, even though its
 * `weekly` run id names only the repository and the day (`weeklyRunId()`).
 *
 * Pure: no I/O, so it is unit-tested.
 */

/** The sweep's cron: every hour, all day, UTC (q3). */
export const SWEEP_CRON = "0 * * * *";

/** The weekly dependency upgrade's cron: Mondays at 02:00 UTC. */
export const WEEKLY_CRON = "0 2 * * 1";

/** What one cron tick starts. */
export type CronJob = "sweep" | "weekly";

/**
 * The jobs `cron` starts, in the order `scheduled()` runs them: the sweep from `SWEEP_CRON`, the
 * weekly dependency upgrade from `WEEKLY_CRON`, and nothing from any other cron. Monday's 02:00
 * tick fires both crons, so that tick starts both jobs.
 */
export function cronJobs(cron: string): CronJob[] {
  const schedule = cron.trim();
  const jobs: CronJob[] = [];
  if (schedule === SWEEP_CRON) jobs.push("sweep");
  if (schedule === WEEKLY_CRON) jobs.push("weekly");
  return jobs;
}

/**
 * The sweep's run id for the tick at `scheduledTime`, in epoch milliseconds: `sweep-<YYYYMMDDTHHMM>`
 * in UTC. One tick is one run, and a re-delivered tick joins the run it already started. The id
 * holds only letters, digits and `-`, so it is a Workflow instance id and a plan trigger's
 * delivery id too (`isValidDeliveryId()`): the release's advances carry it, so each tick's
 * advance of a board is a run of its own.
 */
export function sweepRunId(scheduledTime: number): string {
  const minute = new Date(scheduledTime).toISOString().slice(0, 16);
  return `sweep-${minute.replace(/[-:]/g, "")}`;
}
