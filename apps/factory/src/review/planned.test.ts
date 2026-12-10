import { describe, expect, it } from "vite-plus/test";
import {
  MAX_FIX_FINDINGS,
  MAX_FIX_TEXT,
  fixFindings,
  plannedTaskOf,
  scheduleVerdict,
} from "./planned.ts";
import { plannedTaskRefusal } from "./report.ts";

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
