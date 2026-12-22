import { getAgentByName } from "agents";
import { defineHandler } from "void";
import { env as values } from "void/env";
import type { SpikeAgent, SpikeEnv } from "../../durable-objects/spike-agent.ts";

/**
 * GET /spike/<probe>: runs one check of the platform from inside the spike's agent. Needs
 * `Authorization: Bearer <FACTORY_RUN_TOKEN>`, as the probes spend model and sandbox time.
 * `probe` is `sandbox`, `model` (`?model=@cf/...`), `workflow` or `pong`.
 */
export const GET = defineHandler(async (c) => {
  const token = values.FACTORY_RUN_TOKEN;
  if (!token || c.req.header("authorization") !== `Bearer ${token}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const agent = await getAgentByName<SpikeEnv, SpikeAgent>(
    (c.env as unknown as SpikeEnv).SPIKE_AGENT,
    c.req.query("name") ?? "spike",
  );
  const probe = c.req.param("probe");
  try {
    switch (probe) {
      case "sandbox":
        return c.json(await agent.probeSandbox());
      case "model":
        return c.json(await agent.probeModel(c.req.query("model") ?? "@cf/zai-org/glm-5.3"));
      case "workflow":
        return c.json(await agent.probeWorkflow());
      case "pong":
        return c.json(await agent.lastPong());
      default:
        return c.json({ error: `unknown probe ${probe}` }, 404);
    }
  } catch (error) {
    return c.json(
      { probe, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) },
      500,
    );
  }
});
