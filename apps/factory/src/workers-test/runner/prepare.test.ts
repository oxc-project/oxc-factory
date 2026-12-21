/**
 * The runner backend's `prepare()` in workerd: a real agent Durable Object and the real
 * `RunnerCoordinator`, with GitHub answered by the fake's network and the relay played by this
 * file over the coordinator's socket protocol.
 *
 * What is covered here, and nowhere else: `prepare()` on the runner backend saves and restores no
 * tools or environment snapshot and starts no container, runs the same bootstrap, keeps the
 * environment's `env`, and moves the checkout its workflow mounted with exactly the git steps
 * `runnerCheckoutSteps()` returns — including the clone a missing checkout falls back to. The pure
 * function is unit-tested in Node (`src/sandbox-start.test.ts`); the container path's own prepare
 * is covered by `../fakes/container.test.ts`.
 *
 * The fake GitHub serves the repository's sandbox workflow, its relay tag and action, its branch
 * rules and its `factory-sandbox` environment, so the real workflow check passes before the one
 * dispatch.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { runnerCoordinator } from "../../agents.ts";
import { DEFAULT_CONFIG, environmentSnapshotName } from "../../environment.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import {
  RELAY_JTI_HEADER,
  RELAY_PATH,
  RELAY_RUN_HEADER,
  type RunnerCoordinator,
} from "../../runner/coordinator.ts";
import {
  RELAY_ACTION_PATH,
  SANDBOX_BRANCH,
  SANDBOX_ENVIRONMENT,
  SANDBOX_WORKFLOW_PATH,
} from "../../runner/template.ts";
import { runnerCheckoutSteps } from "../../sandbox-start.ts";
import { snapshotRegistry } from "../../snapshots.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";
import { REPO, seedRepository } from "../queues/support.ts";

/** The run this test prepares, as the prepare step names it. */
const RUN_ID = "run-t08";
/** The read-only clone token the prepare step mints for the run. */
const TOKEN = "ghs_runner_clone_token";
/** The commit the run's sandbox must hold, which the environment was read at. */
const COMMIT = "b".repeat(40);
/** The relay the workflow's last step runs, pinned at a tag of its own. */
const RELAY_SHA = "d".repeat(40);
/** The pull request's head, as the workflow read it, and the head it moved to afterwards. */
const PR_SHA = "2".repeat(40);
const MOVED_SHA = "3".repeat(40);
/** The agent the run belongs to: the test Worker's `PlanAgent`, whose container is the fake. */
const AGENT_NAME = `${REPO}#236/t08`;

/**
 * A workflow that passes every rule: one job on a fixed GitHub-hosted label, in the sandbox
 * environment, with the one allowlisted action — the relay, last, pinned at a relay tag.
 */
const WORKFLOW = `name: factory sandbox
on:
  workflow_dispatch:
permissions:
  id-token: write
jobs:
  sandbox:
    runs-on: ubuntu-24.04
    environment: ${SANDBOX_ENVIRONMENT}
    steps:
      - uses: ${REPO}/${RELAY_ACTION_PATH}@${RELAY_SHA}
`;

/** An action.yml with no post: and no nested uses:, as every allowlisted action must have. */
const CLEAN_ACTION_YML = `name: clean
runs:
  using: composite
  steps:
    - run: echo clean
`;

/**
 * The repository's config: the runner backend, an `env` that must still reach the sandbox, and a
 * `setup` that must never run — the runner's own steps took its place.
 */
const ENVIRONMENT = {
  ...DEFAULT_CONFIG,
  setup: "echo setup-ran",
  sandbox: { backend: "runner" as const, max_jobs: 2, start_timeout_ms: 30_000 },
  env: { SANDBOX_TEST: "1" },
};

/** An exec frame the coordinator sent the relay, as the relay read it. */
interface Frame {
  type: string;
  request_id: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  mask: string[];
}

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(AGENT_NAME);
}

/** The repository's coordinator, as the agent reaches it. */
function coordinator(): DurableObjectStub<RunnerCoordinator> {
  // The fake's repository is the one `seedRepository()` seeds, and its numeric id is always 1.
  return runnerCoordinator(env, "1");
}

/** Waits for `check` to hold, for at most `timeoutMs`. */
async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The condition did not hold in time.");
}

/** The relay's upgrade, as the coordinator receives it from `/sandbox` (t07's protocol). */
async function upgrade(runId: string): Promise<Response> {
  return await coordinator().fetch(
    new Request(`https://coordinator.test${RELAY_PATH}`, {
      headers: {
        upgrade: "websocket",
        [RELAY_RUN_HEADER]: runId,
        [RELAY_JTI_HEADER]: `jti-${runId}`,
      },
    }),
  );
}

/**
 * Seeds the repository the runner prepares: its sandbox workflow on both the default branch and
 * `factory/sandbox`, the relay action and tag the workflow is pinned at, the branch rules and the
 * deployment environment the workflow check reads.
 */
async function seedSandbox(): Promise<void> {
  const github = fakeGitHub();
  const main = await seedRepository();
  const withWorkflow = await github.seedCommit({
    message: "Add the sandbox workflow",
    parents: [main],
    files: { [SANDBOX_WORKFLOW_PATH]: WORKFLOW },
  });
  github.seedBranch("main", withWorkflow);
  const branch = await github.seedCommit({
    message: "The sandbox branch",
    parents: [withWorkflow],
    files: { [SANDBOX_WORKFLOW_PATH]: WORKFLOW },
  });
  github.seedBranch(SANDBOX_BRANCH, branch);
  await github.seedCommit({
    sha: RELAY_SHA,
    message: "The relay",
    files: { [`${RELAY_ACTION_PATH}/action.yml`]: CLEAN_ACTION_YML },
  });
  await github.seedTag("sandbox-relay-v1", RELAY_SHA);
  github.seedBranchRules(SANDBOX_BRANCH, [
    { type: "update" },
    { type: "deletion" },
    { type: "non_fast_forward" },
  ]);
  github.seedEnvironment(SANDBOX_ENVIRONMENT, {
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    policies: [{ name: SANDBOX_BRANCH, type: "branch" }],
  });
}

/**
 * Runs `prepare()` on the runner backend, and plays the relay while it runs: it dials back once
 * the dispatch is recorded, then answers each exec frame as the sandbox would.
 */
async function prepareOnRunner(
  options: {
    checkout?: boolean;
    /** The pull request the run prepares, and the head the workflow read for it. */
    pullRequest?: { number: number; sha: string };
    /** The head the pull request is at when prepare fetches it: `sha` unless it moved. */
    prHead?: string;
  } = {},
): Promise<{ prepared: { headSha: string; baseSha: string }; frames: Frame[] }> {
  const preparing = planAgent().prepare(REPO, RUN_ID, TOKEN, {
    environment: {
      environment: ENVIRONMENT,
      defaultBranch: "main",
      commit: COMMIT,
      cacheFiles: {},
    },
    ...(options.pullRequest === undefined ? {} : { pullRequest: options.pullRequest }),
  });

  // The workflow's job dials back once the dispatch is recorded.
  await waitFor(async () => fakeGitHub().dispatches.length > 0);
  const runId = String(fakeGitHub().dispatches[0]?.runId);
  await waitFor(async () => (await coordinator().pending(runId)).ok);
  const response = await upgrade(runId);
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error("the coordinator opened no socket");
  socket.accept();

  const frames: Frame[] = [];
  // What the checkout holds: the run's commit, until a pull request's checkout moves it.
  let head = COMMIT;
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Frame;
    if (frame.type !== "exec") return;
    frames.push(frame);
    const line = frame.argv.join(" ");
    // A mounted checkout the workflow made, unless the test says it is missing.
    const exitCode = line.includes("test -d /workspace/.git") && options.checkout === false ? 1 : 0;
    // A git revision: `HEAD`, where the checkout is, or the pull request's ref, which resolves
    // to the head the workflow read unless the test says the pull request moved.
    const pullRequestRef = /refs\/remotes\/origin\/pull\/\d+/.test(line);
    const stdout = line.includes("rev-parse --verify")
      ? `${pullRequestRef ? (options.prHead ?? options.pullRequest?.sha ?? COMMIT) : head}\n`
      : "";
    // A checkout moves the sandbox's HEAD to the commit it names.
    const checkedOut = /checkout .* ([0-9a-f]{40})$/.exec(line)?.[1];
    if (checkedOut !== undefined) head = checkedOut;
    socket.send(
      JSON.stringify({
        type: "exec_result",
        request_id: frame.request_id,
        exit_code: exitCode,
        stdout,
        stderr: "",
      }),
    );
  });

  try {
    return { prepared: await preparing, frames };
  } finally {
    socket.close(1000, "done");
  }
}

/** The frames that carried the clone token, as the pure function's requests carry it. */
function gitSteps(frames: readonly Frame[]): { argv: string[]; cwd: string; mask: string[] }[] {
  return frames
    .filter((frame) => frame.mask.length > 0)
    .map((frame) => ({ argv: frame.argv, cwd: frame.cwd, mask: frame.mask }));
}

describe("prepare() on the runner backend", () => {
  beforeAll(async () => {
    await setupFakes();
  });
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    await seedSandbox();
    // One object per repository, agent and registry serves every test: each starts empty.
    for (const stub of [coordinator(), planAgent(), snapshotRegistry(env)]) {
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.deleteAll();
      });
    }
  });

  it("saves and restores no snapshot, and runs the checkout's git steps with the token", async () => {
    const { prepared, frames } = await prepareOnRunner();

    // No container started, and no snapshot was taken: the runner has neither.
    expect(fakeSandbox().starts).toEqual([]);
    expect(fakeSandbox().snapshots).toEqual([]);
    // Nor is there a tools or environment snapshot in the registry, to restore next time.
    const registry = snapshotRegistry(env);
    expect(await registry.get("plan")).toBeNull();
    expect(await registry.get(environmentSnapshotName("plan", REPO))).toBeNull();
    expect(await registry.getBuildFailure(environmentSnapshotName("plan", REPO))).toBeNull();

    // The dispatch was the one fixed workflow, on the sandbox branch.
    expect(fakeGitHub().dispatches).toMatchObject([
      { file: "factory-sandbox.yml", ref: SANDBOX_BRANCH },
    ]);

    // The checkout was moved to the run's commit, and nothing else, through the clone token.
    const steps = runnerCheckoutSteps({ repo: REPO, commit: COMMIT, cloneToken: TOKEN });
    expect(gitSteps(frames)).toEqual(
      [...steps.move, ...steps.pullRequest, ...steps.pullRequestCheckout].map((step) => ({
        argv: step.argv,
        cwd: step.cwd,
        mask: step.mask,
      })),
    );
    // The token reaches git's environment only, and every request masks it and its header.
    const tokenFrames = frames.filter((frame) => frame.mask.length > 0);
    for (const frame of tokenFrames) {
      expect(frame.mask).toEqual(steps.move[0]?.mask);
      expect(frame.argv.join(" ")).not.toContain(TOKEN);
    }
    for (const [index, step] of [...steps.move, ...steps.pullRequest].entries()) {
      expect(tokenFrames[index]?.env).toMatchObject(step.env);
    }

    // The repository's `setup` is unused on the runner: its own steps took the environment's place.
    expect(frames.some((frame) => frame.argv.join(" ").includes("setup-ran"))).toBe(false);

    // The same bootstrap ran as in a container, with the runner's own checks in it.
    const bootstrap = frames.find((frame) => frame.argv[0] === "sh" && frame.argv[1] === "-c");
    expect(bootstrap?.cwd).toBe("/");
    expect(bootstrap?.argv[2]).toContain("apt-get install -qq --yes --no-install-recommends");
    expect(bootstrap?.argv[2]).toContain('if [ "$(id -u)" = "0" ]; then');
    expect(bootstrap?.argv[2]).toContain("the sandbox user cannot write");
    expect(bootstrap?.argv[2]).toContain("vp node --version");

    // The environment's `env` still applies, from the install on, and never to the bootstrap.
    const install = frames.find((frame) => frame.argv.join(" ") === "vp install");
    expect(install?.env).toMatchObject({ SANDBOX_TEST: "1", CI: "1" });
    expect(bootstrap?.env).not.toMatchObject({ SANDBOX_TEST: "1" });

    expect(prepared).toEqual({ headSha: COMMIT, baseSha: COMMIT });
  });

  it("clones the repository with the token when the workflow's checkout is missing", async () => {
    const { frames } = await prepareOnRunner({ checkout: false });

    const steps = runnerCheckoutSteps({ repo: REPO, commit: COMMIT, cloneToken: TOKEN });
    // A private repository's plain checkout cannot clone with `id-token: write` alone, so the
    // clone is prepare's own, and the checkout is moved afterwards like any other.
    expect(gitSteps(frames)).toEqual(
      [...steps.clone, ...steps.move, ...steps.pullRequest, ...steps.pullRequestCheckout].map(
        (step) => ({
          argv: step.argv,
          cwd: step.cwd,
          mask: step.mask,
        }),
      ),
    );
    expect(frames.some((frame) => frame.argv.includes("clone"))).toBe(true);
  });

  it("makes the change on the run's commit, not on the pull request's head", async () => {
    const { prepared, frames } = await prepareOnRunner({
      pullRequest: { number: 7, sha: PR_SHA },
    });

    // The base is the commit the change is made on, which the pull request's head is not.
    expect(prepared).toEqual({ headSha: PR_SHA, baseSha: COMMIT });

    // The pull request's head is fetched, then checked out, through the clone token.
    const steps = runnerCheckoutSteps({
      repo: REPO,
      commit: COMMIT,
      pullRequest: { number: 7, sha: PR_SHA },
      cloneToken: TOKEN,
    });
    expect(gitSteps(frames)).toEqual(
      [...steps.move, ...steps.pullRequest, ...steps.pullRequestCheckout].map((step) => ({
        argv: step.argv,
        cwd: step.cwd,
        mask: step.mask,
      })),
    );
  });

  it("fails before it checks out a pull request that moved since the workflow read it", async () => {
    const preparing = prepareOnRunner({
      pullRequest: { number: 7, sha: PR_SHA },
      prHead: MOVED_SHA,
    });

    await expect(preparing).rejects.toThrow(
      `Pull request #7 is now at ${MOVED_SHA}, not ${PR_SHA}.`,
    );
  });
});
