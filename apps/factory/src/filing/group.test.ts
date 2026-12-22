import { describe, expect, it } from "vite-plus/test";
import {
  GROUP_WINDOW_MS,
  MAX_GROUP_ROWS,
  groupAlive,
  groupCause,
  joinGroup,
  reportCause,
  startGroup,
  stepCategory,
  type FilingGroup,
  type GroupMember,
  type GroupedReport,
} from "./group.ts";
import {
  buildFailureReport,
  incompleteReviewReport,
  mainRedReport,
  reportKey,
  stuckRunReport,
  unansweredCommandReport,
  type BuildReport,
} from "./report.ts";
import type { FailureWhy } from "../build/progress.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const CALLER = { run: "build-1-aaaaaaaa", step: "advance-file" };

/** A build failure of `why` on issue `issue`. */
function build(issue: number, why: FailureWhy, task = "t01"): BuildReport {
  const report = buildFailureReport({
    repo: REPO,
    issue,
    task,
    rev: REV,
    run: `build-${issue}-${task}`,
    why,
    base: null,
  });
  if (report?.kind !== "build") throw new Error("expected a build report");
  return report;
}

/** `report` as a group member at `at`. */
function member(report: GroupedReport, at = NOW): GroupMember {
  return { key: reportKey(report), report, at };
}

describe("reportCause", () => {
  it("groups builds by the failure's own facts, never the run, issue, task or revision", () => {
    const error = { kind: "error", step: "implement-turn-2", timeout: false } as const;
    expect(reportCause(build(1, error))).toBe(reportCause(build(2, error, "t03")));
    // Numbered steps are one step.
    expect(reportCause(build(1, error))).toBe(
      reportCause(build(1, { ...error, step: "implement-turn-3" })),
    );
  });

  it("tells unrelated build errors apart: another step, a timeout, another turn failure", () => {
    const base = { kind: "error", step: "verify", timeout: false } as const;
    const causes = new Set([
      reportCause(build(1, base)),
      reportCause(build(1, { ...base, step: "implement" })),
      reportCause(build(1, { ...base, timeout: true })),
      reportCause(build(1, { ...base, cause: { kind: "model-http", status: 503 } })),
      reportCause(build(1, { ...base, cause: { kind: "model-http", status: 429 } })),
      reportCause(build(1, { kind: "sandbox-lost" })),
      reportCause(build(1, { kind: "no-report", turns: 2 })),
    ]);
    expect(causes.size).toBe(7);
  });

  it("names a review's reason, a stuck run's stage and a command's queue", () => {
    const review = (why: "sandbox" | "assessment") =>
      reportCause(incompleteReviewReport({ repo: REPO, pr: 4, rev: REV, run: "r", why }));
    expect(review("sandbox")).not.toBe(review("assessment"));
    const stuck = (stage: string, run: string) =>
      reportCause(
        stuckRunReport({ repo: REPO, issue: 7, task: "t01", run, agent: "build", stage }),
      );
    expect(stuck("implementing", "a")).toBe(stuck("implementing", "b"));
    expect(stuck("implementing", "a")).not.toBe(stuck("verifying", "a"));
    const command = (agent: string) =>
      reportCause(unansweredCommandReport({ repo: REPO, issue: 3, comment: 1, run: "x", agent }));
    expect(command("review")).not.toBe(command("rebase"));
  });

  it("groups nothing for a red main, a broken environment or an idle pull request", () => {
    expect(reportCause(mainRedReport(REPO))).toBeNull();
    expect(groupCause(mainRedReport(REPO))).toBeNull();
  });

  it("keeps each repository's group apart", () => {
    const why = { kind: "sandbox-lost" } as const;
    const other = { ...build(1, why), repo: "oxc-project/oxc" };
    expect(groupCause(build(1, why))).not.toBe(groupCause(other));
  });
});

describe("stepCategory", () => {
  it("counts each numbered step as one, and names no step", () => {
    expect(stepCategory("review-retry-2-sandbox")).toBe("review-retry-N-sandbox");
    expect(stepCategory("implement-turn-12")).toBe("implement-turn-N");
    expect(stepCategory("verify")).toBe("verify");
    expect(stepCategory(null)).toBe("between-steps");
  });
});

describe("a group", () => {
  const first = member(build(1, { kind: "sandbox-lost" }));
  const started = startGroup({
    cause: groupCause(first.report)!,
    repo: REPO,
    member: first,
    caller: CALLER,
    now: NOW,
  });

  it("starts with its first member, its lease, and no issue yet", () => {
    expect(started).toMatchObject({ count: 1, shown: 0, issue: null, last: NOW });
    expect(started.rows).toEqual([first]);
    expect(started.lease?.caller).toEqual(CALLER);
    expect(started.id).toBe(`${started.cause}@${NOW}`);
  });

  it("stays alive within the window while its issue is open, and ends after it", () => {
    const filed = { ...started, issue: 12 };
    const open = { issue: 12, open: true };
    expect(groupAlive(filed, open, NOW + GROUP_WINDOW_MS)).toBe(true);
    expect(groupAlive(filed, open, NOW + GROUP_WINDOW_MS + 1)).toBe(false);
  });

  it("ends when its issue is closed or gone", () => {
    const filed = { ...started, issue: 12 };
    expect(groupAlive(filed, { issue: 12, open: false }, NOW)).toBe(false);
    expect(groupAlive(filed, { issue: 12, open: null }, NOW)).toBe(false);
    // A read of another issue than the group names now: the new one was opened moments ago.
    expect(groupAlive(filed, { issue: 9, open: false }, NOW)).toBe(true);
    // Still being opened.
    expect(groupAlive(started, null, NOW)).toBe(true);
  });

  it("counts every member, lists the first rows only, and moves the window on", () => {
    let group: FilingGroup = { ...started, issue: 12 };
    for (let index = 2; index <= MAX_GROUP_ROWS + 5; index++) {
      group = joinGroup(group, member(build(index, { kind: "sandbox-lost" }), NOW + index), CALLER);
    }
    expect(group.count).toBe(MAX_GROUP_ROWS + 5);
    expect(group.rows).toHaveLength(MAX_GROUP_ROWS);
    expect(group.last).toBe(NOW + MAX_GROUP_ROWS + 5);
    // The issue was known, so nobody waits for a mapping.
    expect(group.waiting).toHaveLength(1);
  });
});
