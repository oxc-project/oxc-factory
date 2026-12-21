import { describe, expect, test } from "vite-plus/test";
import { AGENTS, findAgent } from "./agents.ts";

describe("the agents the website lists", () => {
  test("lists the sweep agent with its workflow and its hourly schedule", () => {
    expect(findAgent("sweep")).toMatchObject({
      workflow: "sweep",
      schedule: "Hourly, all day UTC",
    });
  });

  test("gives every agent an id of its own and a workflow to read its runs from", () => {
    const ids = AGENTS.map((agent) => agent.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const agent of AGENTS) expect(agent.workflow).not.toBe("");
  });
});
