import { defineScheduled } from "void";
import { dispatch } from "./_dispatch.ts";

/** The hourly sweep (`src/sweep/cron.ts`): a red default branch holds new builds for at most two. */
export const cron = "0 * * * *";

export default defineScheduled((controller, env) => dispatch(controller, env));
