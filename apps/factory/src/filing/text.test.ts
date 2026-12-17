import { describe, expect, it } from "vite-plus/test";
import {
  MAX_REPEAT_LINES,
  filedMarker,
  repeatComment,
  repeatMarker,
  reportBody,
  reportTitle,
} from "./text.ts";
import {
  buildFailureReport,
  envBrokenReport,
  idlePullRequestReport,
  incompleteReviewReport,
  mainRedReport,
  planFailureReport,
  reportKey,
  stuckRunReport,
  unansweredCommandReport,
  type BuildReport,
  type Report,
} from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const RUN = "build-7-aaaaaaaa";
const WEBSITE = "https://factory.example.com";
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

/** A build whose gate failed: the `build:gate` source, which the base's checks judge first. */
const BUILD: BuildReport = {
  kind: "build",
  repo: REPO,
  issue: 225,
  task: "t01",
  rev: REV,
  run: RUN,
  why: { kind: "gate", exitCode: 1 },
};

describe("reportTitle", () => {
  it("titles a build from its kind and its numbers alone", () => {
    expect(reportTitle(BUILD)).toBe("Factory: #225 t01 build failed (gate)");
  });

  it("titles every kind from its kind and its numbers", () => {
    expect(
      reportTitle(incompleteReviewReport({ repo: REPO, pr: 123, rev: REV, run: "review-9-bbbb" })),
    ).toBe("Factory: #123 review posted nothing (post-incomplete)");
    expect(reportTitle(mainRedReport(REPO))).toBe("Factory: the default branch is red");
    expect(reportTitle(envBrokenReport(REPO))).toBe("Factory: the factory's own check is red");
    expect(
      reportTitle(
        stuckRunReport({ repo: REPO, issue: 225, task: "t01", run: RUN, agent: "build" }),
      ),
    ).toBe("Factory: #225 t01 run is stuck");
    expect(reportTitle(idlePullRequestReport({ repo: REPO, pr: 123 }))).toBe(
      "Factory: #123 App pull request is idle",
    );
    expect(reportTitle(unansweredCommandReport({ repo: REPO, issue: 225, comment: 9 }))).toBe(
      "Factory: #225 a command has no answer",
    );
    const plan = planFailureReport({
      repo: REPO,
      issue: 225,
      rev: REV,
      run: "plan-9-aaaa",
      cause: { step: "plan", timedOut: false },
    });
    expect(reportTitle(plan as Report)).toBe("Factory: #225 plan run failed (planner)");
  });

  it("never takes a task's, pull request's or branch's title", () => {
    const titled: BuildReport = { ...BUILD, task: "Fix the parser: it drops `)`" };
    expect(reportTitle(titled)).toBe("Factory: #225 a task build failed (gate)");
    expect(reportTitle(titled)).not.toContain("parser");
  });
});

describe("reportBody", () => {
  it("holds the kind, the run, the factory's phrase and the website link, and nothing else", () => {
    expect(reportBody(BUILD, { website: WEBSITE })).toBe(
      [
        `<!-- oxc-factory:self-filed key=${reportKey(BUILD)} -->`,
        `**Build failure** (\`gate\`): #225 \`t01\` at \`${REV}\`, run \`${RUN}\` in \`${REPO}\`.`,
        "",
        "`vp run ready` failed with exit code 1, and again after one round fixing it",
        "",
        `[The run on the website](${WEBSITE}/agents/build/runs/${RUN})`,
      ].join("\n"),
    );
  });

  it("leaves the link out when the website is unset or not a URL", () => {
    const body = reportBody(BUILD);
    expect(body).not.toContain("](http");
    expect(reportBody(BUILD, { website: "not a url" })).not.toContain("](http");
  });

  it("keeps the implementer's reason, log text and issue text out", () => {
    const reason = "I stopped because the tests need a database";
    const log = "Error: expected 2 but got 3 at src/x.ts:4";
    const notImplemented = buildFailureReport({
      repo: REPO,
      issue: 225,
      task: "t01",
      rev: REV,
      run: RUN,
      why: { kind: "not-implemented", reason },
      base: null,
    });
    expect(notImplemented).toBeNull();

    const titled: BuildReport = { ...BUILD, task: "Fix the parser: it drops `)`" };
    const body = reportBody(titled, { website: WEBSITE });
    expect(body).not.toContain(reason);
    expect(body).not.toContain(log);
    expect(body).not.toContain("Fix the parser");
  });

  it("holds the factory's own phrase for a step that failed, never the error's text", () => {
    const report = buildFailureReport({
      repo: REPO,
      issue: 225,
      task: "t01",
      rev: REV,
      run: RUN,
      why: { kind: "error", step: "verify", timeout: false },
      base: null,
    });
    expect(reportBody(report as Report)).toContain("the `verify` step failed");
    expect(reportBody(report as Report)).not.toContain("Error");
  });
});

describe("filedMarker", () => {
  it("names the key, and cannot close the comment", () => {
    expect(filedMarker("build:gate:a/b#1/t01@x")).toBe(
      "<!-- oxc-factory:self-filed key=build:gate:a/b#1/t01@x -->",
    );
    expect(filedMarker("a --> b")).toBe("<!-- oxc-factory:self-filed key=a_--__b -->");
  });
});

describe("repeatComment", () => {
  const KEY = reportKey(BUILD);

  it("starts the one comment a key's repeats go in", () => {
    expect(repeatComment({ key: KEY, current: null, at: NOW })).toBe(
      [repeatMarker(KEY), "The factory saw this again:", "- 2026-01-02T03:04:05Z"].join("\n"),
    );
  });

  it("adds a line per repeat, up to the cap, then leaves the repeat to the record", () => {
    let comment: string | null = null;
    for (let seen = 1; seen <= MAX_REPEAT_LINES; seen++) {
      comment = repeatComment({ key: KEY, current: comment, at: NOW + seen * 1000 });
      expect(comment).not.toBeNull();
    }
    expect(comment?.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(
      MAX_REPEAT_LINES,
    );
    expect(repeatComment({ key: KEY, current: comment, at: NOW })).toBeNull();
  });

  it("starts over when the comment is another key's", () => {
    const other = repeatComment({ key: "idle:idle:a/b#1", current: null, at: NOW });
    expect(repeatComment({ key: KEY, current: other, at: NOW })).toBe(
      [repeatMarker(KEY), "The factory saw this again:", "- 2026-01-02T03:04:05Z"].join("\n"),
    );
  });
});
