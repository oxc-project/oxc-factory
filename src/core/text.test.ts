import { describe, expect, it } from "vite-plus/test";
import { parseCommand } from "./commands.ts";
import { parseConfig } from "./config.ts";
import { item, proven, report, settings } from "./fixtures.ts";
import { diffLines } from "./github.ts";
import { bodyCode, code, comment, fence, neutralize, title } from "./markdown.ts";
import { issueStatus, ownIssue, pullBody, reviewBody } from "./render.ts";
import { allowed } from "./network.ts";
import { inside, parseRaw } from "./sandbox.ts";
import { settingsSchema } from "./settings.ts";

describe("commands", () => {
  it.each([
    ["/merge", { action: "merge", text: "" }],
    ["  /fix rename it\nplease", { action: "fix", text: "rename it\nplease" }],
    ["@factory-app why?", { action: "ask", text: "why?" }],
    ["> /merge", null],
    ["please /merge", null],
    ["/mergeable", null],
    ["/constructor", null],
    ["/open-issue x", null],
    ["@factory-apps hi", null],
    ["@factory-app", null],
  ])("%j", (body, command) => expect(parseCommand(body, "factory-app")).toEqual(command));
});

describe("markdown", () => {
  it("defuses mentions, markers and closing keywords", () => {
    const text = neutralize("@ann Fixes #1, closes: #2 <!-- oxc-factory:status -->");
    expect(text).not.toMatch(/@ann|Fixes #|closes:|<!--/);
    expect(neutralize("a prefix and fixtures")).toBe("a prefix and fixtures");
    expect(comment("Fixes #1 @ann")).toMatch(/^Fixes #1 @\u200bann$/);
  });
  it("keeps a title's fix type, but no reference after it", () => {
    expect(title("fix: crash on\nempty input")).toBe("fix: crash on empty input");
    expect(title("fix(parser)!: crash")).toBe("fix(parser)!: crash");
    for (const text of [
      "fix: #12",
      "fix: GH-12",
      "fix: a/b#12",
      "fix: https://github.com/a/b/issues/1",
      "fix #12",
    ]) {
      expect(title(text)).not.toMatch(/^fix/);
    }
    expect(title("fix: x fixes #3")).not.toContain("fixes");
  });
  it("cannot be broken out of", () => {
    expect(code("a`b")).toBe("``a`b``");
    expect(bodyCode("a`b")).toBe("``a`b``");
    expect(fence("```\n@x")).toMatch(/^````\n/);
  });
  it("keeps closing keywords readable in a review's inline code", () => {
    expect(code("src/fix.ts")).toBe("`src/fix.ts`");
    expect(code("@ann <!-- x -->")).not.toContain("@ann");
    expect(code("@ann <!-- x -->")).not.toContain("<!--");
    expect(bodyCode("src/fix.ts")).toBe("`src/f\u200bix.ts`");
  });
});

describe("rendering", () => {
  it("shows an issue's tasks and what a person can do", () => {
    const issue = item({
      id: "issue-1",
      kind: "issue",
      state: "waiting",
      note: "Not reproduced.",
      data: { triage: report },
    });
    const text = issueStatus(issue, [
      item({ state: "done", data: proven }),
      item({ state: "building" }),
    ]);
    expect(text).toContain("- [x] Fix the crash (#7).");
    expect(text).toContain("- [ ] Fix the crash. Building");
    expect(text).toContain("`/approve`");
  });
  it("says that a person is needed when one of its tasks waits for one", () => {
    const issue = item({ kind: "issue", state: "tracking", note: "It needs a person." });
    const text = issueStatus(issue, [item({ state: "building" }), item({ state: "needs-human" })]);
    expect(text).toMatch(/^\*\*Needs a person\*\*: It needs a person\./);
    expect(text).toContain("`/retry`");
    expect(issueStatus(issue, [item({ state: "building" })])).toMatch(/^\*\*In progress\*\*/);
  });
  it("says in the pull request what was proven, and never how it is checked", () => {
    const body = pullBody({
      issue: 1,
      report: {
        title: "t",
        summary: "Closes #9",
        testCommand: "vp test a",
        testFiles: [],
        blocked: "",
      },
      checks: [{ id: "a", behavior: "Prints nothing", script: "secret-script" }],
      proven: true,
      outside: [],
    });
    expect(body).toContain("fails without it");
    expect(body).not.toMatch(/Closes #9|secret-script/);
  });
  it("defuses closing keywords in a pull request body's inline code", () => {
    const body = pullBody({
      issue: 1,
      report: {
        title: "t",
        summary: "Fixes it",
        testCommand: "vp test fixes #1",
        testFiles: [],
        blocked: "",
      },
      checks: [{ id: "a", behavior: "Closes #2", script: "secret-script" }],
      proven: true,
      outside: ["src/fix.ts"],
    });
    expect(body).toContain("f\u200bix.ts");
    expect(body).not.toContain("fixes #1");
    expect(body).not.toContain("Closes #2");
  });
  it("keeps a review short enough for GitHub", () => {
    const finding = { severity: "nit", path: "a.ts", line: null, title: "t" } as const;
    const findings = Array.from({ length: 20 }, () => ({ ...finding, body: "x".repeat(6000) }));
    const body = reviewBody({ assessment: "Read it.", findings }, "low", () => false);
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("Cut");
  });
  it("puts findings that cannot be inline in the review's body", () => {
    const finding = {
      severity: "warning",
      path: "a.ts",
      line: 3,
      title: "Wrong",
      body: "@all",
    } as const;
    const text = reviewBody({ assessment: "Read it.", findings: [finding] }, "low", () => false);
    expect(text).toContain("`a.ts:3`");
    expect(text).not.toContain("@all");
    expect(ownIssue("<!-- x -->").match(/<!--/g)).toHaveLength(1);
  });
  it("keeps a review finding's path readable while defusing mentions and markers", () => {
    const finding = {
      severity: "warning",
      path: "src/fix.ts",
      line: 3,
      title: "Wrong @ann",
      body: "Closes nothing <!-- oxc-factory:own --> @all",
    } as const;
    const text = reviewBody({ assessment: "Read it.", findings: [finding] }, "low", () => false);
    expect(text).toContain("`src/fix.ts:3`");
    expect(text).toContain("@\u200bann");
    expect(text).toContain("@\u200ball");
    expect(text).not.toContain("<!--");
  });
});

describe("the sandbox's network", () => {
  it.each([
    ["GET", "https://registry.npmjs.org/zod", true],
    ["POST", "https://github.com/a/b.git/git-upload-pack", true],
    ["POST", "https://github.com/a/b.git/git-receive-pack", false],
    ["PUT", "https://registry.npmjs.org/zod", false],
    ["POST", "https://registry.npmjs.org/git-upload-pack", false],
    ["GET", "https://example.com/", false],
    ["GET", "https://github.com.example.com/", false],
    ["GET", "https://github.com:8443/", false],
    ["GET", "https://a:b@github.com/", false],
    ["GET", "https://api.github.com/", false],
  ])("%s %s is %s", (method, url, ok) => expect(allowed(method, new URL(url))).toBe(ok));
});

describe("inputs", () => {
  it("refuses paths outside the workspace", () => {
    expect(inside("src/../a.ts")).toBe("/workspace/a.ts");
    for (const path of ["../etc/passwd", "/etc/passwd", "/workspace/../x", "."]) {
      expect(() => inside(path)).toThrow();
    }
  });
  it("reads git's raw diff and refuses submodules", () => {
    const [a, b] = ["a".repeat(40), "b".repeat(40)];
    expect(
      parseRaw(`:100644 100755 ${a} ${b} M\0x\0:100644 000000 ${a} ${"0".repeat(40)} D\0y z\0`),
    ).toEqual([
      { path: "x", mode: "100755", blob: b },
      { path: "y z", mode: "100644", blob: null },
    ]);
    expect(() => parseRaw(`:000000 160000 ${a} ${b} A\0sub\0`)).toThrow("160000");
    expect(() => parseRaw("nonsense\0x\0")).toThrow();
  });
  it("finds the lines a review can mark", () => {
    expect([...diffLines("@@ -1,2 +5,3 @@\n a\n-b\n+c\n+d")]).toEqual([5, 6, 7]);
  });
  it("refuses unknown configuration, and one model for both jobs", () => {
    expect(() => parseConfig('{"setup":"","check":"x","typo":1}')).toThrow();
    const { buildModel } = settings();
    expect(settingsSchema.safeParse({ reviewModel: buildModel }).success).toBe(false);
    expect(settingsSchema.safeParse({ level: 4 }).success).toBe(false);
  });
});
