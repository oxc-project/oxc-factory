/**
 * The plan Workflow in workerd: one full `plan: run` from load-direction to cleanup, started the
 * way production starts it (through the plan agent, on the real `PLAN_WORKFLOW` binding), with
 * every step running over the real Workflows step machinery.
 *
 * This test pins F6 in workerd: `trackSteps()` (`src/plan/track-steps.ts`) used to call a step
 * method through `Function.prototype.apply`, which on the Workflows RPC stub names a remote
 * method `apply` and fails ("The RPC receiver does not implement the method \"apply\"") on the
 * first `step.do`, so the plan run never reached its board write. Restore that call in
 * `trackSteps()` and this test fails; the Node test beside `track-steps.ts` only simulates the
 * stub, while here the steps are the real Workflows ones.
 *
 * The fakes answer the outside world: GitHub (`fakes/github.ts`), the model (`fakes/model.ts`)
 * and the sandbox container (`fakes/container.ts`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { BOARD_FILE } from "../../plan/board.ts";
import { planBranch } from "../../plan/branch.ts";
import { planRunId, statusMarker, type PlanTrigger } from "../../plan/webhook.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import { reset, setupFakes, startRun, teardownFakes } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const ISSUE = 7;
const API = "https://api.github.com";

/** A plan `checkPlan()` accepts: one small task, no questions, under the status comment's caps. */
const PLAN = {
  summary: "Add a page to the website.",
  tasks: [
    {
      id: "t01",
      title: "Add the page",
      depends_on: [],
      files: ["apps/website/src/"],
      brief: "Add the page.",
      done: ["the page is served"],
      size: "S" as const,
    },
  ],
  questions: [],
  out_of_scope: [],
};

const TRIGGER: PlanTrigger = {
  issue: ISSUE,
  kind: "plan",
  deliveryId: "delivery-1",
  labeler: "maintainer",
};

describe("the plan Workflow", () => {
  let head = "";

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    head = await github.seedCommit({
      message: "Seed the repository",
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/skills/plan/SKILL.md": "---\nname: plan\ndescription: plan\n---\nPlan it.\n",
        "apps/website/src/index.ts": "export {};\n",
      },
    });
    github.seedBranch("main", head);
    fakeSandbox().scriptPrepare({ headSha: head });
    fakeGitHub().seedIssue({
      number: ISSUE,
      title: "A direction",
      body: "Plan this.",
      labels: ["plan: run"],
      events: [{ event: "labeled", label: "plan: run", actor: "maintainer" }],
    });
    fakeModel().answer({ toolCalls: [{ name: "think_final_answer", args: PLAN }] });
  });

  it("runs a plan from load-direction to cleanup, and writes its board, status and labels", async () => {
    const run = await startRun({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(TRIGGER),
      params: TRIGGER,
    });

    // load-direction reads the issue and its label from the fake GitHub. With F6's bug in
    // `trackSteps()`, this first step never finishes: the run errors on its own RPC call.
    const loaded = (await run.step("load-direction")) as {
      direction: { title: string; pin: { sha256: string } };
      boardTip: string | null;
    };
    expect(loaded.direction.title).toBe("A direction");
    expect(loaded.direction.pin.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(loaded.boardTip).toBeNull();
    // prepare cloned the default branch's head through the fake sandbox.
    expect(await run.step("prepare")).toEqual({ headSha: head, baseSha: head });
    expect(fakeSandbox().starts).toHaveLength(1);
    expect(fakeSandbox().ran(/ clone --depth=1 /)).toHaveLength(1);
    // The policy, root and skill are read through the API at that commit.
    expect(await run.step("read-policy")).toMatchObject({ ok: true });
    expect(await run.step("read-skill")).toContain("Plan it.");
    // The planner's turn: a real `step.prompt`, answered by the fake model.
    expect(await run.step("plan:submit")).toEqual({ submissionId: expect.any(String) });
    // validate-plan runs on the turn's answer: the model call the fake answered came first.
    expect(await run.step("validate-plan")).toMatchObject({ ok: true });
    expect(fakeModel().requests).toHaveLength(1);
    expect(fakeModel().requests[0]?.lastUserText).toContain("A direction");
    const published = (await run.step("publish-board")) as { ok: boolean; sha: string };
    expect(published.ok).toBe(true);

    await run.waitForStatus("complete");
    expect(await run.output()).toEqual({
      status: "published",
      sha: published.sha,
      tasks: 1,
      comment: expect.any(String),
    });

    // The board branch holds the plan the fake model answered, on top of the head it planned.
    const board = fakeGitHub().fileOn(planBranch(ISSUE), BOARD_FILE);
    expect(board).not.toBeNull();
    const written = JSON.parse(board ?? "") as {
      issue: number;
      plan_run: string;
      base_sha: string;
      tasks: { id: string }[];
    };
    expect(written).toMatchObject({ issue: ISSUE, plan_run: run.id, base_sha: head });
    expect(written.tasks.map((task) => task.id)).toEqual(["t01"]);
    expect(fakeGitHub().branchTip(planBranch(ISSUE))).toBe(published.sha);

    // The status comment and the run's own comment are on the issue, and the labels say it
    // waits for a person's approval.
    const issue = fakeGitHub().issue(ISSUE);
    const bodies = issue?.comments.map((comment) => comment.body).join("\n") ?? "";
    expect(bodies).toContain(statusMarker(ISSUE));
    const labels = issue?.labels.map((label) => label.name) ?? [];
    expect(labels).toContain("plan: ready");
    expect(labels).not.toContain("plan: run");
    expect(labels).not.toContain("plan: planning");

    // Every write went through GitHub: the comment, the labels, and the branch move.
    const requests = fakeGitHub().requests;
    expect(requests).toContainEqual({
      method: "POST",
      url: `${API}/repos/${REPO}/issues/${ISSUE}/comments`,
    });
    expect(requests).toContainEqual({
      method: "POST",
      url: `${API}/repos/${REPO}/issues/${ISSUE}/labels`,
    });
    expect(requests).toContainEqual({ method: "POST", url: `${API}/graphql` });
    // Cleanup destroyed the sandbox prepare started.
    expect(fakeSandbox().destroys).toBe(1);

    await run.dispose();
  }, 90_000);
});
