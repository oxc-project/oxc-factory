/**
 * The weekly dependency upgrade's start in workerd (#208): the cron and `POST /run` only create the
 * `weekly` list run (`src/index.ts`), whose steps list the repositories the factory serves with the
 * upgrade on and start one `weekly` run in each, and that run's steps read the repository's
 * config, file or find the week's issue and enqueue the `bump` trigger on its plan agent
 * (`src/filing/weekly-workflow.ts`). What these tests show is the wiring: the entry writes nothing
 * to GitHub itself, a re-delivered cron joins its own run and files no second issue, a second
 * delivery finds the week's issue before it would create one, and a repository that turns the
 * upgrade off, or has no config, gets no run and no issue.
 *
 * The plan run the trigger starts is introspected under its id (`planRunId()`) and stopped after
 * its first step: the bump board's run is tested beside the bug hand-off's.
 */
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { SELF_FILED_LABEL } from "../../filing/labels.ts";
import { weekBody, weeklyListRunId, weeklyRunId, weekTitle } from "../../filing/weekly.ts";
import type { WeeklyResult } from "../../filing/weekly-workflow.ts";
import { bumpTrigger, planRunId } from "../../plan/webhook.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { waitForRunStatus } from "../queues/support.ts";
import { reset, setupFakes, teardownFakes, trackAll, trackRun } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const WEEK = "2026-12-21";
/** Weeks of their own for the tests after the first: a Workflows instance id outlives a test. */
const ADOPT_WEEK = "2026-12-28";
const OFF_WEEK = "2027-01-04";
const UNSERVED_WEEK = "2027-01-11";
const BOT = "oxc-factory[bot]";

/** Seeds the default branch, with `.agents/environment.json` when `environment` is given. */
async function seedDefaultBranch(environment?: unknown): Promise<void> {
  const github = fakeGitHub();
  const files: Record<string, string> = { "AGENTS.md": "# Agents\n" };
  if (environment !== undefined) {
    files[".agents/environment.json"] = JSON.stringify(environment);
  }
  github.seedBranch("main", await github.seedCommit({ message: "Seed", files }));
}

/** What weekly run `id` ended with, read through the Workflows API. */
async function output(id: string): Promise<WeeklyResult> {
  return (await (await env.WEEKLY_WORKFLOW.get(id)).status()).output as WeeklyResult;
}

/** Delivers the Monday cron to the Worker's `scheduled()` handler. */
async function cron(week = WEEK): Promise<void> {
  const scheduledTime = new Date(`${week}T02:00:00Z`);
  // The Worker's own fetcher runs `scheduled()` too, but its type names only `fetch()`.
  const worker = exports.default as unknown as {
    scheduled(options: { scheduledTime: Date; cron: string }): Promise<unknown>;
  };
  await worker.scheduled({ scheduledTime, cron: "0 2 * * 1" });
}

/** The repository writes the fake saw: every request to the repository that is not a read. */
function writes(): { method: string; url: string }[] {
  return fakeGitHub().requests.filter(
    (request) => request.method !== "GET" && request.url.includes(`/repos/${REPO}/`),
  );
}

/** The issues the App filed as `week`'s upgrade. */
function weekIssues(week = WEEK): number[] {
  const numbers: number[] = [];
  for (let number = 1; number <= 50; number++) {
    const issue = fakeGitHub().issue(number);
    if (issue?.title === weekTitle(week)) numbers.push(number);
  }
  return numbers;
}

beforeAll(setupFakes);
afterAll(teardownFakes);
beforeEach(() => {
  reset();
  fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
});

describe("the weekly dependency upgrade's start", () => {
  it("files the week's issue in a step and enqueues its plan run; a re-delivered cron joins", async () => {
    await seedDefaultBranch();
    const id = weeklyRunId(REPO, WEEK);
    const run = await trackRun("WEEKLY_WORKFLOW", id);
    // The plan run the trigger starts: its id names the issue the run files, so it is tracked
    // for every instance, and its first step is mocked to end it.
    const plans = await trackAll("PLAN_WORKFLOW", async (m) => {
      await m.mockStepResult({ name: "load-bump" }, { skip: "stopped by the test" });
    });

    await cron();
    await run.waitForStatus("complete");
    const result = await run.output<WeeklyResult>();
    expect(result.status).toBe("started");
    if (result.status !== "started") throw new Error("not started");

    // The run filed one issue, the App's own, labelled as every issue the factory files is.
    const issue = fakeGitHub().issue(result.issue);
    expect(issue?.title).toBe(`Upgrade dependencies: week of ${WEEK}`);
    expect(issue?.labels.map((label) => label.name)).toContain(SELF_FILED_LABEL);
    expect(await run.step("file-issue")).toBe(result.issue);
    // It enqueued the `bump` trigger on that issue's plan agent, under the trigger's run id.
    const trigger = bumpTrigger({ issue: result.issue, week: WEEK, deliveryId: WEEK });
    expect(result.planRun).toBe(planRunId(trigger));
    expect(await run.step("start-plan")).toBe(planRunId(trigger));

    // A re-delivered cron creates no second run and no second issue: the instance exists.
    const before = writes().length;
    await cron();
    expect(writes().length).toBe(before);
    expect(weekIssues()).toEqual([result.issue]);

    // The plan agent started the run the trigger names.
    expect((await env.PLAN_WORKFLOW.get(planRunId(trigger))).id).toBe(planRunId(trigger));
    await plans.dispose();
    await run.dispose();
  });

  it("finds the week's issue before it creates one: a lost record adopts the App's issue", async () => {
    await seedDefaultBranch();
    // The week's issue is already there, the App's own with its marker, but no record names it:
    // a step that died after the create, say. The run adopts it and creates nothing.
    const filed = fakeGitHub().seedIssue({
      number: 30,
      title: weekTitle(ADOPT_WEEK),
      body: weekBody(ADOPT_WEEK),
      labels: [SELF_FILED_LABEL],
      user: BOT,
    });
    const run = await trackRun("WEEKLY_WORKFLOW", weeklyRunId(REPO, ADOPT_WEEK));
    const plans = await trackAll("PLAN_WORKFLOW", async (m) => {
      await m.mockStepResult({ name: "load-bump" }, { skip: "stopped by the test" });
    });

    await cron(ADOPT_WEEK);
    await run.waitForStatus("complete");
    expect(await run.output()).toMatchObject({ status: "started", issue: filed.number });
    expect(writes().filter((write) => write.url.endsWith(`/repos/${REPO}/issues`))).toEqual([]);
    expect(weekIssues(ADOPT_WEEK)).toEqual([filed.number]);

    await plans.dispose();
    await run.dispose();
  });

  it("POST /run only creates the list run under a manual delivery, and answers its id", async () => {
    await seedDefaultBranch();
    const weeklies = await trackAll("WEEKLY_WORKFLOW");
    const plans = await trackAll("PLAN_WORKFLOW", async (m) => {
      await m.mockStepResult({ name: "load-bump" }, { skip: "stopped by the test" });
    });

    const response = await exports.default.fetch("https://factory.test/run", {
      method: "POST",
      headers: { authorization: `Bearer ${env.FACTORY_RUN_TOKEN}` },
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { id: string };
    expect(body.id).toMatch(/^weekly--list-manual-\d+$/);
    const delivery = body.id.slice("weekly--list-".length);

    // The list run started one run in the one repository the factory serves.
    await waitForRunStatus("WEEKLY_WORKFLOW", body.id, "complete");
    const id = weeklyRunId(REPO, delivery);
    expect(await output(body.id)).toEqual({
      status: "listed",
      week: expect.any(String),
      runs: [{ repo: REPO, id }],
    });

    await waitForRunStatus("WEEKLY_WORKFLOW", id, "complete");
    const result = await output(id);
    expect(result.status).toBe("started");
    if (result.status !== "started") throw new Error("not started");
    expect(result.planRun).toMatch(new RegExp(`^bump-${result.issue}-manual-\\d+$`));

    await weeklies.dispose();
    await plans.dispose();
  });

  it("starts no run in a repository that turns the upgrade off", async () => {
    await seedDefaultBranch({ setup: "true", agents: { "bump-deps": false } });
    const list = await trackRun("WEEKLY_WORKFLOW", weeklyListRunId(OFF_WEEK));

    await cron(OFF_WEEK);
    await list.waitForStatus("complete");
    expect(await list.output()).toEqual({ status: "listed", week: OFF_WEEK, runs: [] });
    expect(writes()).toEqual([]);
    expect(weekIssues(OFF_WEEK)).toEqual([]);

    await list.dispose();
  });

  it("starts no run in a repository with no config", async () => {
    fakeGitHub().seedNoConfig();
    await seedDefaultBranch();
    const list = await trackRun("WEEKLY_WORKFLOW", weeklyListRunId(UNSERVED_WEEK));

    await cron(UNSERVED_WEEK);
    await list.waitForStatus("complete");
    expect(await list.output()).toEqual({ status: "listed", week: UNSERVED_WEEK, runs: [] });
    expect(writes()).toEqual([]);
    expect(weekIssues(UNSERVED_WEEK)).toEqual([]);

    await list.dispose();
  });

  it("files nothing when a repository's run finds the upgrade off", async () => {
    // The list run saw the upgrade on; the repository's own run reads the switch again and stops.
    await seedDefaultBranch({ setup: "true", agents: { "bump-deps": false } });
    const delivery = "off-again";
    const run = await trackRun("WEEKLY_WORKFLOW", weeklyRunId(REPO, delivery));
    await env.WEEKLY_WORKFLOW.create({
      id: weeklyRunId(REPO, delivery),
      params: { repo: REPO, week: OFF_WEEK, deliveryId: delivery },
    });
    await run.waitForStatus("complete");
    expect(await run.output()).toEqual({ status: "off", repo: REPO, week: OFF_WEEK });
    expect(writes()).toEqual([]);

    await run.dispose();
  });
});
