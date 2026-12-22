import { defineScheduled } from "void";
import { dispatch } from "./_dispatch.ts";

/** The weekly dependency upgrade: Mondays at 02:00 UTC (`src/index.ts` dispatches on the cron). */
export const cron = "0 2 * * 1";

export default defineScheduled((controller, env) => dispatch(controller, env));
