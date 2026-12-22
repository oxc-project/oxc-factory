import { describe, expect, it } from "vite-plus/test";
import { coveredComment, coveredMarker, renderCovered, type CoveredInput } from "./covered.ts";

const ZWSP = "​";
const input: CoveredInput = {
  issue: 263,
  task: { id: "t02", title: "End the run already-on-main for @alice, closes #9" },
  pr: 70,
  by: "reported",
  commits: ["a".repeat(40), "b".repeat(40)],
  runId: "build-263-t02-aaaaaaa-a1",
};

describe("renderCovered", () => {
  it("names the task and the commits that cover it, under the marker", () => {
    const body = renderCovered(input);
    expect(body.startsWith(coveredMarker(70))).toBe(true);
    expect(body).toContain("### Closed: the default branch already holds `t02`");
    expect(body).toContain("**`t02`** End the run already-on-main for @");
    expect(body).toContain("- `aaaaaaa`");
    expect(body).toContain("- `bbbbbbb`");
    expect(body).toContain("`build-263-t02-aaaaaaa-a1`");
  });

  it("shows the task's title as data, never as a mention or a closing keyword", () => {
    const body = renderCovered(input);
    expect(body).not.toContain("@alice");
    expect(body).toContain(`@${ZWSP}alice`);
    expect(body).not.toMatch(/\bcloses #9\b/i);
  });

  it("says how the factory found the task done, for each way it can", () => {
    expect(renderCovered(input)).toContain(
      "the implementer showed that the task's done conditions already hold there, and the factory's check of that claim passed",
    );
    expect(renderCovered({ ...input, by: "exact" })).toContain(
      "the change this pull request holds is already on the default branch: it leaves the default branch's tree as it is",
    );
  });

  it("says so rather than show an empty list when it could name no commit", () => {
    const body = renderCovered({ ...input, commits: [] });
    expect(body).toContain("could not name the commits that cover it");
    expect(body).not.toContain("- `");
  });
});

describe("coveredComment", () => {
  it("finds the App's oldest comment with the pull request's marker", () => {
    const body = (pr: number) => `${coveredMarker(pr)}\nx`;
    const found = coveredComment(
      [
        { id: 1, user: { login: "mallory" }, body: body(70) },
        { id: 3, user: { login: "app[bot]" }, body: body(70) },
        { id: 2, user: { login: "app[bot]" }, body: body(70) },
        { id: 4, user: { login: "app[bot]" }, body: body(71) },
        { id: 5, user: { login: "app[bot]" }, body: "a comment with no marker" },
      ],
      ["app[bot]"],
      70,
    );
    expect(found).toBe(2);
  });

  it("finds none on a pull request the factory never closed", () => {
    expect(coveredComment([], ["app[bot]"], 70)).toBeNull();
    expect(
      coveredComment(
        [{ id: 1, user: { login: "app[bot]" }, body: coveredMarker(71) }],
        ["app[bot]"],
        70,
      ),
    ).toBeNull();
  });
});
