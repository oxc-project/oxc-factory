import { describe, expect, it } from "vite-plus/test";
import {
  areaCounts,
  changesOutsideArea,
  countAreaFiles,
  resolveChangePaths,
  treePaths,
} from "./count.ts";
import AGENTS from "../../../../AGENTS.md?raw";
import WORKFLOW from "./workflow.ts?raw";

/** A tree listing as the trees API gives it: files, directories, a submodule, no path. */
const TREE = {
  truncated: false,
  tree: [
    { path: "apps/factory/src/plan/board.ts", type: "blob" },
    { path: "apps/factory/src/plan/count.ts", type: "blob" },
    { path: "apps/factory/src/plan", type: "tree" },
    { path: "apps/factory/src/plan/vendor", type: "commit" },
    { path: "AGENTS.md", type: "blob" },
    { type: "blob" },
  ],
};

const PATHS = treePaths(TREE);

describe("treePaths", () => {
  it("lists every file of a recursive listing, and nothing else", () => {
    expect(PATHS).toEqual([
      "apps/factory/src/plan/board.ts",
      "apps/factory/src/plan/count.ts",
      "AGENTS.md",
    ]);
  });

  it("throws rather than count part of a truncated tree", () => {
    expect(() => treePaths({ ...TREE, truncated: true })).toThrow(/too large to list/);
  });
});

describe("countAreaFiles", () => {
  it("counts the files an area holds, by the factory's matcher", () => {
    expect(countAreaFiles(PATHS, ["apps/factory/src/plan/"])).toBe(2);
    expect(countAreaFiles(PATHS, ["apps/factory/src/plan/*.ts"])).toBe(2);
    expect(countAreaFiles(PATHS, ["apps/factory/src/plan/board.ts"])).toBe(1);
    expect(countAreaFiles(PATHS, ["apps/**/count.ts"])).toBe(1);
    expect(countAreaFiles(PATHS, ["apps/factory/src/"])).toBe(2);
    expect(countAreaFiles(PATHS, ["docs/"])).toBe(0);
    expect(countAreaFiles(PATHS, [])).toBe(0);
  });

  it("counts a file once, however many of the area's patterns match it", () => {
    expect(
      countAreaFiles(PATHS, ["apps/factory/src/plan/", "apps/factory/src/plan/board.ts"]),
    ).toBe(2);
  });

  it("counts no file for a pattern that only names a parent directory", () => {
    // `withinPattern()`, not `touchesPattern()`: a task's area is where its files are, and
    // `apps/factory/src/plan` is no file of its own.
    expect(countAreaFiles(PATHS, ["apps/factory/src/plan"])).toBe(0);
    expect(countAreaFiles(PATHS, ["apps/factory/src/plan/"])).toBe(2);
  });
});

describe("areaCounts", () => {
  const tasks = [
    { id: "t01", files: ["apps/factory/src/plan/"] },
    { id: "t02", files: ["AGENTS.md", "docs/"] },
    { id: "t03", files: [] },
  ];

  it("counts each task's area, by task id", () => {
    expect(areaCounts(PATHS, tasks)).toEqual({ t01: 2, t02: 1, t03: 0 });
  });

  it("leaves out a task the plan's own check will refuse", () => {
    expect(
      areaCounts(PATHS, [
        null,
        3,
        { files: ["AGENTS.md"] },
        { id: "t01" },
        { id: "t02", files: "x" },
      ]),
    ).toEqual({});
    expect(areaCounts(PATHS, "not a plan")).toEqual({});
    // A pattern that is not a string is not one: `validatePlan()` reports it.
    expect(areaCounts(PATHS, [{ id: "t01", files: [3, "AGENTS.md"] }])).toEqual({ t01: 1 });
  });
});

describe("resolveChangePaths", () => {
  it("names the file a change is written as, or a tree path that ends at it", () => {
    expect(resolveChangePaths(PATHS, "apps/factory/src/plan/board.ts")).toEqual([
      "apps/factory/src/plan/board.ts",
    ]);
    // The relative form a brief uses: a tree path ends at it.
    expect(resolveChangePaths(PATHS, "plan/board.ts")).toEqual(["apps/factory/src/plan/board.ts"]);
    expect(resolveChangePaths(PATHS, "board.ts")).toEqual(["apps/factory/src/plan/board.ts"]);
    expect(resolveChangePaths(PATHS, "./AGENTS.md")).toEqual(["AGENTS.md"]);
    expect(resolveChangePaths(PATHS, "/AGENTS.md")).toEqual(["AGENTS.md"]);
  });

  it("names no file for one the tree does not hold: a file the task creates", () => {
    expect(resolveChangePaths(PATHS, "plan/new.ts")).toEqual([]);
    expect(resolveChangePaths(PATHS, "docs/README.md")).toEqual([]);
    expect(resolveChangePaths(PATHS, "")).toEqual([]);
  });
});

describe("changesOutsideArea", () => {
  const AREA = ["apps/factory/src/plan/"];

  it("leaves out a change its area matches as written, or resolves into it", () => {
    expect(
      changesOutsideArea(PATHS, ["apps/factory/src/plan/board.ts", "plan/count.ts"], AREA),
    ).toEqual([]);
  });

  it("leaves out a change that names no file at the commit", () => {
    expect(changesOutsideArea(PATHS, ["apps/factory/src/plan/new.ts"], AREA)).toEqual([]);
  });

  it("names a change that resolves to a file outside the area, with the file", () => {
    expect(changesOutsideArea(PATHS, ["AGENTS.md"], AREA)).toEqual([
      { change: "AGENTS.md", file: "AGENTS.md" },
    ]);
    // A bare name that several tree paths end at: the first outside the area is the one named.
    const paths = ["apps/factory/src/plan/count.ts", "apps/website/src/count.ts"];
    expect(changesOutsideArea(paths, ["count.ts"], AREA)).toEqual([
      { change: "count.ts", file: "apps/website/src/count.ts" },
    ]);
  });

  it("keeps the task's order, one entry per change the task lists", () => {
    expect(
      changesOutsideArea(PATHS, ["AGENTS.md", "plan/board.ts", "docs/x.md", "AGENTS.md"], AREA),
    ).toEqual([
      { change: "AGENTS.md", file: "AGENTS.md" },
      { change: "AGENTS.md", file: "AGENTS.md" },
    ]);
  });
});

describe("the plan run's counting steps", () => {
  /** Where `text` first appears in `workflow.ts`, or where `pattern` first matches. */
  function at(text: string | RegExp): number {
    const index = typeof text === "string" ? WORKFLOW.indexOf(text) : WORKFLOW.search(text);
    expect(index, `${String(text)} is in workflow.ts`).toBeGreaterThan(-1);
    return index;
  }

  /**
   * The helper's call for the turn `name`: every turn of the plan's Workflow goes through
   * `promptTurn()` (`../turn-prompt.ts`), which the formatter may break over several lines
   * between the arguments, so the expression reads them across a line break.
   */
  function turn(name: string): RegExp {
    return new RegExp(`promptTurn\\(\\s*step,\\s*this\\.agent,\\s*"${name}",`);
  }

  it("counts the plan's areas in its own step, between the prompt and the check", () => {
    expect(at('step.do("count-files"')).toBeGreaterThan(at(turn("plan")));
    expect(at('step.do("count-files"')).toBeLessThan(at('step.do("validate-plan"'));
    // At the commit the planner read: the step returns every file's path beside the counts, and
    // both reach the check that refuses a task. The check's other arguments (the carry and the
    // previous board) may change; what the counting step returns may not.
    expect(WORKFLOW).toContain("countFilesAt(github, this.#repo, headSha, output.tasks)");
    expect(WORKFLOW).toMatch(
      /checkPlan\(\s*output,\s*policy\.policy,\s*root,\s*counted\.counts,\s*counted\.paths,/,
    );
  });

  it("counts the fix round's plan again", () => {
    expect(at('step.do("count-fixed-files"')).toBeGreaterThan(at(turn("fix-plan")));
    expect(at('step.do("count-fixed-files"')).toBeLessThan(at('step.do("validate-fixed-plan"'));
    expect(WORKFLOW).toContain("countFilesAt(github, this.#repo, headSha, fixed.tasks)");
    expect(WORKFLOW).toMatch(
      /checkPlan\(\s*fixed,\s*policy\.policy,\s*root,\s*fixedTree\.counts,\s*fixedTree\.paths,/,
    );
  });

  it("is listed among the plan run's steps in AGENTS.md", () => {
    expect(AGENTS).toContain("count-files");
    expect(AGENTS).toContain("count-fixed-files");
  });
});
