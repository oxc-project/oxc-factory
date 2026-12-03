/**
 * Makes `prepare()` exclusive per Durable Object. A Workflows retry of the prepare step can start
 * while the timed-out attempt's RPC is still running in the same Durable Object, and both would
 * send commands to the one container. Each `prepare()` claims the next generation when it is
 * called, before anything else, and every sandbox start, command, snapshot and destroy it makes
 * checks that its generation is still the latest. A stale attempt then fails without touching
 * the container a newer attempt started.
 */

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
   * Throws `StaleAttempt` unless `generation` is the latest. Steps after `prepare()` pass no
   * generation: they run against whatever sandbox the latest attempt started.
   */
  assertCurrent(generation: number | undefined, action: string): void {
    if (generation === undefined) return;
    const current = this.current();
    if (generation !== current) throw new StaleAttempt(generation, current, action);
  }
}
