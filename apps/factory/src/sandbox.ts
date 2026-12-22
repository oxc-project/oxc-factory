/**
 * The sandbox an agent runs in, behind one interface: the seven operations `SandboxAgent` needs,
 * so that the code above it never touches a `Container` directly. `ContainerSandbox` is today's
 * backend, a `Container` wrapped unchanged; a later backend runs the same operations on a
 * GitHub-hosted runner instead.
 */

/** What a sandbox starts from: an image, a snapshot, or the backend's own default (nothing). */
export interface SandboxStartOptions {
  /** The image to start a fresh sandbox from. Left out with `snapshot`, or for the default. */
  image?: string;
  /** The ID of the snapshot to restore instead of an image. */
  snapshot?: string;
  /**
   * The machine size, for a backend that starts a machine of a fixed size. A backend that does
   * not start a container ignores it.
   */
  instance?: ContainerStartupOptions["instance"];
  /**
   * The command that keeps the sandbox alive. Without one, the backend's own default runs, and
   * its exit stops the sandbox.
   */
  entrypoint?: string[];
  /** Whether the sandbox can reach the internet. */
  enableInternet?: boolean;
}

/** What a command in a sandbox gets: where it runs, with what, and for how long. */
export interface SandboxExecOptions {
  /** The directory the command runs in. */
  cwd: string;
  /** The environment for this command only. Never logged. */
  env: Record<string, string>;
  /** The command's stdin, when it reads one. */
  stdin?: string;
  /** The time limit, in seconds, after which the sandbox stops the command. */
  timeoutSeconds: number;
  /**
   * The exact strings to mask in this command's output, such as the clone token the command
   * carries. A backend that sends the command elsewhere sends these strings, never key names, so
   * the far side never parses what the string is for.
   */
  mask?: readonly string[];
}

/** What a command in a sandbox printed, and the code it exited with. */
export interface SandboxOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** A snapshot of a sandbox, which a later start restores instead of an image. */
export interface SandboxSnapshot {
  id: string;
  size: number;
}

/** The sandbox an agent runs in. `SandboxAgent` reaches it only through these operations. */
export interface Sandbox {
  /** Whether the sandbox is running now. */
  readonly running: boolean;

  /**
   * Starts the sandbox: from `options.image`, from the snapshot `options.snapshot` names, or from
   * the backend's own default when it names neither. A container starts synchronously; a backend
   * that dispatches its work first resolves once the sandbox is ready.
   */
  start(options: SandboxStartOptions): void | Promise<void>;

  /**
   * Runs `argv` in the sandbox, stopping it after `options.timeoutSeconds`, and returns what it
   * printed and the code it exited with. Rejects when the sandbox cannot run the command at all.
   */
  exec(argv: string[], options: SandboxExecOptions): Promise<SandboxOutput>;

  /** Stops the sandbox. */
  destroy(): Promise<void>;

  /**
   * Settles when the sandbox's main process exits, and at once for a sandbox that is not running.
   * Rejects when the main process exits with an error, which carries the runtime's `exitCode`.
   */
  monitor(): Promise<void>;

  /** Sets how long the sandbox stays up with no command, in milliseconds. */
  setInactivityTimeout(durationMs: number): Promise<void>;

  /**
   * Takes a snapshot of the running sandbox for a later start to restore. A backend that cannot
   * snapshot rejects with a fixed reason.
   */
  snapshot(options: { name: string }): Promise<SandboxSnapshot>;

  /**
   * Deletes a snapshot this backend took, for a backend whose platform caps how many it keeps (a
   * Void platform keeps 10 per project). A backend without it lets snapshots expire on their own.
   */
  deleteSnapshot?(id: string): Promise<void>;
}

/**
 * A sandbox operation found the sandbox stopped since `prepare()`: its workspace is gone, and
 * starting a new one would silently run later steps without the clone and the agent's changes.
 * A backend that learns of the stop later than the operation (`RunnerSandbox`) throws it too.
 */
export class SandboxStopped extends Error {}

/**
 * The reason a `ContainerSandbox` gives when its Durable Object has no container binding: the
 * sandbox the agent asked for does not exist on this deployment.
 */
export const NO_CONTAINER_REASON = "No container is configured for this sandbox.";

/**
 * The container backend of `Sandbox`: today's `Container` calls, unchanged. It wraps the Durable
 * Object's container, or nothing when the object is declared without one, so that every ask on
 * such a deployment fails with `NO_CONTAINER_REASON` instead of a TypeError.
 */
export class ContainerSandbox implements Sandbox {
  readonly #container: Container | undefined;

  /** `container` is the Durable Object's container, or undefined when it has none. */
  constructor(container: Container | undefined) {
    this.#container = container;
  }

  /** False without a container: a deployment that binds none runs no sandbox. */
  get running(): boolean {
    return this.#container?.running === true;
  }

  /**
   * Starts the container. Synchronous, as `Container.start()` is, so nothing else can run in the
   * Durable Object between the caller's last check and the start.
   */
  start(options: SandboxStartOptions = {}): void {
    const container = this.#requireContainer();
    const common = {
      ...(options.instance === undefined ? {} : { instance: options.instance }),
      ...(options.entrypoint === undefined ? {} : { entrypoint: options.entrypoint }),
      ...(options.enableInternet === undefined ? {} : { enableInternet: options.enableInternet }),
    };
    if (options.snapshot !== undefined) {
      container.start({ containerSnapshot: { id: options.snapshot }, ...common });
    } else if (options.image !== undefined) {
      container.start({ image: options.image, ...common });
    } else {
      container.start(common);
    }
  }

  async exec(argv: string[], options: SandboxExecOptions): Promise<SandboxOutput> {
    const container = this.#requireContainer();
    // `timeout` stops the command and every process it started.
    const process = await container.exec(
      ["timeout", "--kill-after=5", String(options.timeoutSeconds), ...argv],
      {
        cwd: options.cwd,
        env: options.env,
        stdin: options.stdin === undefined ? undefined : new Blob([options.stdin]).stream(),
      },
    );
    const output = await process.output();
    const decoder = new TextDecoder();
    return {
      exitCode: output.exitCode,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
    };
  }

  async destroy(): Promise<void> {
    await this.#requireContainer().destroy();
  }

  async monitor(): Promise<void> {
    await this.#requireContainer().monitor();
  }

  async setInactivityTimeout(durationMs: number): Promise<void> {
    await this.#requireContainer().setInactivityTimeout(durationMs);
  }

  async snapshot(options: { name: string }): Promise<SandboxSnapshot> {
    const { id, size } = await this.#requireContainer().snapshotContainer({ name: options.name });
    return { id, size };
  }

  /** The container, or `NO_CONTAINER_REASON` when this Durable Object has none. */
  #requireContainer(): Container {
    if (!this.#container) throw new Error(NO_CONTAINER_REASON);
    return this.#container;
  }
}
