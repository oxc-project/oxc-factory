/**
 * The board's pull requests and the issue: in workerd, an advance adds `Closes #7` to the board's
 * last pull request and to no other, and the move into done closes the issue, once.
 *
 * Everything is seeded here, as in the `/fix` test: the board branch's commits are the App's own
 * (`writeRevision()`, `writeStatus()` on `factory/plan-7`), and the pull requests, the issue and
 * who can push are the fake GitHub's. An advance is a plain `advance` trigger, which the plan
 * agent's queue starts as production starts it.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { buildBranch } from "../../branches.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { APPROVAL_FILE, BOARD_FILE, validatePlan } from "../../plan/board.ts";
import { planBranch, readApprovedBoard, writeRevision, writeStatus } from "../../plan/branch.ts";
import { closingMarker } from "../../plan/report.ts";
import { BOARD_BUDGET_MS } from "../../plan/schedule.ts";
import { STATUS_FILE, type BuildStatus, type TaskStatus } from "../../plan/status.ts";
import { planRunId, type PlanTrigger } from "../../plan/webhook.ts";
import { NO_POLICY } from "../../policy.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, startRun, teardownFakes, type RunHandle } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const API = "https://api.github.com";
const ISSUE = 7;
/** A pull request the board no longer names, and the open one a task has. */
const STALE_PR = 3;
const OPEN_PR = 4;
const STALE_HEAD = "1".repeat(40);
const OPEN_HEAD = "2".repeat(40);
const MAINTAINER = "maintainer";
const AT = "2026-01-01T00:00:00Z";
const FIRST = "88888888-8888-4888-8888-888888888888";
const DONE = "99999999-9999-4999-8999-999999999999";
const AGAIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REVISED = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MERGED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CLOSED = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

/** A plan `checkPlan()` accepts, with each task's `files` and no questions. */
function planText(tasks: readonly (readonly string[])[]): string {
  const checked = validatePlan(
    {
      summary: "Add a page to the website.",
      tasks: tasks.map((files, index) => ({
        id: `t0${index + 1}`,
        title: index === 0 ? "Add the page" : "Wire the page",
        depends_on: [],
        files: [...files],
        brief: "Add the page.",
        done: ["the page is served"],
        size: "S",
      })),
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

/** `approval.json` for the board revision `approvedSha`. */
function approvalText(approvedSha: string): string {
  return JSON.stringify({ approved_sha: approvedSha, by: MAINTAINER, event_id: 1, at: AT });
}

/** A task's `status.json` entry. */
function taskStatus(id: string, patch: Partial<TaskStatus> = {}): TaskStatus {
  return {
    id,
    state: "in-review",
    attempt: 1,
    failures: 0,
    fix_rounds: 0,
    conflict_rounds: 0,
    fix_rounds_given_back: 0,
    conflict_rounds_given_back: 0,
    fix_cause: null,
    pr: OPEN_PR,
    head: OPEN_HEAD,
    reason: null,
    ...patch,
  };
}

/**
 * Seeds the issue's approved board on `factory/plan-7`, in the App's own commits as the planner
 * and the approval leave it: `board.json`, then `approval.json` on top, then the status the
 * scheduler wrote. Returns the approved revision and the tip whose `status.json` it is.
 */
async function seedApprovedBoard(
  tasks: readonly (readonly string[])[],
  taskStatuses: (approvedSha: string) => TaskStatus[],
): Promise<{ approvedSha: string; tip: string }> {
  return await runInDurableObject(planAgent(`${REPO}#seed`), async () => {
    const ref = parseRepo(REPO);
    const { github, botLogin } = await connectApp(appCredentials(env), ref);
    const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
    const board = planText(tasks);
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
      files: { [BOARD_FILE]: board, [APPROVAL_FILE]: approvalText(approvedSha) },
      message: `Approve #${ISSUE}`,
    });
    const read = await readApprovedBoard(github, ref, ISSUE, [botLogin]);
    if (read.kind !== "approved") {
      throw new Error(`The seeded board is not an approved one: ${JSON.stringify(read)}`);
    }
    const status: BuildStatus = {
      version: 1,
      board_sha: approvedSha,
      state: "building",
      stopped: null,
      sandbox_ms: 0,
      budget_ms: BOARD_BUDGET_MS,
      // The approval this status was written under is the one already handled.
      handled_resume: 1,
      tasks: taskStatuses(approvedSha),
    };
    await writeStatus(github, ref, {
      repositoryId,
      issue: ISSUE,
      read,
      parent: read.tip,
      policy: NO_POLICY,
      status,
      message: `Advance the build of #${ISSUE}`,
    });
    const tip = fakeGitHub().branchTip(planBranch(ISSUE));
    if (tip === null) throw new Error("The board branch has no tip");
    return { approvedSha, tip };
  });
}

/** The repository, its default branch, the issue the board is on, and who can push. */
async function seedRepository(): Promise<void> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission(MAINTAINER, "admin");
  const head = await github.seedCommit({
    message: "Seed the repository",
    files: { "AGENTS.md": "# Agents\n" },
  });
  github.seedBranch("main", head);
  github.seedIssue({ number: ISSUE, title: "Add a page", body: "Plan this.", user: MAINTAINER });
}

/** A build pull request from `factory/build-7-<task>`, opened by the App, at `headSha`. */
function seedBuildPull(
  number: number,
  task: string,
  headSha: string,
  options: { merged?: boolean; body?: string } = {},
): void {
  fakeGitHub().seedPullRequest({
    number,
    title: `Build ${task}`,
    body: options.body ?? `Builds task \`${task}\` of the plan for #${ISSUE}.`,
    head: buildBranch(ISSUE, task),
    headSha,
    ...(options.merged ? { state: "closed" as const, merged: true, mergedAt: AT } : {}),
  });
}

/** An `advance` trigger, as the plan agent's queue takes one. */
function advanceTrigger(deliveryId: string, closeOut?: PlanTrigger["closeOut"]): PlanTrigger {
  return {
    issue: ISSUE,
    kind: "advance",
    reason: closeOut ? "close-out" : "build",
    deliveryId,
    sender: MAINTAINER,
    ...(closeOut ? { closeOut } : {}),
  };
}

/** The bodies of the comments the factory (`oxc-factory[bot]`) posted on `number`. */
function factoryComments(number: number): string[] {
  return (fakeGitHub().issue(number)?.comments ?? [])
    .filter((comment) => comment.user.type === "Bot")
    .map((comment) => comment.body);
}

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

describe("the board's pull requests and the issue", () => {
  /** The runs each test opened, released after it. */
  const opened: RunHandle[] = [];

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(() => {
    reset();
  });
  afterEach(async () => {
    for (const run of opened.splice(0)) {
      await run.terminate().catch(() => {
        // A run that never started has no instance to stop.
      });
      await run.dispose();
    }
  });

  /** `startRun()`, kept for the test's end. */
  async function openRun(trigger: PlanTrigger): Promise<RunHandle> {
    const run = await startRun<PlanTrigger>({
      workflow: "PLAN_WORKFLOW",
      agent: { binding: "PLAN_AGENT", name: `${REPO}#${ISSUE}` },
      id: planRunId(trigger),
      params: trigger,
    });
    opened.push(run);
    return run;
  }

  it("adds Closes to the board's last pull request only", async () => {
    const github = fakeGitHub();
    await seedRepository();
    const { approvedSha } = await seedApprovedBoard(
      [["apps/website/src/page.ts"], ["apps/website/src/route.ts"]],
      () => [
        taskStatus("t01", { state: "merged", pr: STALE_PR, head: STALE_HEAD }),
        taskStatus("t02"),
      ],
    );
    seedBuildPull(STALE_PR, "t01", STALE_HEAD, { merged: true });
    seedBuildPull(OPEN_PR, "t02", OPEN_HEAD);

    const run = await openRun(advanceTrigger(FIRST));
    const advanced = (await run.step("advance")) as {
      kind: string;
      closing: { task: string; pr: number } | null;
    };
    expect(advanced).toMatchObject({ kind: "ok", closing: { task: "t02", pr: OPEN_PR } });
    await run.waitForStatus("complete");

    // The last task's pull request ends with the closing keyword, and its body is otherwise the
    // one the build wrote.
    const last = github.pullRequest(OPEN_PR)!;
    expect(last.body.trimEnd().endsWith(`Closes #${ISSUE}`)).toBe(true);
    expect(last.body).toContain(`Builds task \`t02\` of the plan for #${ISSUE}.`);
    // The merged task's pull request is left as it is: only the board's last one gets the line.
    expect(github.pullRequest(STALE_PR)!.body).not.toContain(`Closes #${ISSUE}`);
    // One pull request body was edited, and it is the last task's.
    expect(
      github.requests.filter(
        (request) => request.method === "PATCH" && request.url.includes("/pulls/"),
      ),
    ).toEqual([{ method: "PATCH", url: `${API}/repos/${REPO}/pulls/${OPEN_PR}` }]);
    // The status still names the approved board.
    const status = JSON.parse(github.fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}") as BuildStatus;
    expect(status.board_sha).toBe(approvedSha);
    expect(status.state).toBe("building");
  }, 90_000);

  it("takes the line off a pull request the board no longer names", async () => {
    const github = fakeGitHub();
    await seedRepository();
    // A re-plan reset t01's status, so the pull request its build opened is no longer named: it
    // must lose the line all the same, or merging it would close the issue early.
    await seedApprovedBoard([["apps/website/src/page.ts"], ["apps/website/src/route.ts"]], () => [
      taskStatus("t01", {
        state: "failed",
        attempt: 1,
        failures: 1,
        pr: null,
        head: null,
        reason: "its build failed",
      }),
      taskStatus("t02"),
    ]);
    seedBuildPull(STALE_PR, "t01", STALE_HEAD, {
      body: `A body a fix round wrote.\n\nCloses #${ISSUE}`,
    });
    seedBuildPull(OPEN_PR, "t02", OPEN_HEAD);

    const run = await openRun(advanceTrigger(REVISED));
    // Two tasks are left, so neither pull request closes the issue.
    expect(await run.step("advance")).toMatchObject({ kind: "ok", closing: null });
    await run.waitForStatus("complete");

    // The pull request the board no longer names loses the line, and the other keeps none.
    expect(github.pullRequest(STALE_PR)!.body).toBe("A body a fix round wrote.");
    expect(github.pullRequest(OPEN_PR)!.body).not.toContain(`Closes #${ISSUE}`);
  }, 90_000);

  it("closes the issue when the board is done, once", async () => {
    const github = fakeGitHub();
    await seedRepository();
    // A person's task: it has no pull request, and a writer's tick closes it out.
    const { tip } = await seedApprovedBoard([[".github/workflows/", "apps/website/src/"]], () => [
      taskStatus("t01", { state: "person-builds", attempt: 0, pr: null, head: null }),
    ]);

    const first = await openRun(
      advanceTrigger(DONE, { comment: 1, status: tip, tasks: ["t01"], at: AT }),
    );
    expect(await first.step("advance")).toMatchObject({
      kind: "ok",
      closing: null,
      status: { state: "done" },
      actions: [{ kind: "notify", notice: { kind: "done" } }],
    });
    await first.waitForStatus("complete");

    // The closing comment says the factory closed the issue, and it did; a done board asks no
    // writer, so no "Needs a writer" notice repeats it.
    const comments = factoryComments(ISSUE).join("\n");
    expect(comments).toContain("so the factory closed this issue as completed");
    expect(comments).not.toContain("Needs a writer");
    const issue = github.issue(ISSUE)!;
    expect(issue.state).toBe("closed");
    expect(issue.stateReason).toBe("completed");
    expect(github.requests).toContainEqual({
      method: "PATCH",
      url: `${API}/repos/${REPO}/issues/${ISSUE}`,
    });
    // One closing comment, listing the task a person closed out.
    const closing = factoryComments(ISSUE).filter((body) => body.includes(closingMarker(ISSUE)));
    expect(closing).toHaveLength(1);
    expect(closing[0]).toContain("closed this issue as completed");
    expect(closing[0]).toContain("`t01`: closed out");
    expect(closing[0]).toContain("Add the page");

    // A person reopens the issue: a later advance leaves it open, and the comment as it was.
    issue.state = "open";
    const again = await openRun(advanceTrigger(AGAIN));
    await again.waitForStatus("complete");
    expect(github.issue(ISSUE)!.state).toBe("open");
    expect(
      factoryComments(ISSUE).filter((body) => body.includes(closingMarker(ISSUE))),
    ).toHaveLength(1);
  }, 90_000);

  it("records the merge of the pull request that closed the issue, and leaves it closed", async () => {
    const github = fakeGitHub();
    await seedRepository();
    await seedApprovedBoard([["apps/website/src/page.ts"], ["apps/website/src/route.ts"]], () => [
      taskStatus("t01", { state: "merged", pr: STALE_PR, head: STALE_HEAD }),
      taskStatus("t02", { state: "ready" }),
    ]);
    seedBuildPull(STALE_PR, "t01", STALE_HEAD, { merged: true });
    seedBuildPull(OPEN_PR, "t02", OPEN_HEAD, {
      merged: true,
      body: `Builds task \`t02\` of the plan for #${ISSUE}.\n\nCloses #${ISSUE}`,
    });
    // GitHub closed the issue as the last pull request's merge, before the review handed back.
    github.seedIssue({
      number: ISSUE,
      title: "Add a page",
      body: "Plan this.",
      user: MAINTAINER,
      labels: ["plan: building"],
      state: "closed",
      closedBy: OPEN_PR,
    });

    const run = await openRun(advanceTrigger(MERGED));
    expect(await run.step("advance")).toMatchObject({
      kind: "ok",
      status: { state: "done", tasks: [{ state: "merged" }, { state: "merged", pr: OPEN_PR }] },
    });
    await run.waitForStatus("complete");

    // The status records the merge; the issue stays closed, the factory does not edit it, and its
    // closing comment names the pull request whose merge closed it.
    const status = JSON.parse(github.fileOn(planBranch(ISSUE), STATUS_FILE) ?? "{}") as BuildStatus;
    expect(status.state).toBe("done");
    expect(github.issue(ISSUE)!.state).toBe("closed");
    expect(github.issue(ISSUE)!.labels.map((label) => label.name)).not.toContain("plan: building");
    expect(github.requests).not.toContainEqual({
      method: "PATCH",
      url: `${API}/repos/${REPO}/issues/${ISSUE}`,
    });
    const closing = factoryComments(ISSUE).filter((body) => body.includes(closingMarker(ISSUE)));
    expect(closing).toHaveLength(1);
    expect(closing[0]).toContain(`the merge of [#${OPEN_PR}]`);
    expect(closing[0]).not.toContain("the factory closed");
  }, 90_000);

  it("skips an issue a person closed", async () => {
    const github = fakeGitHub();
    await seedRepository();
    const { tip } = await seedApprovedBoard(
      [["apps/website/src/page.ts"], ["apps/website/src/route.ts"]],
      () => [
        taskStatus("t01", { state: "merged", pr: STALE_PR, head: STALE_HEAD }),
        taskStatus("t02", { state: "ready" }),
      ],
    );
    seedBuildPull(STALE_PR, "t01", STALE_HEAD, { merged: true });
    seedBuildPull(OPEN_PR, "t02", OPEN_HEAD, { merged: true });
    const issue = github.issue(ISSUE)!;
    issue.state = "closed";

    const run = await openRun(advanceTrigger(CLOSED));
    expect(await run.step("advance")).toMatchObject({ kind: "skip" });
    await run.waitForStatus("complete");
    expect(github.branchTip(planBranch(ISSUE))).toBe(tip);
  }, 90_000);
});
