import { describe, expect, it } from "vite-plus/test";
import {
  MAX_FIX_FINDINGS,
  MAX_FIX_TEXT,
  findingCounts,
  fixFindings,
  judgedFindings,
  plannedTaskOf,
  reReviewed,
  reviewTaskOf,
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

type Entry = {
  id: string;
  state: string;
  pr: number | null;
  /** The hold `status.json` records for the task (`TaskStatus.held`), when it has one. */
  held?: { comment: number; author: string; outcome: "fix" | null };
};

function board(
  tasks: { id: string; files: string[]; build: "factory" | "person" | "draft" }[],
  statusTasks: Entry[] | null = tasks.map((task) => ({ id: task.id, state: "in-review", pr: 7 })),
  source?: "implement" | "bug" | "bump",
): Checked {
  const status = statusTasks && { tasks: statusTasks };
  return {
    ok: true,
    board: { tasks, ...(source === undefined ? {} : { source }) },
    status,
  } as unknown as Checked;
}

describe("reviewTaskOf", () => {
  const text = JSON.stringify({
    tasks: [
      { id: "t01", title: "A", brief: "Do A.", done: ["a"], files: ["a/"], size: "S" },
      { id: "t02", title: "B", brief: 3, done: [], files: [] },
    ],
  });

  it("reads the task the review prompt shows", () => {
    expect(reviewTaskOf(text, "t01")).toEqual({
      id: "t01",
      title: "A",
      brief: "Do A.",
      done: ["a"],
      files: ["a/"],
      source: null,
    });
  });

  it("reads the board's source beside the task, which names the weekly upgrade's", () => {
    const bump = JSON.stringify({
      source: "bump",
      tasks: [{ id: "t01", title: "A", brief: "Do A.", done: ["a"], files: ["**"] }],
    });
    expect(reviewTaskOf(bump, "t01")).toMatchObject({ source: "bump" });
    // A source the factory does not know is none, so the prompt never calls it the upgrade's.
    expect(reviewTaskOf(bump.replace('"bump"', '"other"'), "t01")).toMatchObject({ source: null });
    expect(reviewTaskOf(text, "t01")).toMatchObject({ source: null });
  });

  it("reads nothing from a missing task, a malformed one or text that is not JSON", () => {
    expect(reviewTaskOf(text, "t03")).toBeNull();
    expect(reviewTaskOf(text, "t02")).toBeNull();
    expect(reviewTaskOf("{", "t01")).toBeNull();
    expect(reviewTaskOf("null", "t01")).toBeNull();
  });
});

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
    expect(plannedTaskOf(checked, planned)).toEqual({ ok: true, files: ["docs/"], source: null });
  });

  it("carries the board's source, which names the weekly upgrade's task", () => {
    expect(plannedTaskOf(board([t01], undefined, "bump"), planned)).toEqual({
      ok: true,
      files: ["docs/"],
      source: "bump",
    });
    expect(plannedTaskOf(board([t01], undefined, "implement"), planned)).toMatchObject({
      source: "implement",
    });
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
        source: null,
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

  it("refuses a task a writer's comment holds, and takes it again once the hold lifts", () => {
    const held = [
      {
        id: "t01",
        state: "in-review",
        pr: 7,
        held: { comment: 900, author: "bob", outcome: null },
      },
    ];
    expect(plannedTaskOf(board([t01], held), planned)).toEqual({
      ok: false,
      reason: "t01 is held by a writer's comment, so a person merges its pull request",
    });
    // A lift a writer's `/fix` or the comment's deletion recorded merges as it did.
    expect(
      plannedTaskOf(
        board([t01], [{ ...held[0]!, held: { comment: 900, author: "bob", outcome: "fix" } }]),
        planned,
      ),
    ).toEqual({ ok: true, files: ["docs/"], source: null });
  });
});

describe("plannedTaskRefusal", () => {
  it("refuses a listed path outside the task's files on the approved board", () => {
    // The policy may list a path, and the task's area may not cover it: the area decides.
    expect(
      plannedTaskRefusal({
        paths: ["docs/a.md", "apps/factory/src/review/report.ts"],
        plannedTask: { ok: true, files: ["docs/"], source: null },
      }),
    ).toEqual({
      merge: false,
      reason:
        "this planned task changes `apps/factory/src/review/report.ts`, outside the task's files on the approved board",
      final: true,
    });
    expect(
      plannedTaskRefusal({
        paths: ["docs/a.md"],
        plannedTask: { ok: true, files: ["docs/"], source: null },
      }),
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
    expect(mixed.findings).toEqual([finding("blocking", "Broken.")]);
    const soft = fixFindings({ summary: "No.", findings: [finding("suggestion")] });
    expect(soft.findings).toEqual([finding("suggestion")]);
  });

  it("keeps the suggestions beside the blocking findings, and not twice when none blocks", () => {
    const mixed = fixFindings({
      summary: "No.",
      findings: [finding("suggestion", "Consider it."), finding("blocking", "Broken.")],
    });
    expect(mixed).toEqual({
      summary: "No.",
      findings: [finding("blocking", "Broken.")],
      suggestions: [finding("suggestion", "Consider it.")],
    });
    // With nothing blocking, every finding is already in `findings`.
    const soft = fixFindings({ summary: "No.", findings: [finding("suggestion")] });
    expect(soft.suggestions).toBeUndefined();
  });

  it("caps the suggestions too", () => {
    const many = Array.from({ length: MAX_FIX_FINDINGS + 5 }, () => finding("suggestion"));
    const capped = fixFindings({ summary: "No.", findings: [finding("blocking"), ...many] });
    expect(capped.findings).toHaveLength(1);
    expect(capped.suggestions).toHaveLength(MAX_FIX_FINDINGS);
  });

  it("caps the number of findings and the length of each text", () => {
    const many = Array.from({ length: MAX_FIX_FINDINGS + 5 }, () => finding("blocking"));
    const long = "x".repeat(MAX_FIX_TEXT + 10);
    const capped = fixFindings({ summary: long, findings: [finding("blocking", long), ...many] });
    expect(capped.findings).toHaveLength(MAX_FIX_FINDINGS);
    expect(Array.from(capped.summary)).toHaveLength(MAX_FIX_TEXT + 1);
    expect(capped.findings[0]!.body.endsWith("…")).toBe(true);
  });

  it("keeps each finding's review comment through the filter and the cap", () => {
    // Three findings, each posted inline: the suggestion is filtered out, so the first blocking
    // finding keeps its own comment, never its neighbour's.
    const kept = fixFindings(
      {
        summary: "No.",
        findings: [finding("suggestion"), finding("blocking", "One."), finding("blocking", "Two.")],
      },
      [11, 12, 13],
    );
    expect(kept.findings.map((one) => one.comment)).toEqual([12, 13]);
    // A finding the review kept in its body has no comment, and one the cap drops is gone.
    const capped = fixFindings(
      {
        summary: "No.",
        findings: [
          finding("blocking", "Body only."),
          ...Array.from({ length: MAX_FIX_FINDINGS }, () => finding("blocking")),
        ],
      },
      [null, ...Array.from({ length: MAX_FIX_FINDINGS }, (_, index) => 100 + index)],
    );
    expect(capped.findings).toHaveLength(MAX_FIX_FINDINGS);
    expect(capped.findings[0]?.comment).toBeUndefined();
    expect("comment" in capped.findings[0]!).toBe(false);
    expect(capped.findings[MAX_FIX_FINDINGS - 1]?.comment).toBe(100 + MAX_FIX_FINDINGS - 2);
  });
});

describe("findingCounts", () => {
  const finding = (severity: "blocking" | "suggestion" | "question") => ({
    path: "docs/a.md",
    line: 3,
    severity,
    body: "Fix it.",
  });

  it("counts the findings of each severity", () => {
    expect(
      findingCounts({
        findings: [
          finding("blocking"),
          finding("suggestion"),
          finding("question"),
          finding("blocking"),
        ],
      }),
    ).toEqual({ blocking: 2, suggestion: 1, question: 1 });
  });

  it("counts a review with no findings as zero of each", () => {
    expect(findingCounts({ findings: [] })).toEqual({ blocking: 0, suggestion: 0, question: 0 });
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

  const empty = {
    verdict: "approve" as const,
    summary:
      "The round fixed the finding, so the change stands, and nothing else in the change needs a word from me.",
    findings: [],
    checks: [],
  };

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
      summary:
        "It still does not say why the note exists, so it needs another round before it can merge.",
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
    // A suggestion is the one kind an unjudged finding may be: a blocking one stays open.
    const suggestion = recorded({ severity: "suggestion" });
    expect(
      reReviewed(empty, previous([suggestion], [{ finding: 2, state: "still-open", reason: "x" }])),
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

  it("reports a blocking finding the re-review left unjudged, with a fixed reason", () => {
    const review = reReviewed(empty, previous([recorded()], []));
    expect(review.findings).toEqual([
      {
        path: "docs/a.md",
        line: 3,
        severity: "blocking",
        body: "The note is not under docs/.\n\nStill open: not judged by the re-review",
      },
    ]);
    // Nobody confirmed the fix, so the approval never stands.
    expect(effectiveVerdict(review)).toBe("request-changes");
    expect(fixFindings(review).findings).toHaveLength(1);
  });

  it("drops a suggestion the re-review left unjudged, so the approval stands", () => {
    const suggestion = recorded({ severity: "suggestion", body: "Name the reader." });
    expect(reReviewed(empty, previous([suggestion], []))).toBe(empty);
    expect(judgedFindings(previous([suggestion], []))).toEqual([]);
  });

  it("lets still-open win when two judgements name the same finding, in either order", () => {
    const judgements: Judgement[] = [
      { finding: 1, state: "resolved", reason: "Fixed." },
      { finding: 1, state: "still-open", reason: "Not fixed." },
    ];
    for (const ordered of [judgements, [...judgements].reverse()]) {
      const review = reReviewed(empty, previous([recorded()], ordered));
      expect(review.findings).toEqual([
        {
          path: "docs/a.md",
          line: 3,
          severity: "blocking",
          body: "The note is not under docs/.\n\nStill open: Not fixed.",
        },
      ]);
    }
  });

  it("judges each finding it leaves open, and names the comment it was posted as", () => {
    expect(judgedFindings(previous([recorded({ comment: 1001 })], []))).toEqual([
      {
        finding: 1,
        recorded: recorded({ comment: 1001 }),
        state: "still-open",
        reason: "not judged by the re-review",
      },
    ]);
    expect(
      judgedFindings(
        previous(
          [recorded()],
          [{ finding: 1, state: "resolved", reason: " It is under docs/ now. " }],
        ),
      ),
    ).toEqual([
      {
        finding: 1,
        recorded: recorded(),
        state: "resolved",
        reason: "It is under docs/ now.",
      },
    ]);
  });

  it("records the judgements with the verdict, for the next fix round", () => {
    const verdict: RecordedVerdict = {
      verdict: "request-changes",
      runId: "review-15-build-cccccccccccc",
      fix: { summary: "No.", findings: [recorded()] },
      counts: { blocking: 1, suggestion: 0, question: 0 },
      previous: {
        head: "b".repeat(40),
        runId: "review-15-build-bbbbbbbbbbbb",
        judgements: [{ finding: 1, state: "still-open", reason: "Still missing." }],
      },
    };
    // As the Durable Object stores it and the next fix round reads it.
    const stored = JSON.parse(JSON.stringify(verdict)) as RecordedVerdict;
    expect(stored.previous).toEqual(verdict.previous);
    expect(stored.counts).toEqual({ blocking: 1, suggestion: 0, question: 0 });
    expect(scheduleVerdict(stored)).toBe("blocking");
    expect(scheduleVerdict({ verdict: "approve", runId: "r" })).toBe("approve");
  });

  it("keeps the counts optional, so a verdict without them reads as unknown", () => {
    const verdict: RecordedVerdict = { verdict: "approve", runId: "review-15-build-dddddddddddd" };
    const stored = JSON.parse(JSON.stringify(verdict)) as RecordedVerdict;
    expect(stored.counts).toBeUndefined();
    expect("counts" in stored).toBe(false);
  });
});
