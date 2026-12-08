/**
 * Reads runs and logs from the Cloudflare API for the pages' server functions and the `/api`
 * routes. Server-only.
 */
import { toLogEntry, toRunView } from "../run-log.ts";
import type { LogEntry, RunSummary, RunView } from "../run-view.ts";
import { getInstance, listInstances, queryEvents } from "./cloudflare.ts";

/** Margin around a run's start and end when collecting its logs. */
const LOG_MARGIN_MS = 60_000;

/** An agent's recent runs, newest first. */
export async function readRuns(workflow: string): Promise<RunSummary[]> {
  const runs = await listInstances(workflow);
  return runs.map((run) => ({
    id: run.id,
    status: run.status,
    createdOn: run.created_on,
    startedOn: run.started_on ?? null,
    endedOn: run.ended_on ?? null,
    trigger: run.trigger_source ?? null,
  }));
}

/** A run, its steps and its log. */
export async function readRun(
  workflow: string,
  runId: string,
): Promise<{ run: RunView; logs: LogEntry[]; truncated: boolean }> {
  const instance = await getInstance(workflow, runId);
  const start = Date.parse(instance.start ?? instance.queued ?? new Date().toISOString());
  const end = instance.end ? Date.parse(instance.end) : Date.now();
  const { events, truncated } = await queryEvents(start - LOG_MARGIN_MS, end + LOG_MARGIN_MS);
  const logs = events.flatMap((event) => toLogEntry(event, runId) ?? []);
  return { run: toRunView(instance), logs, truncated };
}
