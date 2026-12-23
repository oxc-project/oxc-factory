/**
 * Minimal Cloudflare API client for the website's server functions. Server-only: it reads
 * the token from the Worker environment (`void/env`, declared in `env.ts`), so never import it
 * from client code.
 */
import { env } from "void/env";
import { withoutAccount } from "../redact.ts";

const API = "https://api.cloudflare.com/client/v4";

interface Envelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

/** A failed Cloudflare API call: the HTTP status and the API's own error messages. */
export class CloudflareApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!env.CLOUDFLARE_READ_TOKEN) {
    throw new Error("CLOUDFLARE_READ_TOKEN is not set; the website cannot read runs and logs.");
  }
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${env.CLOUDFLARE_READ_TOKEN}`);
  headers.set("content-type", "application/json");
  const response = await fetch(`${API}${path}`, { ...init, headers });
  const body = (await response.json().catch(() => null)) as Envelope<T> | null;
  if (!response.ok || !body?.success) {
    const detail = withoutAccount(
      body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`,
    );
    throw new CloudflareApiError(
      `Cloudflare API ${init.method ?? "GET"} ${withoutAccount(path)}: ${detail}`,
      response.status,
      detail,
    );
  }
  return body.result;
}

let accountId: Promise<string> | undefined;

/** The token is scoped to one account, so that account is the one to read. */
function getAccountId(): Promise<string> {
  accountId ??= request<{ id: string }[]>("/accounts")
    .then((accounts) => {
      const [account] = accounts;
      if (!account || accounts.length > 1) {
        throw new Error(
          `CLOUDFLARE_READ_TOKEN must reach exactly one account, got ${accounts.length}`,
        );
      }
      return account.id;
    })
    .catch((error: unknown) => {
      accountId = undefined;
      throw error;
    });
  return accountId;
}

// --- Workflows ---------------------------------------------------------------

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

export async function listInstances(workflow: string): Promise<InstanceSummary[]> {
  const account = await getAccountId();
  return request(
    `/accounts/${account}/workflows/${encodeURIComponent(workflow)}/instances?per_page=50`,
  );
}

export async function getInstance(workflow: string, id: string): Promise<Instance> {
  const account = await getAccountId();
  return request(
    `/accounts/${account}/workflows/${encodeURIComponent(workflow)}/instances/${encodeURIComponent(id)}`,
  );
}

// --- Workers Logs ------------------------------------------------------------

export interface TelemetryEvent {
  timestamp: number;
  /** The logged value: our structured object, or a platform event's payload. */
  source?: unknown;
  $workers?: { instanceId?: string; scriptName?: string; eventType?: string };
  $metadata: { id: string; level?: string; message?: string; type?: string; service?: string };
}

const PAGE_SIZE = 1000;
const MAX_PAGES = 10;

/** Every event in [from, to] (epoch ms), oldest first. Pages up to MAX_PAGES * PAGE_SIZE. */
export async function queryEvents(
  from: number,
  to: number,
): Promise<{ events: TelemetryEvent[]; truncated: boolean }> {
  const account = await getAccountId();
  const events: TelemetryEvent[] = [];
  let offset: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await request<{ events?: { events?: TelemetryEvent[] } }>(
      `/accounts/${account}/workers/observability/telemetry/query`,
      {
        method: "POST",
        body: JSON.stringify({
          queryId: "oxc-factory-website",
          timeframe: { from, to },
          view: "events",
          limit: PAGE_SIZE,
          offset,
          preview: true,
          parameters: {},
        }),
      },
    );
    const batch = result.events?.events ?? [];
    events.push(...batch);
    if (batch.length < PAGE_SIZE) {
      return { events: events.sort((a, b) => a.timestamp - b.timestamp), truncated: false };
    }
    offset = batch.at(-1)?.$metadata.id;
  }
  return { events: events.sort((a, b) => a.timestamp - b.timestamp), truncated: true };
}
