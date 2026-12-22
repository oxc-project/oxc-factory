/**
 * The factory's run history on a Void platform, which keeps no Workflows list or queryable logs
 * for a project: this app records them, and serves them to the website (`routes/api/runs/`) in
 * the shapes the website read from Cloudflare's Workflows and Workers Logs APIs.
 *
 * - `RunIndex`, one per Workflow (`workflow` name): the runs it started, newest first. Each
 *   Workflow class is wrapped (`indexed()`) so its run adds itself when it starts and stamps its
 *   end when `run()` settles.
 * - `RunLog`, one per run (its ID): the events the factory logged with that `runId`, through
 *   `log()`'s sink (`recordLogs()`). Deleted 30 days after its first event.
 * - A run's status is read live from its Workflow binding.
 */
import {
  DurableObject,
  type WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  env as workerEnv,
  waitUntil,
} from "cloudflare:workers";
import type { IndexedRun, RecordedEvent, WorkflowName } from "./run-shapes.ts";

export * from "./run-shapes.ts";

/** Runs `RunIndex` keeps per Workflow; the website lists 50. */
export const MAX_INDEXED_RUNS = 500;

/** How long a run's events are kept, as on the Cloudflare deployment's retention. */
export const RUN_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Events the API returns for one run, oldest first; the website's page cap. */
export const MAX_RUN_EVENTS = 10_000;

/** The bindings this module reads; the Workflows' are looked up by name. */
interface RunBindings {
  RUN_INDEX: DurableObjectNamespace<RunIndex>;
  RUN_LOG: DurableObjectNamespace<RunLog>;
  [binding: string]: unknown;
}

/** The runs one Workflow started. */
export class RunIndex extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, created INTEGER NOT NULL, ended INTEGER, trigger TEXT NOT NULL)",
    );
  }

  /** Adds a run once; a replayed start keeps the first. Keeps the newest `MAX_INDEXED_RUNS`. */
  add(id: string, created: number, trigger: string): void {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO runs (id, created, trigger) VALUES (?, ?, ?)",
      id,
      created,
      trigger,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM runs WHERE id NOT IN (SELECT id FROM runs ORDER BY created DESC LIMIT ?)",
      MAX_INDEXED_RUNS,
    );
  }

  /** Stamps a run's end, once. */
  end(id: string, ended: number): void {
    this.ctx.storage.sql.exec(
      "UPDATE runs SET ended = ? WHERE id = ? AND ended IS NULL",
      ended,
      id,
    );
  }

  list(limit: number): IndexedRun[] {
    return this.ctx.storage.sql
      .exec<{ id: string; created: number; ended: number | null; trigger: string }>(
        "SELECT id, created, ended, trigger FROM runs ORDER BY created DESC LIMIT ?",
        limit,
      )
      .toArray();
  }

  get(id: string): IndexedRun | null {
    return (
      this.ctx.storage.sql
        .exec<{ id: string; created: number; ended: number | null; trigger: string }>(
          "SELECT id, created, ended, trigger FROM runs WHERE id = ?",
          id,
        )
        .toArray()[0] ?? null
    );
  }
}

/** One run's events. */
export class RunLog extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, level TEXT NOT NULL, entry TEXT NOT NULL)",
    );
  }

  async append(time: number, level: string, entry: Record<string, unknown>): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO events (time, level, entry) VALUES (?, ?, ?)",
      time,
      level,
      JSON.stringify(entry),
    );
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(time + RUN_LOG_RETENTION_MS);
    }
  }

  read(limit: number): RecordedEvent[] {
    return this.ctx.storage.sql
      .exec<{ seq: number; time: number; level: string; entry: string }>(
        "SELECT seq, time, level, entry FROM events ORDER BY seq LIMIT ?",
        limit,
      )
      .toArray();
  }

  count(): number {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events").one().n;
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

/**
 * `log()`'s sink: an entry with a `runId` goes to that run's `RunLog`, kept alive past the step
 * or request that logged it. Entries without one stay in the platform's logs only.
 */
export function recordLogs(entry: Record<string, unknown>, level: string, time: number): void {
  const runId = entry.runId;
  if (typeof runId !== "string" || runId === "") return;
  const bindings = workerEnv as unknown as RunBindings;
  waitUntil(
    bindings.RUN_LOG.getByName(runId)
      .append(time, level, entry)
      .catch((error: unknown) =>
        console.warn({ event: "run-log-failed", runId, message: String(error) }),
      ),
  );
}

/** A Workflow class, as far as `indexed()` needs it. */
// oxlint-disable-next-line typescript/no-explicit-any -- a mixin's constructor takes `any[]`
type WorkflowClass = new (...args: any[]) => WorkflowEntrypoint<never, never>;

/**
 * `Base` with its runs indexed: `run()` adds the instance to its Workflow's `RunIndex` before the
 * factory's code, and stamps its end once that settles. Both are idempotent, so a replayed `run()`
 * changes nothing. An index the run cannot reach fails the run, rather than leave a run the
 * website cannot list.
 */
export function indexed<T extends WorkflowClass>(name: WorkflowName, Base: T): T {
  return class extends Base {
    override async run(
      event: Readonly<WorkflowEvent<never>>,
      step: WorkflowStep,
    ): Promise<unknown> {
      const runs = (workerEnv as unknown as RunBindings).RUN_INDEX.getByName(name);
      await runs.add(event.instanceId, event.timestamp.getTime(), "workflow");
      try {
        return await super.run(event, step);
      } finally {
        waitUntil(runs.end(event.instanceId, Date.now()).catch(() => {}));
      }
    }
  };
}
