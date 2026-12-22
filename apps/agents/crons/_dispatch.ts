import factory from "../src/factory.ts";

/**
 * Hands a cron tick to the factory's `scheduled()`, unless `FACTORY_CRONS` is not `on`
 * (`void.config.ts`): then the tick does nothing, so this deployment does not sweep repositories
 * another deployment also sweeps.
 */
export async function dispatch(controller: ScheduledController, env: unknown): Promise<void> {
  if ((env as { FACTORY_CRONS?: string }).FACTORY_CRONS !== "on") {
    console.log({ event: "cron-off", cron: controller.cron });
    return;
  }
  await factory.scheduled(controller, env);
}
