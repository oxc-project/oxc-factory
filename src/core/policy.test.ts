import { describe, expect, it } from "vite-plus/test";
import { config, item, proven, settings, task } from "./fixtures.ts";
import {
  approves,
  matches,
  mayWrite,
  mergeDecision,
  protectedFiles,
  riskOf,
  unpushable,
} from "./policy.ts";
import { DEFAULT_SETTINGS, readSettings, type Kind } from "./settings.ts";
import type { Finding, ItemData } from "./types.ts";

const decide = (data: ItemData = {}, level = 3, change = {}) =>
  mergeDecision({
    item: item({ state: "merging", data: { ...proven, ...data } }),
    head: "h1",
    ci: "passed",
    settings: settings({ level }),
    config,
    ...change,
  });

describe("levels", () => {
  it("write nothing at 0, comment at 1, push at 2", () => {
    expect(mayWrite(0, "comment")).toBe(false);
    expect(mayWrite(1, "comment")).toBe(true);
    expect(mayWrite(1, "push")).toBe(false);
    expect(mayWrite(2, "push")).toBe(true);
  });
});

describe("globs", () => {
  it.each([
    ["docs/**", "docs/a/b.md", true],
    ["docs/**", "docsx/a.md", false],
    ["**/*.md", "README.md", true],
    ["**/*.md", "a/b.md", true],
    ["*.md", "a/b.md", false],
    ["src/", "src/a.ts", true],
    ["a.c", "abc", false],
  ])("%s on %s is %s", (glob, path, result) => expect(matches(glob, path)).toBe(result));
});

describe("mergeDecision", () => {
  it("merges a change with every proof", () => expect(decide()).toEqual({ merge: true }));
  it.each<[string, ItemData]>([
    ["no proof for a bug", { proven: "h0" }],
    ["checks on another commit", { verified: "h0" }],
    ["a review of another commit", { approved: "h0" }],
    ["a push by someone else", { foreign: true }],
    ["unknown files", { files: [] }],
    ["a workflow", { files: ["src/a.ts", ".github/workflows/ci.yml"] }],
    ["the goals", { files: [".agents/goals.md"] }],
    ["what every agent is told", { files: ["AGENTS.md"] }],
    ["a nested guide", { files: ["src/a/AGENTS.md"] }],
    ["another case of a protected folder", { files: [".GitHub/workflows/ci.yml"] }],
    ["a path the repository protects", { files: ["secret/a"] }],
  ])("refuses %s", (_, data) => expect(decide(data).merge).toBe(false));

  it.each(["none", "pending", "failed"] as const)("refuses when CI is %s", (ci) => {
    expect(decide({}, 3, { ci }).merge).toBe(false);
    expect(decide({ mergeRequest: { by: "ann", head: "h1" } }, 3, { ci }).merge).toBe(false);
    expect(decide({ reverts: "x" }, 3, { ci }).merge).toBe(false);
  });
  it("leaves merging to a person at level 2, unless one asked", () => {
    expect(decide({}, 2).merge).toBe(false);
    expect(decide({ mergeRequest: { by: "ann", head: "h1" } }, 2).merge).toBe(true);
    expect(decide({ mergeRequest: { by: "ann", head: "h0" } }, 2).merge).toBe(false);
  });
  it("needs a review even when a person asked", () => {
    expect(decide({ approved: "h0", mergeRequest: { by: "ann", head: "h1" } }).merge).toBe(false);
  });
  it("follows the rule for the kind of change", () => {
    const merge = { bug: "person", feature: "low-risk", chore: "proven" } as const;
    const by = (kind: Kind, files: string[]) =>
      decide({ files, task: { ...task, kind } }, 3, { settings: settings({ merge }) }).merge;
    expect(by("bug", ["docs/a.md"])).toBe(false);
    expect(by("feature", ["docs/a.md"])).toBe(true);
    expect(by("feature", ["docs/a.md", "src/a.ts"])).toBe(false);
    expect(by("chore", ["src/a.ts"])).toBe(true);
    // No rule opens a protected path, and none matters below level 3.
    expect(by("chore", ["AGENTS.md"])).toBe(false);
    expect(decide({ task: { ...task, kind: "chore" } }, 2).merge).toBe(false);
    expect(decide({ task: undefined }).merge).toBe(false);
    // A kind without a rule, as a damaged row could hold, opens nothing.
    expect(by("other" as Kind, ["src/a.ts"])).toBe(false);
  });
  it("merges a revert at level 2, but not while paused or below", () => {
    expect(decide({ reverts: "x", approved: undefined }, 2).merge).toBe(true);
    expect(decide({ reverts: "x" }, 1).merge).toBe(false);
    expect(decide({}, 3, { settings: settings({ paused: true }) }).merge).toBe(false);
  });
  it("never merges a stranger's pull request alone", () => {
    const pr = item({ kind: "pr", state: "merging", data: proven });
    const base = { head: "h1", ci: "passed", settings: settings(), config } as const;
    expect(mergeDecision({ item: pr, ...base }).merge).toBe(false);
  });
});

describe("risk", () => {
  it("follows paths and size", () => {
    expect(riskOf(["docs/a.md"], 5, config)).toBe("low");
    expect(riskOf(["src/a.ts"], 5, config)).toBe("medium");
    expect(riskOf(["core/a.ts"], 5, config)).toBe("high");
    expect(riskOf(["a/package.json"], 1, config)).toBe("high");
    expect(riskOf(["src/a.ts"], 501, config)).toBe("high");
  });
  it("finds what no agent may push or merge", () => {
    expect(unpushable([".github/a", "src/.github/a"])).toEqual([".github/a"]);
    expect(protectedFiles(["src/a.ts"], config)).toEqual([]);
  });
});

it("a review approves nits and two warnings, not three, and nothing critical", () => {
  const of = (...all: Finding["severity"][]) =>
    all.map((severity) => ({ severity, path: "a", line: 1, title: "t", body: "b" }));
  expect(approves(of("nit", "nit", "warning", "warning"))).toBe(true);
  expect(approves(of("warning", "warning", "warning"))).toBe(false);
  expect(approves(of("critical"))).toBe(false);
});

it("keeps the meaning of a level 4 stored before the merge rules", () => {
  expect(readSettings({ level: 4, maxRuns: 7 })).toMatchObject({
    level: 3,
    maxRuns: 7,
    merge: { bug: "proven", feature: "proven", chore: "proven" },
  });
  expect(readSettings({ level: 2 })).toMatchObject({ level: 2, merge: { bug: "low-risk" } });
  expect(readSettings(undefined)).toEqual(DEFAULT_SETTINGS);
});
