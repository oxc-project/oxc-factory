import { describe, expect, it } from "vite-plus/test";
import type { Octokit } from "./github.ts";
import {
  closesIssue,
  closingPullOf,
  openClosingPull,
  openPulls,
  ownBuildPull,
  type ClosingPull,
} from "./pulls.ts";

const REPO = "oxc-project/oxc-factory";
const REF = { owner: "oxc-project", repo: "oxc-factory" };
const ISSUE = 43;

/** An open pull request `number` from `branch` in `repo` (this repository by default). */
function pull(
  number: number,
  body: string | null,
  branch = "fix/the-bug",
  repo: string | null = REPO,
): ClosingPull {
  return {
    number,
    body,
    state: "open",
    head: { ref: branch, repo: repo === null ? null : { full_name: repo } },
  };
}

describe("closesIssue", () => {
  it("reads every closing keyword, in any case, with or without a colon", () => {
    for (const body of [
      "Closes #43",
      "close #43",
      "closed #43",
      "fixes #43",
      "fix #43",
      "Fixed #43",
      "RESOLVED #43",
      "resolves #43",
      "resolve #43",
      "Closes: #43",
      "Closes:#43",
    ]) {
      expect(closesIssue(pull(1, body), REPO, ISSUE)).toBe(true);
    }
  });

  it("reads this repository's slug, the `GH-` form and the issue's URL", () => {
    for (const body of [
      "Closes oxc-project/oxc-factory#43",
      "fixes GH-43",
      "Fixes: GH-43",
      "Resolves https://github.com/oxc-project/oxc-factory/issues/43",
      "closes http://www.github.com/oxc-project/oxc-factory/issues/43",
    ]) {
      expect(closesIssue(pull(1, body), REPO, ISSUE)).toBe(true);
    }
  });

  it("reads a keyword on a later line, after other text", () => {
    expect(closesIssue(pull(1, "Some work.\n\nCloses #43\n"), REPO, ISSUE)).toBe(true);
    expect(closesIssue(pull(1, "This is it. Fixes #43."), REPO, ISSUE)).toBe(true);
  });

  it("does not count a body that only mentions the issue", () => {
    expect(closesIssue(pull(1, "see #43"), REPO, ISSUE)).toBe(false);
    expect(closesIssue(pull(1, "This touches the area of #43."), REPO, ISSUE)).toBe(false);
    expect(closesIssue(pull(1, "The fix for #43 is elsewhere"), REPO, ISSUE)).toBe(false);
  });

  it("does not count a longer number", () => {
    expect(closesIssue(pull(1, "Closes #430"), REPO, ISSUE)).toBe(false);
    expect(closesIssue(pull(1, "Closes: #4300"), REPO, ISSUE)).toBe(false);
  });

  it("does not count another repository's issue", () => {
    expect(closesIssue(pull(1, "Closes other/repo#43"), REPO, ISSUE)).toBe(false);
    expect(closesIssue(pull(1, "Fixes https://github.com/other/repo/issues/43"), REPO, ISSUE)).toBe(
      false,
    );
    expect(closesIssue(pull(1, "Resolves other/repo#430"), REPO, ISSUE)).toBe(false);
  });

  it("does not count a keyword that ends another word", () => {
    expect(closesIssue(pull(1, "prefixes #43"), REPO, ISSUE)).toBe(false);
    expect(closesIssue(pull(1, "unclosed #43"), REPO, ISSUE)).toBe(false);
  });

  it("counts only an open pull request", () => {
    expect(closesIssue({ ...pull(1, "Closes #43"), state: "closed" }, REPO, ISSUE)).toBe(false);
    expect(closesIssue({ ...pull(1, "Closes #43"), state: "merged" }, REPO, ISSUE)).toBe(false);
  });

  it("reads a missing body as no closing reference", () => {
    expect(closesIssue(pull(1, null), REPO, ISSUE)).toBe(false);
    expect(closesIssue(pull(1, ""), REPO, ISSUE)).toBe(false);
  });
});

describe("ownBuildPull", () => {
  it("leaves out this issue's own build branch in this repository", () => {
    expect(ownBuildPull(pull(1, "Closes #43", "factory/build-43-t01"), REPO, ISSUE)).toBe(true);
    expect(ownBuildPull(pull(1, "", "factory/build-43-t02"), REPO, ISSUE)).toBe(true);
    expect(
      ownBuildPull(pull(1, "", "factory/build-43-t01", "OXC-Project/OXC-Factory"), REPO, ISSUE),
    ).toBe(true);
  });

  it("counts a fork's branch of the same name, and a head repository that is gone", () => {
    expect(
      ownBuildPull(pull(1, "", "factory/build-43-t01", "someone/oxc-factory"), REPO, ISSUE),
    ).toBe(false);
    expect(ownBuildPull(pull(1, "", "factory/build-43-t01", null), REPO, ISSUE)).toBe(false);
  });

  it("counts another issue's build branch, and any other branch", () => {
    expect(ownBuildPull(pull(1, "", "factory/build-44-t01"), REPO, ISSUE)).toBe(false);
    expect(ownBuildPull(pull(1, "", "factory/build-430-t01"), REPO, ISSUE)).toBe(false);
    expect(ownBuildPull(pull(1, "", "factory/feature-43"), REPO, ISSUE)).toBe(false);
  });
});

describe("closingPullOf", () => {
  it("names the pull request that closes the issue, not the issue's own build pull request", () => {
    const own = pull(7, "Work.\n\nCloses #43", "factory/build-43-t01");
    const person = pull(9, "Fixes #43", "fix/the-bug");
    expect(closingPullOf([own, person], REPO, ISSUE)?.number).toBe(9);
    expect(closingPullOf([own], REPO, ISSUE)).toBeNull();
    expect(closingPullOf([], REPO, ISSUE)).toBeNull();
  });

  it("counts a former App's pull request from any other branch", () => {
    // The check reads no author: whoever wrote the pull request, a closing body on a branch that
    // is not this issue's build branch stops the hand-off.
    expect(closingPullOf([pull(5, "Closes #43", "factory/feature-43")], REPO, ISSUE)?.number).toBe(
      5,
    );
  });
});

/** A GitHub whose `pulls.list` page is `pulls`, recording the parameters `paginate()` was given. */
function githubClient(pulls: readonly unknown[], asked: Record<string, unknown>[] = []): Octokit {
  return {
    paginate: async (_route: unknown, params: Record<string, unknown>) => {
      asked.push(params);
      return pulls;
    },
    rest: { pulls: { list: () => undefined } },
  } as unknown as Octokit;
}

/** A `pulls.list` entry, of which the reader reads five fields. */
function listed(
  number: number,
  body: string | null,
  branch: string,
  repo: string | null = REPO,
): unknown {
  return {
    number,
    body,
    state: "open",
    head: { ref: branch, repo: repo === null ? null : { full_name: repo } },
    user: { login: "someone[bot]" },
    html_url: `https://github.com/${REPO}/pull/${number}`,
  };
}

describe("openPulls", () => {
  it("lists every open pull request, reduced to what the check reads", async () => {
    const asked: Record<string, unknown>[] = [];
    const github = githubClient(
      [listed(9, "Fixes #43", "fix/the-bug"), listed(10, null, "factory/build-43-t01", null)],
      asked,
    );
    expect(await openPulls(github, REF)).toEqual([
      {
        number: 9,
        body: "Fixes #43",
        state: "open",
        head: { ref: "fix/the-bug", repo: { full_name: REPO } },
      },
      {
        number: 10,
        body: null,
        state: "open",
        head: { ref: "factory/build-43-t01", repo: null },
      },
    ]);
    expect(asked).toEqual([{ ...REF, state: "open", per_page: 100 }]);
  });
});

describe("openClosingPull", () => {
  it("names the pull request that closes the issue, and leaves the build's own out", async () => {
    const own = listed(7, "Work.\n\nCloses #43", "factory/build-43-t01");
    const fork = listed(9, "Fixes #43", "factory/build-43-t01", "someone/oxc-factory");
    expect((await openClosingPull(githubClient([own, fork]), REF, ISSUE))?.number).toBe(9);
  });

  it("finds nothing when no open pull request closes the issue", async () => {
    const mention = listed(9, "see #43", "fix/the-bug");
    const own = listed(7, "Closes #43", "factory/build-43-t01");
    expect(await openClosingPull(githubClient([mention, own]), REF, ISSUE)).toBeNull();
    expect(await openClosingPull(githubClient([]), REF, ISSUE)).toBeNull();
  });
});
