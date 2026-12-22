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
import { env, exports } from "cloudflare:workers";
import type { WorkflowIntrospector } from "cloudflare:test";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { planCommandSha256 } from "../../plan/amend-command.ts";
import { type PlanTrigger, planRunId } from "../../plan/webhook.ts";
import { rebaseRunId, type Trigger as RebaseTrigger } from "../../rebase/webhook.ts";
import { triageRunId, type Trigger as TriageTrigger } from "../../triage/webhook.ts";
import type { WebhookPayload } from "../../webhook.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes, trackAll, trackRun } from "../fakes/runs.ts";
import { type Delivery, post, postUnsigned } from "./delivery.ts";

const REPO = "oxc-project/oxc-factory";
/** A second repository of the factory's owner, which the factory serves with the App and a config. */
const SECOND_REPO = "oxc-project/oxc";
/** What a delivery from another owner's repository is answered with. */
const OTHER_OWNER = "the factory serves only its own owner's repositories";
const ISSUE = 7;
const PR = 3;
const PLAN_DELIVERY = "11111111-1111-4111-8111-111111111111";
const MERGE_DELIVERY = "22222222-2222-4222-8222-222222222222";
const IGNORED_DELIVERY = "33333333-3333-4333-8333-333333333333";
const TRIAGE_DELIVERY = "44444444-4444-4444-8444-444444444444";
const AMEND_DELIVERY = "55555555-5555-4555-8555-555555555555";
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

/** An `issues.opened` delivery for `repository`, before a test bends it. */
function opened(repository: string): WebhookPayload {
  const reporter = { login: "reporter", type: "User" };
  return {
    action: "opened",
    sender: reporter,
    repository: { full_name: repository },
    issue: { number: ISSUE, state: "open", user: reporter, labels: [] },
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

/** Posts a manual `POST /triage` request, with the run token the Worker's bindings hold. */
async function triage(body: unknown): Promise<Response> {
  return await exports.default.fetch("https://factory.test/triage", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.FACTORY_RUN_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** The introspectors a test opened, which the test after it disposes. */
let introspectors: WorkflowIntrospector[] = [];

beforeAll(setupFakes);
afterAll(teardownFakes);
beforeEach(() => {
  reset();
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission("maintainer", "admin");
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const introspector of introspectors) await introspector.dispose();
  introspectors = [];
});

describe("POST /webhook in the Workers runtime", () => {
  it("starts the plan agent's run from a signed plan: run delivery", async () => {
    const github = fakeGitHub();
    // The delivery reads the repository's config, from its default branch's head.
    github.seedBranch(
      "main",
      await github.seedCommit({ message: "Seed the repository", files: { "README.md": "" } }),
    );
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

  it("starts an amend run from a writer's /plan comment, which answers it on an issue with no board", async () => {
    const github = fakeGitHub();
    github.seedBranch(
      "main",
      await github.seedCommit({ message: "Seed the repository", files: { "README.md": "" } }),
    );
    github.seedIssue({ number: ISSUE, title: "Plan this direction", labels: ["plan: approved"] });
    const body = "/plan drop t02";
    // The comment the run re-reads by its id: the delivery's payload is never read.
    const comment = github.seedComment(ISSUE, { body, user: "maintainer" });
    const trigger: PlanTrigger = {
      issue: ISSUE,
      kind: "amend",
      deliveryId: AMEND_DELIVERY,
      sender: "maintainer",
      comment: comment.id,
      sha256: planCommandSha256(body),
    };
    const run = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(trigger));

    const response = await post({
      event: "issue_comment",
      deliveryId: AMEND_DELIVERY,
      payload: {
        action: "created",
        sender: MAINTAINER,
        repository: { full_name: REPO },
        issue: {
          number: ISSUE,
          state: "open",
          user: MAINTAINER,
          labels: [{ name: "plan: approved" }],
        },
        comment: { id: comment.id, body, user: MAINTAINER, updated_at: comment.updatedAt },
      },
    });

    // The plan agent started the amend run the trigger names: the comment's id and its body's
    // hash, never the body.
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ disposition: "started", id: planRunId(trigger) });
    // The issue has no board branch: the run drains the comment, answers it with the fixed
    // no-board note, and changes no label and no board.
    await run.step("amend-drain");
    await run.waitForStatus("complete");
    const output = (await run.output()) as { status: string; reason: string; comment: string };
    expect(output).toEqual({
      status: "refused",
      reason: "the issue has no approved board",
      comment: expect.stringContaining(`/issues/${ISSUE}#issuecomment-`),
    });
    // Its only writes are the tokens the delivery's config read and the run's reads take, each
    // revoked after its read, and the one note.
    const writes = github.requests.filter(
      (request) =>
        request.method !== "GET" &&
        !request.url.endsWith("/access_tokens") &&
        !request.url.endsWith("/installation/token"),
    );
    expect(writes).toEqual([
      { method: "POST", url: expect.stringContaining(`/repos/${REPO}/issues/${ISSUE}/comments`) },
    ]);
    const notes = github.issue(ISSUE)!.comments.filter((posted) => posted.id !== comment.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain("no approved board");
    expect(notes[0]!.body).not.toContain(body);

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

  it("routes a delivery from a second repository it serves, and ignores another owner's", async () => {
    // The fake serves one repository at a time, so this is the second one's own issue.
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc" });
    // A default branch, where load-issue reads the repository's config.
    github.seedBranch(
      "main",
      await github.seedCommit({ message: "Seed", files: { "README.md": "" } }),
    );
    github.seedIssue({ number: ISSUE, title: "It crashes on a large file", labels: [] });
    const trigger: TriageTrigger = { issue: ISSUE, kind: "opened", deliveryId: TRIAGE_DELIVERY };
    const run = await trackRun<TriageTrigger>("TRIAGE_WORKFLOW", triageRunId(trigger));

    const routed = await post({
      event: "issues",
      deliveryId: TRIAGE_DELIVERY,
      payload: opened(SECOND_REPO),
    });

    // The delivery started the triage run of the issue it names.
    expect(routed.status).toBe(202);
    expect(await routed.json()).toEqual({ disposition: "started", id: triageRunId(trigger) });
    // The run works on the delivery's own repository, not the factory's: its first step read
    // that issue there.
    await run.step("load-issue");
    expect(github.requests).toContainEqual({
      method: "GET",
      url: expect.stringContaining(`/repos/${SECOND_REPO}/issues/${ISSUE}`),
    });

    // Another owner's repository starts nothing, and costs no GitHub read.
    introspectors = await trackEveryWorkflow();
    const before = github.requests.length;
    const unknown = await post({
      event: "issues",
      deliveryId: IGNORED_DELIVERY,
      payload: opened("other/repo"),
    });
    expect(unknown.status).toBe(202);
    expect(await unknown.json()).toEqual({ disposition: "ignored", reason: OTHER_OWNER });
    expect(github.requests.length).toBe(before);
    expect(await runsSeen(introspectors)).toEqual([0, 0, 0, 0]);

    await run.terminate();
    await run.dispose();
  });

  it("reads the repository's re-run rules on a scoped token it revokes, for a person's comment", async () => {
    // The repository re-runs triage on any comment: the handler reads that from its config, on a
    // contents:read token for that repository alone, revoked once the read ends.
    const github = fakeGitHub();
    github.seedBranch(
      "main",
      await github.seedCommit({
        message: "Configure the repository",
        files: {
          ".agents/environment.json": JSON.stringify({
            setup: "true",
            triage: { rerun: { any_comment: true } },
          }),
        },
      }),
    );
    github.seedIssue({ number: ISSUE, title: "It crashes on a large file", labels: [] });
    const commenter = { login: "bob", type: "User" };
    const comment = (deliveryId: string): Delivery => ({
      event: "issue_comment",
      deliveryId,
      payload: {
        action: "created",
        sender: commenter,
        repository: { full_name: REPO },
        issue: {
          number: ISSUE,
          state: "open",
          user: { login: "reporter", type: "User" },
          labels: [],
        },
        comment: { id: 9, body: "It happens on Windows too.", user: commenter },
      },
    });
    const trigger: TriageTrigger = {
      issue: ISSUE,
      kind: "comment",
      deliveryId: TRIAGE_DELIVERY,
      commenter: "bob",
    };
    const run = await trackRun<TriageTrigger>("TRIAGE_WORKFLOW", triageRunId(trigger));

    const routed = await post(comment(TRIAGE_DELIVERY));
    expect(routed.status).toBe(202);
    expect(await routed.json()).toEqual({ disposition: "started", id: triageRunId(trigger) });
    expect(github.tokenRequests[0]).toMatchObject({
      repositories: ["oxc-factory"],
      permissions: { contents: "read" },
    });
    // Revoked: the only token still live is the one the run's own steps hold, if any.
    expect(github.tokens).not.toContain(github.tokenRequests[0]!.token);
    await run.terminate();
    await run.dispose();

    // Without the key, the same comment starts nothing.
    github.seedBranch(
      "main",
      await github.seedCommit({
        message: "Stop re-running on comments",
        files: { ".agents/environment.json": JSON.stringify({ setup: "true" }) },
      }),
    );
    introspectors = await trackEveryWorkflow();
    const ignored = await post(comment(IGNORED_DELIVERY));
    expect(await ignored.json()).toMatchObject({ disposition: "ignored" });
    expect(await runsSeen(introspectors)).toEqual([0, 0, 0, 0]);
  });

  it("ignores a delivery for an agent the repository turns off, and says so in the log", async () => {
    // The repository turns two agents off in its config: their deliveries start nothing, and the
    // log names the switch that turned each one away.
    const github = fakeGitHub();
    github.seedBranch(
      "main",
      await github.seedCommit({
        message: "Turn two agents off",
        files: {
          ".agents/environment.json": JSON.stringify({
            setup: "true",
            agents: { plan: false, triage: false },
          }),
        },
      }),
    );
    github.seedIssue({ number: ISSUE, title: "Plan this direction", labels: ["plan: run"] });
    const logs: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
      logs.push(entry as Record<string, unknown>);
    });
    introspectors = await trackEveryWorkflow();

    const plan = await post({ event: "issues", deliveryId: PLAN_DELIVERY, payload: planLabeled() });
    expect(plan.status).toBe(202);
    expect(await plan.json()).toEqual({
      disposition: "ignored",
      reason: "the repository turns plan off",
    });

    const triage = await post({
      event: "issues",
      deliveryId: TRIAGE_DELIVERY,
      payload: opened(REPO),
    });
    expect(triage.status).toBe(202);
    expect(await triage.json()).toEqual({
      disposition: "ignored",
      reason: "the repository turns triage off",
    });
    expect(await runsSeen(introspectors)).toEqual([0, 0, 0, 0]);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "agent-off", agent: "plan", repo: REPO }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "agent-off", agent: "triage", repo: REPO }),
    );
  });

  it("keeps the log's own event name, with GitHub's event under `githubEvent`", async () => {
    const github = fakeGitHub();
    github.seedBranch(
      "main",
      await github.seedCommit({ message: "Seed the repository", files: { "README.md": "" } }),
    );
    github.seedIssue({ number: ISSUE, title: "Plan this direction", labels: ["plan: run"] });
    const trigger: PlanTrigger = {
      issue: ISSUE,
      kind: "plan",
      deliveryId: PLAN_DELIVERY,
      labeler: "maintainer",
    };
    const run = await trackRun<PlanTrigger>("PLAN_WORKFLOW", planRunId(trigger));
    const logs: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
      logs.push(entry as Record<string, unknown>);
    });

    // A routed delivery: the line is `webhook-routed`, and GitHub's event is a field of its own.
    const routed = await post({
      event: "issues",
      deliveryId: PLAN_DELIVERY,
      payload: planLabeled(),
    });
    expect(routed.status).toBe(202);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "webhook-routed", githubEvent: "issues", agent: "plan" }),
    );

    // A delivery a route ignores keeps its own event name the same way.
    const ignored = await post({
      event: "issues",
      deliveryId: IGNORED_DELIVERY,
      payload: {
        ...planLabeled(),
        action: "assigned",
        label: undefined,
        issue: { number: ISSUE, state: "open", user: MAINTAINER, labels: [] },
      },
    });
    expect(ignored.status).toBe(202);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "webhook-ignored", githubEvent: "issues" }),
    );

    await run.terminate();
    await run.dispose();
  });

  it("serves no repository whose config is missing or invalid, and says why", async () => {
    const github = fakeGitHub().seedNoConfig();
    github.seedBranch(
      "main",
      await github.seedCommit({ message: "Seed", files: { "README.md": "" } }),
    );
    github.seedIssue({ number: ISSUE, title: "Plan this direction", labels: ["plan: run"] });
    const logs: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
      logs.push(entry as Record<string, unknown>);
    });
    introspectors = await trackEveryWorkflow();

    // No `.agents/environment.json`: every agent is off, the plan agent's delivery included.
    const missing = await post({
      event: "issues",
      deliveryId: PLAN_DELIVERY,
      payload: planLabeled(),
    });
    expect(missing.status).toBe(202);
    expect(await missing.json()).toEqual({
      disposition: "ignored",
      reason: "the repository has no .agents/environment.json",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "webhook-not-served",
        deliveryId: PLAN_DELIVERY,
        repo: REPO,
        agent: "plan",
        reason: "no-config",
      }),
    );

    // An invalid file is no better: triage's delivery starts nothing either.
    github.seedBranch(
      "main",
      await github.seedCommit({
        message: "Break the config",
        files: { ".agents/environment.json": "{ not json" },
      }),
    );
    const invalid = await post({
      event: "issues",
      deliveryId: TRIAGE_DELIVERY,
      payload: opened(REPO),
    });
    expect(invalid.status).toBe(202);
    expect(await invalid.json()).toEqual({
      disposition: "ignored",
      reason: "the repository's .agents/environment.json is invalid",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "webhook-not-served",
        deliveryId: TRIAGE_DELIVERY,
        agent: "triage",
        reason: "invalid-config",
      }),
    );
    expect(await runsSeen(introspectors)).toEqual([0, 0, 0, 0]);
  });

  it("answers 503 when it cannot read the config, and starts nothing", async () => {
    const github = fakeGitHub();
    github.seedBranch(
      "main",
      await github.seedCommit({ message: "Seed", files: { "README.md": "" } }),
    );
    github.seedIssue({ number: ISSUE, title: "Plan this direction", labels: ["plan: run"] });
    const errors: Record<string, unknown>[] = [];
    vi.spyOn(console, "error").mockImplementation((entry?: unknown) => {
      errors.push(entry as Record<string, unknown>);
    });
    introspectors = await trackEveryWorkflow();
    // GitHub fails the config read: neither every agent on, nor the delivery dropped.
    github.failNext("GET", "environment.json", 403, { message: "Server Error" });

    const response = await post({
      event: "issues",
      deliveryId: PLAN_DELIVERY,
      payload: planLabeled(),
    });
    expect(response.status).toBe(503);
    expect(errors).toContainEqual(
      expect.objectContaining({
        event: "webhook-config-unavailable",
        deliveryId: PLAN_DELIVERY,
        repo: REPO,
      }),
    );
    expect(await runsSeen(introspectors)).toEqual([0, 0, 0, 0]);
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
        why: "a delivery for another owner's repository",
        payload: { ...planLabeled(), repository: { full_name: "other/repo" } },
        reason: OTHER_OWNER,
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

describe("POST /triage in the Workers runtime", () => {
  it("triages the repository the request names, and refuses one it does not serve", async () => {
    // The fake serves one repository at a time, so this is the second one's own issue.
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc" });
    // A default branch, where load-issue reads the repository's config.
    github.seedBranch(
      "main",
      await github.seedCommit({ message: "Seed", files: { "README.md": "" } }),
    );
    github.seedIssue({ number: ISSUE, title: "It crashes on a large file", labels: [] });
    const runs = await trackAll("TRIAGE_WORKFLOW");
    introspectors = [runs];

    const started = await triage({ issue: ISSUE, repo: SECOND_REPO });
    expect(started.status).toBe(202);
    const answer = (await started.json()) as { disposition: string; id: string };
    expect(answer.disposition).toBe("started");

    // The run works on the repository the request named, not the factory's: its first step read
    // that issue there.
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "load-issue" });
    expect(github.requests).toContainEqual({
      method: "GET",
      url: expect.stringContaining(`/repos/${SECOND_REPO}/issues/${ISSUE}`),
    });

    // A request that names another owner's repository starts nothing, nor one that names a
    // repository the App is not installed on, nor one that names no repository at all.
    expect((await triage({ issue: ISSUE, repo: "other/repo" })).status).toBe(400);
    expect((await triage({ issue: ISSUE, repo: "oxc-project/elsewhere" })).status).toBe(400);
    expect((await triage({ issue: ISSUE, repo: 7 })).status).toBe(400);
    expect(await runs.get()).toHaveLength(1);

    await (await env.TRIAGE_WORKFLOW.get(answer.id)).terminate();
  });

  it("triages the factory's own repository when the request names none", async () => {
    const github = fakeGitHub();
    github.seedBranch(
      "main",
      await github.seedCommit({ message: "Seed", files: { "README.md": "" } }),
    );
    github.seedIssue({ number: ISSUE, title: "It crashes on a large file", labels: [] });
    const runs = await trackAll("TRIAGE_WORKFLOW");
    introspectors = [runs];

    const started = await triage({ issue: ISSUE });
    expect(started.status).toBe(202);
    const answer = (await started.json()) as { disposition: string; id: string };
    expect(answer.disposition).toBe("started");
    const [instance] = await runs.get();
    await instance!.waitForStepResult({ name: "load-issue" });
    expect(github.requests).toContainEqual({
      method: "GET",
      url: expect.stringContaining(`/repos/${REPO}/issues/${ISSUE}`),
    });

    await (await env.TRIAGE_WORKFLOW.get(answer.id)).terminate();
  });
});
