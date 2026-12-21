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

  test("lists no bump-deps agent: the weekly upgrade is a plan board's task", () => {
    // The bump-deps agent and its Workflow are gone (#208): the cron files the week's issue, and
    // the plan agent writes and approves its one-task board, which the build agent builds.
    expect(findAgent("bump-deps")).toBeUndefined();
    expect(AGENTS.map((agent) => agent.workflow)).not.toContain("bump-deps");
  });

  test("says on the plan agent that the week's board is its own, and on build that it bumps", () => {
    expect(findAgent("plan")?.description).toContain("weekly dependency upgrade");
    expect(findAgent("build")?.description).toContain("bump-deps skill");
  });
});
