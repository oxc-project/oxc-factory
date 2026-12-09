/**
 * The webhook entry, `POST /webhook` (`src/index.ts`), in workerd: a delivery signed the way the
 * relay signs one reaches the plan agent or the rebase queue and starts that run, and a delivery
 * the Worker refuses or the routes ignore starts nothing. What the routes decide is unit-tested
 * next to them (each route's own `webhook.test.ts`); what these tests add is the wiring: the real
 * entrypoint, the real Durable Objects and Workflows, and the fake GitHub the routing and its
 * runs read.
 *
 * The run each delivery starts is introspected before the delivery, under the id the trigger
 * derives (`planRunId()`, `rebaseRunId()`), so a run the delivery starts is a run the test sees;
 * its first step re-reads the issue or pull request the trigger (the Workflow's params) names,
 * which is what the fake GitHub's record of the calls shows.
 */
import type { WorkflowIntrospector } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { type PlanTrigger, planRunId } from "../../plan/webhook.ts";
import { rebaseRunId, type Trigger as RebaseTrigger } from "../../rebase/webhook.ts";
import type { WebhookPayload } from "../../webhook.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes, trackAll, trackRun } from "../fakes/runs.ts";
import { type Delivery, post, postUnsigned } from "./delivery.ts";

const REPO = "oxc-project/oxc-factory";
const ISSUE = 7;
const PR = 3;
const PLAN_DELIVERY = "11111111-1111-4111-8111-111111111111";
const MERGE_DELIVERY = "22222222-2222-4222-8222-222222222222";
const IGNORED_DELIVERY = "33333333-3333-4333-8333-333333333333";
const MAINTAINER = { login: "maintainer", type: "User" };
/** The Workflows a webhook delivery can start; nothing else runs work of its own. */
const WORKFLOWS = ["PLAN_WORKFLOW", "REVIEW_WORKFLOW", "REBASE_WORKFLOW", "TRIAGE_WORKFLOW"];

/** An `issues.labeled` delivery adding `plan: run` to issue `ISSUE`, before a test bends it. */
function planLabeled(): WebhookPayload {
  return {
    action: "labeled",
    sender: MAINTAINER,
    repository: { full_name: REPO },
    issue: {
      number: ISSUE,
      state: "open",
      user: MAINTAINER,
      labels: [{ name: "plan: run" }],
    },
    label: { name: "plan: run" },
  };
}

/** A `pull_request.labeled` delivery adding the merge label to pull request `PR`. */
function mergeLabeled(): WebhookPayload {
  return {
    action: "labeled",
    sender: MAINTAINER,
    repository: { full_name: REPO },
    label: { name: "merge: run" },
    pull_request: {
      number: PR,
      state: "open",
      draft: false,
      user: MAINTAINER,
      labels: [{ name: "merge: run" }],
      head: { ref: "feature", repo: { full_name: REPO } },
      base: { ref: "main", repo: { default_branch: "main" } },
    },
  };
}

/** Opens the introspection of every Workflow a delivery could start, to show it started none. */
async function trackEveryWorkflow(): Promise<WorkflowIntrospector[]> {
  return await Promise.all(WORKFLOWS.map(async (workflow) => await trackAll(workflow)));
}

/** The runs each introspector saw, in `WORKFLOWS`' order. */
async function runsSeen(introspectors: readonly WorkflowIntrospector[]): Promise<number[]> {
  return await Promise.all(
    introspectors.map(async (introspector) => (await introspector.get()).length),
  );
}

describe("POST /webhook in the Workers runtime", () => {
  let introspectors: WorkflowIntrospector[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(() => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
  });
  afterEach(async () => {
    for (const introspector of introspectors) await introspector.dispose();
  });

  it("starts the plan agent's run from a signed plan: run delivery", async () => {
    const github = fakeGitHub();
    github.seedIssue({ number: ISSUE, title: "Plan this direction", labels: ["plan: run"] });
    const trigger: PlanTrigger = {
      issue: ISSUE,
      kind: "plan",
      deliveryId: PLAN_DELIVERY,
      labeler: "maintainer",
    };
    const run = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(trigger));

    const response = await post({
      event: "issues",
      deliveryId: PLAN_DELIVERY,
      payload: planLabeled(),
    });

    // The plan agent started the run the trigger names: its id is `planRunId()` of that trigger.
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ disposition: "started", id: planRunId(trigger) });
    // The run's params are the trigger: its first step read that issue from the fake GitHub.
    expect(await run.step("load-direction")).toEqual({
      refuse: "the issue's events do not show who added plan: run",
    });
    expect(github.requests).toContainEqual({
      method: "GET",
      url: expect.stringContaining(`/repos/${REPO}/issues/${ISSUE}/events`),
    });

    await run.terminate();
    await run.dispose();
  });

  it("sends a signed merge: run delivery to the rebase queue, not plan or review", async () => {
    const github = fakeGitHub();
    const head = await github.seedCommit({
      message: "Add a file",
      files: { "src/feature.ts": "export const feature = true;\n" },
    });
    github.seedBranch("main", head);
    github.seedBranch("feature", head);
    github.seedPullRequest({
      number: PR,
      title: "Add a file",
      head: "feature",
      headSha: head,
      labels: ["merge: run"],
    });
    const trigger: RebaseTrigger = {
      pr: PR,
      kind: "merge-label",
      deliveryId: MERGE_DELIVERY,
      labeler: "maintainer",
    };
    const run = await trackRun<RebaseTrigger>("REBASE_WORKFLOW", rebaseRunId(trigger));
    introspectors = await Promise.all(
      ["PLAN_WORKFLOW", "REVIEW_WORKFLOW"].map(async (workflow) => await trackAll(workflow)),
    );

    const response = await post({
      event: "pull_request",
      deliveryId: MERGE_DELIVERY,
      payload: mergeLabeled(),
    });

    // The queue kept the entry and started its run: the answer names `rebaseRunId()` of the trigger.
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ disposition: "started", id: rebaseRunId(trigger) });
    // The run's params are the trigger: its first step re-read that pull request.
    await run.step("load-pr");
    expect(github.requests).toContainEqual({
      method: "GET",
      url: expect.stringContaining(`/repos/${REPO}/pulls/${PR}`),
    });
    // Plan and review were not asked: the delivery is the rebase queue's.
    expect(await runsSeen(introspectors)).toEqual([0, 0]);

    await run.terminate();
    await run.dispose();
  });

  it("refuses an unsigned delivery and starts nothing", async () => {
    introspectors = await trackEveryWorkflow();

    const delivery: Delivery = {
      event: "issues",
      deliveryId: PLAN_DELIVERY,
      payload: planLabeled(),
    };
    const response = await postUnsigned(delivery);

    expect(response.status).toBe(401);
    expect(await response.text()).toBe("Bad signature");
    expect(await runsSeen(introspectors)).toEqual([0, 0, 0, 0]);
  });

  it("answers a signed delivery the routes ignore with 202 and starts nothing", async () => {
    introspectors = await trackEveryWorkflow();
    const ignored: { why: string; payload: WebhookPayload; reason: string }[] = [
      {
        why: "a delivery for another repository",
        payload: { ...planLabeled(), repository: { full_name: "other/repo" } },
        reason: "repository other/repo",
      },
      {
        why: "a bot's label",
        payload: { ...planLabeled(), sender: { login: "oxc-factory[bot]", type: "Bot" } },
        reason: "sender oxc-factory[bot] is a bot",
      },
      {
        why: "an action no route lists",
        payload: {
          ...planLabeled(),
          action: "assigned",
          label: undefined,
          issue: { number: ISSUE, state: "open", user: MAINTAINER, labels: [] },
        },
        reason: "issues.assigned",
      },
    ];

    for (const { why, payload, reason } of ignored) {
      const response = await post({ event: "issues", deliveryId: IGNORED_DELIVERY, payload });
      expect(response.status, why).toBe(202);
      expect(await response.json(), why).toEqual({ disposition: "ignored", reason });
    }
    expect(await runsSeen(introspectors)).toEqual([0, 0, 0, 0]);
  });
});
