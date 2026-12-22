/**
 * The driver's self-check: `startRun()` starts a real factory Workflow the way production does —
 * through its Agent's `runWorkflow()`, not through the Workflow binding's `create()` — and its
 * steps then run against the fakes. A GitHub call made from inside a Workflow step is answered and
 * recorded by the fake GitHub, the sandbox's `prepare()` runs against the fake container, and the
 * handle's waits, error and termination work.
 *
 * The Workflow is triage's: its load-issue step calls GitHub and its prepare step starts the
 * sandbox before any model turn, so nothing here scripts one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { STATE_LABELS } from "../../triage/labels.ts";
import { triageRunId, type Trigger } from "../../triage/webhook.ts";
import { fakeSandbox } from "./container.ts";
import { fakeGitHub } from "./github.ts";
import { reset, setupFakes, startRun, teardownFakes } from "./runs.ts";

const REPO = "oxc-project/oxc-factory";
const ISSUE = 7;

/** The issue's opening, as the webhook routes it. */
function opened(issue: number, deliveryId: string): Trigger {
  return { issue, kind: "opened", deliveryId };
}

describe("the run driver", () => {
  let head = "";
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    head = await github.seedCommit({
      message: "Seed the repository",
      files: { "AGENTS.md": "# Agents\n" },
    });
    github.seedBranch("main", head);
    fakeSandbox().scriptPrepare({ headSha: head });
  });

  it("starts a run through its Agent, whose steps answer from the fakes", async () => {
    // The fake's default config (`{"setup": "true"}`) switches triage on, so the run goes on.
    fakeGitHub().seedIssue({ number: ISSUE, title: "A bug", body: "It breaks.", user: "reporter" });
    const trigger = opened(ISSUE, "delivery-1");
    const run = await startRun({
      workflow: "TRIAGE_WORKFLOW",
      agent: { binding: "TRIAGE_AGENT", name: `${REPO}#${ISSUE}` },
      id: triageRunId(trigger),
      params: trigger,
    });

    await run.waitForStatus("running");
    // The issue is read and labeled with GitHub from inside a Workflow step, and the fake answered.
    expect(await run.step("load-issue")).toMatchObject({ since: expect.any(String) });
    expect(
      fakeGitHub()
        .issue(ISSUE)
        ?.labels.map((label) => label.name),
    ).toContain(STATE_LABELS.inProgress.name);
    // The prepare step clones through the agent's sandbox: the fake container answered it.
    expect(await run.step("prepare")).toMatchObject({ headSha: head });
    // The config makes prepare build its environment in a sandbox of its own first; the run's
    // own sandbox is the one start left.
    const builds = fakeSandbox().snapshots.filter((taken) => taken.name?.includes(":env:")).length;
    expect(fakeSandbox().starts.length - builds).toBe(1);
    const requests = fakeGitHub().requests;
    expect(requests).toContainEqual({
      method: "GET",
      url: expect.stringContaining(`/issues/${ISSUE}`),
    });
    // The App's installation token was minted for those calls, as production mints it.
    expect(requests.some((request) => request.url.endsWith("/access_tokens"))).toBe(true);

    await run.terminate();
    await run.waitForStatus("terminated");
    await run.dispose();
  });

  it("reports a run's own failure: an issue GitHub does not have fails its step", async () => {
    const missing = ISSUE + 1;
    const trigger = opened(missing, "delivery-2");
    const run = await startRun({
      workflow: "TRIAGE_WORKFLOW",
      agent: { binding: "TRIAGE_AGENT", name: `${REPO}#${missing}` },
      id: triageRunId(trigger),
      params: trigger,
    });

    await run.waitForStatus("errored");
    // The run ended on the step the fake answered: the issue it was asked about is not there.
    expect(
      fakeGitHub().requests.some((request) => request.url.includes(`/issues/${missing}`)),
    ).toBe(true);
    expect((await run.error()).message).toContain("Not Found");
    // An ended run is not terminated again.
    await run.terminate();
    await run.dispose();
  });
});
