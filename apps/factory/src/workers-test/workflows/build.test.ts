/**
 * The build agent's run in workerd: how an implementer turn ends feeds the attempt's outcome
 * through the real Workflow wiring (`BuildWorkflow#turn()`, the `implement-turn-N` decision and
 * the record step), with the model and the sandbox faked.
 *
 * load-task's result is mocked: the approved board, its approval and its status are what it
 * reads, and these tests are about what happens after it. So are the progress writes and hand-back:
 * best-effort GitHub writes whose `advance`s start plan runs that would outlive the test. Every
 * other step runs against the fakes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BoardTask } from "../../plan/board.ts";
import type { BuildTrigger } from "../../build/trigger.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import { reset, setupFakes, startRun, teardownFakes, type RunModifier } from "../fakes/runs.ts";

/** Mocks load-task's result with `loaded`, and the steps that would start plan runs. */
async function mockOutside(m: RunModifier, loaded: unknown): Promise<void> {
  await m.mockStepResult({ name: "load-task" }, loaded);
  for (const name of ["progress-preparing", "progress-implementing", "progress-end", "hand-back"]) {
    await m.mockStepResult({ name }, "mocked");
  }
}

const ISSUE = 124;
const BOARD = "b".repeat(40);
const PR = 134;
const PR_HEAD = "c".repeat(40);

const TASK: BoardTask = {
  id: "t05",
  title: "Add a note",
  depends_on: [],
  files: ["docs/"],
  brief: "Add a note under docs/.",
  done: ["docs/note.md exists"],
  size: "S",
  build: "factory",
  merge: "person",
};

/** A valid report, as the implementer's report tool takes it. */
const REPORT = { implemented: true, reason: "", summary: "Adds the note.", tests: [] };

function loaded(fix: unknown = null, answers: unknown[] = []) {
  return {
    kind: "ok",
    task: TASK,
    summary: "A plan.",
    answers,
    source: null,
    approvedSha: BOARD,
    fix,
  };
}

/** A detail question whose answer t05's brief follows, as load-task reads it from the board. */
const ANSWER = {
  question: {
    id: "q1",
    text: "Which name should the note's heading use?",
    options: { a: "Note", b: "Memo" },
    recommended: "a",
    kind: "detail",
    tasks: [TASK.id],
  },
  answer: {
    question: "q1",
    asked_at: "2026-12-04T00:00:00Z",
    kind: "option",
    option: "b",
    text: null,
    by: "maintainer",
    at: "2026-12-04T01:00:00Z",
    comment: null,
  },
};

describe("the build agent's run", () => {
  let head = "";

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    head = await github.seedCommit({
      message: "Seed the repository",
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/build/SKILL.md": "---\nname: build\ndescription: build\n---\nBuild.\n",
      },
    });
    github.seedBranch("main", head);
  });

  it("fails an attempt whose sandbox stopped during the turn with a retry, whatever the report says", async () => {
    const exits: { level: string; entry: Record<string, unknown> }[] = [];
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((entry?: unknown) => {
        const fields = entry as Record<string, unknown> | undefined;
        if (fields?.event === "sandbox-exit") exits.push({ level, entry: fields });
      });
    }
    fakeSandbox()
      .scriptPrepare({ headSha: head })
      .also([{ command: "vp run ready", answer: { stops: true } }]);
    // The implementer runs the gate, which takes the sandbox down; its next command finds the
    // sandbox gone, and it then reports the task not built, blaming the sandbox.
    fakeModel().answer(
      {
        toolCalls: [{ name: "run_command", args: { command: "vp run ready" } }],
        times: 1,
      },
      {
        toolCalls: [{ name: "run_command", args: { command: "git status" } }],
        times: 1,
      },
      {
        toolCalls: [
          {
            name: "think_final_answer",
            args: {
              ...REPORT,
              implemented: false,
              reason:
                "The sandbox was lost mid-verification: 'The sandbox stopped since prepare(); its workspace is gone. Rerun the workflow.'",
            },
          },
        ],
      },
    );
    const trigger: BuildTrigger = {
      issue: ISSUE,
      task: TASK.id,
      kind: "build",
      attempt: 1,
      board: BOARD,
    };
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-a1",
      params: trigger,
      modify: async (m) => {
        await mockOutside(m, loaded());
      },
    });
    try {
      expect(await run.step("prepare")).toEqual({ headSha: head, baseSha: head });
      // The factory's own record of the tool error, never the report's text.
      expect(await run.step("implement-sandbox")).toBe(true);
      expect(await run.step("record")).toMatchObject({ status: "failed", retry: true });
      // No continuation and no verify: the workspace is gone.
      await run.waitForStatus("complete");
      expect(fakeSandbox().ran("vp run ready")).toHaveLength(1);
      // The run's log names how the sandbox ended: killed, not destroyed by the factory.
      expect(exits).toEqual([
        {
          level: "error",
          entry: expect.objectContaining({
            runId: "build-124-t05-a1",
            byFactory: false,
            exitCode: 137,
            uptimeMs: expect.any(Number),
          }),
        },
      ]);
    } finally {
      vi.restoreAllMocks();
      await run.dispose();
    }
  }, 60_000);

  it("shows a detail question's recorded answer beside the brief, in a fix round too", async () => {
    fakeSandbox().scriptPrepare({
      headSha: head,
      revisions: { [`refs/remotes/origin/pull/${PR}`]: PR_HEAD, [PR_HEAD]: PR_HEAD },
    });
    fakeModel().answer({ toolCalls: [{ name: "think_final_answer", args: REPORT }] });
    const trigger: BuildTrigger = {
      issue: ISSUE,
      task: TASK.id,
      kind: "fix",
      attempt: 2,
      round: 1,
      cause: "review",
      pr: PR,
      head: PR_HEAD,
      board: BOARD,
    };
    const fix = {
      cause: "review",
      pr: PR,
      head: PR_HEAD,
      review: { summary: "Fix the note.", findings: [] },
    };
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-a2-f1",
      params: trigger,
      modify: async (m) => {
        await mockOutside(m, loaded(fix, [ANSWER]));
      },
    });
    try {
      await run.step("prepare");
      expect(await run.step("implement-turn-1")).toMatchObject({ kind: "done" });
      const prompt = fakeModel().requests[0]?.lastUserText ?? "";
      // The question, the chosen option and who answered it, beside the brief.
      expect(prompt).toContain("Which name should the note's heading use?");
      expect(prompt).toContain("— b. Memo (answered by maintainer at 2026-12-04T01:00:00Z)");
      expect(prompt).toContain("A recorded answer wins over the brief where they differ");
      expect(prompt.indexOf("A recorded answer wins over the brief")).toBeLessThan(
        prompt.indexOf("Done when:"),
      );
      // The rest of the round (verify, the push) is not what this test is about.
      await run.terminate();
    } finally {
      await run.dispose();
    }
  }, 60_000);

  it("continues a fix round's turn whose report does not match the schema, as one with no report", async () => {
    fakeSandbox().scriptPrepare({
      headSha: head,
      revisions: { [`refs/remotes/origin/pull/${PR}`]: PR_HEAD, [PR_HEAD]: PR_HEAD },
    });
    // The first report misses the schema (`tests` is not a list); the continuation's matches.
    fakeModel().answer(
      {
        toolCalls: [{ name: "think_final_answer", args: { ...REPORT, tests: "none" } }],
        times: 1,
      },
      { toolCalls: [{ name: "think_final_answer", args: REPORT }] },
    );
    const trigger: BuildTrigger = {
      issue: ISSUE,
      task: TASK.id,
      kind: "fix",
      attempt: 1,
      round: 1,
      cause: "review",
      pr: PR,
      head: PR_HEAD,
      board: BOARD,
    };
    const fix = {
      cause: "review",
      pr: PR,
      head: PR_HEAD,
      review: { summary: "Fix the note.", findings: [] },
    };
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-a1-f1",
      params: trigger,
      modify: async (m) => {
        await mockOutside(m, loaded(fix));
      },
    });
    try {
      // The pull request's head fetched and checked out.
      await run.step("prepare");
      expect(fakeSandbox().ran(`git checkout --quiet --detach ${PR_HEAD}`)).toHaveLength(1);
      expect(await run.step("implement-sandbox")).toBe(false);
      expect(await run.step("implement-turn-1")).toMatchObject({
        kind: "continue",
        why: "invalid",
      });
      expect(await run.step("implement-continue-1-sandbox")).toBe(false);
      expect(await run.step("implement-turn-2")).toMatchObject({ kind: "done" });
      expect(fakeModel().requests).toHaveLength(2);
      // The rest of the round (verify, the push) is not what this test is about.
      await run.terminate();
    } finally {
      await run.dispose();
    }
  }, 60_000);
});
