import { describe, expect, it } from "vite-plus/test";
import { boardPath, boardUrl, briefPath, runPath, websiteLink } from "./links.ts";

const REPO = "oxc-project/oxc-factory";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const WEBSITE = "https://factory.example";

describe("the owner's link forms", () => {
  it("names the repository in a board's path, and the task in a brief's", () => {
    expect(boardPath(REPO, 42)).toBe(`/plans/oxc-project/oxc-factory/42`);
    expect(briefPath(REPO, 42, "t03")).toBe(`/plans/oxc-project/oxc-factory/42#t03`);
  });

  it("encodes a run's agent and id", () => {
    expect(runPath("build", "build-42-t01-a1")).toBe("/agents/build/runs/build-42-t01-a1");
    expect(runPath("a/b", "x y")).toBe("/agents/a%2Fb/runs/x%20y");
  });

  it("puts a path on the website, or answers null when it sets none", () => {
    expect(websiteLink(WEBSITE, "/agents/build")).toBe(`${WEBSITE}/agents/build`);
    expect(websiteLink(null, "/agents/build")).toBeNull();
  });
});

describe("boardUrl", () => {
  it("links an issue's board page when the deployment has a website", () => {
    expect(boardUrl({ kind: "issue", repo: REPO, number: 42 }, WEBSITE, SHA)).toEqual({
      link: `[board page](${WEBSITE}/plans/${REPO}/42)`,
    });
  });

  it("falls back to `board.json` at the revision the comment shows, through `blobLink()`", () => {
    expect(boardUrl({ kind: "issue", repo: REPO, number: 42 }, null, SHA)).toEqual({
      link: `[\`board.json\`](https://github.com/${REPO}/blob/${SHA}/board.json)`,
    });
  });

  it("names no page without a website or a revision", () => {
    expect(boardUrl({ kind: "issue", repo: REPO, number: 42 }, null, null)).toBeNull();
  });

  it("links a pull request's owner to its pull request", () => {
    expect(boardUrl({ kind: "pull-request", repo: REPO, number: 7 }, WEBSITE, SHA)).toEqual({
      link: `[pull request](https://github.com/${REPO}/pull/7)`,
    });
  });
});
