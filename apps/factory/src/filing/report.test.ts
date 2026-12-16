import { describe, expect, it } from "vite-plus/test";
import type { FailureWhy } from "../build/progress.ts";
import {
  FILEABLE_REPORTS,
  REPORT_KINDS,
  buildFailureReport,
  chainIssue,
  envBrokenReport,
  filesBuildFailure,
  filingRepo,
  gateFault,
  idlePullRequestReport,
  incompleteReviewReport,
  mainRedReport,
  planFailureReport,
  reportKey,
  reportSource,
  stuckRunReport,
  unansweredCommandReport,
  type BuildReport,
  type FilingRepos,
  type GateBase,
  type Report,
} from "./report.ts";
import { SELF_FILED_LABEL } from "./labels.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const RUN = "build-7-aaaaaaaa";
const REPOS: FilingRepos = { factory: REPO, target: REPO };

/** `report`, or a throw: a test that expects one should not go on without it. */
function must(report: Report | null): Report {
  if (report === null) throw new Error("expected a report");
  return report;
}

type BuildInput = Parameters<typeof buildFailureReport>[0];

/** A build failure on `t01` of issue #225: one of the fixed list, with no base read yet. */
function build(overrides: Partial<BuildInput> = {}): Report | null {
  return buildFailureReport({
    repo: REPO,
    issue: 225,
    task: "t01",
    rev: REV,
    run: RUN,
    why: { kind: "error", step: "verify", timeout: false },
    ...overrides,
  });
}

/** A build whose gate failed, on the base `base` says: null when the base cannot be read. */
function gate(base: GateBase | null | undefined): Report | null {
  return build({ why: { kind: "gate", exitCode: 1 }, base });
}

/** A build whose gate failed, as the brief's example key and title name it. */
const GATE_BUILD: BuildReport = {
  kind: "build",
  repo: REPO,
  issue: 225,
  task: "t01",
  rev: REV,
  run: RUN,
  why: { kind: "gate", exitCode: 1 },
};

const PLAN_CAUSE = { step: "plan", timedOut: false };

describe("reportKey", () => {
  it("keys a build on its kind, source, repository, issue, task and revision", () => {
    expect(reportKey(must(build()))).toBe(`build:error:${REPO}#225/t01@${REV}`);
    expect(reportKey(GATE_BUILD)).toBe(`build:gate:${REPO}#225/t01@${REV}`);
  });

  it("tells two boards' t01 apart, and two revisions of one board", () => {
    const otherBoard = reportKey(must(build({ issue: 226 })));
    const otherRevision = reportKey(must(build({ rev: "b".repeat(40) })));
    expect(otherBoard).not.toBe(reportKey(must(build())));
    expect(otherRevision).not.toBe(reportKey(must(build())));
    expect(otherBoard).toBe(`build:error:${REPO}#226/t01@${REV}`);
  });

  it("keys every other kind on its source and its numbers", () => {
    expect(reportKey(mainRedReport(REPO))).toBe(`main:red:${REPO}`);
    expect(reportKey(envBrokenReport(REPO))).toBe(`env:broken:${REPO}`);
    expect(
      reportKey(
        must(
          planFailureReport({
            repo: REPO,
            issue: 225,
            rev: REV,
            run: "plan-9-aaaa",
            cause: PLAN_CAUSE,
          }),
        ),
      ),
    ).toBe(`plan:planner:${REPO}#225@${REV}`);
    expect(
      reportKey(incompleteReviewReport({ repo: REPO, pr: 123, rev: REV, run: "review-9-bbbb" })),
    ).toBe(`review:post-incomplete:${REPO}#123@${REV}`);
    expect(
      reportKey(stuckRunReport({ repo: REPO, issue: 225, task: "t01", run: RUN, agent: "build" })),
    ).toBe(`stuck:stuck:${REPO}#225/t01@${RUN}`);
    expect(reportKey(idlePullRequestReport({ repo: REPO, pr: 123 }))).toBe(`idle:idle:${REPO}#123`);
    expect(reportKey(unansweredCommandReport({ repo: REPO, issue: 225, comment: 999 }))).toBe(
      `command:unanswered:${REPO}#225@999`,
    );
  });

  it("names the source of every kind", () => {
    expect(reportSource(must(build()))).toBe("error");
    expect(reportSource(GATE_BUILD)).toBe("gate");
    expect(reportSource(mainRedReport(REPO))).toBe("red");
    expect(reportSource(envBrokenReport(REPO))).toBe("broken");
    expect(reportSource(idlePullRequestReport({ repo: REPO, pr: 123 }))).toBe("idle");
  });
});

describe("the fileable list", () => {
  it("holds the fixed list q2 names, and the sweep's finds, and nothing else", () => {
    expect([...FILEABLE_REPORTS]).toEqual([
      "build:gate",
      "build:sandbox-lost",
      "build:error",
      "build:no-report",
      "plan:planner",
      "review:post-incomplete",
      "main:red",
      "env:broken",
      "stuck:stuck",
      "idle:idle",
      "command:unanswered",
    ]);
  });

  it("files nothing triage finds", () => {
    expect(FILEABLE_REPORTS.filter((entry) => entry.startsWith("triage:"))).toEqual([]);
    expect((REPORT_KINDS as readonly string[]).includes("triage")).toBe(false);
  });

  it("files the four build failures of the list, before the base is read", () => {
    for (const why of [
      { kind: "gate", exitCode: 1 },
      { kind: "sandbox-lost" },
      { kind: "error", step: "verify", timeout: false },
      { kind: "no-report", turns: 2 },
    ] satisfies FailureWhy[]) {
      expect(filesBuildFailure(why)).toBe(true);
      expect(build({ why })).not.toBeNull();
    }
  });

  it("never files a forbidden, area or package-manager failure", () => {
    const paths = { shown: ["apps/factory/src/index.ts"], total: 1 };
    const outside = { shown: ["README.md"], total: 1 };
    const why: FailureWhy[] = [
      { kind: "forbidden", paths },
      { kind: "area", outside, links: paths },
      { kind: "package-manager", paths },
    ];
    for (const one of why) {
      expect(filesBuildFailure(one)).toBe(false);
      expect(build({ why: one })).toBeNull();
    }
  });

  it("files none of the other build failures", () => {
    for (const one of [
      { kind: "board" },
      { kind: "policy" },
      { kind: "skill" },
      { kind: "too-big", turns: 3 },
      { kind: "no-changes" },
      { kind: "moved-head" },
      { kind: "unknown" },
    ] satisfies FailureWhy[]) {
      expect(build({ why: one })).toBeNull();
    }
  });

  it("never files the implementer's stated reason", () => {
    const why = { kind: "not-implemented", reason: "the tests need a database" } as const;
    expect(build({ why })).toBeNull();
  });
});

describe("gateFault", () => {
  it("blames the base when its own CI is red", () => {
    expect(gateFault({ ci: "red", own: "green" })).toBe("main");
    expect(gateFault({ ci: "red", own: "red" })).toBe("main");
  });

  it("blames the environment when a green base fails the factory's own check", () => {
    expect(gateFault({ ci: "green", own: "red" })).toBe("env");
  });

  it("blames the task when both are green", () => {
    expect(gateFault({ ci: "green", own: "green" })).toBe("task");
  });

  it("blames nobody when the base's own CI cannot be read", () => {
    expect(gateFault(null)).toBeNull();
    expect(gateFault({ ci: "unknown", own: "green" })).toBeNull();
    expect(gateFault({ ci: "unknown", own: "red" })).toBeNull();
  });

  it("blames the task when a green base's own check cannot be read", () => {
    expect(gateFault({ ci: "green", own: "unknown" })).toBe("task");
  });
});

describe("buildFailureReport", () => {
  it("files a red base as main:red, not as the task's failure", () => {
    const report = must(gate({ ci: "red", own: "green" }));
    expect(report.kind).toBe("main");
    expect(reportKey(report)).toBe(`main:red:${REPO}`);
  });

  it("files a green base whose factory check is red as env:broken", () => {
    const report = must(gate({ ci: "green", own: "red" }));
    expect(report.kind).toBe("env");
    expect(reportKey(report)).toBe(`env:broken:${REPO}`);
  });

  it("files nothing for the task's own gate failure on a fully green base", () => {
    expect(gate({ ci: "green", own: "green" })).toBeNull();
  });

  it("files nothing when the base's own CI cannot be read", () => {
    expect(gate({ ci: "unknown", own: "green" })).toBeNull();
    expect(gate(null)).toBeNull();
  });

  it("files nothing when a green base's own check cannot be read", () => {
    expect(gate({ ci: "green", own: "unknown" })).toBeNull();
  });

  it("files an unjudged gate failure as build:gate, for the base's checks to be read", () => {
    const report = must(gate(undefined));
    expect(reportKey(report)).toBe(`build:gate:${REPO}#225/t01@${REV}`);
  });

  it("leaves a failure that is not the gate's alone, whatever the base says", () => {
    const why = { kind: "error", step: "verify", timeout: false } as const;
    const report = must(build({ why, base: { ci: "red", own: "red" } }));
    expect(report.kind).toBe("build");
    expect(reportKey(report)).toBe(`build:error:${REPO}#225/t01@${REV}`);
  });
});

describe("planFailureReport", () => {
  it("files only a failure in the planner's own steps", () => {
    expect(
      planFailureReport({ repo: REPO, issue: 1, rev: REV, run: "r", cause: PLAN_CAUSE }),
    ).not.toBeNull();
    expect(
      planFailureReport({
        repo: REPO,
        issue: 1,
        rev: REV,
        run: "r",
        cause: { step: "fix-plan", timedOut: false },
      }),
    ).not.toBeNull();
    expect(
      planFailureReport({
        repo: REPO,
        issue: 1,
        rev: REV,
        run: "r",
        cause: { step: "prepare", timedOut: false },
      }),
    ).toBeNull();
    expect(
      planFailureReport({
        repo: REPO,
        issue: 1,
        rev: REV,
        run: "r",
        cause: { step: null, timedOut: false },
      }),
    ).toBeNull();
  });
});

describe("filingRepo", () => {
  it("files a problem in the target repository there", () => {
    const repos: FilingRepos = { factory: "factory/repo", target: "target/repo" };
    for (const kind of ["main", "env", "idle"] as const) {
      expect(filingRepo(kind, repos)).toBe("target/repo");
    }
  });

  it("files a problem in the factory itself in the factory's own repository", () => {
    const repos: FilingRepos = { factory: "factory/repo", target: "target/repo" };
    for (const kind of ["build", "plan", "review", "stuck", "command"] as const) {
      expect(filingRepo(kind, repos)).toBe("factory/repo");
    }
  });
});

describe("chainIssue", () => {
  it("comments on the issue a report came from when it is factory-filed", () => {
    const report = must(build());
    expect(chainIssue(report, [SELF_FILED_LABEL])).toBe(225);
    expect(chainIssue(report, [SELF_FILED_LABEL.toUpperCase()])).toBe(225);
    expect(chainIssue(report, ["bug"])).toBeNull();
    expect(chainIssue(report, [])).toBeNull();
  });

  it("has no issue to chain for a review, a red main, a broken environment or an idle pull request", () => {
    for (const report of [
      mainRedReport(REPO),
      envBrokenReport(REPO),
      incompleteReviewReport({ repo: REPO, pr: 1, rev: REV, run: "r" }),
      idlePullRequestReport({ repo: REPO, pr: 1 }),
    ]) {
      expect(chainIssue(report, [SELF_FILED_LABEL])).toBeNull();
    }
  });
});
