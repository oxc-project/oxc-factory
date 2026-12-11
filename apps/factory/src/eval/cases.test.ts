import { describe, expect, it } from "vite-plus/test";
import { type CaseFile, type EvalCase, isFixCase, loadCases } from "./case.ts";

/**
 * Every case file, read when the test's bundle is built: the cases are data in the repository, and
 * nothing here fetches an issue, a board or a commit. The runner reads the same directory from
 * disk (`readCaseFiles()` in `scripts/local.ts`), so this test and a run see the same files.
 */
const files = import.meta.glob("./cases/*.json", {
  query: "?raw",
  import: "default",
  eager: true,
});

/** The files as `loadCases()` takes them: their name in the directory and their text. */
function caseFiles(): CaseFile[] {
  return Object.entries(files).map(([path, text]) => ({
    name: path.slice("./cases/".length),
    text,
  }));
}

function loaded(): EvalCase[] {
  const result = loadCases(caseFiles());
  expect(result.errors).toEqual([]);
  return result.cases;
}

describe("the eval's cases", () => {
  it("passes every case through the loader's validation", () => {
    const cases = loaded();
    expect(cases.length).toBeGreaterThanOrEqual(10);
    expect(cases.length).toBe(Object.keys(files).length);
    expect(cases.map((entry) => entry.id)).toEqual(cases.map((entry) => entry.id).sort());
  });

  it("names every case file after its case's id", () => {
    for (const name of Object.keys(files).map((path) => path.slice("./cases/".length))) {
      expect(name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*\.json$/);
    }
    const ids = loaded().map((entry) => entry.id);
    expect(ids).toEqual(
      Object.keys(files)
        .map((path) => path.slice("./cases/".length, -".json".length))
        .sort(),
    );
  });

  it("covers the three agents, with the mix the eval's direction names", () => {
    const cases = loaded();
    const of = (agent: EvalCase["agent"]) => cases.filter((entry) => entry.agent === agent);
    expect(of("plan").length).toBeGreaterThanOrEqual(3);
    expect(of("build").length).toBeGreaterThanOrEqual(5);
    expect(of("triage").length).toBeGreaterThanOrEqual(3);
    for (const entry of cases) expect(entry.id.startsWith(`${entry.agent}-`)).toBe(true);

    // #43's t01-t04 and #107's tasks: the builds the direction names.
    const builds = of("build").map((entry) => `${entry.input.issue}:${entry.input.task}`);
    expect(builds).toEqual(expect.arrayContaining(["43:t01", "43:t02", "43:t03", "43:t04"]));
    expect(builds.filter((build) => build.startsWith("107:"))).not.toHaveLength(0);
    // The #72 fix, and earlier triage fixes.
    const fixes = of("triage").map((entry) => entry.input.issue);
    expect(fixes).toContain(72);
    expect(fixes.filter((issue) => issue < 72)).not.toHaveLength(0);
    // Directions for the planner, each from the factory's own history.
    expect(of("plan").map((entry) => entry.input.issue)).toEqual(expect.arrayContaining([43, 107]));
  });

  it("holds the fix-round cases, each with the findings recorded on its head", () => {
    const fixes = loaded().filter(isFixCase);
    expect(fixes.length).toBeGreaterThanOrEqual(2);
    for (const entry of fixes) {
      expect(entry.agent).toBe("build");
      expect(entry.caps.fixRounds).toBeGreaterThanOrEqual(1);
      expect(entry.fix.head).toMatch(/^[0-9a-f]{40}$/);
      expect(entry.fix.head).not.toBe(entry.commit);
      expect(entry.fix.review.findings.length).toBeGreaterThan(0);
      // The round is of the pull request whose change merged, so the case scores that history.
      if (entry.known.kind === "merge") {
        expect(entry.fix.pullRequest).toBe(entry.known.pullRequest);
      }
    }
  });

  it("records the input, the commit it runs against and the known good outcome as data", () => {
    for (const entry of loaded()) {
      expect(entry.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(entry.input.repo).toBe("oxc-project/oxc-factory");
      expect(entry.input.title.trim()).not.toBe("");
      expect(entry.input.body.trim()).not.toBe("");
      if (entry.agent === "plan") {
        expect(entry.known.kind).toBe("board");
        if (entry.known.kind === "board") expect(entry.known.board).toMatch(/^[0-9a-f]{40}$/);
        continue;
      }
      expect(entry.known.kind).toBe("merge");
      if (entry.known.kind !== "merge") continue;
      expect(entry.known.pullRequest).toBeGreaterThan(0);
      expect(entry.known.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
      if (entry.agent === "build") {
        expect(entry.input.board).toMatch(/^[0-9a-f]{40}$/);
        expect(entry.input.task).toMatch(/^t\d{2}$/);
      }
    }
  });
});
