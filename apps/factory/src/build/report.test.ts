import { describe, expect, it } from "vite-plus/test";
import type { BoardTask } from "../plan/board.ts";
import { buildPrTitle, renderBuildPrBody } from "./report.ts";

const task: BoardTask = {
  id: "t01",
  title: "Document the   builder",
  depends_on: [],
  files: ["docs/"],
  brief: "Write it. Fixes #7 for @alice.",
  done: ["`docs/build.md` exists", "closes #8"],
  size: "S",
  build: "factory",
  merge: "person",
};

describe("buildPrTitle", () => {
  it("uses the task's title on one line", () => {
    expect(buildPrTitle(task, 5)).toBe("Document the builder");
  });

  it("falls back when the title is empty", () => {
    expect(buildPrTitle({ id: "t03", title: "  " }, 5)).toBe("Build t03 of the plan for #5");
  });

  it("defuses a closing keyword", () => {
    expect(buildPrTitle({ id: "t01", title: "Resolves #3" }, 5)).not.toMatch(/^Resolves #3$/);
  });
});

describe("renderBuildPrBody", () => {
  const body = renderBuildPrBody({
    runId: "build-5-t01-a1",
    repo: "o/r",
    issue: 5,
    approvedSha: "b".repeat(40),
    headSha: "c".repeat(40),
    task,
    report: { implemented: true, reason: "", summary: "Adds it. Closes #9.", tests: [] },
    paths: ["docs/build.md"],
    sensitive: [],
  });

  it("links the approved board and names the task", () => {
    expect(body).toContain(`https://github.com/o/r/blob/${"b".repeat(40)}/board.json`);
    expect(body).toContain("`t01`");
    expect(body).toContain("- `docs/`");
    expect(body).toContain("- `docs/build.md`");
  });

  it("holds no closing keyword or mention from board or agent text", () => {
    expect(body).not.toMatch(/\b(?:fixes|closes) #\d/i);
    expect(body).not.toContain("@alice");
  });
});
