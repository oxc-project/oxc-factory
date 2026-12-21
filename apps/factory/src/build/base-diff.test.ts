import { describe, expect, it } from "vite-plus/test";
import { LIST_FILES_LIMIT } from "../review/report.ts";
import { COMPARE_FILE_CAP } from "../review/merge.ts";
import {
  MAX_BASE_DIFF_PATHS,
  MAX_COVERING_COMMITS,
  checkAlreadyDone,
  coveringCommits,
  listPaths,
  readsBaseDiff,
  shapeCompare,
  siblingPull,
  taskBaseDiff,
  type CompareResponse,
  type ListedFile,
} from "./base-diff.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

/** A file as the compare API or `pulls.listFiles` lists it. */
function file(filename: string, previous?: string): ListedFile {
  return previous === undefined ? { filename } : { filename, previous_filename: previous };
}

/** A compare of `files` from `shas`, `ahead` unless `status` says otherwise. */
function compared(
  files: ListedFile[] | undefined,
  options: { status?: string; shas?: string[] } = {},
): CompareResponse {
  const shas = options.shas ?? ["c".repeat(40)];
  return { status: options.status ?? "ahead", commits: shas.map((sha) => ({ sha })), files };
}

/** The per-task view of `compare` over the area `files`, with `overrides`. */
function view(overrides: Partial<Parameters<typeof taskBaseDiff>[0]> = {}) {
  return taskBaseDiff({
    base: BASE,
    head: HEAD,
    compare: shapeCompare(compared([file("docs/a.md")])),
    files: ["docs/"],
    siblings: [],
    ...overrides,
  });
}

describe("shapeCompare", () => {
  it("keeps the status, the commit shas and every path, renames' old paths included", () => {
    const shas = ["1".repeat(40), "2".repeat(40)];
    expect(
      shapeCompare(compared([file("docs/new.md", "docs/old.md"), file("docs/a.md")], { shas })),
    ).toEqual({
      status: "ahead",
      complete: true,
      commits: shas,
      paths: ["docs/old.md", "docs/new.md", "docs/a.md"],
    });
  });

  it("is complete with no path for an identical compare", () => {
    expect(shapeCompare(compared(undefined, { status: "identical", shas: [] }))).toEqual({
      status: "identical",
      complete: true,
      commits: [],
      paths: [],
    });
    expect(
      view({ compare: shapeCompare(compared(undefined, { status: "identical", shas: [] })) }),
    ).toMatchObject({ complete: true, commits: 0, paths: [], siblings: [] });
  });

  it("is incomplete for every status but ahead and identical", () => {
    for (const status of ["behind", "diverged"]) {
      const shaped = shapeCompare(compared([file("docs/a.md")], { status }));
      expect(shaped.status).toBe(status);
      expect(shaped.complete).toBe(false);
      expect(view({ compare: shaped })).toMatchObject({ complete: false, paths: [] });
    }
  });

  it("is incomplete when GitHub refuses the compare with 404 or 422", () => {
    expect(shapeCompare(null)).toEqual({ status: null, complete: false, commits: [], paths: [] });
    expect(view({ compare: shapeCompare(null) })).toMatchObject({
      status: null,
      complete: false,
      commits: 0,
      paths: [],
    });
  });

  it("is incomplete when GitHub cuts the file list at the compare's cap", () => {
    const files = Array.from({ length: COMPARE_FILE_CAP }, (_, index) => file(`docs/${index}.md`));
    const shaped = shapeCompare(compared(files));
    expect(shaped.complete).toBe(false);
    // The paths it did list are kept, so a reader can see how far the list went.
    expect(shaped.paths).toHaveLength(COMPARE_FILE_CAP);
    expect(view({ compare: shaped })).toMatchObject({ complete: false, paths: [] });
  });

  it("is incomplete when GitHub omits the files of an ahead compare", () => {
    expect(shapeCompare(compared(undefined)).complete).toBe(false);
  });
});

describe("taskBaseDiff", () => {
  it("keeps only the paths in the task's area, in the compare's order", () => {
    const compare = shapeCompare(
      compared([file("src/a.ts"), file("docs/b.md"), file("docs/a.md"), file("docs/")]),
    );
    expect(view({ compare }).paths).toEqual(["docs/b.md", "docs/a.md"]);
  });

  it(`lists at most ${MAX_BASE_DIFF_PATHS} paths, and is incomplete above that`, () => {
    const paths = (count: number) =>
      Array.from({ length: count }, (_, index) => file(`docs/${index}.md`));
    const atCap = view({ compare: shapeCompare(compared(paths(MAX_BASE_DIFF_PATHS))) });
    expect(atCap.complete).toBe(true);
    expect(atCap.paths).toHaveLength(MAX_BASE_DIFF_PATHS);
    const over = view({ compare: shapeCompare(compared(paths(MAX_BASE_DIFF_PATHS + 1))) });
    expect(over.complete).toBe(false);
    expect(over.paths).toEqual([]);
  });

  it("marks the paths a sibling task's pull request already changed", () => {
    const compare = shapeCompare(compared([file("docs/a.md"), file("docs/b.md")]));
    const diff = view({
      compare,
      siblings: [
        { pr: 15, paths: ["docs/a.md", "src/a.ts"] },
        { pr: 12, paths: ["docs/a.md"] },
      ],
    });
    expect(diff.complete).toBe(true);
    expect(diff.paths).toEqual(["docs/a.md", "docs/b.md"]);
    expect(diff.siblings).toEqual([{ path: "docs/a.md", prs: [12, 15] }]);
  });

  it("is incomplete, with no list and no marks, when a sibling's file list is cut", () => {
    const compare = shapeCompare(compared([file("docs/a.md")]));
    const diff = view({ compare, siblings: [{ pr: 12, paths: null }] });
    expect(diff.complete).toBe(false);
    expect(diff.paths).toEqual([]);
    expect(diff.siblings).toEqual([]);
  });

  it("keeps the commit count, so the prompt can state it", () => {
    const compare = shapeCompare(
      compared([file("docs/a.md")], { shas: ["1".repeat(40), "2".repeat(40), "3".repeat(40)] }),
    );
    expect(view({ compare }).commits).toBe(3);
  });
});

describe("siblingPull", () => {
  it("lists a pull request's paths, renames' old paths included", () => {
    expect(siblingPull(12, [file("docs/new.md", "docs/old.md")])).toEqual({
      pr: 12,
      paths: ["docs/old.md", "docs/new.md"],
    });
  });

  it("gives no paths for a list GitHub cut at its cap", () => {
    const listed = Array.from({ length: LIST_FILES_LIMIT }, (_, index) => file(`docs/${index}.md`));
    expect(siblingPull(12, listed)).toEqual({ pr: 12, paths: null });
  });
});

describe("listPaths", () => {
  it("counts a renamed file at its old path and its new one, once each", () => {
    expect(listPaths([file("docs/a.md"), file("docs/b.md", "docs/a.md")])).toEqual([
      "docs/a.md",
      "docs/b.md",
    ]);
  });
});

describe("readsBaseDiff", () => {
  it("reads it for a first attempt and a conflict rebuild, never for a review's or a writer's round", () => {
    expect(readsBaseDiff(null)).toBe(true);
    expect(readsBaseDiff("conflict")).toBe(true);
    expect(readsBaseDiff("review")).toBe(false);
    expect(readsBaseDiff("writer")).toBe(false);
  });
});

describe("checkAlreadyDone", () => {
  /** The diff since the base for two changed docs, with `overrides`. */
  const changed = (overrides: Partial<Parameters<typeof view>[0]> = {}) =>
    view({
      compare: shapeCompare(compared([file("docs/a.md"), file("docs/b.md")])),
      ...overrides,
    });
  const claim = {
    diff: changed(),
    cited: ["docs/a.md"],
    changes: ["docs/a.md"],
    source: null,
  };

  it("passes when the list is complete and holds the cited paths and the task's changes", () => {
    expect(checkAlreadyDone(claim)).toEqual({ ok: true, paths: ["docs/a.md"] });
    expect(
      checkAlreadyDone({
        ...claim,
        cited: ["docs/b.md", "docs/a.md"],
        changes: ["docs/a.md", "docs/b.md"],
      }),
    ).toEqual({ ok: true, paths: ["docs/b.md", "docs/a.md"] });
  });

  it("matches a changes entry as written, or as the end of a path", () => {
    expect(checkAlreadyDone({ ...claim, changes: ["a.md"] })).toEqual({
      ok: true,
      paths: ["docs/a.md"],
    });
    expect(checkAlreadyDone({ ...claim, changes: ["./docs/a.md"] })).toMatchObject({ ok: true });
    // A path that only starts like the entry is not it.
    expect(checkAlreadyDone({ ...claim, changes: ["cs/a.md"] })).toMatchObject({
      ok: false,
      problem: "uncovered",
    });
  });

  it("deduplicates the cited paths, in the claim's order", () => {
    expect(checkAlreadyDone({ ...claim, cited: ["docs/b.md", "docs/a.md", "docs/b.md"] })).toEqual({
      ok: true,
      paths: ["docs/b.md", "docs/a.md"],
    });
  });

  it("fails when the list is not complete, or the run read none", () => {
    for (const diff of [
      null,
      changed({ compare: shapeCompare(null) }),
      changed({ compare: shapeCompare(compared(undefined)) }),
    ]) {
      expect(checkAlreadyDone({ ...claim, diff })).toEqual({
        ok: false,
        problem: "incomplete",
        paths: ["docs/a.md"],
      });
    }
    // A list GitHub cut for a sibling's file list is incomplete too.
    expect(
      checkAlreadyDone({ ...claim, diff: changed({ siblings: [{ pr: 12, paths: null }] }) }),
    ).toMatchObject({ ok: false, problem: "incomplete" });
  });

  it("fails for a shortcut board, which has no planner's changes", () => {
    expect(checkAlreadyDone({ ...claim, source: "implement" })).toMatchObject({
      ok: false,
      problem: "source",
    });
    expect(checkAlreadyDone({ ...claim, source: "bug" })).toMatchObject({
      ok: false,
      problem: "source",
    });
  });

  it("fails when the task names no changed file", () => {
    expect(checkAlreadyDone({ ...claim, changes: [] })).toEqual({
      ok: false,
      problem: "empty-changes",
      paths: ["docs/a.md"],
    });
  });

  it("fails when the claim cites no path", () => {
    expect(checkAlreadyDone({ ...claim, cited: [] })).toEqual({
      ok: false,
      problem: "uncited",
      paths: [],
    });
  });

  it("fails when a cited path is not in the list", () => {
    expect(checkAlreadyDone({ ...claim, cited: ["docs/a.md", "docs/c.md"] })).toEqual({
      ok: false,
      problem: "unlisted",
      paths: ["docs/a.md", "docs/c.md"],
    });
    // A path outside the task's area is not in the list either.
    expect(checkAlreadyDone({ ...claim, cited: ["src/a.ts"] })).toMatchObject({
      ok: false,
      problem: "unlisted",
    });
  });

  it("fails when a cited path was changed by this board's own task", () => {
    const diff = changed({ siblings: [{ pr: 12, paths: ["docs/a.md"] }] });
    expect(checkAlreadyDone({ ...claim, diff })).toEqual({
      ok: false,
      problem: "sibling",
      paths: ["docs/a.md"],
    });
    // The other path is the merged work's alone, so it passes.
    expect(checkAlreadyDone({ ...claim, diff, cited: ["docs/b.md"] })).toMatchObject({ ok: true });
  });

  it("fails when an entry of the task's changes matches no path in the list", () => {
    expect(checkAlreadyDone({ ...claim, changes: ["docs/a.md", "docs/new.ts"] })).toEqual({
      ok: false,
      problem: "uncovered",
      paths: ["docs/a.md"],
    });
  });
});

describe("coveringCommits", () => {
  const sha = (digit: string) => digit.repeat(40);
  const listed = [sha("a"), sha("b")];

  it("keeps only the commits the compare lists, once each, in GitHub's order", () => {
    expect(
      coveringCommits(
        [
          [sha("0"), sha("a")],
          [sha("b"), sha("a")],
        ],
        listed,
      ),
    ).toEqual(listed);
    expect(coveringCommits([[sha("b"), sha("a")]], listed)).toEqual([sha("b"), sha("a")]);
  });

  it("is empty when no commit the compare lists touched a cited path", () => {
    expect(coveringCommits([[sha("0")]], listed)).toEqual([]);
    expect(coveringCommits([], listed)).toEqual([]);
  });

  it(`names at most ${MAX_COVERING_COMMITS}`, () => {
    const many = Array.from({ length: MAX_COVERING_COMMITS + 5 }, (_, index) =>
      index.toString(16).padStart(40, "0"),
    );
    expect(coveringCommits([many], many)).toEqual(many.slice(0, MAX_COVERING_COMMITS));
    expect(MAX_COVERING_COMMITS).toBe(10);
  });
});
