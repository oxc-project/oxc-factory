import { expect, it } from "vite-plus/test";
import { isGoal } from "./shared.ts";

it("knows a goal with its bullet or without, and nothing the maintainers did not write", () => {
  const goals =
    "# Goals\n\n## Wanted\n\n- Keep dependencies up to date.\n* Add tests.\n- - Add TOML.\n+ Add docs.\n";
  expect(isGoal(goals, "- Keep dependencies up to date.")).toBe(true);
  expect(isGoal(goals, "Keep dependencies up to date.")).toBe(true);
  expect(isGoal(goals, " Add tests. ")).toBe(true);
  expect(isGoal(goals, "Add docs.")).toBe(true);
  expect(isGoal(goals, "+ Add docs.")).toBe(true);
  // A nested bullet belongs to the line once the first is gone.
  expect(isGoal(goals, "- Add TOML.")).toBe(true);
  expect(isGoal(goals, "- - Add TOML.")).toBe(true);
  for (const wrong of ["Keep dependencies", "## Wanted", "- ", "", "Rewrite it."])
    expect(isGoal(goals, wrong)).toBe(false);
  for (const split of ["-\nAdd tests.", "- \nAdd tests.", "-\r\nAdd tests.", "-\u2028Add tests."])
    expect(isGoal(goals, split)).toBe(false);
  expect(isGoal(goals, "* Add tests.\n")).toBe(true);
});
