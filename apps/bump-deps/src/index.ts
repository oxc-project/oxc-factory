import { getAgentByName } from "agents";
import type { BumpAgent } from "./agent.ts";

export { BumpAgent } from "./agent.ts";
export { BumpDepsWorkflow } from "./workflow.ts";

export default {
  // Nothing is served publicly; runs start from the Cron Trigger only.
  fetch() {
    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller, env) {
    const date = new Date(controller.scheduledTime).toISOString().slice(0, 10);
    // One agent (and sandbox) per target repository. The binding refers to this Worker by name,
    // so its generated type is untyped.
    const namespace = env.BUMP_AGENT as DurableObjectNamespace<BumpAgent>;
    const agent = await getAgentByName<Env, BumpAgent>(namespace, env.TARGET_REPO);
    const id = await agent.startRun(date);
    console.log(`bump-deps run ${id} started for ${env.TARGET_REPO}`);
  },
} satisfies ExportedHandler<Env>;
