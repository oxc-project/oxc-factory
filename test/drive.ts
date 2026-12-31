/** Sets up a pretend repository and lets the factory work on it until nothing moves. */
import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { afterAll, beforeAll } from "vite-plus/test";
import type { Overview } from "../src/core/repo.ts";
import { DEFAULT_SETTINGS, type Settings } from "../src/core/settings.ts";
import { repoStub } from "../src/core/stubs.ts";
import type { Item, Task, TriageReport } from "../src/core/types.ts";
import { world } from "./fakes/world.ts";

/** Retries wait in production. Here they do not. */
export function fastRetries(): void {
  let workflows: Awaited<ReturnType<typeof introspectWorkflow>>;
  beforeAll(async () => {
    workflows = await introspectWorkflow(env.RUN_WORKFLOW);
    await workflows.modifyAll(async (m) => {
      await m.disableRetryDelays();
    });
  });
  afterAll(() => workflows.dispose());
}

export const task: Task = {
  title: "fix: crash on empty input",
  kind: "bug",
  brief: "It crashes on empty input.",
  paths: ["src/**", "test/**"],
  dependsOn: [],
  acceptance: ["Empty input prints nothing"],
};
export const triage: TriageReport = {
  kind: "bug",
  summary: "It crashes on empty input.",
  reproduced: true,
  evidence: "$ tool\npanic",
  cause: "src/a.ts:1",
  confidence: "high",
  labels: ["bug"],
  duplicateOf: null,
  goal: "",
  questions: [],
  size: "one-task",
  task,
};
export const check = {
  id: "empty",
  behavior: "Empty input prints nothing",
  script: "run-hidden-check",
};
export const built = {
  title: "fix: crash on empty input",
  summary: "It read past the end.",
  testCommand: "run-the-test",
  testFiles: ["test/a.test.ts"],
  blocked: "",
};

let count = 0;
export async function factory(settings: Partial<Settings> = {}) {
  const repo = `acme/web-${++count}-${crypto.randomUUID().slice(0, 6)}`;
  const w = world(repo);
  const stub = repoStub(env, repo);
  w.github.files.set(
    ".agents/factory.json",
    JSON.stringify({
      setup: "install",
      check: "run-full-check",
      labels: ["bug"],
      protected: ["secret/**"],
    }),
  );
  w.github.files.set(".agents/goals.md", "# Goals\n\n- Support YAML input.\n");
  w.github.changed = [{ filename: "src/a.ts", changes: 4, patch: "@@ -1 +1,2 @@\n a\n+b" }];

  // A sandbox where a fix is made: the change is two files, and its test fails without it.
  const tests = [0, 1];
  let hidden = 0;
  w.sandbox
    .on(/^git write-tree/, { out: "tree-1\n" })
    .on(/^git merge-base/, { out: "main-1\n" })
    .on(/^git diff --name-only/, { out: "src/a.ts\0test/a.test.ts\0" })
    .on(/^git diff --raw/, {
      out: `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0src/a.ts\0`,
    })
    .on(/^git diff --numstat/, { out: "3\t1\tsrc/a.ts\n" })
    .on(/git cat-file blob/, { out: btoa("fixed") })
    .on(/run-the-test/, () => ({
      code: tests[0] === 0 ? (tests.push(tests.shift()!), 0) : (tests.push(tests.shift()!), 1),
    }))
    // The hidden check fails on the old code and passes on the new.
    .on(/pipefail -c run-hidden-check/, () => ({ code: hidden++ === 0 ? 1 : 0 }));
  w.reports = {
    triage: [triage],
    verify: [{ checks: [check], verdicts: [] }],
    build: [built],
    review: [{ assessment: "Read it and ran it.", findings: [] }],
  };

  const merge = { bug: "proven", feature: "proven", chore: "proven" };
  await stub.saveSettings(
    { ...DEFAULT_SETTINGS, level: 3, merge, scout: false, ...settings },
    "test",
  );
  await stub.tick();

  const settle = async (): Promise<Overview> => {
    let before = "";
    for (let i = 0; i < 60; i++) {
      await stub.tick();
      for (let wait = 0; wait < 400; wait++) {
        if (!(await stub.overview()).runs.some((run) => run.status === "running")) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const overview = await stub.overview();
      const now = JSON.stringify([overview.items, overview.runs, overview.settings]);
      if (now === before) return overview;
      before = now;
    }
    throw new Error(
      `It never settled: ${JSON.stringify((await stub.overview()).events.slice(0, 20), null, 1)}`,
    );
  };
  await settle();
  return { repo, stub, settle, ...w, world: w };
}

export const find = (overview: Overview, id: string): Item => {
  const item = overview.items.find((each) => each.id === id);
  if (!item) throw new Error(`No ${id} in ${overview.items.map((each) => each.id).join(", ")}`);
  return item;
};
