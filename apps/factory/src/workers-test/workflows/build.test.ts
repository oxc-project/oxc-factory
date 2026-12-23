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
import { loadSkillCatalog } from "agents/skills";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { buildAgent } from "../../agents.ts";
import { buildBranch } from "../../branches.ts";
import type { BuildAgent } from "../../build/agent.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { APPROVAL_FILE, BOARD_FILE, validatePlan, type BoardTask } from "../../plan/board.ts";
import { readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { BUG_HAND_OFF } from "../../plan/implement.ts";
import { BOARD_BUDGET_MS } from "../../plan/schedule.ts";
import type { BuildStatus, TaskStatus } from "../../plan/status.ts";
import { NO_POLICY } from "../../policy.ts";
import {
  MAX_CONTINUATIONS,
  SELF_REVIEW_STEP_BUDGET,
  SELF_REVIEW_TURN_MS,
} from "../../build/budget.ts";
import { buildsMarker } from "../../build/progress.ts";
import type { ReviewAgent } from "../../review/agent.ts";
import type { BuildTrigger } from "../../build/trigger.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel, systemText } from "../fakes/model.ts";
import {
  reset,
  setupFakes,
  startRun,
  teardownFakes,
  trackAll,
  type RunModifier,
} from "../fakes/runs.ts";

/** The progress writes and the hand-back, best-effort GitHub writes that start plan runs. */
async function mockWrites(m: RunModifier): Promise<void> {
  for (const name of ["progress-preparing", "progress-implementing", "progress-end", "hand-back"]) {
    await m.mockStepResult({ name }, "mocked");
  }
}

/** Mocks load-task's result with `loaded`, and the steps that would start plan runs. */
async function mockOutside(m: RunModifier, loaded: unknown): Promise<void> {
  await m.mockStepResult({ name: "load-task" }, loaded);
  await mockWrites(m);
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

/** load-task's result for a bug hand-off's board: the fast path, with no writer in between. */
function fastPathLoaded(fix: unknown = null) {
  return { ...loaded(fix), source: "bug", fastPath: true };
}

/**
 * The steps a run mocks to reach the real `pull-request` step: load-task, the progress writes,
 * which start plan runs, the review request and the hand-back. Every other step runs against the
 * fakes.
 */
async function mockToPullRequest(m: RunModifier, loadedResult: unknown): Promise<void> {
  await mockOutside(m, loadedResult);
  for (const name of [
    "progress-verifying",
    "progress-fixing-gate",
    "progress-verifying-again",
    "progress-self-reviewing",
    "progress-opening-pr",
    "request-review",
  ]) {
    await m.mockStepResult({ name }, "mocked");
  }
}

/** The repository the tests' fakes hold, and the issue the boards are on. */
const REPO = "oxc-project/oxc-factory";
/** When the seeded board was planned and approved. */
const AT = "2026-01-01T00:00:00Z";

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

/**
 * `board.json` for the issue: t05, the one task the build's runs name. Built through
 * `validatePlan()` with no repository policy, so `build` and `merge` are the ones
 * `checkBoard()` checks an approval against.
 */
function boardText(): string {
  const checked = validatePlan(
    {
      summary: "Add a note under docs/.",
      tasks: [
        {
          id: TASK.id,
          title: TASK.title,
          depends_on: [],
          files: TASK.files,
          brief: TASK.brief,
          done: TASK.done,
          size: "S",
        },
      ],
      questions: [],
      out_of_scope: [],
    },
    NO_POLICY,
  );
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  return JSON.stringify({
    version: 1,
    repo: REPO,
    issue: ISSUE,
    direction: { title: "A direction", sha256: "b".repeat(64), updated_at: AT },
    base_sha: "c".repeat(40),
    plan_run: `plan-${ISSUE}-1`,
    planned_at: AT,
    ...checked.plan,
    answers: [],
    replan: false,
    answers_read_through: 0,
  });
}

/** `approval.json` for the board revision `approvedSha`, approved by `by`. */
function approvalText(approvedSha: string, by = BUG_HAND_OFF): string {
  return JSON.stringify({ approved_sha: approvedSha, by, event_id: 1, at: AT });
}

/**
 * `status.json` for the approved revision `approvedSha`: t05 `fixing` on the round the trigger
 * names, as the scheduler records it once it dispatches the round. `overrides` bends the task.
 */
function roundStatus(approvedSha: string, overrides: Partial<TaskStatus> = {}): BuildStatus {
  return {
    version: 1,
    board_sha: approvedSha,
    state: "building",
    stopped: null,
    sandbox_ms: 0,
    budget_ms: BOARD_BUDGET_MS,
    handled_resume: null,
    tasks: [
      {
        id: TASK.id,
        state: "fixing",
        attempt: 2,
        failures: 0,
        fix_rounds: 1,
        conflict_rounds: 0,
        fix_cause: "review",
        pr: PR,
        head: PR_HEAD,
        reason: null,
        ...overrides,
      },
    ],
  };
}

/**
 * Seeds the issue's approved board on `factory/plan-124`, in the App's own commits as the planner
 * and the approval leave it: `board.json`, then `approval.json` on top (by `by`, the bug hand-off
 * unless a test names a person), then the status the scheduler wrote. Returns the approved
 * revision the run's trigger names.
 */
async function seedApprovedBoard(
  status: (approvedSha: string) => BuildStatus,
  by = BUG_HAND_OFF,
): Promise<string> {
  return await runInDurableObject(planAgent(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github, botLogin } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
    const board = boardText();
    const approvedSha = await writeRevision(github, ref, {
      repositoryId,
      issue: ISSUE,
      from: null,
      parent: null,
      files: { [BOARD_FILE]: board },
      message: `Plan #${ISSUE}`,
    });
    await writeRevision(github, ref, {
      repositoryId,
      issue: ISSUE,
      from: approvedSha,
      parent: approvedSha,
      files: { [BOARD_FILE]: board, [APPROVAL_FILE]: approvalText(approvedSha, by) },
      message: `Approve #${ISSUE}`,
    });
    const read = await readApprovedBoard(github, ref, ISSUE, [botLogin]);
    if (read.kind !== "approved") {
      throw new Error(`The seeded board is not an approved one: ${JSON.stringify(read)}`);
    }
    await writeStatus(github, ref, {
      repositoryId,
      issue: ISSUE,
      read,
      parent: read.tip,
      policy: NO_POLICY,
      status: status(approvedSha),
      message: `Advance the build of #${ISSUE}`,
    });
    return approvedSha;
  });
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

  /**
   * A default branch whose `.agents/environment.json` narrows the fast path to `patterns`, as a
   * repository that opts in writes it: a commit's files are its whole tree, so the skills stay
   * beside it. The implementer's one change is the fake sandbox's, and its report the model's.
   */
  async function seedFastPathConfig(patterns: readonly string[]): Promise<void> {
    const github = fakeGitHub();
    const configured = await github.seedCommit({
      message: "Configure the fast path",
      parents: [head],
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/build/SKILL.md": "---\nname: build\ndescription: build\n---\nBuild.\n",
        ".agents/skills/review/SKILL.md":
          "---\nname: review\ndescription: review\n---\nReview the diff.\n",
        ".agents/environment.json": JSON.stringify({
          setup: "vp install # fast path test",
          triage: { fast_path: true, fast_path_paths: patterns },
        }),
      },
    });
    github.seedBranch("main", configured);
    fakeSandbox().scriptPrepare({ headSha: configured });
    scriptChange();
    fakeModel().answer({ toolCalls: [{ name: "think_final_answer", args: REPORT }] });
  }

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

  it("continues a fix round's turn whose report does not match the schema, naming the fields", async () => {
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, "warn").mockImplementation((entry?: unknown) => {
      warnings.push(entry as Record<string, unknown>);
    });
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
      // The continuation's prompt names the field the schema refused, and the warning the turn
      // logged names the same field: the schema's words, never the report's.
      const continuation = fakeModel().requests[1]?.lastUserText ?? "";
      expect(continuation).toContain("tests: expected array");
      expect(continuation).not.toContain("none");
      const [warning] = logged(warnings, "build-report-invalid");
      expect(warning).toMatchObject({ runId: "build-124-t05-a1-f1", step: "implement" });
      expect(String(warning?.fields)).toBe("tests: expected array");
      expect(continuation).toContain(String(warning?.fields));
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
          { name: "activate_skill", args: { name: "check" }, id: "load-check" },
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
      const systems = fakeModel().requests.map(systemText);
      expect(systems[0]).toContain("- lint: Run the linter before you build.");
      expect(systems[0]).not.toContain("- check:");
      expect(systems[1]).toContain("- check: Check the docs.");
      expect(systems[1]).not.toContain("- lint:");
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

  it("reports its stages to the issue's owner and its start and end to the pull request's", async () => {
    fakeSandbox().scriptPrepare({ headSha: head });
    scriptChange();
    fakeModel().answer({ toolCalls: [{ name: "think_final_answer", args: REPORT }] });
    // The plan runs each stage's advance starts are tracked, and their GitHub writes mocked, so
    // they never outlive the test.
    const plans = await trackAll("PLAN_WORKFLOW", async (m) => {
      for (const name of ["advance-labels", "advance-closing", "advance-status", "minimize-asks"]) {
        await m.mockStepResult({ name }, "mocked");
      }
    });
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-events",
      params: TRIGGER,
      modify: async (m) => {
        await m.mockStepResult({ name: "load-task" }, loaded());
        await m.mockStepResult(
          { name: "pull-request" },
          { status: "pr-opened", pr: PR, url: `https://github.test/pull/${PR}` },
        );
        // The progress steps run for real; the review hand-over and the hand-back are mocked.
        for (const name of [
          "progress-verifying",
          "progress-fixing-gate",
          "progress-verifying-again",
          "progress-self-reviewing",
          "progress-opening-pr",
          "request-review",
          "hand-back",
        ]) {
          await m.mockStepResult({ name }, "mocked");
        }
      },
    });
    try {
      // The stage's own line, while the run goes: its task, its phase, its turn and its limit.
      await run.step("progress-implementing");
      const state = await runInDurableObject(
        planAgent(`${REPO}#${ISSUE}`),
        async (one) => await one.statusState(),
      );
      const reported = state.runs.find((one) => one.runId === "build-124-t05-events");
      expect(reported).toMatchObject({
        task: TASK.id,
        issue: ISSUE,
        phase: "implementing",
        turn: 1,
        turns: MAX_CONTINUATIONS + 1,
        ended: false,
      });
      await run.waitForStatus("complete");
      // No builds comment: the rows are the issue's status comment's now.
      const comments = fakeGitHub().issue(ISSUE)?.comments ?? [];
      expect(comments.some((comment) => comment.body.startsWith(buildsMarker(ISSUE)))).toBe(false);
      // Its end, once recorded, with the same task and issue.
      const after = await runInDurableObject(
        planAgent(`${REPO}#${ISSUE}`),
        async (one) => await one.statusState(),
      );
      expect(after.runs.find((one) => one.runId === "build-124-t05-events")).toMatchObject({
        task: TASK.id,
        issue: ISSUE,
        phase: "ended",
        ended: true,
      });
      // The pull request's owner was told of the first build's start and end: Built from shows
      // the issue and the task, and never a fix round.
      const pull = await runInDurableObject(
        (env.REVIEW_AGENT as DurableObjectNamespace<ReviewAgent>).getByName(`${REPO}#${PR}`),
        async (one) => await one.statusState(),
      );
      const built = pull.runs.find((one) => one.runId === "build-124-t05-events");
      expect(built).toMatchObject({
        task: TASK.id,
        issue: ISSUE,
        round: null,
        ended: true,
      });
    } finally {
      await run.dispose();
      await plans.dispose();
    }
  }, 120_000);
  it("reports a fix round's events to the pull request's owner too, with the round and why", async () => {
    fakeSandbox().scriptPrepare({
      headSha: head,
      revisions: { [`refs/remotes/origin/pull/${PR}`]: PR_HEAD, [PR_HEAD]: PR_HEAD },
    });
    scriptChange();
    fakeModel().answer({ toolCalls: [{ name: "think_final_answer", args: REPORT }] });
    const plans = await trackAll("PLAN_WORKFLOW", async (m) => {
      for (const name of ["advance-labels", "advance-closing", "advance-status", "minimize-asks"]) {
        await m.mockStepResult({ name }, "mocked");
      }
    });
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
      id: "build-124-t05-a2-f1-events",
      params: trigger,
      modify: async (m) => {
        await m.mockStepResult({ name: "load-task" }, loaded(fix));
        await m.mockStepResult(
          { name: "pull-request" },
          { status: "pr-opened", pr: PR, url: `https://github.test/pull/${PR}` },
        );
        for (const name of [
          "progress-verifying",
          "progress-fixing-gate",
          "progress-verifying-again",
          "progress-self-reviewing",
          "progress-opening-pr",
          "request-review",
          "hand-back",
        ]) {
          await m.mockStepResult({ name }, "mocked");
        }
      },
    });
    try {
      await run.waitForStatus("complete");
      // The pull request's owner shows the round, why it ran, and the issue and task it built.
      const pull = await runInDurableObject(
        (env.REVIEW_AGENT as DurableObjectNamespace<ReviewAgent>).getByName(`${REPO}#${PR}`),
        async (one) => await one.statusState(),
      );
      expect(pull.runs.find((one) => one.runId === "build-124-t05-a2-f1-events")).toMatchObject({
        task: TASK.id,
        issue: ISSUE,
        round: 1,
        why: "the review's findings",
      });
      // And so does the issue's owner: the Rebuilds line is the issue's.
      const state = await runInDurableObject(
        planAgent(`${REPO}#${ISSUE}`),
        async (one) => await one.statusState(),
      );
      expect(state.runs.find((one) => one.runId === "build-124-t05-a2-f1-events")).toMatchObject({
        round: 1,
        why: "the review's findings",
        ended: true,
      });
    } finally {
      await run.dispose();
      await plans.dispose();
    }
  }, 120_000);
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

  it("opens no pull request when a fast-path board's change falls outside the fast path's paths", async () => {
    await seedFastPathConfig(["apps/factory/src/**"]);
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-fast-paths",
      params: TRIGGER,
      modify: async (m) => {
        await mockToPullRequest(m, fastPathLoaded());
      },
    });
    try {
      // The change is docs/note.md, which the fast path's paths leave out: no pull request opens,
      // and the task goes to a person.
      expect(await run.step("pull-request")).toMatchObject({
        status: "failed",
        retry: false,
        why: { kind: "fast-path-paths", paths: { shown: [CHANGED], total: 1 } },
      });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "failed", retry: false });
      expect(
        fakeGitHub().requests.filter(
          (entry) => entry.method === "POST" && entry.url.endsWith("/pulls"),
        ),
      ).toEqual([]);
    } finally {
      await run.dispose();
    }
  }, 60_000);

  /** The status of a first build attempt of t05, as the scheduler records it before the run. */
  function buildingStatus(sha: string): BuildStatus {
    return roundStatus(sha, {
      state: "building",
      attempt: 1,
      fix_rounds: 0,
      fix_cause: null,
      pr: null,
      head: null,
    });
  }

  it("builds a board a writer approved as it always did, whatever the fast path's paths say", async () => {
    await seedFastPathConfig(["apps/factory/src/**"]);
    // A person approved this board: only the bug hand-off's boards keep the fast path's rules.
    const approvedSha = await seedApprovedBoard(buildingStatus, "maintainer");
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-writer-board",
      params: { ...TRIGGER, board: approvedSha },
      modify: async (m) => {
        await mockToPullRequest(m, { ...loaded(), approvedSha });
      },
    });
    try {
      expect(await run.step("pull-request")).toMatchObject({ status: "pr-opened" });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "pr-opened" });
    } finally {
      await run.dispose();
    }
  }, 60_000);

  /**
   * What load-task reads of the issue's board, run live: the mark the pull-request step's checks
   * key on. The run is stopped as soon as it read it, so no step after it runs.
   */
  async function readLoadTask(board: string, id: string): Promise<unknown> {
    fakeSandbox().scriptPrepare({ headSha: head });
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id,
      params: { ...TRIGGER, board },
      modify: async (m) => {
        await mockWrites(m);
      },
    });
    try {
      const read = await run.step("load-task");
      await run.terminate();
      return read;
    } finally {
      await run.dispose();
    }
  }

  it("marks a board the bug hand-off approved as the fast path's", async () => {
    const approvedSha = await seedApprovedBoard(buildingStatus);
    expect(await readLoadTask(approvedSha, "build-124-t05-mark-hand-off")).toMatchObject({
      kind: "ok",
      fastPath: true,
      approvedSha,
    });
  }, 60_000);

  it("reads a board a writer approved as no fast path", async () => {
    const approvedSha = await seedApprovedBoard(buildingStatus, "maintainer");
    expect(await readLoadTask(approvedSha, "build-124-t05-mark-writer")).toMatchObject({
      kind: "ok",
      fastPath: false,
      approvedSha,
    });
  }, 60_000);

  it("hands a fast-path build to a person when someone assigns the issue", async () => {
    await seedFastPathConfig(["docs/"]);
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: "A bug",
      body: "It breaks.",
      user: "writer",
      assignees: ["alice"],
    });
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-fast-assigned",
      params: TRIGGER,
      modify: async (m) => {
        await mockToPullRequest(m, fastPathLoaded());
      },
    });
    try {
      expect(await run.step("pull-request")).toMatchObject({
        status: "failed",
        retry: false,
        why: { kind: "assigned", assignees: { shown: ["alice"], total: 1 } },
      });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "failed", retry: false });
    } finally {
      await run.dispose();
    }
  }, 60_000);

  it("hands a fast-path build to a person when another pull request closes the issue", async () => {
    await seedFastPathConfig(["docs/"]);
    fakeGitHub().seedIssue({ number: ISSUE, title: "A bug", body: "It breaks.", user: "writer" });
    fakeGitHub().seedPullRequest({
      number: 300,
      title: "Fix the bug",
      body: "Closes #124",
      head: "someone/fix-124",
      headSha: "d".repeat(40),
      user: "alice",
    });
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-fast-closing",
      params: TRIGGER,
      modify: async (m) => {
        await mockToPullRequest(m, fastPathLoaded());
      },
    });
    try {
      expect(await run.step("pull-request")).toMatchObject({
        status: "failed",
        retry: false,
        why: { kind: "closing-pr", pr: 300 },
      });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "failed", retry: false });
    } finally {
      await run.dispose();
    }
  }, 60_000);

  it("ends a fast-path build whose issue closed since load-task, opening no pull request", async () => {
    await seedFastPathConfig(["docs/"]);
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: "A bug",
      body: "It breaks.",
      user: "writer",
      state: "closed",
    });
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-fast-closed",
      params: TRIGGER,
      modify: async (m) => {
        await mockToPullRequest(m, fastPathLoaded());
      },
    });
    try {
      expect(await run.step("pull-request")).toEqual({
        status: "superseded",
        reason: `issue #${ISSUE} is closed`,
      });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "superseded" });
    } finally {
      await run.dispose();
    }
  }, 60_000);

  /** What the fix round fixes, as load-task reads it from the pull request and its review. */
  const REVIEW_FIX = {
    cause: "review",
    pr: PR,
    head: PR_HEAD,
    review: { summary: "Fix the note.", findings: [] },
  };

  /** The round the scheduler dispatched for t05's pull request at `board`. */
  function fixTrigger(board: string): BuildTrigger {
    return {
      issue: ISSUE,
      task: TASK.id,
      kind: "fix",
      attempt: 2,
      round: 1,
      cause: "review",
      pr: PR,
      head: PR_HEAD,
      board,
    };
  }

  /**
   * Seeds the round's pull request and the board that names it: the pull request from the task's
   * build branch at a head the App made, as the build pushed it, and the status the scheduler
   * records for the round. Returns the approved revision the trigger names.
   */
  async function seedFixRound(): Promise<string> {
    const github = fakeGitHub();
    await github.seedCommit({
      sha: PR_HEAD,
      message: "Add the note",
      parents: [head],
      authorLogin: "oxc-factory[bot]",
      committerLogin: "web-flow",
      files: { "AGENTS.md": "# Agents\n" },
    });
    github.seedBranch(buildBranch(ISSUE, TASK.id), PR_HEAD);
    github.seedPullRequest({
      number: PR,
      title: "Add the note",
      head: buildBranch(ISSUE, TASK.id),
      headSha: PR_HEAD,
      base: "main",
      files: [{ filename: CHANGED, status: "added", additions: 1, deletions: 0, changes: 1 }],
    });
    return await seedApprovedBoard((sha) => roundStatus(sha));
  }

  it("pushes a fast-path fix round on an assigned issue, and checks the round's paths too", async () => {
    const entries: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
      entries.push(entry as Record<string, unknown>);
    });
    await seedFastPathConfig(["docs/"]);
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: "A bug",
      body: "It breaks.",
      user: "writer",
      assignees: ["alice"],
    });
    const approvedSha = await seedFixRound();
    fakeSandbox().scriptPrepare({
      headSha: head,
      revisions: { [`refs/remotes/origin/pull/${PR}`]: PR_HEAD, [PR_HEAD]: PR_HEAD },
    });
    scriptChange();
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-fast-fix",
      params: fixTrigger(approvedSha),
      modify: async (m) => {
        await mockToPullRequest(m, { ...fastPathLoaded(REVIEW_FIX), approvedSha });
      },
    });
    try {
      // The issue has an assignee, which stops a new pull request only: the round's is already
      // open, so it pushes, with its paths checked against the fast path's.
      expect(await run.step("pull-request")).toMatchObject({ status: "pr-opened", pr: PR });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "pr-opened", pr: PR });
      expect(logged(entries, "build-fast-path-paths")).toContainEqual(
        expect.objectContaining({
          runId: "build-124-t05-fast-fix",
          check: "passed",
          paths: { shown: [CHANGED], total: 1 },
        }),
      );
      // The branch moved to the round's commit.
      expect(fakeGitHub().branchTip(buildBranch(ISSUE, TASK.id))).not.toBe(PR_HEAD);
    } finally {
      vi.restoreAllMocks();
      await run.dispose();
    }
  }, 90_000);

  it("refuses a fast-path fix round whose change falls outside the fast path's paths", async () => {
    await seedFastPathConfig(["apps/factory/src/**"]);
    const approvedSha = await seedFixRound();
    fakeSandbox().scriptPrepare({
      headSha: head,
      revisions: { [`refs/remotes/origin/pull/${PR}`]: PR_HEAD, [PR_HEAD]: PR_HEAD },
    });
    scriptChange();
    const run = await startRun({
      workflow: "BUILD_WORKFLOW",
      agent: { binding: "BUILD_AGENT", name: `oxc-project/oxc-factory#${ISSUE}/${TASK.id}` },
      id: "build-124-t05-fast-fix-outside",
      params: fixTrigger(approvedSha),
      modify: async (m) => {
        await mockToPullRequest(m, { ...fastPathLoaded(REVIEW_FIX), approvedSha });
      },
    });
    try {
      // The check runs on a fix round too: the round pushes nothing, and the branch stays where
      // the pull request's head left it.
      expect(await run.step("pull-request")).toMatchObject({
        status: "failed",
        retry: false,
        why: { kind: "fast-path-paths", paths: { shown: [CHANGED], total: 1 } },
      });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({ status: "failed", retry: false });
      expect(fakeGitHub().branchTip(buildBranch(ISSUE, TASK.id))).toBe(PR_HEAD);
    } finally {
      await run.dispose();
    }
  }, 90_000);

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
      const read = (await run.step("read-skills")) as { core: string };
      expect(read.core).toContain("This is the factory's default build skill.");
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

  it("offers the self-review turn the review set, which setStepBudget cannot replace", async () => {
    const agent = await buildAgent(env, "oxc-project/oxc-factory", ISSUE, TASK.id);
    await runInDurableObject(agent, async (instance: BuildAgent) => {
      const file = (name: string) => ({
        path: `.agents/skills/shared/${name}/SKILL.md`,
        text: `---\nname: ${name}\ndescription: ${name}\n---\nDo ${name}.\n`,
        source: "repo" as const,
      });
      const names = async () => {
        const catalog = await loadSkillCatalog(instance.getSkills());
        return catalog.skills.map(({ skill }) => skill.name);
      };
      const runId = "build-124-t05-skills";

      await instance.setRunId(runId);
      await instance.storeSkills(runId, "build", [file("lint")]);
      await instance.storeSkills(runId, "review", [file("check")]);
      expect(await names()).toEqual(["lint"]);
      // The transient resume calls `setStepBudget()` again, and the record still names review.
      await instance.setTurnSkills(runId, "review", "self-review");
      await instance.setStepBudget(SELF_REVIEW_STEP_BUDGET);
      expect(await names()).toEqual(["check"]);
    });
  }, 120_000);
});
