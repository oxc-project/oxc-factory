import { expect, it } from "vite-plus/test";
import { isGoal } from "./shared.ts";

it("knows a goal with its bullet or without, and nothing the maintainers did not write", () => {
  const goals = "# Goals\n\n## Wanted\n\n- Keep dependencies up to date.\n* Add tests.\n";
  expect(isGoal(goals, "- Keep dependencies up to date.")).toBe(true);
  expect(isGoal(goals, "Keep dependencies up to date.")).toBe(true);
  expect(isGoal(goals, " Add tests. ")).toBe(true);
  for (const wrong of ["Keep dependencies", "## Wanted", "- ", "", "Rewrite it."])
    expect(isGoal(goals, wrong)).toBe(false);
});
