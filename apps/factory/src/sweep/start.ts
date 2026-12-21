/**
 * Starting one sweep, as `scheduled()` does: one run per cron tick, whose id names the tick
 * (`sweepRunId()`), so a re-delivered tick joins the run it already started instead of sweeping
 * twice.
 */
import { sweepRunId } from "./cron.ts";
import type { SweepParams } from "./workflow.ts";

/** Starts the sweep for the tick at `scheduledTime`, in epoch milliseconds, and answers its id. */
export async function startSweep(env: Env, scheduledTime: number): Promise<string> {
  const id = sweepRunId(scheduledTime);
  const params: SweepParams = { tick: scheduledTime };
  try {
    await env.SWEEP_WORKFLOW.create({ id, params });
  } catch (error) {
    // Re-delivered cron for the same tick: the instance already exists.
    if (error instanceof Error && /already exists/i.test(error.message)) return id;
    throw error;
  }
  return id;
}
