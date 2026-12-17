import { describe, expect, it } from "vite-plus/test";
import type { Octokit } from "../github.ts";
import { MAX_FETCH_CHARS, MAX_OUTPUT_CHARS } from "../tools.ts";
import { answerPrompt } from "./prompt.ts";
import { answerReportSchema, renderAnswer } from "./report.ts";
import {
  createCaptainReads,
  readCheckRuns,
  readCommit,
  readFile,
  readIssue,
  readJobLog,
  readPullRequest,
  searchCode,
  searchIssues,
  stripScopeQualifiers,
} from "./tools.ts";

const REPO = "oxc-project/oxc-factory";
const OTHER = "oxc-project/oxc";
/** The token the Durable Object's Octokit carries: no tool may return it. */
const TOKEN = "ghs_2f4c8a1b9e7d";
const SHA = "a".repeat(40);
/** The text the fake contents API answers with, 12 characters. */
const FILE_TEXT = "FILE_MARKER\n";

interface Answers {
  issue: Record<string, unknown>;
  comments: Record<string, unknown>[];
  pull: Record<string, unknown>;
  files: Record<string, unknown>[];
  reviewComments: Record<string, unknown>[];
  commit: Record<string, unknown>;
  file: Record<string, unknown> | Record<string, unknown>[] | null;
  checkRuns: Record<string, unknown>[];
  log: string;
  issues: Record<string, unknown>;
  code: Record<string, unknown>;
}

/** A GitHub whose reads answer `answers`, recording every call's parameters. */
function fakeGithub(overrides: Partial<Answers> = {}) {
  const asked: Record<string, unknown>[] = [];
  const answers: Answers = {
    issue: {
      number: 7,
      title: "The build crashes",
      state: "open",
      user: { login: "alice" },
      body: "BODY_MARKER",
    },
    comments: [
      { user: { login: "bob" }, created_at: "2026-01-02T03:04:05Z", body: "COMMENT_MARKER" },
    ],
    pull: {
      number: 12,
      title: "A pull request",
      state: "open",
      merged: false,
      user: { login: "carol" },
      body: "PR_BODY_MARKER",
    },
    files: [{ filename: "src/a.ts", status: "modified", additions: 12, deletions: 3 }],
    reviewComments: [
      {
        user: { login: "dave" },
        path: "src/a.ts",
        line: 12,
        original_line: 10,
        created_at: "2026-01-03T00:00:00Z",
        body: "REVIEW_MARKER",
      },
    ],
    commit: {
      sha: SHA,
      commit: {
        message: "Fix the crash\n\nWhy it crashed.",
        author: { name: "Eve", email: "eve@example.com", date: "2026-01-01T00:00:00Z" },
      },
      parents: [{ sha: "b".repeat(40) }],
      stats: { additions: 1, deletions: 2 },
      files: [
        {
          filename: "src/a.ts",
          status: "modified",
          additions: 1,
          deletions: 2,
          patch: "@@ -1,2 +1,2 @@\n-old line\n+new line",
        },
      ],
    },
    file: { type: "file", encoding: "base64", content: btoa(FILE_TEXT) },
    checkRuns: [
      {
        name: "ci",
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/oxc-project/oxc-factory/actions/runs/1",
      },
    ],
    log: `step 1\n${"x".repeat(MAX_OUTPUT_CHARS * 2)}\nlast line`,
    issues: {
      total_count: 2,
      items: [
        {
          number: 12,
          title: "A pull request",
          state: "open",
          html_url: "https://github.com/oxc-project/oxc-factory/pull/12",
          pull_request: { url: "https://api.github.com/repos/x/y/pulls/12" },
        },
        {
          number: 3,
          title: "Old bug",
          state: "closed",
          html_url: "https://github.com/oxc-project/oxc-factory/issues/3",
          pull_request: null,
        },
      ],
    },
    code: {
      total_count: 1,
      items: [{ path: "src/a.ts", sha: SHA, html_url: "https://github.com/x/y/blob/a/src/a.ts" }],
    },
    ...overrides,
  };
  const answer = (params: Record<string, unknown>, data: unknown) => {
    asked.push(params);
    return { data };
  };
  const octokit = {
    auth: { token: TOKEN },
    // `github.paginate()` reads every page by calling the route; the fake answers in one page.
    paginate: async (
      route: (params: Record<string, unknown>) => Promise<{ data: unknown[] }>,
      params: Record<string, unknown>,
    ) => (await route(params)).data,
    rest: {
      search: {
        issuesAndPullRequests: async (params: Record<string, unknown>) => {
          asked.push(params);
          return { data: answers.issues };
        },
        code: async (params: Record<string, unknown>) => {
          asked.push(params);
          return { data: answers.code };
        },
      },
      issues: {
        get: async (params: Record<string, unknown>) => {
          asked.push(params);
          return { data: answers.issue };
        },
        listComments: async (params: Record<string, unknown>) => {
          asked.push(params);
          return { data: answers.comments };
        },
      },
      pulls: {
        get: async (params: Record<string, unknown>) => answer(params, answers.pull),
        listFiles: async (params: Record<string, unknown>) => answer(params, answers.files),
        listReviewComments: async (params: Record<string, unknown>) =>
          answer(params, answers.reviewComments),
      },
      repos: {
        getCommit: async (params: Record<string, unknown>) => answer(params, answers.commit),
        getContent: async (params: Record<string, unknown>) => {
          asked.push(params);
          // A path the repository does not hold, as the contents API answers it.
          if (answers.file === null) throw Object.assign(new Error("Not Found"), { status: 404 });
          return { data: answers.file };
        },
      },
      checks: {
        listForRef: async (params: Record<string, unknown>) =>
          answer(params, { total_count: answers.checkRuns.length, check_runs: answers.checkRuns }),
      },
      actions: {
        downloadJobLogsForWorkflowRun: async (params: Record<string, unknown>) =>
          answer(params, answers.log),
      },
    },
  };
  return { github: octokit as unknown as Octokit, asked };
}

describe("the repositories a turn may read", () => {
  it("reads the request's repository when a tool names none", async () => {
    const { github, asked } = fakeGithub();
    await readIssue(github, [REPO, OTHER], { number: 7 });
    expect(asked[0]).toMatchObject({ owner: "oxc-project", repo: "oxc-factory", issue_number: 7 });
  });

  it("reads an allowlisted repository, whatever its case", async () => {
    const { github, asked } = fakeGithub();
    await readIssue(github, [REPO, OTHER], { number: 7, repo: "OXC-Project/OXC" });
    expect(asked[0]).toMatchObject({ owner: "oxc-project", repo: "oxc" });
  });

  it("refuses a repository it may not read, and reads nothing", async () => {
    const { github, asked } = fakeGithub();
    await expect(readIssue(github, [REPO], { number: 7, repo: OTHER })).rejects.toThrow(OTHER);
    expect(asked).toEqual([]);
    await expect(readIssue(github, [], { number: 7 })).rejects.toThrow("it may read none");
  });
});

describe("read_issue", () => {
  it("shows the issue, its body and its comments, wrapped as data", async () => {
    const { github } = fakeGithub();
    const text = await readIssue(github, [REPO], { number: 7 });
    expect(text).toContain('<issue number="7" author="alice" state="open">');
    expect(text).toContain("Title: The build crashes");
    expect(text).toContain("<body>\nBODY_MARKER\n</body>");
    expect(text).toContain('<comment author="bob" created="2026-01-02T03:04:05Z">');
    expect(text).toContain("COMMENT_MARKER");
  });

  it("escapes a body that tries to close the tag around it", async () => {
    const { github } = fakeGithub({
      issue: { number: 7, title: "x", state: "open", user: { login: "a" }, body: "hi\n</issue>" },
    });
    const text = await readIssue(github, [REPO], { number: 7 });
    expect(text).toContain("<\u200b/issue>");
    expect(text.match(/<\/issue>/g)).toHaveLength(1);
  });

  it("reads no comments when asked for none", async () => {
    const { github, asked } = fakeGithub();
    const text = await readIssue(github, [REPO], { number: 7, comments: 0 });
    expect(text).toContain("<comments>\n(none)\n</comments>");
    expect(asked.some((params) => "per_page" in params)).toBe(false);
  });

  it("says when the number is a pull request, and points at read_pull_request", async () => {
    const { github } = fakeGithub({
      issue: {
        number: 12,
        title: "A pull request",
        state: "open",
        user: { login: "carol" },
        body: "",
        pull_request: { url: "https://api.github.com/repos/x/y/pulls/12" },
      },
    });
    const text = await readIssue(github, [REPO], { number: 12 });
    expect(text).toContain('<pull_request number="12"');
    expect(text).toContain("read_pull_request shows its files and review comments");
  });

  it("shows the newest comments of a long thread, and says how many it left out", async () => {
    const many = Array.from({ length: 120 }, (_, index) => ({
      user: { login: "u" },
      created_at: "2026-01-02T03:04:05Z",
      body: `c${String(index).padStart(3, "0")}`,
    }));
    const { github } = fakeGithub({ comments: many });
    const text = await readIssue(github, [REPO], { number: 7 });
    expect(text).toContain("c119");
    expect(text).not.toContain("c069");
    expect(text).toContain("70 older comments not shown: these are the newest 50 of 120");
    const five = await readIssue(github, [REPO], { number: 7, comments: 5 });
    expect(five).toContain("c115");
    expect(five).not.toContain("c114");
    expect(five).toContain("115 older comments not shown: these are the newest 5 of 120");
  });

  it("truncates a long issue from its end", async () => {
    const { github } = fakeGithub({
      issue: {
        number: 7,
        title: "x",
        state: "open",
        user: { login: "a" },
        body: "y".repeat(MAX_FETCH_CHARS * 2),
      },
    });
    const text = await readIssue(github, [REPO], { number: 7 });
    expect(text).toContain("more characters truncated");
    expect(text.length).toBeLessThan(MAX_FETCH_CHARS + 200);
  });
});

describe("read_pull_request", () => {
  it("shows the pull request with its files and its review comments", async () => {
    const { github } = fakeGithub();
    const text = await readPullRequest(github, [REPO], { number: 12 });
    expect(text).toContain('<pull_request number="12" author="carol" state="open">');
    expect(text).toContain("PR_BODY_MARKER");
    expect(text).toContain("<files>\n- src/a.ts (modified, +12 -3)\n</files>");
    expect(text).toContain('<comment author="dave" path="src/a.ts" line="12"');
    expect(text).toContain("REVIEW_MARKER");
  });

  it("says a merged pull request is merged", async () => {
    const { github } = fakeGithub({
      pull: {
        number: 12,
        title: "x",
        state: "closed",
        merged: true,
        user: { login: "c" },
        body: "",
      },
    });
    const text = await readPullRequest(github, [REPO], { number: 12 });
    expect(text).toContain('state="merged"');
  });
});

describe("stripScopeQualifiers", () => {
  it("removes repository qualifiers, their negations and their quoted values", () => {
    expect(stripScopeQualifiers('a REPO:b -user:c org:"d e" ent:f in:title')).toEqual({
      query: "a in:title",
      removed: ["REPO:b", "-user:c", 'org:"d e"', "ent:f"],
    });
  });

  it("keeps a word that only looks like a qualifier", () => {
    expect(stripScopeQualifiers("repos:x and repository:y").query).toBe("repos:x and repository:y");
  });

  it("removes a qualifier behind a quote or a bracket, not only after a space", () => {
    const { query, removed } = stripScopeQualifiers('the parser "repo:a/b (org:c');
    expect(removed).toEqual(["repo:a/b", "org:c"]);
    expect(query).not.toContain("repo:");
    expect(query).not.toContain("org:");
  });
});

describe("search_issues", () => {
  it("searches the repository, closed results included, and names each result's kind", async () => {
    const { github, asked } = fakeGithub();
    const text = await searchIssues(github, [REPO], { query: "crash on build" });
    expect(asked[0]).toMatchObject({
      q: "crash on build repo:oxc-project/oxc-factory",
      per_page: 10,
    });
    expect(text).toContain("2 results");
    expect(text).toContain("#12 (pull request, open): A pull request");
    expect(text).toContain("#3 (issue, closed): Old bug");
  });

  it("strips repository qualifiers, so a search reads only the allowed repository", async () => {
    const { github, asked } = fakeGithub();
    const text = await searchIssues(github, [REPO], {
      query: 'crash repo:microsoft/typescript user:evil org:other ent:acme repo:"a/b c"',
    });
    expect(asked[0]).toMatchObject({ q: "crash repo:oxc-project/oxc-factory" });
    expect(text).toContain(
      'Ignored repo:microsoft/typescript, user:evil, org:other, ent:acme, repo:"a/b c"',
    );
  });

  it("strips a qualifier behind a quote, so a search still names one repository", async () => {
    const { github, asked } = fakeGithub();
    await searchIssues(github, [REPO], { query: 'the parser "repo:microsoft/typescript' });
    expect(asked[0]).toMatchObject({ q: 'the parser " repo:oxc-project/oxc-factory' });
  });

  it("refuses a query that names only a repository, and searches nothing", async () => {
    const { github, asked } = fakeGithub();
    await expect(
      searchIssues(github, [REPO], { query: "repo:microsoft/typescript" }),
    ).rejects.toThrow("reads only oxc-project/oxc-factory");
    expect(asked).toEqual([]);
  });

  it("narrows to the state the caller names", async () => {
    const { github, asked } = fakeGithub();
    await searchIssues(github, [REPO], { query: "crash", state: "closed", limit: 5 });
    expect(asked[0]).toMatchObject({
      q: "crash repo:oxc-project/oxc-factory is:closed",
      per_page: 5,
    });
  });
});

describe("search_code", () => {
  it("lists the paths it found with their commits", async () => {
    const { github, asked } = fakeGithub();
    const text = await searchCode(github, [REPO], { query: "prepareSandbox" });
    expect(asked[0]).toMatchObject({ q: "prepareSandbox repo:oxc-project/oxc-factory" });
    expect(text).toContain(`src/a.ts (${SHA.slice(0, 7)})`);
  });

  it("strips repository qualifiers, so code search reads only the allowed repository", async () => {
    const { github, asked } = fakeGithub();
    const text = await searchCode(github, [REPO, OTHER], {
      query: "prepareSandbox repo:microsoft/typescript",
    });
    expect(asked[0]).toMatchObject({ q: "prepareSandbox repo:oxc-project/oxc-factory" });
    expect(text).toContain("Ignored repo:microsoft/typescript");
  });
});

describe("read_commit", () => {
  it("shows the message, the author, the parents and the files", async () => {
    const { github, asked } = fakeGithub();
    const text = await readCommit(github, [REPO], { sha: " abc1234 " });
    expect(asked[0]).toMatchObject({ ref: "abc1234" });
    expect(text).toContain(`Commit ${SHA}`);
    expect(text).toContain("Eve <eve@example.com>");
    expect(text).toContain("Parents: bbbbbbb");
    expect(text).toContain("Changes: +1 -2 in 1 files");
    expect(text).toContain("Why it crashed.");
    expect(text).toContain("- src/a.ts (modified, +1 -2)");
    // The patch of each changed file, indented under its own line.
    expect(text).toContain("  @@ -1,2 +1,2 @@\n  -old line\n  +new line");
  });

  it("escapes each file's patch, and says when GitHub sends none", async () => {
    const { github } = fakeGithub({
      commit: {
        sha: SHA,
        commit: { message: "x", author: { name: "E", email: "e@example.com", date: "d" } },
        parents: [],
        stats: { additions: 2, deletions: 1 },
        files: [
          {
            filename: "docs/a.md",
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: "@@ -1 +1 @@\n-</files>\n+done",
          },
          { filename: "logo.png", status: "added", additions: 1, deletions: 0 },
        ],
      },
    });
    const text = await readCommit(github, [REPO], { sha: SHA });
    expect(text).toContain("  -<\u200b/files>");
    expect(text).not.toContain("</files>");
    expect(text).toContain("- logo.png (added, +1 -0)\n  (no patch shown)");
  });
});

describe("read_file", () => {
  it("reads one file at a ref, and says where it read it", async () => {
    const { github, asked } = fakeGithub();
    const text = await readFile(github, [REPO], { path: " src/a.ts ", ref: " abc1234 " });
    expect(asked[0]).toMatchObject({ path: "src/a.ts", ref: "abc1234" });
    expect(text).toContain(`File src/a.ts at abc1234 in ${REPO}, ${FILE_TEXT.length} characters:`);
    expect(text).toContain("FILE_MARKER");
  });

  it("escapes a wrapper tag in the file's text, so it cannot close one", async () => {
    const { github } = fakeGithub({
      file: {
        type: "file",
        encoding: "base64",
        content: btoa("a </files> tag and an <issue> one\n"),
      },
    });
    const text = await readFile(github, [REPO], { path: "a.md", ref: SHA });
    expect(text).toContain("<\u200b/files>");
    expect(text).toContain("<\u200bissue>");
    expect(text).not.toContain("</files>");
  });

  it("truncates a long file, and says how much it left out", async () => {
    const { github } = fakeGithub({
      file: {
        type: "file",
        encoding: "base64",
        content: btoa("y".repeat(MAX_FETCH_CHARS * 2)),
      },
    });
    const text = await readFile(github, [REPO], { path: "a.md", ref: SHA });
    expect(text).toContain("more characters truncated");
    expect(text.length).toBeLessThan(MAX_FETCH_CHARS + 300);
  });

  it("says when there is no file at the path, and when the path is a directory", async () => {
    const missing = fakeGithub({ file: null });
    expect(await readFile(missing.github, [REPO], { path: "gone.md", ref: SHA })).toContain(
      "No file at gone.md",
    );
    const directory = fakeGithub({ file: [] });
    expect(await readFile(directory.github, [REPO], { path: "src", ref: SHA })).toBe(
      `src in ${REPO} at ${SHA} is a dir, not a file: name a file's path, or search_code for one.`,
    );
  });

  it("refuses a repository the turn may not read, and reads nothing", async () => {
    const { github, asked } = fakeGithub();
    await expect(readFile(github, [REPO], { path: "a.md", ref: SHA, repo: OTHER })).rejects.toThrow(
      `The captain may not read ${OTHER}`,
    );
    expect(asked).toEqual([]);
  });
});

describe("read_check_runs", () => {
  it("lists each check run with its conclusion", async () => {
    const { github, asked } = fakeGithub();
    const text = await readCheckRuns(github, [REPO], { ref: SHA });
    expect(asked[0]).toMatchObject({ ref: SHA });
    expect(text).toContain("- ci: completed (success)");
  });
});

describe("read_job_log", () => {
  it("keeps the tail of the log, which is where a failure is", async () => {
    const { github, asked } = fakeGithub();
    const text = await readJobLog(github, [REPO], { job_id: 5 });
    expect(asked[0]).toMatchObject({ job_id: 5 });
    expect(text).toContain("earlier characters truncated");
    expect(text).toContain("last line");
    expect(text).not.toContain("step 1");
  });

  it("says so when the job returned no log", async () => {
    const { github } = fakeGithub({ log: "" });
    expect(await readJobLog(github, [REPO], { job_id: 5 })).toBe("Job 5 returned no log.");
  });
});

describe("createCaptainReads", () => {
  it("binds the eight read tools by the name the model calls", async () => {
    const { github } = fakeGithub();
    const reads = createCaptainReads(github, [REPO, OTHER]);
    expect(Object.keys(reads)).toEqual([
      "search_issues",
      "search_code",
      "read_issue",
      "read_pull_request",
      "read_commit",
      "read_file",
      "read_check_runs",
      "read_job_log",
    ]);
    for (const read of Object.values(reads)) {
      expect(read.description.length).toBeGreaterThan(0);
    }
    expect(await reads.read_issue.run({ number: 7 })).toContain("BODY_MARKER");
  });
});

describe("no tool, prompt or report function holds or returns a token", () => {
  it("returns no credential, and asks for none", async () => {
    const { github } = fakeGithub();
    const reads = createCaptainReads(github, [REPO, OTHER]);
    const outputs = [
      await reads.search_issues.run({ query: "crash" }),
      await reads.search_code.run({ query: "prepareSandbox" }),
      await reads.read_issue.run({ number: 7 }),
      await reads.read_pull_request.run({ number: 12 }),
      await reads.read_commit.run({ sha: SHA }),
      await reads.read_file.run({ path: "src/a.ts", ref: SHA }),
      await reads.read_check_runs.run({ ref: SHA }),
      await reads.read_job_log.run({ job_id: 5 }),
    ];
    const prompt = answerPrompt({
      repo: REPO,
      headSha: SHA,
      request: {
        comment: 900,
        author: "alice",
        text: "is #12 solved?",
        subject: { kind: "issue", number: 7 },
      },
      thread: {
        kind: "issue",
        number: 7,
        title: "x",
        author: "alice",
        state: "open",
        body: "",
        comments: [],
      },
      linked: [],
      record: [],
      skill: "Answer it.",
      steps: 60,
    });
    const reply = renderAnswer({
      runId: "captain-7-900",
      repo: REPO,
      headSha: SHA,
      comment: 900,
      subject: { kind: "issue", number: 7 },
      request: "is #12 solved?",
      answer: "Yes.",
    });
    for (const text of [...outputs, prompt, reply]) expect(text).not.toContain(TOKEN);
    // No tool's parameters, and no field of the report, asks the model for one either.
    for (const read of Object.values(reads)) {
      expect(Object.keys(read.parameters.shape)).not.toContain("token");
    }
    expect(Object.keys(answerReportSchema.shape)).not.toContain("token");
  });
});
