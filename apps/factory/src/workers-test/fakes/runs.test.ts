/**
 * The driver's self-check: `startRun()` starts a real factory Workflow the way production does —
 * through its Agent's `runWorkflow()`, not through the Workflow binding's `create()` — and its
 * steps then run against the fakes. A GitHub call made from inside a Workflow step is answered and
 * recorded by the fake GitHub, the sandbox's `prepare()` runs against the fake container, and the
 * handle's waits, error and termination work.
 *
 * The Workflow is bump-deps': it is the factory's shortest path from a start to a step that calls
 * GitHub, so nothing here scripts a model turn.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../../policy.ts";
import { fakeSandbox } from "./container.ts";
import { fakeGitHub } from "./github.ts";
import { reset, setupFakes, startRun, teardownFakes } from "./runs.ts";

const ID = "bump-2026-01-01";
const DATE = "2026-01-01";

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
    const run = await startRun({
      workflow: "BUMP_WORKFLOW",
      agent: { binding: "BUMP_AGENT", name: "bump" },
      id: ID,
      params: { date: DATE },
    });

    await run.waitForStatus("running");
    // The prepare step clones through the agent's sandbox: the fake container answered it.
    expect(await run.step("prepare")).toEqual({ headSha: head, baseSha: head });
    expect(fakeSandbox().starts).toHaveLength(1);
    expect(fakeSandbox().ran("vp install")).toHaveLength(1);
    // The policy is read with GitHub from inside a Workflow step, and the fake answered it.
    expect(await run.step("read-policy")).toEqual(NO_POLICY);
    const requests = fakeGitHub().requests;
    expect(requests).toContainEqual({
      method: "GET",
      url: expect.stringContaining(`/contents/.agents%2Fpolicy.json?ref=${head}`),
    });
    // The App's installation token was minted for those calls, as production mints it.
    expect(requests.some((request) => request.url.endsWith("/access_tokens"))).toBe(true);

    await run.terminate();
    await run.waitForStatus("terminated");
    await run.dispose();
  });

  it("reports a run's own failure: an invalid policy fails its step", async () => {
    const github = fakeGitHub();
    const policyHead = await github.seedCommit({
      message: "Write an invalid policy",
      files: { ".agents/policy.json": '{"paths": []}' },
    });
    github.seedBranch("main", policyHead);
    fakeSandbox().scriptPrepare({ headSha: policyHead });

    const run = await startRun({
      workflow: "BUMP_WORKFLOW",
      agent: { binding: "BUMP_AGENT", name: "bump-invalid-policy" },
      id: `${ID}-invalid-policy`,
      params: { date: DATE },
    });

    await run.waitForStatus("errored");
    // The run ended on the step the fake answered: the policy the repository wrote is invalid.
    expect(
      fakeGitHub().requests.some((request) => request.url.includes(".agents%2Fpolicy.json")),
    ).toBe(true);
    expect((await run.error()).message).toContain("NonRetryableError");
    // An ended run is not terminated again.
    await run.terminate();
    await run.dispose();
  });
});
