/**
 * Makes `prepare()` exclusive per Durable Object. A Workflows retry of the prepare step can start
 * while the timed-out attempt's RPC is still running in the same Durable Object, and both would
 * send commands to the one container. Each `prepare()` claims the next generation when it is
 * called, before anything else, and every sandbox start, command, snapshot and destroy it makes
 * checks that its generation is still the latest. A stale attempt then fails without touching
 * the container a newer attempt started. The cleanup step (`destroySandbox()`) claims one too,
 * so a timed-out attempt cannot start a sandbox after cleanup.
 */

import { withTimeout } from "./tools.ts";

/** The synchronous key-value storage of a SQLite-backed Durable Object (`ctx.storage.kv`). */
export interface GenerationStore {
  get(key: string): unknown;
  put(key: string, value: number): void;
}

const KEY = "sandboxGeneration";

/** Thrown to a `prepare()` attempt that a newer attempt has replaced. */
export class StaleAttempt extends Error {
  constructor(generation: number, current: number, action: string) {
    super(
      `prepare() attempt ${generation} was replaced by attempt ${current}; not running ${action}.`,
    );
    this.name = "StaleAttempt";
  }
}

export class SandboxGenerations {
  readonly #store: GenerationStore;

  constructor(store: GenerationStore) {
    this.#store = store;
  }

  /** The latest claimed generation, 0 before the first. */
  current(): number {
    const value = this.#store.get(KEY);
    return typeof value === "number" ? value : 0;
  }

  /**
   * Claims the next generation, making every earlier one stale. Synchronous, so no other call
   * into the Durable Object can run between the read and the write.
   */
  claim(): number {
    const next = this.current() + 1;
    this.#store.put(KEY, next);
    return next;
  }

  /**
   * Throws `StaleAttempt` unless `generation` is the latest. Steps between `prepare()` and
   * cleanup pass no generation: they run against whatever sandbox the latest attempt started.
   */
  assertCurrent(generation: number | undefined, action: string): void {
    if (generation === undefined) return;
    const current = this.current();
    if (generation !== current) throw new StaleAttempt(generation, current, action);
  }
}

/**
 * Runs `action` for a fallback path, where a failure must not fail the step: returns undefined
 * when it succeeds, or its error as a string to log. A `StaleAttempt` still throws, so a
 * replaced attempt stops instead of falling back.
 */
export async function bestEffort(action: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await action();
    return undefined;
  } catch (error) {
    if (error instanceof StaleAttempt) throw error;
    return String(error);
  }
}

/**
 * Tracks the container destroys a Durable Object has in flight. A destroy cannot be called back,
 * so a sandbox start waits for every one, including those started while it waits, before it
 * starts its own container.
 */
export class DestroyTracker {
  #pending: Promise<unknown> = Promise.resolve();

  /** Adds `destroy` to the tracked set and returns it unchanged. */
  track<T>(destroy: Promise<T>): Promise<T> {
    this.#pending = Promise.allSettled([this.#pending, destroy]);
    return destroy;
  }

  /**
   * Resolves once every tracked destroy has settled, whether it succeeded or failed. Rejects if
   * they have not all settled within `ms`, so one that never settles cannot hold a start forever.
   */
  settled(ms: number): Promise<void> {
    return withTimeout(this.#drain(), ms, "Waiting for earlier sandbox destroys");
  }

  async #drain(): Promise<void> {
    let pending: Promise<unknown>;
    do {
      pending = this.#pending;
      await pending;
    } while (pending !== this.#pending);
  }
}
