import { defineScheduled } from "void";
import factory from "../src/factory.ts";

/** The weekly dependency upgrade: Mondays at 02:00 UTC (`src/index.ts` dispatches on the cron). */
export const cron = "0 2 * * 1";

export default defineScheduled(async (controller, env) => {
  await factory.scheduled(controller, env);
});
