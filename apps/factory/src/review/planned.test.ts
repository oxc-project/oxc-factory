import { describe, expect, it } from "vite-plus/test";
import {
  MAX_FIX_FINDINGS,
  MAX_FIX_TEXT,
  fixFindings,
  plannedTaskOf,
  reReviewed,
  scheduleVerdict,
  type RecordedVerdict,
} from "./planned.ts";
import {
  effectiveVerdict,
  plannedTaskRefusal,
  type Finding,
  type Judgement,
  type RecordedFinding,
  type ReReview,
} from "./report.ts";

type Checked = Parameters<typeof plannedTaskOf>[0];

type Entry = { id: string; state: string; pr: number | null };

function board(
  tasks: { id: string; files: string[]; build: "factory" | "person" | "draft" }[],
  statusTasks: Entry[] | null = tasks.map((task) => ({ id: task.id, state: "in-review", pr: 7 })),
): Checked {
  const status = statusTasks && { tasks: statusTasks };
  return { ok: true, board: { tasks }, status } as unknown as Checked;
}

describe("plannedTaskOf", () => {
  const planned = { issue: 43, task: "t01", pr: 7 };
  const t01 = { id: "t01", files: ["docs/"], build: "factory" as const };
  const unrecorded = {
    ok: false,
    reason:
      "the plan board of issue #43 does not record this pull request for t01 (its status.json)",
  };

  it("gives the task's files from the approved board", () => {
    const checked = board([{ id: "t01", files: ["docs/"], build: "factory" }]);
    expect(plannedTaskOf(checked, planned)).toEqual({ ok: true, files: ["docs/"] });
  });

  it("refuses a board that fails the checks, a missing task and a person's task", () => {
    expect(plannedTaskOf({ ok: false, errors: ["x"] }, planned)).toEqual({
      ok: false,
      reason: "the approved plan board of issue #43 fails the factory's checks now",
    });
    expect(
      plannedTaskOf(board([{ id: "t02", files: ["docs/"], build: "factory" }]), planned),
    ).toEqual({ ok: false, reason: "the approved plan board of issue #43 has no task t01" });
    expect(
      plannedTaskOf(board([{ id: "t01", files: ["docs/"], build: "person" }]), planned),
    ).toEqual({ ok: false, reason: "t01 is a person's to build, not the factory's" });
  });

  it("gives the files while the status names the pull request in a state that has one", () => {
    for (const state of ["in-review", "fixing", "ready"]) {
      expect(plannedTaskOf(board([t01], [{ id: "t01", state, pr: 7 }]), planned)).toEqual({
        ok: true,
        files: ["docs/"],
      });
    }
  });

  it("refuses a pull request from before a re-plan that changed the task", () => {
    // carryStatus() resets a changed task: no pull request, until the scheduler rebuilds it.
    expect(
      plannedTaskOf(board([t01], [{ id: "t01", state: "waiting", pr: null }]), planned),
    ).toEqual(unrecorded);
    expect(
      plannedTaskOf(board([t01], [{ id: "t01", state: "building", pr: null }]), planned),
    ).toEqual(unrecorded);
  });

  it("refuses when the status names another pull request, none, or is missing", () => {
    expect(
      plannedTaskOf(board([t01], [{ id: "t01", state: "in-review", pr: 8 }]), planned),
    ).toEqual(unrecorded);
    for (const state of ["merged", "failed", "needs-person", "waiting", "building"]) {
      expect(plannedTaskOf(board([t01], [{ id: "t01", state, pr: 7 }]), planned)).toEqual(
        unrecorded,
      );
    }
    expect(
      plannedTaskOf(board([t01], [{ id: "t02", state: "in-review", pr: 7 }]), planned),
    ).toEqual(unrecorded);
    expect(plannedTaskOf(board([t01], null), planned)).toEqual(unrecorded);
  });
});

describe("plannedTaskRefusal", () => {
  it("refuses a listed path outside the task's files on the approved board", () => {
    // The policy may list a path, and the task's area may not cover it: the area decides.
    expect(
      plannedTaskRefusal({
        paths: ["docs/a.md", "apps/factory/src/review/report.ts"],
        plannedTask: { ok: true, files: ["docs/"] },
      }),
    ).toEqual({
      merge: false,
      reason:
        "this planned task changes `apps/factory/src/review/report.ts`, outside the task's files on the approved board",
      final: true,
    });
    expect(
      plannedTaskRefusal({ paths: ["docs/a.md"], plannedTask: { ok: true, files: ["docs/"] } }),
    ).toBeNull();
  });
});

describe("scheduleVerdict", () => {
  it("is pending until a review of the head records a verdict", () => {
    expect(scheduleVerdict(null)).toBe("pending");
  });

  it("maps the verdict the factory acted on", () => {
    const runId = "review-1-build-abc";
    expect(scheduleVerdict({ verdict: "approve", runId })).toBe("approve");
    expect(scheduleVerdict({ verdict: "request-changes", runId })).toBe("blocking");
    expect(scheduleVerdict({ verdict: "comment", runId })).toBe("none");
  });
});

describe("fixFindings", () => {
  const finding = (severity: "blocking" | "suggestion" | "question", body = "Fix it.") => ({
    path: "docs/a.md",
    line: 3,
    severity,
    body,
  });

  it("keeps the blocking findings, or every finding when none blocks", () => {
    const mixed = fixFindings({
      summary: "No.",
      findings: [finding("suggestion"), finding("blocking", "Broken."), finding("question")],
    });
    expect(mixed).toEqual({ summary: "No.", findings: [finding("blocking", "Broken.")] });
    const soft = fixFindings({ summary: "No.", findings: [finding("suggestion")] });
    expect(soft.findings).toEqual([finding("suggestion")]);
  });

  it("caps the number of findings and the length of each text", () => {
    const many = Array.from({ length: MAX_FIX_FINDINGS + 5 }, () => finding("blocking"));
    const long = "x".repeat(MAX_FIX_TEXT + 10);
    const capped = fixFindings({ summary: long, findings: [finding("blocking", long), ...many] });
    expect(capped.findings).toHaveLength(MAX_FIX_FINDINGS);
    expect(Array.from(capped.summary)).toHaveLength(MAX_FIX_TEXT + 1);
    expect(capped.findings[0]!.body.endsWith("…")).toBe(true);
  });
});

describe("reReviewed", () => {
  /** A finding as the verdict on the head the round started from recorded it. */
  const recorded = (overrides: Partial<RecordedFinding> = {}): RecordedFinding => ({
    path: "docs/a.md",
    line: 3,
    severity: "blocking",
    body: "The note is not under docs/.",
    ...overrides,
  });

  /** The verdict recorded on the head the round started from, as the re-review read it. */
  function previous(findings: RecordedFinding[], judgements: Judgement[]): ReReview {
    return { head: "b".repeat(40), runId: "review-15-build-bbbbbbbbbbbb", findings, judgements };
  }

  const empty = { verdict: "approve" as const, summary: "Fixed.", findings: [], checks: [] };

  it("reports a still-open finding again, with the previous text and the new reason", () => {
    const review = reReviewed(
      empty,
      previous([recorded()], [{ finding: 1, state: "still-open", reason: "Still missing." }]),
    );
    expect(review.findings).toEqual([
      {
        path: "docs/a.md",
        line: 3,
        severity: "blocking",
        body: "The note is not under docs/.\n\nStill open: Still missing.",
      },
    ]);
    // A still-open blocking finding keeps the approval from counting, as any finding would.
    expect(effectiveVerdict(review)).toBe("request-changes");
    expect(fixFindings(review).findings).toHaveLength(1);
  });

  it("adds nothing for a resolved finding, so the approval stands", () => {
    const review = reReviewed(
      empty,
      previous([recorded()], [{ finding: 1, state: "resolved", reason: "It is under docs/ now." }]),
    );
    expect(review).toBe(empty);
    expect(effectiveVerdict(review)).toBe("approve");
  });

  it("does not add a finding the re-review already reports at the same place", () => {
    const reported: Finding = {
      path: "docs/a.md",
      line: 3,
      severity: "blocking",
      body: "Still not under docs/.",
    };
    const review = {
      verdict: "request-changes" as const,
      summary: "No.",
      findings: [reported],
      checks: [],
    };
    expect(
      reReviewed(
        review,
        previous([recorded()], [{ finding: 1, state: "still-open", reason: "No." }]),
      ),
    ).toBe(review);
  });

  it("ignores a judgement that names no finding the prompt showed", () => {
    expect(
      reReviewed(empty, previous([recorded()], [{ finding: 2, state: "still-open", reason: "x" }])),
    ).toBe(empty);
    expect(
      reReviewed(empty, previous([], [{ finding: 1, state: "still-open", reason: "x" }])),
    ).toBe(empty);
  });

  it("counts a recorded severity the schema does not name as blocking", () => {
    const review = reReviewed(
      empty,
      previous(
        [recorded({ severity: "minor" })],
        [{ finding: 1, state: "still-open", reason: "x" }],
      ),
    );
    expect(review.findings[0]?.severity).toBe("blocking");
    expect(effectiveVerdict(review)).toBe("request-changes");
  });

  it("records the judgements with the verdict, for the next fix round", () => {
    const verdict: RecordedVerdict = {
      verdict: "request-changes",
      runId: "review-15-build-cccccccccccc",
      fix: { summary: "No.", findings: [recorded()] },
      previous: {
        head: "b".repeat(40),
        runId: "review-15-build-bbbbbbbbbbbb",
        judgements: [{ finding: 1, state: "still-open", reason: "Still missing." }],
      },
    };
    // As the Durable Object stores it and the next fix round reads it.
    const stored = JSON.parse(JSON.stringify(verdict)) as RecordedVerdict;
    expect(stored.previous).toEqual(verdict.previous);
    expect(scheduleVerdict(stored)).toBe("blocking");
    expect(scheduleVerdict({ verdict: "approve", runId: "r" })).toBe("approve");
  });
});
