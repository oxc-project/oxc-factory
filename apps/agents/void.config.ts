import { defineConfig } from "void/config";

/**
 * The factory's agents as a native Void app: its own Void project `oxc-factory-agents`
 * (https://oxc-factory-agents.void.app). A framework app cannot hold Durable Objects or Workflows
 * on a Void platform, so the agents do not share the website's project.
 *
 * Today this holds the spike that checks the platform runs what the factory needs (`routes/spike/`).
 */
export default defineConfig({
  worker: {
    compatibility_date: "2026-11-23",
    compatibility_flags: ["nodejs_compat"],
  },
  sandbox: { instanceType: "standard-1" },
  cloudflare: {
    ai: { binding: "AI" },
    workflows: [
      {
        binding: "WORKFLOW_SPIKE",
        class_name: "SpikeWorkflow",
        name: "spike",
        concurrency: { limit: 2 },
      },
    ],
  },
});
