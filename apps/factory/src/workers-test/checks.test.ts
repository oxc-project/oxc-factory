/**
 * The base checks reader and the red-main record in workerd: `readBaseChecks()`
 * (`src/filing/checks.ts`) against the fake GitHub's settable check runs, commit statuses, branch
 * protection and rulesets, and `FilingAgent`'s record API (`src/filing/agent.ts`) against its real
 * storage. The rules themselves are unit-tested in Node (`src/filing/checks.test.ts` and
 * `src/filing/main.test.ts`); what is tested here is the live read and the stored record.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { filingAgent } from "../agents.ts";
import type { FilingAgent } from "../filing/agent.ts";
import { readBaseChecks } from "../filing/checks.ts";
import { RELEASE_GREEN_SWEEPS } from "../filing/main.ts";
import { appCredentials, connectApp, parseRepo } from "../github.ts";
import type { PlanAgent } from "../plan/agent.ts";
import { fakeGitHub } from "./fakes/github.ts";
import { reset, setupFakes, teardownFakes } from "./fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const OTHER = "b".repeat(40);
let head = "";

/** The repository's filing records, as a step and the sweep reach them. */
function filing(): DurableObjectStub<FilingAgent> {
  return filingAgent(env, REPO);
}

/**
 * Runs `work` inside a Durable Object's context, where Octokit's I/O is allowed, with the App's
 * own client as a step connects it.
 */
async function asStep<T>(work: (github: Awaited<ReturnType<typeof connectApp>>) => Promise<T>) {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  const host = namespace.getByName(`${REPO}#checks`);
  return await runInDurableObject(host, async () => {
    const app = await connectApp(appCredentials(env), parseRepo(REPO));
    return await work(app);
  });
}

/** The default branch's required checks, and the checks on its head. */
function requireCheck(name: string): void {
  fakeGitHub().seedBranchProtection("main", {
    required_status_checks: { enforcement_level: "everyone", contexts: [name] },
  });
}

describe("the base checks reader", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    head = await github.seedCommit({ message: "Seed the repository" });
    github.seedBranch("main", head);
  });

  it("reads a passing required check as green", async () => {
    requireCheck("ci");
    fakeGitHub().seedCheckRun({ sha: head, name: "ci", conclusion: "success" });
    const checks = await asStep(({ github }) =>
      readBaseChecks(github, parseRepo(REPO), "main", head),
    );
    expect(checks).toEqual({ head, sha: head, state: "green" });
  });

  it("reads a failed required check as red, and a red commit status too", async () => {
    requireCheck("ci");
    fakeGitHub().seedCheckRun({ sha: head, name: "ci", conclusion: "failure" });
    expect(
      await asStep(({ github }) => readBaseChecks(github, parseRepo(REPO), "main", head)),
    ).toMatchObject({ state: "red" });

    // A commit status of the required check's name, red: the base is red too.
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    head = await github.seedCommit({ message: "Seed the repository" });
    github.seedBranch("main", head);
    requireCheck("ci");
    github.seedCommitStatus({ sha: head, context: "ci", state: "error" });
    expect(
      await asStep(({ github }) => readBaseChecks(github, parseRepo(REPO), "main", head)),
    ).toMatchObject({ state: "red" });
  });

  it("reads a pending or missing required check as unknown", async () => {
    requireCheck("ci");
    fakeGitHub().seedCheckRun({ sha: head, name: "ci", status: "in_progress" });
    expect(
      await asStep(({ github }) => readBaseChecks(github, parseRepo(REPO), "main", head)),
    ).toMatchObject({ state: "unknown" });

    // The required check has no run and no status on the head at all.
    fakeGitHub().seedCheckRun({ sha: head, name: "ci", conclusion: "success" });
    fakeGitHub().seedBranchRules("main", [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "docs" }] },
      },
    ]);
    expect(
      await asStep(({ github }) => readBaseChecks(github, parseRepo(REPO), "main", head)),
    ).toMatchObject({ state: "unknown" });
  });

  it("judges every check on the head when the branch requires none", async () => {
    fakeGitHub().seedCheckRun({ sha: head, name: "ci", conclusion: "success" });
    expect(
      await asStep(({ github }) => readBaseChecks(github, parseRepo(REPO), "main", head)),
    ).toMatchObject({ state: "green" });

    fakeGitHub().seedCommitStatus({ sha: head, context: "deploy", state: "failure" });
    expect(
      await asStep(({ github }) => readBaseChecks(github, parseRepo(REPO), "main", head)),
    ).toMatchObject({ state: "red" });
  });

  it("throws a rate-limited read rather than reading it as unknown", async () => {
    // GitHub's rate limit, whose reset has passed: Octokit's throttling retries it at once, so the
    // test seeds it twice for the second answer, the one the reader sees, to throw.
    const headers = {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor((Date.now() - 60_000) / 1000)),
    };
    fakeGitHub()
      .failNext("GET", "/branches/main", 403, { headers, message: "API rate limit exceeded" })
      .failNext("GET", "/branches/main", 403, { headers, message: "API rate limit exceeded" });
    await expect(
      asStep(({ github }) => readBaseChecks(github, parseRepo(REPO), "main", head)),
    ).rejects.toThrow();
  });
});

describe("the red-main record", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    head = await fakeGitHub()
      .seedRepository({ owner: "oxc-project", repo: "oxc-factory" })
      .seedCommit({ message: "Seed the repository" });
    fakeGitHub().seedBranch("main", head);
    await runInDurableObject(filing(), async (_agent, state) => {
      await state.storage.deleteAll();
    });
  });

  it("records a head read as red, green or unknown, and answers the hold", async () => {
    expect(await filing().mainHeld()).toBe(false);
    const red = await filing().recordMain({
      head,
      sha: head,
      state: "red",
      reader: "advance",
      now: NOW,
    });
    expect(red).toMatchObject({ state: "red", reader: "advance", held: true });
    expect(await filing().mainHeld()).toBe(true);
    expect(await filing().main()).toMatchObject({ sha: head, state: "red", reader: "advance" });

    const unknown = await filing().recordMain({
      head,
      sha: head,
      state: "unknown",
      reader: "sweep",
      now: NOW + 60_000,
    });
    expect(unknown).toMatchObject({
      state: "unknown",
      reader: "sweep",
      greenSweeps: 0,
      held: true,
    });
    expect(await filing().mainHeld()).toBe(true);
  });

  it("releases the hold after two green sweeps, and only on the sweep's green reads", async () => {
    const green = (reader: "sweep" | "advance", now: number) => ({
      head,
      sha: head,
      state: "green" as const,
      reader,
      now,
    });
    await filing().recordMain({ head, sha: head, state: "red", reader: "sweep", now: NOW });
    await filing().recordMain(green("sweep", NOW + 60_000));
    expect(await filing().mainHeld()).toBe(true);
    // A green read from an advance never ends the hold, nor counts toward the release.
    await filing().recordMain(green("advance", NOW + 120_000));
    expect(await filing().mainHeld()).toBe(true);
    await filing().recordMain(green("advance", NOW + 180_000));
    expect(await filing().mainHeld()).toBe(true);
    await filing().recordMain(green("sweep", NOW + 240_000));
    expect(await filing().mainHeld()).toBe(false);
    expect(RELEASE_GREEN_SWEEPS).toBe(2);
  });

  it("starts the count over on an unknown read, and starts the hold again on a red one", async () => {
    const read = (state: "red" | "green" | "unknown", now: number) => ({
      head,
      sha: head,
      state,
      reader: "sweep" as const,
      now,
    });
    await filing().recordMain(read("red", NOW));
    await filing().recordMain(read("green", NOW + 60_000));
    await filing().recordMain(read("unknown", NOW + 120_000));
    expect(await filing().main()).toMatchObject({ greenSweeps: 0, held: true });
    await filing().recordMain(read("green", NOW + 180_000));
    await filing().recordMain(read("green", NOW + 240_000));
    expect(await filing().mainHeld()).toBe(false);

    await filing().recordMain(read("red", NOW + 300_000));
    expect(await filing().mainHeld()).toBe(true);
  });

  it("ignores a read of a commit that is not the default branch's head", async () => {
    await filing().recordMain({
      head,
      sha: head,
      state: "red",
      reader: "sweep",
      now: NOW,
    });
    const stale = await filing().recordMain({
      head,
      sha: OTHER,
      state: "green",
      reader: "advance",
      now: NOW + 60_000,
    });
    expect(stale).toMatchObject({ sha: head, state: "red", held: true });
    expect(await filing().mainHeld()).toBe(true);
  });
});
