import { describe, expect, it, vi } from "vite-plus/test";
import { createBuilder } from "./builder.ts";
import type { BuildTrigger } from "./trigger.ts";

// The agents package imports the Workers runtime, which these Node tests do not run in: the
// scheduler's hand-over only needs a stub for the named agent it asks the namespace for.
vi.mock("agents", () => ({
  getAgentByName: async (namespace: DurableObjectNamespace, name: string) =>
    namespace.get(namespace.idFromName(name)),
}));

// `Builder.dispatch()` logs its hand-over; these tests need no log output.
vi.spyOn(console, "log").mockImplementation(() => {});

const BOARD = "b".repeat(40);
const HEAD = "a".repeat(40);

/**
 * A Worker's env with a `BUILD_AGENT` namespace that records the agent names it is asked for and
 * the triggers the agents it hands out are enqueued with.
 */
function fakeEnv() {
  const names: string[] = [];
  const triggers: BuildTrigger[] = [];
  const stub = {
    __unsafe_ensureInitialized: async () => {},
    enqueue: async (trigger: BuildTrigger) => {
      triggers.push(trigger);
      return { status: "queued" };
    },
  };
  const namespace = {
    idFromName: (name: string) => {
      names.push(name);
      return name;
    },
    get: () => stub,
  };
  const env = {
    BUILD_AGENT: namespace,
    PLAN_REPO: "oxc-project/oxc-factory",
  } as unknown as Env;
  return { env, names, triggers };
}

describe("Builder.dispatch", () => {
  it("enqueues a writer's fix round, comment and all, on the task's build agent", async () => {
    const { env, names, triggers } = fakeEnv();
    const builder = createBuilder(env);
    expect(builder).not.toBeNull();
    await builder!.dispatch(42, {
      kind: "fix",
      task: "t02",
      attempt: 2,
      round: 1,
      cause: "writer",
      comment: 900,
      pr: 7,
      head: HEAD,
      board: BOARD,
    });
    expect(triggers).toEqual([
      {
        issue: 42,
        task: "t02",
        kind: "fix",
        attempt: 2,
        round: 1,
        cause: "writer",
        comment: 900,
        pr: 7,
        head: HEAD,
        board: BOARD,
      },
    ]);
    expect(names).toEqual(["oxc-project/oxc-factory#42/t02"]);
  });

  it("enqueues a review's round without a comment, and a build attempt as one", async () => {
    const { env, triggers } = fakeEnv();
    const builder = createBuilder(env)!;
    await builder.dispatch(42, {
      kind: "fix",
      task: "t02",
      attempt: 2,
      round: 1,
      cause: "review",
      pr: 7,
      head: HEAD,
      board: BOARD,
    });
    await builder.dispatch(42, { kind: "build", task: "t01", attempt: 1, board: BOARD });
    expect(triggers[0]).not.toHaveProperty("comment");
    expect(triggers[1]).toEqual({
      issue: 42,
      task: "t01",
      kind: "build",
      attempt: 1,
      board: BOARD,
    });
  });

  it("has no builder while the Worker binds no build agent", () => {
    expect(createBuilder({} as unknown as Env)).toBeNull();
  });
});
