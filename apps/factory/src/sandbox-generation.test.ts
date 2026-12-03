import { describe, expect, it } from "vite-plus/test";
import { SandboxGenerations, StaleAttempt, type GenerationStore } from "./sandbox-generation.ts";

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
