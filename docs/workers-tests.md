# Workers-runtime tests

`apps/factory` has two test groups. The Node unit tests beside the code check pure modules; the Workers-runtime tests in `apps/factory/src/workers-test/` load the production Worker in workerd and drive it there: its Workflows, its Durable Objects, its bindings and its entrypoint. GitHub, the Workers AI model and the sandbox container are faked, so a run needs no account, no token, no Docker and no network.

They exist because a wiring bug can pass every pure test. `trackSteps()` (`apps/factory/src/plan/track-steps.ts`) once called a Workflows `step` member through `Function.prototype.apply`, and a `step` is an RPC stub: the run failed on its first `step.do` — `The RPC receiver does not implement the method "apply"` — after it had deployed. A Node test can only simulate that stub; in workerd the steps are the real ones, so `src/workers-test/workflows/plan.test.ts` fails if the bug comes back.

## Running them

- `vp run factory#test` runs both groups, as `apps/factory`'s `test` script does: `vp test` for the Node tests, then `vp test --config vitest.workers.config.ts --no-fsModuleCache` for the Workers-runtime ones.
- `cd apps/factory && vp test --config vitest.workers.config.ts --no-fsModuleCache` runs only the Workers-runtime group; add a file path to run one file. The flag is not optional: with workerd's filesystem module cache on, the group fails on a small machine, which is why the `test` script carries it (here, without it, 7 of the 10 files error with `Worker exited unexpectedly during started state`, `Engine was never started` or `instance.not_found`).
- `vp run ready` runs both groups, because it runs every app's `test` script (`vp run -r test`). CI runs the same command, so a broken Workflow or Durable Object fails the required check.

The first request into a freshly booted workerd compiles the whole Worker, which takes seconds: a test file takes several seconds to start, and the group takes a couple of minutes.

## The config

`apps/factory/vitest.workers.config.ts` is the second Vitest config. It adds `cloudflareTest()` from `@cloudflare/vitest-plugin`, pointing at `src/workers-test/cloudflare.config.ts`, includes `src/workers-test/**/*.test.ts`, and raises the test timeout to 30 seconds for that first-request compile. `apps/factory/vite.config.ts` keeps every other `*.test.ts` in Node: it leaves the Workers plugin out in test mode and excludes `src/workers-test/**`.

`src/workers-test/cloudflare.config.ts` is a test-only Cloudflare config (`cf/config`), not the deployed one: the deployment is the Void app `apps/agents` (`void.config.ts`), which registers the same code. It declares the production Worker under the same name (`factory`), with the same export and binding names — the agent and Workflow bindings, the repository bindings, the six secrets as fake text — and these differences:

- The six sandbox agent Durable Objects are declared without containers. The plugin runs a container-backed Durable Object only with a local Docker engine, and the factory's sandbox and CI have none.
- It binds no `AI`, so the model calls go to the Workers AI REST path with the fake `AI_GATEWAY_ACCOUNT_ID` and `AI_GATEWAY_API_TOKEN` (`aiAccess()` in `src/model.ts`), which the fake model answers.
- It registers no Void sandbox (`useVoidSandboxes()`), so the agents take the container path, whose accessor the tests fake. `VoidSandbox` has Node unit tests of its own (`src/void-sandbox.test.ts`).
- The entrypoint is `src/workers-test/worker.ts`, which re-exports the production `src/index.ts` (the default export, the Workflows, `RebaseQueueAgent`, `SnapshotRegistry`) and subclasses each of the six agent classes to override only `SandboxAgent`'s `container` accessor. That accessor is the single read of `this.ctx.container`, and here it returns the fake sandbox, so the production `prepare()`, command and snapshot paths run unchanged.

Triggers and observability are left out: the tests call the entrypoint themselves, through `exports.default.fetch()` from `cloudflare:workers`.

## Writing one

A Workers-runtime test looks like any other test, except that it starts the fakes and drives a run:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { reset, setupFakes, startRun, teardownFakes } from "../fakes/runs.ts";

describe("the plan Workflow", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(reset);

  it("writes its board", async () => {
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    const head = await github.seedCommit({
      message: "Seed the repository",
      files: { "AGENTS.md": "# Agents\n" },
    });
    github.seedBranch("main", head);
    fakeSandbox().scriptPrepare({ headSha: head });

    const run = await startRun({
      workflow: "WORKFLOW_PLAN",
      agent: { binding: "PLAN_AGENT", name: "oxc-project/oxc-factory#7" },
      id: "plan-7-delivery-1",
      params: { issue: 7, kind: "plan", deliveryId: "delivery-1", labeler: "maintainer" },
    });
    try {
      expect(await run.step("load-direction")).toMatchObject({
        direction: { title: "A direction" },
        boardTip: null,
      });
      await run.waitForStatus("complete");
    } finally {
      await run.dispose();
    }
  });
});
```

- `setupFakes()` starts the network and registers the fakes' handlers; it also generates the App's throwaway RSA key and writes it into the `FACTORY_APP_PRIVATE_KEY` binding, so no key material is committed. Call it in `beforeAll`, `teardownFakes()` in `afterAll`, and `reset()` in `beforeEach`.
- `startRun()` starts a run the way production does, through the Agent's `runWorkflow()` (`src/run-queue.ts`), on the real Workflow binding. Never call the binding's own `create()`: every factory Workflow is an `AgentWorkflow`, which only runs with `__agentName`, `__agentBinding` and `__workflowName` in its params and reports back to the Agent under that name; going through the Agent also tracks the run in its queue, as production does.
- The `id` is the instance id production derives from the trigger (`planRunId()`, `rebaseRunId()`), so the test can introspect the run before it exists.

`startRun()` and `trackRun()` return a `RunHandle`: `step(name, index)` waits for the `index`th step of that name (1-based) and returns its result; `waitForStatus(status)`, `output()`, `error()` and `terminate()` read the instance; `dispose()` releases the introspector and must run at the end of every test that opened one.

Use `trackRun(workflow, id)` for a run production starts itself, where the test only posts a delivery or calls a queue (`src/workers-test/queues/`, `src/workers-test/webhook/`), and `trackAll(workflow)` when the id is not known first.

### Scripting a run

The driver already disables sleeps and retry delays, so a run that would wait minutes finishes in the test. For a step you do not want to run, script it in `modify`:

```ts
const run = await startRun({
  workflow: "WORKFLOW_PLAN",
  agent: { binding: "PLAN_AGENT", name: "oxc-project/oxc-factory#7" },
  id: "plan-7-delivery-1",
  params: trigger,
  modify: async (m) => {
    // A step's own result, instead of running it; mockStepError() and forceStepTimeout() do the
    // same for a failure, and mockEvent() answers a step.waitForEvent().
    await m.mockStepResult({ name: "publish-board" }, { revision: "abc123" });
  },
});
```

Prefer letting the step run against the fakes: what the tests are for is the production wiring, so a mocked step hides exactly what they should show. The plan and bump-deps tests mock nothing; the build test mocks only load-task (the approved board it reads) and the steps whose `advance`s would start plan runs that outlive it.

### Seeding the fakes

- GitHub (`fakes/github.ts`) is an in-memory repository: `seedRepository()`, `seedCommit()`, `seedBranch()`, `seedIssue()`, `seedPullRequest()`, `seedPermission()`, and reads like `branchTip()`, `fileOn()` and `pullRequest()`. `hold(method, path)` parks the next such request until the test calls `release()` (`reached()` waits for it to arrive): the queue tests hold a run's first read to keep it active for exactly as long as they need, instead of waiting on a retry's backoff. The factory's own writes — comments, labels, blobs, trees, commits, ref moves, merges — land in it, so a later step or a later run reads what an earlier one wrote. `requests` lists every call the factory made, oldest first, for a test that checks what a step asked GitHub for.
- The model (`fakes/model.ts`) answers both the Workers AI REST path and the AI Gateway in the AI SDK's wire format. `answer({ text })` or `answer({ toolCalls: [{ name, args }] })` scripts one answer; `when` limits it to calls whose last user message contains a text, `times` to a number of calls, and `requests` records what the model was asked.
- The sandbox (`fakes/container.ts`) implements the `Container` surface `SandboxAgent` uses: `scriptPrepare({ headSha })` answers the bootstrap and the clone, `script()` and `also()` add command answers (a substring or regular expression of the argv, with scripted stdout, stderr and exit code), and `commands`, `starts`, `snapshots` and `destroys` record what the production code did.
- The network (`fakes/network.ts`) is one MSW network: `setupNetwork()` from `@msw/cloudflare` patches the isolate's `fetch`, and the Worker, its Durable Objects and the tests share the isolate, so a handler answers a call made from any of them. `cloudflare:test` no longer exports `fetchMock`; to fake another host, register its handler in `setupFakes()`, not per test.

## Isolation

- Durable Object storage is the file's, not the test's: each file starts empty, but what one test writes, an agent's tracked runs included, is still there in the next. A test works only on what is its own: the queue tests give each test its own issue, `workflows/fix-retry.test.ts` seeds each test its own board revision (a build run's id names it, and a fake commit's time is only the second), and `queues/rebase-queue.test.ts` clears its one queue first. Workflow instances outlive a test too: a test that starts a run which may outlive it terminates the run in `afterEach` (`terminateRun()` in `queues/support.ts`).
- The fakes live on `globalThis`, so the test file and the Worker bundle share one fake even when they are loaded as separate module graphs. They are per isolate, and Vitest isolates each test file: `reset()` in `beforeEach` keeps a file's tests independent, and one file's fakes never reach another's.
- The introspector is per instance. `dispose()` it at the end of the test, or use `await using`.

## What the runtime does not allow

- **No Docker.** Do not declare a container-backed Durable Object in the test config; the plugin needs a local Docker engine for one. The six agent classes therefore run with `container` overridden to the fake sandbox, and a test that needs a real container cannot run here.
- **No network.** Only the fakes' handlers answer; anything else fails. Do not reach a real GitHub, a real model or the website.
- **One isolate, many requests.** The test, the Worker's Durable Objects and its Workflow steps share one isolate, each in its own request, as production's do. A promise or timer one request leaves in shared state is dead to the others once that request ends: a run torn down mid-call (a test's `afterEach` terminating it) once left `@octokit/auth-app`'s isolate-wide in-flight token request and `@octokit/plugin-throttling`'s isolate-wide limiters stuck, and every later run in the file hung on its first GitHub call. The factory's clients now share no such state (`src/github.ts`); `queues/run-queue.test.ts` checks that one run's call in flight never stalls another's. For the same reason the test and a held call signal each other through flags, not promises (`hold()`).
- **`cloudflare:workflows`.** A Workers-runtime test may import a `workflow.ts`; a Node unit test cannot. Logic a Workflow needs that deserves a unit test belongs in a separate module, which is why the factory keeps `track-steps.ts`, `board.ts` and `schedule.ts` out of the Workflow files.

## Which group

- A Node unit test (`*.test.ts` next to the module) for pure logic: parsing, validation, rendering, a decision function. It starts in milliseconds and needs no Worker.
- A Workers-runtime test (`src/workers-test/`) for anything that meets the runtime: a Workflow's steps and their wiring, a Durable Object's storage, alarms or queue, a binding's name or type, the Worker entry and its routes. If the code under test imports `cloudflare:workflows`, `cloudflare:workers` or a binding, it belongs here.

The existing tests are the examples: `workflows/plan.test.ts` (a full plan run, and F6), `workflows/second.test.ts` (bump-deps' run and its pull request), `workflows/build.test.ts` (how a build turn's end reaches the attempt's outcome), `workflows/triage.test.ts` (a confirmed bug's triage run handing it to the plan agent, whose run writes the board), `workflows/fix-command.test.ts` (a writer's `/fix` from the signed delivery through review's hand-over to the build's writer round), `queues/` (the plan queue and the rebase queue), `webhook/` (signed deliveries into `POST /webhook`), `fakes/*.test.ts` (the fakes themselves, driven directly) and `smoke.test.ts` (the entrypoint and a Durable Object binding).
