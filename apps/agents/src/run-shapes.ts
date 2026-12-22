/**
 * The shapes of the factory's run history (`src/runs.ts`): the website parses runs and events in
 * the shapes Cloudflare's Workflows and Workers Logs APIs gave it, so this app serves those.
 */

/** The Workflows the website shows, by name; each binds as `WORKFLOW_<NAME>`. */
export const WORKFLOWS = [
  "triage",
  "review",
  "captain",
  "plan",
  "build",
  "rebase",
  "weekly",
  "sweep",
] as const;

export type WorkflowName = (typeof WORKFLOWS)[number];

/** One indexed run. Times are epoch ms. */
export interface IndexedRun {
  id: string;
  created: number;
  ended: number | null;
  trigger: string;
}

/** One recorded log event; `entry` is the logged object's JSON, as stored. */
export interface RecordedEvent {
  seq: number;
  time: number;
  level: string;
  entry: string;
}

export function isWorkflowName(name: string): name is WorkflowName {
  return (WORKFLOWS as readonly string[]).includes(name);
}

export function workflowBinding(name: WorkflowName): string {
  return `WORKFLOW_${name.toUpperCase()}`;
}

/** A Workflow instance's status, as its binding reports it. */
export interface LiveStatus {
  status: string;
  error?: { name: string; message: string } | null;
  output?: unknown;
}

/** The Cloudflare Workflows API's instance summary, which the website parses. */
export function toInstanceSummary(run: IndexedRun, live: LiveStatus | null) {
  return {
    id: run.id,
    status: live?.status ?? "unknown",
    created_on: new Date(run.created).toISOString(),
    started_on: new Date(run.created).toISOString(),
    ended_on: run.ended === null ? null : new Date(run.ended).toISOString(),
    trigger_source: run.trigger,
  };
}

/**
 * The Cloudflare Workflows API's instance, which the website parses. The platform's binding
 * reports no steps, so there are none: the run's events say what it did.
 */
export function toInstance(run: IndexedRun, live: LiveStatus | null) {
  const status = live?.status ?? "unknown";
  return {
    status,
    trigger: { source: run.trigger },
    queued: new Date(run.created).toISOString(),
    start: new Date(run.created).toISOString(),
    end: run.ended === null ? null : new Date(run.ended).toISOString(),
    success:
      status === "complete" ? true : status === "errored" || status === "terminated" ? false : null,
    error: live?.error ?? null,
    output: live?.output ?? null,
    steps: [],
  };
}

/** A Workers Logs event, which the website parses: the logged object is its `source`. */
export function toTelemetryEvent(runId: string, event: RecordedEvent) {
  return {
    timestamp: event.time,
    source: JSON.parse(event.entry) as unknown,
    $metadata: { id: `${runId}:${event.seq}`, level: event.level },
  };
}
