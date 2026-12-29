/**
 * Not a model: builds the sandbox every other run starts from. It only ever checks out the default
 * branch, so nothing an issue or a pull request wrote can end up in it.
 */
import { z } from "zod";
import { defineAgent } from "../core/agent.ts";

export const environment = defineAgent({
  name: "environment",
  skill: "",
  tools: [],
  minutes: 1,
  output: z.object({}),
  model: (settings) => settings.buildModel,
  gate: async () => ({}),
  prompt: async () => "",
  act: async ({ params, sandbox }) => ({
    agent: "environment",
    snapshot: await sandbox.snapshot(`${params.repo.replace("/", "-")}-${params.base.slice(0, 9)}`),
  }),
});
