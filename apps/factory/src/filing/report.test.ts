import { describe, expect, it } from "vite-plus/test";
import type { FailureWhy } from "../build/progress.ts";
import { recordBuildFailure } from "../environment.ts";
import {
  FAILED_RUN_EVENT,
  FILEABLE_REPORTS,
  LOG_AGENTS,
  LOG_KINDS,
  MAX_EVENT_CHARS,
  REPORT_KINDS,
  TURN_MEASURES,
  buildFailureReport,
  chainIssue,
  coveredKeys,
  environmentBrokenReport,
  filesBuildFailure,
  filesInTarget,
  filingRepo,
  firstCheckReport,
  gateFault,
  idlePullRequestReport,
  incompleteReviewReport,
  isEventName,
  isLogReport,
  mainRedReport,
  planFailureReport,
  repeatErrorReport,
  repeatKey,
  reportKey,
  reportRun,
  reportSource,
  risingWarningReport,
  stuckRunReport,
  unansweredCommandReport,
  worseTurnReport,
  type BuildReport,
  type FilingRepos,
  type GateBase,
  type RepeatReport,
  type Report,
} from "./report.ts";
import { SELF_FILED_LABEL } from "./labels.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const RUN = "build-7-aaaaaaaa";

/** An environment's stored failure record: two failed builds in a row for one key. */
const BROKEN = { key: "environment-key", at: Date.UTC(2026, 0, 2, 3, 4, 5), count: 2 };

/** `report`, or a throw: a test that expects one should not go on without it. */
function must(report: Report | null): Report {
  if (report === null) throw new Error("expected a report");
  return report;
}

type BuildInput = Parameters<typeof buildFailureReport>[0];

/**
 * A build failure on `t01` of issue #225: one of the fixed list. The base is unreadable by
 * default, which only a gate failure cares about.
 */
function build(overrides: Partial<BuildInput> = {}): Report | null {
  return buildFailureReport({
    repo: REPO,
    issue: 225,
    task: "t01",
    rev: REV,
    run: RUN,
    why: { kind: "error", step: "verify", timeout: false },
    base: null,
    ...overrides,
  });
}

/** A build whose gate failed, on the base `base` says: null when the base cannot be read. */
function gate(base: GateBase | null): Report | null {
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
    expect(reportKey(must(environmentBrokenReport(REPO, BROKEN)))).toBe(`env:broken:${REPO}`);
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
      reportKey(
        incompleteReviewReport({
          repo: REPO,
          pr: 123,
          rev: REV,
          run: "review-9-bbbb",
          why: "sandbox",
        }),
      ),
    ).toBe(`review:post-incomplete:${REPO}#123@${REV}`);
    expect(
      reportKey(stuckRunReport({ repo: REPO, issue: 225, task: "t01", run: RUN, agent: "build" })),
    ).toBe(`stuck:stuck:${REPO}#225/t01@${RUN}`);
    expect(reportKey(idlePullRequestReport({ repo: REPO, pr: 123 }))).toBe(`idle:idle:${REPO}#123`);
    expect(
      reportKey(unansweredCommandReport({ repo: REPO, issue: 225, comment: 999, run: RUN })),
    ).toBe(`command:unanswered:${REPO}#225@999`);
    // A /review names no comment: the run the queue started names it.
    expect(
      reportKey(unansweredCommandReport({ repo: REPO, issue: 225, comment: null, run: RUN })),
    ).toBe(`command:unanswered:${REPO}#225@${RUN}`);
  });

  it("names the source of every kind", () => {
    expect(reportSource(must(build()))).toBe("error");
    expect(reportSource(GATE_BUILD)).toBe("gate");
    expect(reportSource(mainRedReport(REPO))).toBe("red");
    expect(reportSource(must(environmentBrokenReport(REPO, BROKEN)))).toBe("broken");
    expect(reportSource(idlePullRequestReport({ repo: REPO, pr: 123 }))).toBe("idle");
  });
});

describe("the fileable list", () => {
  it("holds the fixed list q2 names, the sweep's finds, the logs' kinds, and nothing else", () => {
    expect([...FILEABLE_REPORTS]).toEqual([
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
      "errors",
      "repeat",
      "warning",
      "turn",
    ]);
  });

  it("does not list build:gate, because the base decides whose failure the gate is", () => {
    expect((FILEABLE_REPORTS as readonly string[]).includes("build:gate")).toBe(false);
    expect(reportKey(GATE_BUILD)).toBe(`build:gate:${REPO}#225/t01@${REV}`);
  });

  it("keeps the environment's own failure apart from the gate's", () => {
    // Two failed environment builds are the environment's problem, never a task's gate failure.
    expect((REPORT_KINDS as readonly string[]).includes("env")).toBe(true);
    expect((FILEABLE_REPORTS as readonly string[]).includes("env:broken")).toBe(true);
    expect(gateFault({ ci: "green" })).toBe("task");
  });

  it("files nothing triage finds", () => {
    expect(FILEABLE_REPORTS.filter((entry) => entry.startsWith("triage:"))).toEqual([]);
    expect((REPORT_KINDS as readonly string[]).includes("triage")).toBe(false);
  });

  it("files the three build failures of the list that are the task's own", () => {
    for (const why of [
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
    expect(gateFault({ ci: "red" })).toBe("main");
  });

  it("blames the task when the base is green, whatever the factory's own run says", () => {
    expect(gateFault({ ci: "green" })).toBe("task");
  });

  it("blames nobody when the base's own CI cannot be read", () => {
    expect(gateFault(null)).toBeNull();
    expect(gateFault({ ci: "unknown" })).toBeNull();
  });
});

describe("buildFailureReport", () => {
  it("files a red base as main:red, not as the task's failure", () => {
    const report = must(gate({ ci: "red" }));
    expect(report.kind).toBe("main");
    expect(reportKey(report)).toBe(`main:red:${REPO}`);
  });

  it("files nothing for the task's own gate failure on a green base", () => {
    expect(gate({ ci: "green" })).toBeNull();
  });

  it("files nothing when the base's own CI cannot be read", () => {
    expect(gate({ ci: "unknown" })).toBeNull();
    expect(gate(null)).toBeNull();
  });

  it("leaves a failure that is not the gate's alone, whatever the base says", () => {
    const why = { kind: "error", step: "verify", timeout: false } as const;
    const report = must(build({ why, base: { ci: "red" } }));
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
    for (const kind of ["main", "idle", "env"] as const) {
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
  it("comments on the issue a report came from when the App wrote it and it is factory-filed", () => {
    const report = must(build());
    expect(chainIssue(report, { labels: [SELF_FILED_LABEL], app: true })).toBe(225);
    expect(chainIssue(report, { labels: [SELF_FILED_LABEL.toUpperCase()], app: true })).toBe(225);
    expect(chainIssue(report, { labels: ["bug"], app: true })).toBeNull();
    expect(chainIssue(report, { labels: [], app: true })).toBeNull();
  });

  it("chains nothing from an issue a person wrote, whatever it carries", () => {
    const report = must(build());
    expect(chainIssue(report, { labels: [SELF_FILED_LABEL], app: false })).toBeNull();
    expect(chainIssue(report, null)).toBeNull();
  });

  it("has no issue to chain for a review, a red main, an idle pull request or a broken environment", () => {
    for (const report of [
      mainRedReport(REPO),
      must(environmentBrokenReport(REPO, BROKEN)),
      incompleteReviewReport({ repo: REPO, pr: 1, rev: REV, run: "r", why: "assessment" }),
      idlePullRequestReport({ repo: REPO, pr: 1 }),
    ]) {
      expect(chainIssue(report, { labels: [SELF_FILED_LABEL], app: true })).toBeNull();
    }
  });
});

describe("env:broken", () => {
  const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

  it("reports the environment at two failed builds in a row, and not at one", () => {
    const first = recordBuildFailure(null, "environment-key", NOW);
    expect(first.count).toBe(1);
    expect(environmentBrokenReport(REPO, first)).toBeNull();
    const second = recordBuildFailure(first, "environment-key", NOW + 60_000);
    expect(second.count).toBe(2);
    expect(environmentBrokenReport(REPO, second)).toEqual({ kind: "env", repo: REPO });
  });

  it("reports nothing once a successful build clears the record", () => {
    const failure = recordBuildFailure(
      recordBuildFailure(null, "environment-key", NOW),
      "environment-key",
      NOW + 60_000,
    );
    expect(environmentBrokenReport(REPO, failure)).not.toBeNull();
    // A successful build deletes the record (`SnapshotRegistry.deleteBuildFailure()`).
    expect(environmentBrokenReport(REPO, null)).toBeNull();
  });

  it("counts failures in a row for one key, so a changed key starts over", () => {
    const failure = recordBuildFailure(
      recordBuildFailure(null, "environment-key", NOW),
      "environment-key",
      NOW + 60_000,
    );
    const changed = recordBuildFailure(failure, "another-key", NOW + 120_000);
    expect(changed.count).toBe(1);
    expect(environmentBrokenReport(REPO, changed)).toBeNull();
  });
});

describe("the logs' kinds", () => {
  /** The factory's own repository, and one a run worked on: a log report files in the first. */
  const SPLIT: FilingRepos = { factory: REPO, target: "oxc-project/oxc" };

  /** A repeating error of the triage agent's `failed-run`, with three runs. */
  const REPEAT: RepeatReport = repeatErrorReport({
    repo: REPO,
    agent: "triage",
    event: FAILED_RUN_EVENT,
    runs: [
      { run: "triage-1-aaaaaaaa", started: 1 },
      { run: "triage-2-bbbbbbbb", started: 2 },
      { run: "triage-3-cccccccc", started: 3 },
    ],
  });

  it("files every log kind in the factory's own repository, whatever the switch says", () => {
    const reports: Report[] = [
      REPEAT,
      firstCheckReport({ repo: REPO, errors: [{ agent: "build", event: "slow-step", runs: [] }] }),
      risingWarningReport({
        repo: REPO,
        agent: "build",
        event: "slow-step",
        runs: 9,
        share: 0.3,
        before: 0.1,
        windows: [1],
      }),
      worseTurnReport({
        repo: REPO,
        agent: "build",
        measure: "turn-time",
        value: 90,
        before: 30,
        models: [],
        commits: [],
        windows: [1, 2],
      }),
    ];
    for (const report of reports) {
      expect(isLogReport(report)).toBe(true);
      expect(filingRepo(report.kind, SPLIT)).toBe(REPO);
      expect(filesInTarget(report.kind)).toBe(false);
      expect(chainIssue(report, { labels: [SELF_FILED_LABEL], app: true })).toBeNull();
      // No log kind stores a run: a stored one would hide the runs a later check counts.
      expect(reportRun(report)).toBeNull();
    }
  });

  it("keys a repeating error on its agent and its event", () => {
    expect(reportKey(REPEAT)).toBe(`repeat:${FAILED_RUN_EVENT}:triage`);
    expect(reportKey({ ...REPEAT, agent: "worker", event: "fetch-failed" })).toBe(
      "repeat:fetch-failed:worker",
    );
    // An event name the logs cannot write keys as `unknown`, so a key stays plain.
    expect(reportKey({ ...REPEAT, event: "Not An Event" })).toBe("repeat:unknown:triage");
    expect(repeatKey("triage", FAILED_RUN_EVENT)).toBe(reportKey(REPEAT));
  });

  it("keys a rising warning on its agent and event, and a worse measure on its agent and measure", () => {
    const warning = risingWarningReport({
      repo: REPO,
      agent: "build",
      event: "slow-step",
      runs: 9,
      share: 0.3,
      before: 0.1,
      windows: [1],
    });
    expect(reportKey(warning)).toBe("warning:slow-step:build");
    expect(reportSource(warning)).toBe("slow-step");
    const turn = worseTurnReport({
      repo: REPO,
      agent: "build",
      measure: "turn-time",
      value: 90,
      before: 30,
      models: [],
      commits: [],
      windows: [1, 2],
    });
    expect(reportKey(turn)).toBe("turn:turn-time:build");
    expect(reportSource(turn)).toBe("turn-time");
    expect(firstCheckReport({ repo: REPO, errors: [] }).kind).toBe("errors");
    expect(reportKey(firstCheckReport({ repo: REPO, errors: [] }))).toBe(`errors:first:${REPO}`);
  });

  it("covers every error key the first check's issue maps to its issue", () => {
    const errors = Array.from({ length: 31 }, (_, index) => ({
      agent: "build" as const,
      event: `error-${index}`,
      runs: [],
    }));
    const report = firstCheckReport({ repo: REPO, errors });
    expect(coveredKeys(report)).toHaveLength(31);
    expect(coveredKeys(report)[0]).toBe("repeat:error-0:build");
    expect(coveredKeys(REPEAT)).toEqual([]);
  });

  it("names the run every other kind stores, and none for the logs' kinds", () => {
    expect(reportRun(must(build()))).toBe(RUN);
    expect(reportRun(mainRedReport(REPO))).toBeNull();
    expect(reportRun(idlePullRequestReport({ repo: REPO, pr: 1 }))).toBeNull();
  });

  it("validates an event name: lowercase letters, digits and hyphens, up to 64", () => {
    expect(isEventName("failed-run")).toBe(true);
    expect(isEventName("error2")).toBe(true);
    expect(isEventName("a".repeat(MAX_EVENT_CHARS))).toBe(true);
    expect(isEventName("a".repeat(MAX_EVENT_CHARS + 1))).toBe(false);
    expect(isEventName("")).toBe(false);
    expect(isEventName("Failed-Run")).toBe(false);
    expect(isEventName("failed_run")).toBe(false);
    expect(isEventName("failed run")).toBe(false);
    expect(isEventName("failed-run --> ")).toBe(false);
  });

  it("names the agents the logs hold, the Worker's own line included", () => {
    expect([...LOG_AGENTS]).toEqual([
      "build",
      "plan",
      "review",
      "rebase",
      "triage",
      "captain",
      "weekly",
      "sweep",
      "worker",
    ]);
    expect((LOG_AGENTS as readonly string[]).includes("worker")).toBe(true);
    expect([...TURN_MEASURES]).toEqual([
      "turn-time",
      "input-tokens",
      "failed-model-calls",
      "tool-call-errors",
    ]);
    for (const kind of LOG_KINDS) {
      expect((REPORT_KINDS as readonly string[]).includes(kind)).toBe(true);
    }
  });
});
