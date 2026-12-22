---
name: workers-test
description: Write a Workers-runtime test in apps/factory/src/workers-test/: drive a real Workflow or Durable Object in workerd against the fakes, then run it with vp test --config vitest.workers.config.ts. Use one for wiring that a Node unit test cannot reach.
---

# Workers-runtime tests

`apps/factory` has two test groups. A `*.test.ts` beside its module is a Node unit test for pure
logic. A test in `apps/factory/src/workers-test/` loads the production Worker in workerd and drives
it: a Workflow's steps, a Durable Object's storage or queue, a binding's name and type, the
Worker's entry. GitHub, the Workers AI model and the sandbox container are faked, so it needs no
account, no token, no Docker and no network.

Write one when the code under test imports `cloudflare:workflows`, `cloudflare:workers` or a
binding: a Node test can only simulate those, and a wiring bug passes every pure test. Everything
else is a unit test beside its module.

## The file

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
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
      expect(await run.step("load-direction")).toBeDefined();
    } finally {
      await run.dispose();
    }
  });
});
```

- `setupFakes()` in `beforeAll`, `reset()` in `beforeEach` and `teardownFakes()` in `afterAll` are
  the fakes' lifecycle: the network and its handlers, and the throwaway App key.
- `startRun()` starts a run the way production does, through its Agent and on the real Workflow
  binding. Never call the binding's own `create()`: every factory Workflow only runs as an
  `AgentWorkflow`, which reports back to the Agent that started it.
- `trackRun(workflow, id)` opens the same introspection for a run production starts itself, such as
  a queue's or a webhook's; `trackAll(workflow)` when the test cannot know the id first.
- `seedRepository()`, `seedCommit()` and `seedBranch()` seed the fake GitHub, which also keeps what
  the factory writes. `scriptPrepare({ headSha })` answers the sandbox's bootstrap and clone, and
  `also([...])` adds command answers for the rest of the run.
- A Durable Object: reach it through its binding and call it, as `smoke.test.ts` does with
  `env.SNAPSHOT_REGISTRY`. A queue is a Durable Object too, and it starts its run itself, so
  `trackRun()` that run and wait for its status.
- Durable Object storage belongs to the file, not the test: what one test writes is still there in
  the next. Work only on what the test seeded itself, and give each test its own issue.
- A test that opens a run disposes it, or terminates it, at the end: a Workflow instance outlives
  the test that started it.

## Running them

`cd apps/factory && vp test --config vitest.workers.config.ts --no-fsModuleCache` runs the group;
add a file path to run one file. `vp run ready` runs the group with the Node tests, as CI does, so
a broken Workflow or Durable Object fails the required check.
