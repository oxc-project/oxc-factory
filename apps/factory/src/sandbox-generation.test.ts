import { describe, expect, it } from "vite-plus/test";
import {
  bestEffort,
  DestroyTracker,
  SandboxGenerations,
  StaleAttempt,
  type GenerationStore,
} from "./sandbox-generation.ts";

function store(): GenerationStore {
  const map = new Map<string, unknown>();
  return { get: (key) => map.get(key), put: (key, value) => void map.set(key, value) };
}

describe("SandboxGenerations", () => {
  it("claims increasing generations, starting at 1", () => {
    const generations = new SandboxGenerations(store());
    expect(generations.current()).toBe(0);
    expect(generations.claim()).toBe(1);
    expect(generations.claim()).toBe(2);
    expect(generations.current()).toBe(2);
  });

  it("keeps counting from the stored generation after a restart", () => {
    const shared = store();
    new SandboxGenerations(shared).claim();
    expect(new SandboxGenerations(shared).claim()).toBe(2);
  });

  it("lets the latest attempt act", () => {
    const generations = new SandboxGenerations(store());
    const attempt = generations.claim();
    expect(() => generations.assertCurrent(attempt, "git clone")).not.toThrow();
  });

  it("stops an attempt once a newer one is claimed", () => {
    const generations = new SandboxGenerations(store());
    const stale = generations.claim();
    generations.claim();
    expect(() => generations.assertCurrent(stale, "git clone")).toThrow(StaleAttempt);
    expect(() => generations.assertCurrent(stale, "git clone")).toThrow(
      "prepare() attempt 1 was replaced by attempt 2; not running git clone.",
    );
  });

  it("never stops steps that hold no generation", () => {
    const generations = new SandboxGenerations(store());
    generations.claim();
    generations.claim();
    expect(() => generations.assertCurrent(undefined, "vp run ready")).not.toThrow();
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("DestroyTracker", () => {
  it("settles at once with nothing tracked", async () => {
    await expect(new DestroyTracker().settled(1000)).resolves.toBeUndefined();
  });

  it("waits for a destroy, and for one tracked while waiting", async () => {
    const tracker = new DestroyTracker();
    const first = deferred();
    const second = deferred();
    void tracker.track(first.promise);
    let done = false;
    const settled = tracker.settled(1000).then(() => (done = true));
    void tracker.track(second.promise);
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    second.resolve();
    await settled;
    expect(done).toBe(true);
  });

  it("counts a failed destroy as settled, and returns it unchanged", async () => {
    const tracker = new DestroyTracker();
    const failing = deferred();
    const tracked = tracker.track(failing.promise);
    failing.reject(new Error("destroy failed"));
    await expect(tracked).rejects.toThrow("destroy failed");
    await expect(tracker.settled(1000)).resolves.toBeUndefined();
  });

  it("fails when a destroy does not settle in time", async () => {
    const tracker = new DestroyTracker();
    void tracker.track(new Promise(() => {}));
    await expect(tracker.settled(10)).rejects.toThrow(
      "Waiting for earlier sandbox destroys took over 0.01 seconds",
    );
  });
});

describe("bestEffort", () => {
  it("returns nothing when the action succeeds", async () => {
    expect(await bestEffort(async () => "done")).toBeUndefined();
  });

  it("returns the error of a failed action instead of throwing", async () => {
    expect(
      await bestEffort(async () => {
        throw new Error("registry unavailable");
      }),
    ).toBe("Error: registry unavailable");
  });

  it("still throws for a replaced attempt", async () => {
    const generations = new SandboxGenerations(store());
    const stale = generations.claim();
    generations.claim();
    await expect(
      bestEffort(async () => generations.assertCurrent(stale, "sandbox destroy")),
    ).rejects.toThrow(StaleAttempt);
  });
});
