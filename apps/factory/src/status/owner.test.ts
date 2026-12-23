import { describe, expect, it } from "vite-plus/test";
import { ownLogins } from "../app-logins.ts";
import type { Board } from "../plan/board.ts";
import { isProblemComment, statusMarker, type StatusInput } from "../plan/report.ts";
import type { StatusEvent } from "./events.ts";
import {
  readStatusState,
  recordStatusEvent,
  statusCommentMarker,
  StatusOwner,
  type StatusComments,
  type StatusReader,
  type StatusStore,
} from "./owner.ts";
import type { MinimizeTest, StatusComment } from "./minimize.ts";

const REPO = "oxc-project/oxc-factory";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const WEBSITE = "https://factory.example";
const BOT = "oxc-factory[bot]";
const FORMER = "oxc-factory-old[bot]";
const OWN = ownLogins(BOT, [FORMER]);
const OWNER = { kind: "issue", repo: REPO, number: 42 } as const;
/** A scheduler's on-hold comment (`problemMarker()`), which the owner minimizes whole. */
const PROBLEM = "<!-- oxc-factory:plan scheduler issue=42 -->";
const ASK = "<!-- oxc-factory:plan run=plan-42-x -->\nPlan ready: approve the board.";

/** The board the comment shows: one task, nothing answered. */
function status(): StatusInput {
  const board: Board = {
    version: 1,
    repo: REPO,
    issue: 42,
    direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
    base_sha: "b".repeat(40),
    plan_run: "plan-42-x",
    planned_at: "2026-12-04T00:00:00Z",
    summary: "Build the status module.",
    questions: [],
    answers: [],
    out_of_scope: [],
    replan: false,
    answers_read_through: 0,
    tasks: [
      {
        id: "t01",
        title: "First",
        depends_on: [],
        files: ["apps/factory/src/status/"],
        brief: "Do it.",
        done: ["it works"],
        size: "S",
        build: "factory",
        merge: "person",
      },
    ],
  };
  return { repo: REPO, board, sha: SHA, branch: "factory/plan-42", approval: null };
}

/** One run boundary, as another agent tells the owner about it. */
function event(overrides: Partial<StatusEvent> = {}): StatusEvent {
  return {
    runId: "build-42-t03-a1",
    agent: "build",
    kind: "started",
    task: "t03",
    at: "2026-12-04T09:03:00Z",
    ...overrides,
  };
}

/** A comment as the write reads it. */
function comment(id: number, body: string, login = BOT): StatusComment {
  return { id, node_id: `node-${id}`, body, user: { login } };
}

/** An in-memory store, with the object's own serialization. */
function store(): StatusStore {
  const values = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async <T>(key: string, value: T) => {
      values.set(key, value);
    },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
  };
}

/** A fake GitHub: the comments a write reads and the calls it makes, in order. */
function fakeComments(
  initial: readonly StatusComment[] = [],
  overrides: Partial<StatusComments> = {},
) {
  const comments = [...initial];
  const fake = {
    comments,
    lists: 0,
    created: [] as string[],
    updated: [] as { id: number; body: string }[],
    minimized: [] as string[][],
    /** Run before each list answers: what another agent records while the write is out. */
    hooks: [] as (() => Promise<unknown>)[],
  };
  const api: StatusComments = {
    list: async () => {
      fake.lists++;
      const hook = fake.hooks.shift();
      if (hook !== undefined) await hook();
      return [...comments];
    },
    create: async (body) => {
      fake.created.push(body);
      const id = 100 + fake.created.length;
      comments.push({ id, node_id: `node-${id}`, body, user: { login: BOT } });
      return { id, url: `https://github.com/${REPO}/issues/42#issuecomment-${id}` };
    },
    update: async (id, body) => {
      fake.updated.push({ id, body });
      const found = comments.find((item) => item.id === id);
      if (found !== undefined) found.body = body;
      return { id, url: `https://github.com/${REPO}/issues/42#issuecomment-${id}` };
    },
    remove: async (id) => {
      comments.splice(
        comments.findIndex((item) => item.id === id),
        1,
      );
    },
    minimize: async (nodeIds) => {
      fake.minimized.push([...nodeIds]);
      return nodeIds.length;
    },
    ...overrides,
  };
  return { fake, api };
}

/**
 * The reader a step hands the owner: the agent's own `statusState()`, over a fake store. It only
 * reads, as the agent's does.
 */
function reader(storage: StatusStore): StatusReader {
  return { statusState: async () => await readStatusState(storage) };
}

/** An owner over a fake store and a fake GitHub. */
function makeOwner(
  options: {
    comments?: StatusComment[];
    api?: Partial<StatusComments>;
    open?: boolean;
    tests?: readonly MinimizeTest[];
    storage?: StatusStore;
  } = {},
) {
  const { fake, api } = fakeComments(options.comments ?? [], options.api);
  const storage = options.storage ?? store();
  const status = new StatusOwner(
    reader(storage),
    OWNER,
    api,
    OWN,
    BOT,
    options.open ?? true,
    options.tests ?? [],
  );
  return { fake, status, storage };
}

describe("StatusOwner", () => {
  it("records an event with the storage alone, and the owner reads it", async () => {
    const storage = store();
    await recordStatusEvent(storage, event());
    await recordStatusEvent(storage, event({ runId: "review-42-a1", agent: "review", task: null }));
    const { fake, api } = fakeComments();
    const owner = new StatusOwner(reader(storage), OWNER, api, OWN, BOT, true);
    const state = await owner.state();
    expect(state.runs.map((run) => run.runId)).toEqual(["build-42-t03-a1", "review-42-a1"]);
    expect(fake.lists).toBe(0);
  });

  it("writes the comment with both events that landed during the write", async () => {
    const { fake, status: owner, storage } = makeOwner();
    fake.hooks = [
      () => recordStatusEvent(storage, event()),
      () =>
        recordStatusEvent(
          storage,
          event({ runId: "build-42-t04-a1", task: "t04", at: "2026-12-04T09:04:00Z" }),
        ),
    ];
    const result = await owner.writeStatusComment({ status: status(), website: WEBSITE });
    expect(result.writes).toBe(3);
    const body = [...fake.created, ...fake.updated.map((item) => item.body)].at(-1)!;
    expect(body).toContain(`${WEBSITE}/agents/build/runs/build-42-t03-a1`);
    expect(body).toContain(`${WEBSITE}/agents/build/runs/build-42-t04-a1`);
  });

  it("writes no more than three times while the state keeps moving", async () => {
    const { fake, status: owner, storage } = makeOwner();
    fake.hooks = [
      () => recordStatusEvent(storage, event()),
      () => recordStatusEvent(storage, event({ runId: "build-42-t04-a1", task: "t04" })),
      () => recordStatusEvent(storage, event({ runId: "build-42-t05-a1", task: "t05" })),
      () => recordStatusEvent(storage, event({ runId: "build-42-t06-a1", task: "t06" })),
    ];
    const result = await owner.writeStatusComment({ status: status(), website: WEBSITE });
    expect(result.writes).toBe(3);
    expect(fake.created.length + fake.updated.length).toBe(3);
  });

  it("fails the caller's step when GitHub fails", async () => {
    const { status: owner } = makeOwner({
      api: {
        create: async () => {
          throw new Error("boom");
        },
      },
    });
    await expect(owner.writeStatusComment({ status: status(), website: WEBSITE })).rejects.toThrow(
      "boom",
    );
  });

  it("edits the comment the current App wrote", async () => {
    const { fake, status: owner } = makeOwner({
      comments: [comment(5, `${statusMarker(42)}\nold`)],
    });
    await owner.writeStatusComment({ status: status(), website: WEBSITE });
    expect(fake.created).toHaveLength(0);
    expect(fake.updated[0]?.id).toBe(5);
  });

  it("posts its own comment beside a former App's", async () => {
    const { fake, status: owner } = makeOwner({
      comments: [comment(5, `${statusMarker(42)}\nold`, FORMER)],
    });
    await owner.writeStatusComment({ status: status(), website: WEBSITE });
    expect(fake.updated).toHaveLength(0);
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]).toContain(statusMarker(42));
  });

  it("minimizes the dead comment and never an ask", async () => {
    const { fake, status: owner } = makeOwner({
      comments: [comment(5, `${PROBLEM}\nBuilding is on hold: x.`), comment(6, ASK)],
      tests: [isProblemComment],
    });
    await owner.writeStatusComment({ status: status(), website: WEBSITE });
    expect(fake.minimized).toEqual([["node-5"]]);
  });

  it("keeps the write when GitHub refuses to minimize", async () => {
    const { fake, status: owner } = makeOwner({
      comments: [comment(5, `${PROBLEM}\nBuilding is on hold: x.`)],
      tests: [isProblemComment],
      api: {
        minimize: async () => {
          throw new Error("Resource not accessible by integration");
        },
      },
    });
    const result = await owner.writeStatusComment({ status: status(), website: WEBSITE });
    expect(result.minimized).toBe(0);
    expect(fake.created).toHaveLength(1);
  });

  it("leaves a closed issue's dead comments alone", async () => {
    const { fake, status: owner } = makeOwner({
      comments: [comment(5, `${PROBLEM}\nBuilding is on hold: x.`)],
      tests: [isProblemComment],
      open: false,
    });
    await owner.writeStatusComment({ status: status(), website: WEBSITE });
    expect(fake.minimized).toEqual([[]]);
  });

  it("keys a pull request's comment by its own marker", () => {
    expect(statusCommentMarker({ kind: "issue", repo: REPO, number: 42 })).toBe(statusMarker(42));
    expect(statusCommentMarker({ kind: "pull-request", repo: REPO, number: 7 })).toBe(
      "<!-- oxc-factory:pr-status pr=7 -->",
    );
  });

  it("finds a pull request's own comment by that marker", async () => {
    const pull = { kind: "pull-request", repo: REPO, number: 7 } as const;
    const { fake, api } = fakeComments([comment(9, "<!-- oxc-factory:pr-status pr=7 -->\nold")]);
    const storage = store();
    const pullOwner = new StatusOwner(reader(storage), pull, api, OWN, BOT, true);
    await pullOwner.writeStatusComment({ status: null, website: WEBSITE });
    expect(fake.updated[0]?.id).toBe(9);
    expect(fake.created).toHaveLength(0);
  });

  it("keeps one comment on a pull request, with no board in it", async () => {
    const pull = { kind: "pull-request", repo: REPO, number: 7 } as const;
    const { fake, api } = fakeComments();
    const storage = store();
    const pullOwner = new StatusOwner(reader(storage), pull, api, OWN, BOT, true);
    await pullOwner.writeStatusComment({ status: null, website: WEBSITE });
    await recordStatusEvent(storage, event({ runId: "review-7-a1", agent: "review", task: null }));
    await pullOwner.writeStatusComment({ status: null, website: WEBSITE });
    expect(fake.created).toHaveLength(1);
    expect(fake.updated).toHaveLength(1);
    const body = fake.updated[0]!.body;
    expect(body).toContain(statusCommentMarker(pull));
    expect(body).toContain(`${WEBSITE}/agents/review/runs/review-7-a1`);
    expect(body).not.toContain("### Plan");
  });

  it("skips the write on an issue with no board and no notice", async () => {
    const { fake, status: owner } = makeOwner();
    const result = await owner.writeStatusComment({ status: null, website: WEBSITE });
    expect(result).toMatchObject({ id: 0, writes: 0, minimized: 0 });
    expect(fake.lists).toBe(0);
  });

  it("writes the failure notice in the status comment when no board can be shown", async () => {
    const { fake, status: owner } = makeOwner();
    await owner.writeStatusComment({
      status: null,
      notice: `${statusMarker(42)}\n### Plan\n\nThe last plan run failed.`,
      website: WEBSITE,
    });
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]).toContain(statusMarker(42));
    expect(fake.created[0]).toContain("The last plan run failed.");
    // The owner's sections sit above the notice, as above a board.
    expect(fake.created[0]).toContain("**Now:**");
  });
});

describe("two writers of a pull request's first comment", () => {
  it("settle on the oldest comment", async () => {
    const PULL = { kind: "pull-request", repo: REPO, number: 7 } as const;
    const { fake, api } = fakeComments();
    const owner = new StatusOwner(reader(store()), PULL, api, OWN, BOT, true);
    // The other writer posts between this one's read and its post, so both found no comment.
    const before = { ...api };
    api.create = async (body) => {
      fake.comments.push(comment(50, statusCommentMarker(PULL)));
      return await before.create(body);
    };
    const result = await owner.writeStatusComment({ status: null, website: WEBSITE });
    expect(result.id).toBe(50);
    expect(fake.comments.map((item) => item.id)).toEqual([50]);
    expect(fake.comments[0]?.body).toContain("**Now:** Nothing is running.");
  });
});
