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
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { buildAgent } from "../../agents.ts";
import type { BuildAgent } from "../../build/agent.ts";
import type { BoardTask } from "../../plan/board.ts";
import { SELF_REVIEW_STEP_BUDGET, SELF_REVIEW_TURN_MS } from "../../build/budget.ts";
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

/** The one change the implementer's turn leaves in the sandbox, as the fake sandbox answers. */
const BLOB = "a".repeat(40);
const CHANGED = "docs/note.md";
const CONTENT_BASE64 = "QSBub3RlLgo=";

/** The command the self-review turn runs to fix the finding it made: the fake sandbox answers it. */
const FIX = "printf 'More.\\n' >> docs/note.md";

/** The text that tells the self-review prompt from the implementer's, for the fake model's `when`. */
const SELF_REVIEW = "review your own change as the repository's review agent would";

/**
 * The self-review step's surroundings: load-task, the progress writes, the pull request and the
 * review request are mocked, as the rest of the run is not what these tests are about.
 */
async function mockSelfReview(m: RunModifier, loaded: unknown): Promise<void> {
  await mockOutside(m, loaded);
  for (const name of ["progress-verifying", "progress-self-reviewing", "progress-opening-pr"]) {
    await m.mockStepResult({ name }, "mocked");
  }
  await m.mockStepResult(
    { name: "pull-request" },
    { status: "pr-opened", pr: PR, url: `https://github.test/pull/${PR}` },
  );
  await m.mockStepResult({ name: "request-review" }, "mocked");
}

/** The change the implementer's turn leaves, and the factory reads back as one file. */
function scriptChange(): void {
  fakeSandbox().also([
    {
      command: /^git diff --cached --raw /,
      answer: { stdout: `:000000 100644 ${"0".repeat(40)} ${BLOB} A\0${CHANGED}\0` },
    },
    { command: /^bash -c .*git cat-file blob/, answer: { stdout: `${CONTENT_BASE64}\n` } },
  ]);
}

/** The trigger of a first build attempt of t05. */
const TRIGGER: BuildTrigger = {
  issue: ISSUE,
  task: TASK.id,
  kind: "build",
  attempt: 1,
  board: BOARD,
};

/** The run's log entries of one event, as the tests read them. */
function logged(entries: { event?: unknown }[], event: string): Record<string, unknown>[] {
  return entries.filter((entry) => entry.event === event) as Record<string, unknown>[];
}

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
        ".agents/skills/review/SKILL.md":
          "---\nname: review\ndescription: review\n---\nReview the diff.\n",
        ".agents/skills/build/lint/SKILL.md":
          "---\nname: lint\ndescription: Run the linter before you build.\n---\nRun `vp lint` first.\n",
        ".agents/skills/review/check/SKILL.md":
          "---\nname: check\ndescription: Check the docs.\n---\nCheck every doc link.\n",
      },
    });
    github.seedBranch("main", head);
  });

  it("fails an attempt whose sandbox stopped during the turn with a retry, whatever the report says", async () => {
    // No config, so prepare builds no environment, whose sandbox would log an exit of its own.
    fakeGitHub().seedNoConfig();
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

  it("runs one self-review turn after verify, fixes a blocking finding and verifies again before the pull request", async () => {
    fakeSandbox().scriptPrepare({ headSha: head });
    scriptChange();
    fakeModel().answer(
      // The self-review's conversation: the turn loads the review agent's extra skill, fixes what
      // it found, then reports again.
      {
        toolCalls: [
          { name: "load_skill", args: { name: "check" }, id: "load-check" },
          { name: "run_command", args: { command: FIX } },
        ],
        times: 1,
        when: SELF_REVIEW,
      },
      {
        toolCalls: [
          {
            name: "think_final_answer",
            args: { ...REPORT, summary: "Adds the note, and what the review asked for." },
          },
        ],
        when: SELF_REVIEW,
      },
      // The implementer's turn.
      {
        toolCalls: [{ name: "think_final_answer", args: REPORT }],
        when: "Build it as the skill says",
      },
    );
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-a3",
      params: TRIGGER,
      modify: async (m) => {
        await mockSelfReview(m, loaded());
      },
    });
    try {
      await run.step("prepare");
      expect(await run.step("implement-turn-1")).toMatchObject({ kind: "done" });
      expect(await run.step("verify")).toEqual({ ok: true, command: "vp run ready" });
      // The self-review: its own time and steps, the review skill from the default branch's head,
      // and the verified change kept against a fix that fails verification.
      expect(await run.step("self-review-plan")).toEqual({ timeoutMs: SELF_REVIEW_TURN_MS });
      const reviewSkills = await run.step("read-review-skills");
      expect(reviewSkills).toMatchObject({
        ok: true,
        core: expect.stringContaining("Review the diff."),
        index: [expect.objectContaining({ name: "check" })],
      });
      // The step result carries the index, never a body: those stay in the agent's store.
      expect(JSON.stringify(reviewSkills)).not.toContain("Check every doc link.");
      expect(await run.step("self-review-kept")).toEqual([
        { path: CHANGED, contentBase64: CONTENT_BASE64, mode: "100644" },
      ]);
      // A fresh conversation in the same sandbox, and one turn in it.
      expect(await run.step("self-review-conversation")).toBeUndefined();
      expect(await run.step("self-review-sandbox")).toBe(false);
      expect(await run.step("self-review-verify")).toEqual({ ok: true, command: "vp run ready" });
      expect(await run.step("self-review-outcome")).toEqual({
        keepVerified: false,
        report: { ...REPORT, summary: "Adds the note, and what the review asked for." },
      });
      expect(await run.step("pull-request")).toMatchObject({ status: "pr-opened" });
      await run.waitForStatus("complete");
      // Verified twice: the change before the self-review, and what the self-review fixed.
      expect(fakeSandbox().ran("vp run ready")).toHaveLength(2);
      const lines = fakeSandbox().commands.map((entry) => entry.line);
      const ready = lines.flatMap((line, index) => (line === "vp run ready" ? [index] : []));
      expect(ready).toHaveLength(2);
      // The fix runs between the two verifies, so the second checks it.
      const fixed = lines.findIndex((line) => line.includes(FIX));
      expect(fixed).toBeGreaterThan(ready[0]!);
      expect(fixed).toBeLessThan(ready[1]!);
      // Its conversation is its own: the implementer's prompt, then the self-review's twice.
      const asked = fakeModel().requests.map((request) => request.lastUserText);
      expect(asked).toHaveLength(3);
      expect(asked[0]).toContain("Build it as the skill says");
      expect(asked[1]).toContain(SELF_REVIEW);
      expect(asked[1]).toContain(".agents/skills/review/SKILL.md");
      expect(asked[1]).toContain(`git diff ${head}`);
      expect(asked[2]).toContain(SELF_REVIEW);
      // Each turn lists the extras of the set it answers from, and never their paths.
      expect(asked[0]).toContain("<skills>\n- lint: Run the linter before you build.\n</skills>");
      expect(asked[0]).not.toContain("- check:");
      expect(asked[1]).toContain("<skills>\n- check: Check the docs.\n</skills>");
      expect(asked[1]).not.toContain("- lint:");
      // The self-review turn's load answered from the review set's body.
      const toolResults = (index: number) =>
        JSON.stringify(
          (fakeModel().requests[index]?.body.messages ?? []).filter(
            (message) => message.role === "tool",
          ),
        );
      expect(toolResults(2)).toContain("Check every doc link.");
    } finally {
      await run.dispose();
    }
  }, 60_000);

  it("runs the repository's configured check", async () => {
    // A default branch whose environment file sets the check verify runs.
    const github = fakeGitHub();
    const configured = await github.seedCommit({
      message: "Configure the repository",
      parents: [head],
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/build/SKILL.md": "---\nname: build\ndescription: build\n---\nBuild.\n",
        ".agents/skills/review/SKILL.md":
          "---\nname: review\ndescription: review\n---\nReview the diff.\n",
        ".agents/environment.json": JSON.stringify({
          setup: "vp install # configured check test",
          checks: { full: { command: "just lint", timeout_ms: 60 * 1000 } },
        }),
      },
    });
    github.seedBranch("main", configured);
    fakeSandbox().scriptPrepare({ headSha: configured });
    scriptChange();
    fakeModel().answer(
      {
        toolCalls: [{ name: "think_final_answer", args: REPORT }],
        when: "Build it as the skill says",
      },
      { toolCalls: [{ name: "think_final_answer", args: REPORT }], when: SELF_REVIEW },
    );
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-configured",
      params: TRIGGER,
      modify: async (m) => {
        await mockSelfReview(m, loaded());
      },
    });
    try {
      await run.step("prepare");
      // Both the build's check and the self-review's run the repository's command.
      expect(await run.step("verify")).toEqual({ ok: true, command: "just lint" });
      expect(await run.step("self-review-verify")).toEqual({ ok: true, command: "just lint" });
      expect(fakeSandbox().ran("just lint")).toHaveLength(2);
      await run.waitForStatus("complete");
    } finally {
      await run.dispose();
    }
  }, 60_000);

  it("keeps the verified change when the self-review's fix fails verification, and logs it", async () => {
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
      warnings.push(entry as Record<string, unknown>);
    });
    fakeSandbox().scriptPrepare({ headSha: head });
    scriptChange();
    // The change passes verify; what the self-review leaves does not.
    fakeSandbox().also([
      { command: "vp run ready", answer: { exitCode: 0 }, times: 1 },
      { command: "vp run ready", answer: { exitCode: 1, stderr: "docs/note.md is wrong\n" } },
    ]);
    fakeModel().answer(
      {
        toolCalls: [{ name: "run_command", args: { command: FIX } }],
        times: 1,
        when: SELF_REVIEW,
      },
      {
        toolCalls: [
          {
            name: "think_final_answer",
            args: { ...REPORT, summary: "Adds the note, and what the review asked for." },
          },
        ],
        when: SELF_REVIEW,
      },
      {
        toolCalls: [{ name: "think_final_answer", args: REPORT }],
        when: "Build it as the skill says",
      },
    );
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-a4",
      params: TRIGGER,
      modify: async (m) => {
        await mockSelfReview(m, loaded());
      },
    });
    try {
      await run.step("prepare");
      expect(await run.step("verify")).toEqual({ ok: true, command: "vp run ready" });
      expect(await run.step("self-review-sandbox")).toBe(false);
      expect(await run.step("self-review-verify")).toMatchObject({ ok: false, gate: true });
      // The pull request commits the change the factory verified before the self-review, with the
      // report it was verified with, never the fix that failed.
      expect(await run.step("self-review-outcome")).toEqual({
        keepVerified: true,
        report: REPORT,
      });
      expect(await run.step("pull-request")).toMatchObject({ status: "pr-opened" });
      await run.waitForStatus("complete");
      expect(fakeSandbox().ran("vp run ready")).toHaveLength(2);
      // The factory's own log says the verified change is the one kept.
      expect(logged(warnings, "self-review")).toContainEqual(
        expect.objectContaining({ runId: "build-124-t05-a4", ok: false, kept: true }),
      );
    } finally {
      vi.restoreAllMocks();
      await run.dispose();
    }
  }, 60_000);

  it("falls back to the factory's default build skill when the repository commits none", async () => {
    const entries: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
      entries.push(entry as Record<string, unknown>);
    });
    // A default branch with no `.agents/skills/build/SKILL.md`: the bundle's default stands in.
    const withoutSkill = await fakeGitHub().seedCommit({
      message: "Drop the build skill",
      parents: [head],
      files: { "AGENTS.md": "# Agents\n" },
    });
    fakeGitHub().seedBranch("main", withoutSkill);
    fakeSandbox().scriptPrepare({ headSha: withoutSkill });
    fakeModel().answer({ toolCalls: [{ name: "think_final_answer", args: REPORT }] });
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-default-skill",
      params: TRIGGER,
      modify: async (m) => {
        await mockOutside(m, loaded());
      },
    });
    try {
      await run.step("prepare");
      // The step answers instead of failing, so the run never records a `kind: "skill"` failure.
      const read = (await run.step("read-skills")) as { core: string; index: unknown[] };
      expect(read.core).toContain("This is the factory's default build skill.");
      expect(read.index).toEqual([]);
      expect(logged(entries, "core-skill-default")).toContainEqual(
        expect.objectContaining({
          runId: "build-124-t05-default-skill",
          agent: "build",
          path: ".agents/skills/build/SKILL.md",
        }),
      );
      // The turn's prompt carries the default, as a repository's own skill would be.
      expect(await run.step("implement-turn-1")).toMatchObject({ kind: "done" });
      expect(fakeModel().requests[0]?.lastUserText).toContain(
        "This is the factory's default build skill.",
      );
      await run.terminate();
    } finally {
      vi.restoreAllMocks();
      await run.dispose();
    }
  }, 60_000);

  it("reads a bump task's bump-deps skill through the API at headSha, beside the build skill", async () => {
    const bumpSkill = "---\nname: bump-deps\ndescription: bump\n---\nMove every version.\n";
    const withBump = await fakeGitHub().seedCommit({
      message: "Add the bump-deps skill",
      parents: [head],
      // A commit's files are its whole tree: the build skill stays beside the new one.
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/build/SKILL.md": "---\nname: build\ndescription: build\n---\nBuild.\n",
        ".agents/skills/bump-deps/SKILL.md": bumpSkill,
      },
    });
    fakeGitHub().seedBranch("main", withBump);
    fakeSandbox().scriptPrepare({ headSha: withBump });
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-bump-skill",
      params: TRIGGER,
      modify: async (m) => {
        await mockOutside(m, { ...loaded(), source: "bump" });
      },
    });
    try {
      await run.step("prepare");
      const read = (await run.step("read-skills")) as { ok: boolean; core: string; bump: string };
      expect(read).toMatchObject({ ok: true, bump: bumpSkill });
      expect(read.core).toContain("Build.");
      // Read through the API at the commit the build cloned, never by a command in the sandbox.
      expect(fakeSandbox().ran(/bump-deps/)).toEqual([]);
      await run.terminate();
    } finally {
      await run.dispose();
    }
  }, 60_000);

  it("fails a bump task whose repository commits no bump-deps skill: no default stands in", async () => {
    fakeSandbox().scriptPrepare({ headSha: head });
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-bump-no-skill",
      params: TRIGGER,
      modify: async (m) => {
        await mockOutside(m, { ...loaded(), source: "bump" });
      },
    });
    try {
      await run.step("prepare");
      expect(await run.step("read-skills")).toEqual({
        ok: false,
        path: ".agents/skills/bump-deps/SKILL.md",
      });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "failed", retry: false });
    } finally {
      await run.dispose();
    }
  }, 60_000);

  it("answers the self-review turn's load_skill from the review set, which setStepBudget cannot replace", async () => {
    const agent = await buildAgent(env, "oxc-project/oxc-factory", ISSUE, TASK.id);
    await runInDurableObject(agent, async (instance: BuildAgent) => {
      const lint = { body: "Run the linter.", source: "repo" as const, hash: "a".repeat(8) };
      const check = { body: "Check every doc link.", source: "repo" as const, hash: "b".repeat(8) };
      const load = instance.getTools().load_skill;
      const ask = async (name: string) =>
        await load.execute?.({ name }, { toolCallId: `call-${name}`, messages: [], context: {} });
      const runId = "build-124-t05-skills";

      await instance.setRunId(runId);
      await instance.storeSkills(runId, "build", { lint });
      await instance.storeSkills(runId, "review", { check });
      // Every other build turn answers from the build set.
      expect(await ask("lint")).toContain("Run the linter.");
      // The self-review turn names the review set in its own step, before the turn. The transient
      // resume calls `setStepBudget()` again, and the record still names review.
      await instance.setTurnSkills(runId, "review", "self-review");
      await instance.setStepBudget(SELF_REVIEW_STEP_BUDGET);
      expect(await ask("check")).toContain("Check every doc link.");
      expect(await ask("lint")).toContain("The skills you can load: check.");
    });
  }, 120_000);
});
