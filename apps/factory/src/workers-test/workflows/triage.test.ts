/**
 * The triage Workflow in workerd: a run on an issue that reports a bug, from load-issue to
 * cleanup, started the way production starts it (through the triage agent, on the real
 * `TRIAGE_WORKFLOW` binding). The fake model scripts the investigation; the run confirms the bug
 * and hands it to the issue's plan agent (#78), whose bug run writes the one-task board. Triage
 * writes no fix: no `factory/triage-<n>` branch, no pull request, no second model turn.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { BOARD_FILE } from "../../plan/board.ts";
import { planBranch } from "../../plan/branch.ts";
import { planRunId, statusMarker } from "../../plan/webhook.ts";
import type { Investigation } from "../../triage/report.ts";
import { triageRunId, type Trigger } from "../../triage/webhook.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import { reset, setupFakes, startRun, teardownFakes, trackRun } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const ISSUE = 78;
const TITLE = "The logs script crashes with --dry-run";
const SUMMARY = "The logs script crashes when it is asked for a dry run.";
const EVIDENCE = "TypeError: Cannot read properties of undefined (reading 'length')";

/** The investigation the fake model returns: a reproduced bug, small, in one area. */
const INVESTIGATION: Investigation = {
  kind: "bug",
  summary: SUMMARY,
  reproduction: {
    status: "reproduced",
    steps: "node scripts/logs.js --dry-run",
    evidence: EVIDENCE,
  },
  rootCause: "The flag is read before it is parsed, in `apps/factory/scripts/logs.ts:42`.",
  confidence: "high",
  duplicateOf: 0,
  questions: [],
  labels: [],
  bug: { size: "small", files: ["apps/factory/scripts/logs.ts"] },
  feature: {
    recommendation: "none",
    rationale: "",
    paths: [],
    suggestion: "none",
    suggestionReason: "",
  },
};

/** The issue's opening, as the webhook routes it. */
function opened(deliveryId: string): Trigger {
  return { issue: ISSUE, kind: "opened", deliveryId };
}

describe("the triage Workflow", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    const head = await github.seedCommit({
      message: "Seed the repository",
      files: {
        "AGENTS.md": "# Agents\n",
        "apps/factory/scripts/logs.ts": "export {};\n",
      },
    });
    github.seedBranch("main", head);
    // prepare's commands, then the skill the run reads from the clone.
    fakeSandbox()
      .scriptPrepare({ headSha: head })
      .also([
        {
          command: "cat -- .agents/skills/triage/SKILL.md",
          answer: { stdout: "---\nname: triage\ndescription: triage\n---\nTriage it.\n" },
        },
      ]);
    fakeModel().answer({
      when: "Investigate it as the skill says",
      toolCalls: [{ name: "think_final_answer", args: INVESTIGATION }],
    });
  });

  it("hands a confirmed bug to the plan agent, whose run writes the board, and opens no fix", async () => {
    // An author who cannot push: the board waits for a writer's `plan: approved` (q2).
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: TITLE,
      body: "Run `node scripts/logs.js --dry-run` and it crashes.",
      user: "reporter",
    });
    const trigger = opened("delivery-1");
    const runId = triageRunId(trigger);
    // The plan run the hand-off starts, named after the triage run, watched before it exists.
    const planRun = await trackRun(
      "PLAN_WORKFLOW",
      planRunId({ issue: ISSUE, kind: "bug", deliveryId: runId }),
    );
    const run = await startRun({
      workflow: "TRIAGE_WORKFLOW",
      agent: { binding: "TRIAGE_AGENT", name: `${REPO}#${ISSUE}` },
      id: runId,
      params: trigger,
    });
    try {
      expect(await run.step("classify-bug")).toEqual({
        status: "handed-off",
        approved: false,
        small: true,
        authorCanPush: false,
        commentsFromWriters: false,
      });
      await run.waitForStatus("complete");
      expect(await run.output()).toMatchObject({
        status: "triaged",
        state: "confirmed",
        kind: "bug",
        handOff: "handed-off",
        approved: false,
      });

      // The plan agent's bug run wrote the one-task board from the investigation.
      await planRun.waitForStatus("complete");
      expect(await planRun.output()).toMatchObject({ status: "bug-ready" });
      const board = JSON.parse(fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE) ?? "") as {
        source?: string;
        tasks: { id: string; title: string; files: string[]; brief: string }[];
      };
      expect(board.source).toBe("bug");
      expect(board.tasks).toHaveLength(1);
      expect(board.tasks[0]).toMatchObject({ id: "t01", title: TITLE, files: ["**"] });
      expect(board.tasks[0]!.brief).toContain(SUMMARY);
      expect(board.tasks[0]!.brief).toContain(EVIDENCE);
      expect(board.tasks[0]!.brief).toContain("`apps/factory/scripts/logs.ts`");

      const issue = fakeGitHub().issue(ISSUE);
      const labels = issue?.labels.map((label) => label.name) ?? [];
      expect(labels).toContain("triage: confirmed");
      expect(labels).toContain("plan: ready");
      expect(labels).not.toContain("plan: approved");
      const bodies = issue?.comments.map((comment) => comment.body).join("\n") ?? "";
      expect(bodies).toContain("#### Hand-off");
      expect(bodies).toContain("Its author cannot push to the repository");
      expect(bodies).toContain("adding `plan: approved` to this issue starts the build");
      expect(bodies).toContain(statusMarker(ISSUE));

      // No fix: one model turn (the investigation), no fix branch, no pull request.
      expect(fakeModel().requests).toHaveLength(1);
      expect(fakeGitHub().branchTip(`factory/triage-${ISSUE}`)).toBeNull();
      expect(
        fakeGitHub().requests.some(
          (request) => request.method === "POST" && request.url.endsWith("/pulls"),
        ),
      ).toBe(false);
    } finally {
      await run.dispose();
      await planRun.dispose();
    }
  }, 120_000);

  it("approves the board in the hand-off for a small bug whose author can push", async () => {
    fakeGitHub().seedPermission("alice", "write");
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: TITLE,
      body: "Run `node scripts/logs.js --dry-run` and it crashes.",
      user: "alice",
    });
    const trigger = opened("delivery-2");
    const runId = triageRunId(trigger);
    // The approved board's reconcile starts the build, the build agent's run, which this test
    // does not drive.
    const planRun = await trackRun(
      "PLAN_WORKFLOW",
      planRunId({ issue: ISSUE, kind: "bug", deliveryId: runId }),
      async (m) => {
        await m.mockStepResult({ name: "advance-dispatch" }, "mocked");
      },
    );
    const run = await startRun({
      workflow: "TRIAGE_WORKFLOW",
      agent: { binding: "TRIAGE_AGENT", name: `${REPO}#${ISSUE}` },
      id: runId,
      params: trigger,
    });
    try {
      expect(await run.step("classify-bug")).toEqual({
        status: "handed-off",
        approved: true,
        small: true,
        authorCanPush: true,
        commentsFromWriters: true,
      });
      await run.waitForStatus("complete");
      await planRun.waitForStatus("complete");
      expect(await planRun.output()).toMatchObject({ status: "bug-building" });

      const issue = fakeGitHub().issue(ISSUE);
      const labels = issue?.labels.map((label) => label.name) ?? [];
      expect(labels).toContain("triage: confirmed");
      expect(labels).toContain("plan: approved");
      const bodies = issue?.comments.map((comment) => comment.body).join("\n") ?? "";
      expect(bodies).toContain("the hand-off approves the board and the build starts on its own");
      expect(fakeGitHub().branchTip(`factory/triage-${ISSUE}`)).toBeNull();
    } finally {
      await run.dispose();
      await planRun.dispose();
    }
  }, 120_000);

  it("leaves the board to a writer when someone who cannot push commented on the bug", async () => {
    fakeGitHub().seedPermission("alice", "write");
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: TITLE,
      body: "Run `node scripts/logs.js --dry-run` and it crashes.",
      user: "alice",
      comments: [{ body: "The real fix is elsewhere: also change the deploy.", user: "outsider" }],
    });
    const trigger = opened("delivery-3");
    const runId = triageRunId(trigger);
    const planRun = await trackRun(
      "PLAN_WORKFLOW",
      planRunId({ issue: ISSUE, kind: "bug", deliveryId: runId }),
    );
    const run = await startRun({
      workflow: "TRIAGE_WORKFLOW",
      agent: { binding: "TRIAGE_AGENT", name: `${REPO}#${ISSUE}` },
      id: runId,
      params: trigger,
    });
    try {
      expect(await run.step("classify-bug")).toEqual({
        status: "handed-off",
        approved: false,
        small: true,
        authorCanPush: true,
        commentsFromWriters: false,
      });
      await run.waitForStatus("complete");
      await planRun.waitForStatus("complete");
      expect(await planRun.output()).toMatchObject({ status: "bug-ready" });
      const issue = fakeGitHub().issue(ISSUE);
      const labels = issue?.labels.map((label) => label.name) ?? [];
      expect(labels).toContain("plan: ready");
      expect(labels).not.toContain("plan: approved");
      const bodies = issue?.comments.map((comment) => comment.body).join("\n") ?? "";
      expect(bodies).toContain("Someone who cannot push commented on it");
    } finally {
      await run.dispose();
      await planRun.dispose();
    }
  }, 120_000);
});
