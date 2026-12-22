/**
 * Reads runs and logs from the factory's agents app for the pages' server functions and the
 * `/api` routes. Server-only.
 */
import { toLogEntry, toRunView } from "../run-log.ts";
import type { LogEntry, RunSummary, RunView } from "../run-view.ts";
import { getRun, listInstances } from "./factory-api.ts";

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
  const { instance, events, truncated } = await getRun(workflow, runId);
  const logs = events.flatMap((event) => toLogEntry(event, runId) ?? []);
  return { run: toRunView(instance), logs, truncated };
}
