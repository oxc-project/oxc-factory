import { describe, expect, it, vi } from "vite-plus/test";
import type { RecordedVerdict } from "../review/planned.ts";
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
const REPO = "oxc-project/oxc-factory";
/** A second repository the same deployment serves, whose runs get their own agents. */
const OTHER_REPO = "oxc-project/oxc";

/**
 * A Worker's env with a `BUILD_AGENT` namespace that records the agent names it is asked for and
 * the triggers the agents it hands out are enqueued with, and a `REVIEW_AGENT` namespace whose
 * agent records the heads it is asked about and hands back `recorded`, the verdict a review posted
 * on them (null while no review of the head recorded one).
 */
function fakeEnv(recorded: RecordedVerdict | null = null) {
  const names: string[] = [];
  const triggers: BuildTrigger[] = [];
  const heads: string[] = [];
  const buildStub = {
    __unsafe_ensureInitialized: async () => {},
    enqueue: async (trigger: BuildTrigger) => {
      triggers.push(trigger);
      return { status: "queued" };
    },
  };
  const reviewStub = {
    __unsafe_ensureInitialized: async () => {},
    verdict: async (head: string) => {
      heads.push(head);
      return recorded;
    },
  };
  const namespace = (stub: object) => ({
    idFromName: (name: string) => {
      names.push(name);
      return name;
    },
    get: () => stub,
  });
  const env = {
    BUILD_AGENT: namespace(buildStub),
    REVIEW_AGENT: namespace(reviewStub),
  } as unknown as Env;
  return { env, names, triggers, heads };
}

describe("Builder.dispatch", () => {
  it("enqueues a writer's fix round, comment and all, on the task's build agent", async () => {
    const { env, names, triggers } = fakeEnv();
    const builder = createBuilder(env, REPO);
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
    expect(names).toEqual([`${REPO}#42/t02`]);
  });

  it("enqueues a review's round without a comment, and a build attempt as one", async () => {
    const { env, triggers } = fakeEnv();
    const builder = createBuilder(env, REPO)!;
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
    expect(createBuilder({} as unknown as Env, REPO)).toBeNull();
  });
});

describe("Builder of a run on another repository", () => {
  it("hands every run to the agents named for that repository, not the first one listed", async () => {
    const { env, names } = fakeEnv();
    const builder = createBuilder(env, OTHER_REPO)!;
    await builder.dispatch(42, { kind: "build", task: "t01", attempt: 1, board: BOARD });
    expect(await builder.review(42, "t01", 7, HEAD)).toEqual({ verdict: "pending", counts: null });
    expect(names).toEqual([`${OTHER_REPO}#42/t01`, `${OTHER_REPO}#7`]);
  });
});

describe("Builder.review", () => {
  const counts = { blocking: 2, suggestion: 1, question: 0 };

  it("hands the verdict and the findings the review posted, from the pull request's agent", async () => {
    const { env, names, heads } = fakeEnv({
      verdict: "request-changes",
      runId: "review-7-1",
      counts,
    });
    const builder = createBuilder(env, REPO)!;
    expect(await builder.review(42, "t02", 7, HEAD)).toEqual({
      verdict: "blocking",
      counts: { blocking: 2, suggestion: 1, question: 0 },
    });
    expect(names).toEqual([`${REPO}#7`]);
    expect(heads).toEqual([HEAD]);
  });

  it("hands a verdict recorded before the factory kept counts as no counts, never as zero", async () => {
    const { env } = fakeEnv({ verdict: "approve", runId: "review-7-1" });
    const builder = createBuilder(env, REPO)!;
    expect(await builder.review(42, "t02", 7, HEAD)).toEqual({
      verdict: "approve",
      counts: null,
    });
  });

  it("hands a comment verdict as none, with its counts", async () => {
    const { env } = fakeEnv({ verdict: "comment", runId: "review-7-1", counts });
    const builder = createBuilder(env, REPO)!;
    expect(await builder.review(42, "t02", 7, HEAD)).toEqual({ verdict: "none", counts });
  });

  it("hands pending, and no counts, while no review of the head recorded a verdict", async () => {
    const { env, heads } = fakeEnv(null);
    const builder = createBuilder(env, REPO)!;
    expect(await builder.review(42, "t02", 7, HEAD)).toEqual({ verdict: "pending", counts: null });
    expect(heads).toEqual([HEAD]);
  });
});
