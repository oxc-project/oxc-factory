import { defineScheduled } from "void";
import factory from "../src/factory.ts";

/** The hourly sweep (`src/sweep/cron.ts`): a red default branch holds new builds for at most two. */
export const cron = "0 * * * *";

export default defineScheduled(async (controller, env) => {
  await factory.scheduled(controller, env);
});
