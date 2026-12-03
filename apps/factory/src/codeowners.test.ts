import { describe, expect, it } from "vite-plus/test";
import { changeOwners, ownersOf, parseCodeowners } from "./codeowners.ts";

// The examples from GitHub's CODEOWNERS documentation.
const RULES = parseCodeowners(`
# A comment.
*       @global-owner1 @global-owner2
*.js    @js-owner #This is an inline comment.
*.go docs@example.com
*.txt @octo-org/octocats
/build/logs/ @doctocat
docs/* docs@example.com
apps/ @octocat
/docs/ @doctocat
**/logs @octocat
/apps/ @octocat
/apps/github
`);

describe("ownersOf", () => {
  it("lets the last matching rule decide", () => {
    expect(ownersOf(RULES, "README.md")).toEqual(["global-owner1", "global-owner2"]);
    expect(ownersOf(RULES, "src/index.js")).toEqual(["js-owner"]);
    expect(ownersOf(RULES, "build/logs/out.txt")).toEqual(["octocat"]);
  });

  it("follows GitHub's directory and wildcard rules", () => {
    expect(ownersOf(RULES, "build/logs/a/b.md")).toEqual(["octocat"]);
    expect(ownersOf(parseCodeowners("/build/logs/ @doctocat"), "build/logs/a/b.md")).toEqual([
      "doctocat",
    ]);
    expect(ownersOf(parseCodeowners("/build/logs/ @doctocat"), "x/build/logs/a.md")).toEqual([]);
    expect(ownersOf(parseCodeowners("apps/ @octocat"), "x/apps/a.ts")).toEqual(["octocat"]);
    expect(ownersOf(parseCodeowners("docs/* @d"), "docs/getting-started.md")).toEqual(["d"]);
    expect(ownersOf(parseCodeowners("docs/* @d"), "docs/build-app/troubleshooting.md")).toEqual([]);
    expect(ownersOf(parseCodeowners("**/logs @o"), "deeply/nested/logs/a.md")).toEqual(["o"]);
    expect(ownersOf(parseCodeowners("/apps/github @o"), "apps/github/a.ts")).toEqual(["o"]);
    expect(ownersOf(parseCodeowners("/apps/github @o"), "apps/githubx/a.ts")).toEqual([]);
  });

  it("keeps only users: an issue cannot be assigned to a team or an address", () => {
    expect(ownersOf(RULES, "notes.txt")).toEqual([]);
    expect(ownersOf(RULES, "main.go")).toEqual([]);
  });

  it("leaves a rule without owners unowned", () => {
    expect(ownersOf(RULES, "apps/github/index.ts")).toEqual([]);
    expect(ownersOf(RULES, "apps/other/index.ts")).toEqual(["octocat"]);
  });

  it("is case-sensitive, and reads paths as the agent writes them", () => {
    expect(ownersOf(parseCodeowners("/Apps/ @o"), "apps/a.ts")).toEqual([]);
    expect(ownersOf(parseCodeowners("/apps/ @o"), "./apps/a.ts")).toEqual(["o"]);
  });
});

describe("changeOwners", () => {
  const rules = parseCodeowners("* @Boshen\napps/website/ @alice\napps/factory/src/review/ @bob");

  it("collects each path's owners in order, without repeats", () => {
    expect(
      changeOwners(rules, [
        "apps/factory/src/review/report.ts",
        "apps/website/src/agents.ts",
        "apps/factory/src/review/workflow.ts",
        "README.md",
      ]),
    ).toEqual(["bob", "alice", "Boshen"]);
  });

  it("falls back to the repository's owners", () => {
    expect(changeOwners(rules, [])).toEqual(["Boshen"]);
    expect(changeOwners(parseCodeowners("* @Boshen\n/docs/"), ["docs/a.md"])).toEqual(["Boshen"]);
    expect(changeOwners([], ["a.ts"])).toEqual([]);
  });
});
