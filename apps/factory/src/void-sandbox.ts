/**
 * The Void backend of `Sandbox`: a Void platform's sandbox (`getSandbox()` from `void/sandbox`),
 * which replaces the per-agent containers a deployment without its own Cloudflare account cannot
 * bind. The platform runs one image for every agent, and starts a sandbox's container on its first
 * command, so this backend differs from `ContainerSandbox` in three ways:
 *
 * - **Running is recorded, not read.** `Sandbox.running` is synchronous and the platform's
 *   `running()` is not, so `start()` records the sandbox in the Durable Object's storage and
 *   `destroy()` clears it.
 * - **A restart is caught.** A command that reaches a container which stopped on its own (an idle
 *   stop, a crash, a platform restart) would start an empty one in its place. `start()` writes a
 *   marker file, and every command checks it first: without it, the command does not run and the
 *   call throws `SandboxStopped`, as a stopped container's does.
 * - **No image or machine size per start.** The project's config sets both. A start from a
 *   snapshot restores it; any other start uses the project's image.
 */
import {
  type Sandbox,
  type SandboxExecOptions,
  type SandboxOutput,
  type SandboxSnapshot,
  type SandboxStartOptions,
  SandboxStopped,
} from "./sandbox.ts";

/** What `getSandbox()` returns, as far as this backend uses it. */
export interface VoidSandboxClient {
  exec(
    argv: string[],
    options?: { cwd?: string; env?: Record<string, string>; stdin?: ReadableStream },
  ): Promise<{
    output(): Promise<{
      exitCode: number;
      stdout: ArrayBuffer | Uint8Array;
      stderr: ArrayBuffer | Uint8Array;
    }>;
  }>;
  running(): Promise<boolean>;
  destroy(): Promise<void>;
  snapshot(options?: { name?: string }): Promise<{ id: string; size: number }>;
}

/** The options of `getSandbox()` this backend sets. */
export interface VoidSandboxOptions {
  enableInternet?: boolean;
  inactivityTimeoutMs?: number;
  snapshot?: string;
}

/** `getSandbox()` from `void/sandbox`, passed in so the factory's code does not import `void`. */
export type GetVoidSandbox = (
  id: string,
  options: VoidSandboxOptions,
) => Promise<VoidSandboxClient>;

/** The Durable Object's synchronous key-value storage (`ctx.storage.kv`), as far as it is used. */
export interface SyncKv {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
  delete(key: string): boolean;
}

/** The storage key of the sandbox `start()` recorded: its marker and how it was started. */
export const VOID_SANDBOX_KEY = "void-sandbox";

/** Where `start()` writes the marker every command checks; outside the workspace. */
export const VOID_SANDBOX_MARKER_DIR = "/var/tmp/factory-sandbox";

/** The exit code of a command the marker check refused: the sandbox restarted empty. */
export const VOID_SANDBOX_RESTARTED_EXIT = 197;

/** How often `monitor()` asks the platform whether the sandbox still runs. */
export const VOID_SANDBOX_POLL_MS = 30_000;

/** The longest idle time the platform allows a sandbox (six hours). */
export const VOID_SANDBOX_MAX_IDLE_MS = 6 * 60 * 60 * 1000;

/** What `start()` records. */
interface Recorded {
  /** The marker file's name: unique to this start. */
  marker: string;
  /** The options the sandbox was started with, so later calls reach the same sandbox. */
  options: VoidSandboxOptions;
}

/**
 * The platform's sandbox ID for a Durable Object: 1–63 characters, lowercase. A Durable Object's
 * ID is 64 hex characters, so its first 48 stand for it, after the agent's kind.
 */
export function voidSandboxId(kind: string, durableObjectId: string): string {
  const prefix = kind
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 14);
  return `${prefix}-${durableObjectId.toLowerCase().slice(0, 48)}`;
}

export class VoidSandbox implements Sandbox {
  readonly #id: string;
  readonly #getSandbox: GetVoidSandbox;
  readonly #kv: SyncKv;
  #inactivityTimeoutMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #deleteSnapshot: ((id: string) => Promise<void>) | undefined;

  constructor(options: {
    /** The sandbox's ID (`voidSandboxId()`). */
    id: string;
    getSandbox: GetVoidSandbox;
    /** The Durable Object's storage, where `start()` records the sandbox. */
    kv: SyncKv;
    /** How long the sandbox stays up with no command; applies from the next start. */
    inactivityTimeoutMs: number;
    /** Waits between `monitor()`'s checks; `scheduler.wait` in a Worker. */
    sleep: (ms: number) => Promise<void>;
    /** `deleteSandboxSnapshot()` from `void/sandbox`. */
    deleteSnapshot?: (id: string) => Promise<void>;
  }) {
    this.#id = options.id;
    this.#getSandbox = options.getSandbox;
    this.#kv = options.kv;
    this.#inactivityTimeoutMs = Math.min(options.inactivityTimeoutMs, VOID_SANDBOX_MAX_IDLE_MS);
    this.#sleep = options.sleep;
    this.#deleteSnapshot = options.deleteSnapshot;
  }

  get running(): boolean {
    return this.#kv.get<Recorded>(VOID_SANDBOX_KEY) !== undefined;
  }

  /**
   * Starts the sandbox from `options.snapshot`, or from the project's image. `image`, `instance`
   * and `entrypoint` are the project config's, so they are ignored here. Writes the marker, which
   * also starts the container; resolves once it is written.
   */
  async start(options: SandboxStartOptions): Promise<void> {
    if (this.running) throw new Error("The previous sandbox is still running.");
    const recorded: Recorded = {
      marker: crypto.randomUUID(),
      options: {
        enableInternet: options.enableInternet ?? false,
        inactivityTimeoutMs: this.#inactivityTimeoutMs,
        ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }),
      },
    };
    const client = await this.#getSandbox(this.#id, recorded.options);
    const process = await client.exec(
      [
        "sh",
        "-c",
        'mkdir -p "$1" && rm -f "$1"/* && touch "$1/$2"',
        "sh",
        VOID_SANDBOX_MARKER_DIR,
        recorded.marker,
      ],
      { cwd: "/" },
    );
    const output = await process.output();
    if (output.exitCode !== 0) {
      throw new Error(
        `The sandbox did not start: ${decode(output.stderr).trim() || `exit ${output.exitCode}`}`,
      );
    }
    this.#kv.put(VOID_SANDBOX_KEY, recorded);
  }

  async exec(argv: string[], options: SandboxExecOptions): Promise<SandboxOutput> {
    const recorded = this.#recorded();
    const client = await this.#getSandbox(this.#id, recorded.options);
    // The marker check and the command are one process, so nothing runs in a container that
    // restarted empty. `timeout` stops the command and every process it started.
    const process = await client.exec(
      [
        "sh",
        "-c",
        `test -f "$1" || exit ${VOID_SANDBOX_RESTARTED_EXIT}; shift; exec "$@"`,
        "sh",
        `${VOID_SANDBOX_MARKER_DIR}/${recorded.marker}`,
        "timeout",
        "--kill-after=5",
        String(options.timeoutSeconds),
        ...argv,
      ],
      {
        cwd: options.cwd,
        env: options.env,
        ...(options.stdin === undefined ? {} : { stdin: new Blob([options.stdin]).stream() }),
      },
    );
    const output = await process.output();
    if (
      output.exitCode === VOID_SANDBOX_RESTARTED_EXIT &&
      !(await this.#markerExists(client, recorded))
    ) {
      this.#kv.delete(VOID_SANDBOX_KEY);
      // The command started a fresh container; stop it rather than leave it idle.
      await client.destroy().catch(() => {});
      throw new SandboxStopped(
        "The sandbox stopped since prepare(); its workspace is gone. Rerun the workflow.",
      );
    }
    return {
      exitCode: output.exitCode,
      stdout: decode(output.stdout),
      stderr: decode(output.stderr),
    };
  }

  async destroy(): Promise<void> {
    const recorded = this.#kv.get<Recorded>(VOID_SANDBOX_KEY);
    const client = await this.#getSandbox(this.#id, recorded?.options ?? {});
    await client.destroy();
    this.#kv.delete(VOID_SANDBOX_KEY);
  }

  /**
   * Settles once the platform says the sandbox no longer runs, or `destroy()` cleared it: at once
   * for a sandbox that is not running. Polls, as the platform reports no exit; an idle stop is
   * reported as an exit without an error, since the platform gives no exit code.
   */
  async monitor(): Promise<void> {
    while (true) {
      const recorded = this.#kv.get<Recorded>(VOID_SANDBOX_KEY);
      if (recorded === undefined) return;
      const client = await this.#getSandbox(this.#id, recorded.options);
      if (!(await client.running())) return;
      await this.#sleep(VOID_SANDBOX_POLL_MS);
    }
  }

  /**
   * The platform takes the idle timeout when a sandbox starts, so a new value applies from the
   * next start. Capped at the platform's six hours.
   */
  async setInactivityTimeout(durationMs: number): Promise<void> {
    this.#inactivityTimeoutMs = Math.min(durationMs, VOID_SANDBOX_MAX_IDLE_MS);
  }

  async snapshot(options: { name: string }): Promise<SandboxSnapshot> {
    const recorded = this.#recorded();
    const client = await this.#getSandbox(this.#id, recorded.options);
    const { id, size } = await client.snapshot({ name: options.name });
    return { id, size };
  }

  async deleteSnapshot(id: string): Promise<void> {
    await this.#deleteSnapshot?.(id);
  }

  #recorded(): Recorded {
    const recorded = this.#kv.get<Recorded>(VOID_SANDBOX_KEY);
    if (recorded === undefined) {
      throw new SandboxStopped(
        "The sandbox stopped since prepare(); its workspace is gone. Rerun the workflow.",
      );
    }
    return recorded;
  }

  /** Whether the marker is there, so a command's own exit 197 is not taken for a restart. */
  async #markerExists(client: VoidSandboxClient, recorded: Recorded): Promise<boolean> {
    const process = await client.exec(
      ["test", "-f", `${VOID_SANDBOX_MARKER_DIR}/${recorded.marker}`],
      { cwd: "/" },
    );
    return (await process.output()).exitCode === 0;
  }
}

function decode(bytes: ArrayBuffer | Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** What a Void app gives the factory's agents: `getSandbox()` and `deleteSandboxSnapshot()`. */
export interface VoidSandboxes {
  getSandbox: GetVoidSandbox;
  deleteSnapshot: (id: string) => Promise<void>;
}

let registered: VoidSandboxes | undefined;

/**
 * Makes every agent in this Worker run its sandbox on the Void platform's, in place of a
 * Cloudflare container. The Void app (`apps/agents`) calls it once, at module load, before any
 * agent reads its sandbox.
 */
export function useVoidSandboxes(sandboxes: VoidSandboxes): void {
  registered = sandboxes;
}

/** The Void platform's sandboxes, when this Worker runs on one (`useVoidSandboxes()`). */
export function voidSandboxes(): VoidSandboxes | undefined {
  return registered;
}
