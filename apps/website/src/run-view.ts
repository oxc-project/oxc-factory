/**
 * What the run pages render, built on the server from the Cloudflare API. Every field is
 * plainly serializable (free-form values arrive as JSON strings), as server functions require.
 */

import type { InstanceStatus } from "./server/factory-api.ts";

/** One row of an agent's runs list. */
export interface RunSummary {
  id: string;
  status: InstanceStatus;
  createdOn: string;
  startedOn: string | null;
  endedOn: string | null;
  trigger: string | null;
}

export interface RunStep {
  name: string;
  start: string | null;
  end: string | null;
  /** `null` while the step is running. */
  success: boolean | null;
  attemptCount: number;
  /** Error messages of failed attempts, oldest first. */
  errors: string[];
}

export interface RunView {
  status: InstanceStatus;
  queued: string | null;
  start: string | null;
  end: string | null;
  trigger: string | null;
  error: string | null;
  /** The run's return value as JSON, once it has finished. */
  outputJson: string | null;
  steps: RunStep[];
}

/** A run's log line, normalized from Workers Logs events. */
export interface LogEntry {
  id: string;
  /** Epoch milliseconds. */
  time: number;
  level: "debug" | "info" | "warn" | "error";
  /** `exec`: a sandbox command. `event`: a structured milestone. `platform`: a runtime event. */
  kind: "exec" | "event" | "platform";
  /** Event name (`run-start`, `exec`, ...) or the platform message. */
  title: string;
  /** For events: a one-line preview of the fields, and all of them as pretty JSON. */
  summary?: string;
  /**
   * For events the page reads in words (the skills a run got, loaded, left out or fell back
   * to): the facts as lines, one each. They replace `fieldsJson`, or sit above it when the
   * event has more to say than its lines do (a turn's numbers).
   */
  details?: string[];
  fieldsJson?: string;
  exec?: {
    /** `factory` for the workflow's own commands, or the agent tool that ran it. */
    source: string;
    command: string;
    cwd: string | null;
    exitCode: number;
    durationMs: number;
    stdout: string;
    stderr: string;
    stdinChars: number | null;
  };
}
