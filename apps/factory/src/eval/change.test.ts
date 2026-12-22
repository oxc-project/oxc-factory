import { describe, expect, it } from "vite-plus/test";
import { FIX_STEP_BUDGETS, STEP_BUDGETS } from "../build/budget.ts";
import type { Board } from "../plan/board.ts";
import type { Review } from "../review/report.ts";
import type { BuildCase, ChangeCase, FixCase, TriageCase } from "./case.ts";
import {
  CHANGE_BASE_REF,
  type ChangeDiff,
  boardTask,
  caseBugBoard,
  casePreviousReview,
  caseReReview,
  changePrompt,
  changePullRequest,
  changeStepBudget,
  changeSystemPrompt,
  changedFiles,
  readChangeReport,
  readFixReview,
  readReview,
  reviewCallInput,
} from "./change.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const HEAD = "89abcdef0123456789abcdef0123456789abcdef";

const BOARD: Board = {
  version: 1,
  repo: "oxc-project/oxc-factory",
  issue: 121,
  direction: { title: "The eval runner", sha256: "", updated_at: "" },
  base_sha: COMMIT,
  plan_run: "run-1",
  planned_at: "2026-01-01T00:00:00Z",
  summary: "Measure a model, prompt or limit change before it ships.",
  questions: [],
  out_of_scope: [],
  answers: [],
  replan: false,
  answers_read_through: 0,
  tasks: [
    {
      id: "t06",
      title: "Build and triage cases in the eval runner",
      depends_on: [],
      files: ["apps/factory/src/eval/"],
      brief: "Add the implement and fix turns to the eval.",
      done: ["`vp run ready` passes."],
      size: "M",
      build: "factory",
      merge: "person",
    },
  ],
};

function buildCase(): BuildCase {
  return {
    id: "build-121-t06",
    agent: "build",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 121,
      title: "The eval runner",
      body: "Measure a model, prompt or limit change before it ships.",
      board: HEAD,
      task: "t06",
    },
    known: { kind: "merge", pullRequest: 112, mergeCommit: HEAD },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 60, fixRounds: 2 },
  };
}

/** A build case whose change took a fix round: one blocking finding, and a suggestion beside it. */
function fixCase(): FixCase {
  return {
    ...buildCase(),
    id: "build-121-t06-f1",
    fix: {
      pullRequest: 112,
      head: HEAD,
      review: {
        summary: "One rule is stale.",
        findings: [
          { path: "AGENTS.md", line: 237, severity: "blocking", body: "The build rule is stale." },
        ],
        suggestions: [
          { path: "AGENTS.md", line: 139, severity: "suggestion", body: "Name the new test." },
        ],
      },
    },
  };
}

function triageCase(): TriageCase {
  return {
    id: "triage-107",
    agent: "triage",
    commit: COMMIT,
    input: {
      repo: "oxc-project/oxc-factory",
      issue: 107,
      title: "The gate fails on a missing lockfile entry",
      body: "`vp run ready` fails on a fresh clone since #101.",
    },
    known: { kind: "merge", pullRequest: 74, mergeCommit: HEAD },
    expected: { kind: "change", verdict: "approve" },
    caps: { steps: 80, fixRounds: 0 },
  };
}

function diff(files: ChangeDiff["files"] = []): ChangeDiff {
  return { files, baseSha: COMMIT, headSha: HEAD, baseRef: CHANGE_BASE_REF };
}

const BUILD_REPORT = {
  implemented: true,
  reason: "",
  summary: "Adds the implement turn to the eval.",
  tests: ["src/eval/change.test.ts"],
};

const REVIEW: Review = {
  verdict: "approve",
  summary:
    "The change does what the task asks, and the test it adds covers the new path, so it is fine as it stands.",
  findings: [],
  checks: ["vp run ready"],
};

describe("changeSystemPrompt", () => {
  it("is the build agent's, which builds a triage case's bug too", () => {
    expect(changeSystemPrompt()).toContain("oxc-factory **build** agent");
  });
});

describe("changeStepBudget", () => {
  it("runs a build under the implement budget of the task's size", () => {
    expect(changeStepBudget(buildCase(), BOARD)).toBe(STEP_BUDGETS.M);
  });

  it("runs a fix round under a review round's budget, as the build agent does", () => {
    expect(changeStepBudget(fixCase(), BOARD)).toBe(FIX_STEP_BUDGETS.M);
  });

  it("gives an implement: run board's task the largest budget", () => {
    expect(changeStepBudget(buildCase(), { ...BOARD, source: "implement" })).toBe(STEP_BUDGETS.L);
  });

  it("gives a bump board's task the largest budget, as any shortcut board's", () => {
    expect(changeStepBudget(buildCase(), { ...BOARD, source: "bump" })).toBe(STEP_BUDGETS.L);
  });

  it("gives a triage case's bug board the largest budget, as the build agent does", () => {
    expect(changeStepBudget(triageCase(), caseBugBoard(triageCase()))).toBe(STEP_BUDGETS.L);
  });

  it("runs a case with no board under the case's own cap", () => {
    expect(changeStepBudget(triageCase(), null)).toBe(80);
    expect(changeStepBudget(buildCase(), null)).toBe(60);
    expect(changeStepBudget(buildCase(), { ...BOARD, tasks: [] })).toBe(60);
  });
});

describe("changePrompt", () => {
  it("asks a build case's implement turn with the board's task and the turn's steps", () => {
    const prepared = changePrompt({
      entry: buildCase(),
      skill: "# Build\n\nBuild the task.",
      board: BOARD,
      steps: STEP_BUDGETS.M,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.prompt).toContain(
      `Repository: oxc-project/oxc-factory (cloned at /workspace, commit ${COMMIT})`,
    );
    expect(prepared.prompt).toContain("# Build\n\nBuild the task.");
    expect(prepared.prompt).toContain("A maintainer approved a plan for issue #121");
    expect(prepared.prompt).toContain(BOARD.summary);
    expect(prepared.prompt).toContain('<task id="t06">');
    expect(prepared.prompt).toContain("Title: Build and triage cases in the eval runner");
    expect(prepared.prompt).toContain("- apps/factory/src/eval/");
    expect(prepared.prompt).toContain(`You have ${STEP_BUDGETS.M} tool steps for this turn`);
    expect(prepared.prompt).toContain("think_final_answer");
  });

  it("asks a fix round's turn with the findings, at the head the review asked to change", () => {
    const prepared = changePrompt({
      entry: fixCase(),
      skill: "# Build\n\nBuild the task.",
      board: BOARD,
      steps: STEP_BUDGETS.M,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    // The workspace is the reviewed head, not the commit the change starts from.
    expect(prepared.prompt).toContain(
      `Repository: oxc-project/oxc-factory (cloned at /workspace, commit ${HEAD})`,
    );
    expect(prepared.prompt).toContain("This is a fix round.");
    expect(prepared.prompt).toContain("pull request #112");
    expect(prepared.prompt).toContain("The build rule is stale.");
    expect(prepared.prompt).toContain("Suggestions (optional; the review did not block on them):");
    expect(prepared.prompt).toContain("Name the new test.");
    expect(prepared.prompt).toContain(`You have ${STEP_BUDGETS.M} tool steps for this turn`);
  });

  it("asks an implement: run board as the issue it builds", () => {
    const prepared = changePrompt({
      entry: buildCase(),
      skill: "",
      board: { ...BOARD, source: "implement" },
      steps: STEP_BUDGETS.L,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.prompt).toContain("as it stands, without a plan");
  });

  it("asks a bump board with the whole repository as its area, since its source reaches the prompt", () => {
    const prepared = changePrompt({
      entry: buildCase(),
      skill: "",
      board: { ...BOARD, source: "bump" },
      steps: STEP_BUDGETS.L,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.prompt).toContain("The task's area is the whole repository");
    // A planned board of the same task lists its patterns instead.
    expect(prepared.prompt).not.toContain("- apps/factory/src/eval/");
  });

  it("asks a triage case's implement turn on its bug board, with the issue as the brief", () => {
    const entry = triageCase();
    const prepared = changePrompt({
      entry,
      skill: "# Build",
      board: caseBugBoard(entry),
      steps: STEP_BUDGETS.L,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.prompt).toContain(`commit ${COMMIT}`);
    expect(prepared.prompt).toContain('<task id="t01">');
    expect(prepared.prompt).toContain(`Title: ${entry.input.title}`);
    expect(prepared.prompt).toContain("fails on a fresh clone since #101.");
    // A bug board's prompt is the bug hand-off's, not a planned task's.
    expect(prepared.prompt).toContain(
      "The triage agent confirmed and reproduced a bug in issue #107",
    );
    expect(prepared.prompt).toContain("The task's area is the whole repository");
    expect(prepared.prompt).not.toContain("- **");
  });

  it("cannot run a triage case without its board", () => {
    const prepared = changePrompt({ entry: triageCase(), skill: "", board: null, steps: 80 });
    expect(prepared).toEqual({ ok: false, error: "the case's board has no task t01" });
  });

  it("says a build case's board has no task by its id instead of asking for it", () => {
    const prepared = changePrompt({
      entry: buildCase(),
      skill: "",
      board: { ...BOARD, tasks: [] },
      steps: STEP_BUDGETS.M,
    });
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.error).toContain("no task t06");
  });
});

describe("boardTask", () => {
  it("finds the task by id, and nothing for another", () => {
    expect(boardTask(BOARD, "t06")?.title).toBe("Build and triage cases in the eval runner");
    expect(boardTask(BOARD, "t01")).toBeNull();
    expect(boardTask(BOARD, undefined)).toBeNull();
  });
});

describe("caseBugBoard", () => {
  it("is the board the hand-off of the case's bug writes, its issue as the brief", () => {
    const entry = triageCase();
    const board = caseBugBoard(entry);
    expect(board.source).toBe("bug");
    expect(board.repo).toBe(entry.input.repo);
    expect(board.issue).toBe(entry.input.issue);
    expect(board.base_sha).toBe(COMMIT);
    expect(board.tasks).toHaveLength(1);
    const [task] = board.tasks;
    expect(task?.id).toBe("t01");
    expect(task?.title).toBe(entry.input.title);
    expect(task?.files).toEqual(["**"]);
    expect(task?.brief).toContain("fails on a fresh clone since #101.");
  });
});

describe("readChangeReport", () => {
  it("reads the build report's implemented", () => {
    expect(readChangeReport(BUILD_REPORT)).toEqual({
      ok: true,
      built: true,
      reason: "",
    });
    expect(readChangeReport({ ...BUILD_REPORT, implemented: false, reason: "too big" })).toEqual({
      ok: true,
      built: false,
      reason: "too big",
    });
  });

  it("refuses a report the agent's schema does not take", () => {
    const read = readChangeReport({ implemented: "yes" });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error).toContain("the input does not match");
  });
});

describe("changedFiles", () => {
  it("pairs each path's status with the lines it added and removed", () => {
    const nameStatus = "M\tsrc/a.ts\nA\tsrc/b.ts\nD\tsrc/c.ts\n";
    const numstat = "3\t1\tsrc/a.ts\n12\t0\tsrc/b.ts\n0\t4\tsrc/c.ts\n";
    expect(changedFiles(nameStatus, numstat)).toEqual([
      { path: "src/a.ts", status: "modified", additions: 3, deletions: 1 },
      { path: "src/b.ts", status: "added", additions: 12, deletions: 0 },
      { path: "src/c.ts", status: "removed", additions: 0, deletions: 4 },
    ]);
  });

  it("counts a binary file as no lines, and a path no numstat lists as none", () => {
    expect(changedFiles("M\tlogo.png\n", "-\t-\tlogo.png\n")).toEqual([
      { path: "logo.png", status: "modified", additions: 0, deletions: 0 },
    ]);
    expect(changedFiles("M\tnotes.md\n", "")).toEqual([
      { path: "notes.md", status: "modified", additions: 0, deletions: 0 },
    ]);
  });

  it("answers no files for no diff", () => {
    expect(changedFiles("", "")).toEqual([]);
  });
});

describe("reviewCallInput", () => {
  it("asks the review agent about the change, with the skill and the files it touched", () => {
    const input = reviewCallInput({
      entry: buildCase(),
      skill: "# Review\n\nRead the whole diff.",
      diff: diff([{ path: "src/eval/change.ts", status: "added", additions: 40, deletions: 0 }]),
    });
    expect(input.system).toContain("oxc-factory **review** agent");
    expect(input.prompt).toContain("# Review\n\nRead the whole diff.");
    expect(input.prompt).toContain("Pull request #121");
    expect(input.prompt).toContain(`\`origin/${CHANGE_BASE_REF}\``);
    expect(input.prompt).toContain(`origin/${CHANGE_BASE_REF}...HEAD`);
    expect(input.prompt).toContain("- src/eval/change.ts (added, +40 -0)");
    expect(input.prompt).toContain("Title: The eval runner");
    // A first review has no previous findings to judge.
    expect(input.prompt).not.toContain("A review recorded a verdict");
  });

  it("asks a fix-round case's re-review to judge each finding it records", () => {
    const input = reviewCallInput({
      entry: fixCase(),
      skill: "# Review\n\nRead the whole diff.",
      diff: diff(),
    });
    expect(input.prompt).toContain(
      "A review recorded a verdict on the head this round started from",
    );
    expect(input.prompt).toContain(HEAD);
    expect(input.prompt).toContain("1. blocking AGENTS.md:237");
    expect(input.prompt).toContain("The build rule is stale.");
    expect(input.prompt).toContain("Judge each numbered finding");
    expect(input.prompt).toContain(`git diff ${HEAD}..HEAD`);
  });
});

describe("casePreviousReview and caseReReview", () => {
  it("names the head a fix round starts from, and the findings to judge", () => {
    expect(casePreviousReview(buildCase())).toBeNull();
    const previous = casePreviousReview(fixCase());
    expect(previous).toEqual({
      head: HEAD,
      runId: `review-${HEAD.slice(0, 12)}`,
      findings: fixCase().fix.review.findings,
    });
  });

  it("pairs the recorded findings with the judgements a re-review returned", () => {
    const judgements = [{ finding: 1, state: "resolved" as const, reason: "Fixed." }];
    const previous = caseReReview(fixCase(), { ...REVIEW, previous: judgements });
    expect(previous.findings).toEqual(fixCase().fix.review.findings);
    expect(previous.judgements).toEqual(judgements);
    expect(previous.head).toBe(HEAD);
  });
});

describe("readFixReview", () => {
  it("reads an approval whose recorded findings the re-review resolved", () => {
    const read = readFixReview(fixCase(), {
      ...REVIEW,
      previous: [{ finding: 1, state: "resolved", reason: "The rule now says it." }],
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.verdict).toBe("approve");
    expect(read.review.findings).toEqual([]);
  });

  it("re-reports a finding the re-review leaves open, so the verdict is not an approval", () => {
    const read = readFixReview(fixCase(), {
      ...REVIEW,
      previous: [{ finding: 1, state: "still-open", reason: "The rule still says the old thing." }],
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.verdict).toBe("request-changes");
    expect(read.review.findings).toEqual([
      {
        path: "AGENTS.md",
        line: 237,
        severity: "blocking",
        body: "The build rule is stale.\n\nStill open: The rule still says the old thing.",
      },
    ]);
  });

  it("records nothing for a review the agent's schema does not take", () => {
    const read = readFixReview(fixCase(), { verdict: "ship it" });
    expect(read.ok).toBe(false);
  });
});

describe("changePullRequest", () => {
  it("names the kind of change the case is", () => {
    expect(changePullRequest(buildCase(), diff()).eligibility).toEqual({
      eligible: true,
      as: "planned-task",
      issue: 121,
      task: "t06",
    });
    // A triage case's change is its bug board's task, built as a planned task.
    expect(changePullRequest(triageCase(), diff()).eligibility).toEqual({
      eligible: true,
      as: "planned-task",
      issue: 107,
      task: "t01",
    });
  });

  it("shows the change's commit as the head, and the case's as the base", () => {
    const pr = changePullRequest(triageCase(), diff());
    expect(pr.headSha).toBe(HEAD);
    expect(pr.baseRef).toBe(CHANGE_BASE_REF);
    expect(pr.files).toEqual([]);
  });
});

describe("readReview", () => {
  it("reads the verdict the factory would act on", () => {
    expect(readReview(REVIEW)).toMatchObject({ ok: true, verdict: "approve" });
  });

  it("reads an approval with a blocking finding as request-changes", () => {
    const read = readReview({
      ...REVIEW,
      findings: [
        { path: "src/a.ts", line: 3, severity: "blocking", body: "This loses the error." },
      ],
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.verdict).toBe("request-changes");
  });

  it("refuses a review the agent's schema does not take", () => {
    const read = readReview({ verdict: "ship it" });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error).toContain("the input does not match");
  });
});

describe("the eval's change cases", () => {
  it("hold a build and a triage case, each with its own agent", () => {
    const cases: ChangeCase[] = [buildCase(), triageCase()];
    expect(cases.map((entry) => entry.agent)).toEqual(["build", "triage"]);
  });
});
