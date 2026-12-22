/**
 * The website's reader of the factory's run history: the agents app (`apps/agents`, Void project
 * `oxc-factory-agents`) records every run and its events and serves them at `/api/runs`, in the
 * shapes Cloudflare's Workflows and Workers Logs APIs gave before the factory left its Cloudflare
 * account. The API is public, as these pages are, so the website holds no token. Server-only.
 */
import { env } from "void/env";

/** The agents app's URL, unless `FACTORY_AGENTS_URL` names another (a preview, local dev). */
export const DEFAULT_AGENTS_URL = "https://oxc-factory-agents.void.app";

/** A failed read: the HTTP status and the agents app's own message. */
export class FactoryApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string): Promise<T> {
  const base = env.FACTORY_AGENTS_URL || DEFAULT_AGENTS_URL;
  const response = await fetch(`${base}${path}`, { headers: { accept: "application/json" } });
  const body = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || body === null) {
    const detail = body?.error || `HTTP ${response.status}`;
    throw new FactoryApiError(`Factory API GET ${path}: ${detail}`, response.status, detail);
  }
  return body;
}

// --- Runs --------------------------------------------------------------------

export type InstanceStatus =
  | "queued"
  | "running"
  | "paused"
  | "errored"
  | "terminated"
  | "complete"
  | "waiting"
  | "waitingForPause"
  | "unknown";

export interface InstanceSummary {
  id: string;
  status: InstanceStatus;
  created_on: string;
  started_on?: string | null;
  ended_on?: string | null;
  trigger_source?: string;
}

export interface StepAttempt {
  start: string;
  end?: string | null;
  success: boolean | null;
  error?: { name: string; message: string } | null;
}

export interface Step {
  name: string;
  type: string;
  start?: string;
  end?: string | null;
  success?: boolean | null;
  attempts?: StepAttempt[];
  output?: unknown;
}

export interface Instance {
  status: InstanceStatus;
  params?: unknown;
  trigger?: { source: string };
  queued?: string;
  start?: string | null;
  end?: string | null;
  success?: boolean | null;
  error?: { name: string; message: string } | null;
  output?: unknown;
  steps?: Step[];
}

/** An agent's latest runs, newest first. */
export function listInstances(workflow: string): Promise<InstanceSummary[]> {
  return request(`/api/runs/${encodeURIComponent(workflow)}`);
}

// --- Events ------------------------------------------------------------------

export interface TelemetryEvent {
  timestamp: number;
  /** The logged value: our structured object, or a platform event's payload. */
  source?: unknown;
  $workers?: { instanceId?: string; scriptName?: string; eventType?: string };
  $metadata: { id: string; level?: string; message?: string; type?: string; service?: string };
}

/** A run, and its events oldest first; `truncated` when it logged more than the API returns. */
export function getRun(
  workflow: string,
  id: string,
): Promise<{ instance: Instance; events: TelemetryEvent[]; truncated: boolean }> {
  return request(`/api/runs/${encodeURIComponent(workflow)}/${encodeURIComponent(id)}`);
}
