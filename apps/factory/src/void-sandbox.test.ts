import { describe, expect, test } from "vite-plus/test";
import { SandboxStopped } from "./sandbox.ts";
import {
  type SyncKv,
  type VoidSandboxClient,
  type VoidSandboxOptions,
  VOID_SANDBOX_KEY,
  VOID_SANDBOX_MAX_IDLE_MS,
  VOID_SANDBOX_RESTARTED_EXIT,
  useVoidSandboxes,
  VoidSandbox,
  voidSandboxes,
  voidSandboxId,
} from "./void-sandbox.ts";

/**
 * A fake platform: one sandbox per ID whose files are a set of paths. It runs the backend's own
 * shell wrappers by what they do (write the marker, check it, run the command), so a test can
 * restart a sandbox empty and see what the backend makes of it.
 */
class FakePlatform {
  readonly files = new Set<string>();
  running = false;
  readonly calls: { argv: string[]; options: VoidSandboxOptions; env?: Record<string, string> }[] =
    [];
  destroyed = 0;
  /** The command's exit code and output, for the command after the marker check. */
  answer = { exitCode: 0, stdout: "out", stderr: "" };

  getSandbox = async (_id: string, options: VoidSandboxOptions): Promise<VoidSandboxClient> => ({
    exec: async (argv, execOptions) => {
      this.calls.push({ argv, options, env: execOptions?.env });
      this.running = true;
      const result = this.#run(argv);
      return { output: async () => result };
    },
    running: async () => this.running,
    destroy: async () => {
      this.destroyed++;
      this.running = false;
      this.files.clear();
    },
    snapshot: async (snapshotOptions) => ({ id: `snap-${snapshotOptions?.name}`, size: 42 }),
  });

  /** The container stopped on its own and its files are gone. */
  restart(): void {
    this.running = false;
    this.files.clear();
  }

  #run(argv: string[]) {
    const bytes = (text: string) => new TextEncoder().encode(text);
    const script = argv[2] ?? "";
    if (script.startsWith("mkdir")) {
      this.files.add(`${argv[4]}/${argv[5]}`);
      return { exitCode: 0, stdout: bytes(""), stderr: bytes("") };
    }
    if (script.startsWith("test -f")) {
      if (!this.files.has(argv[4] ?? "")) {
        return { exitCode: VOID_SANDBOX_RESTARTED_EXIT, stdout: bytes(""), stderr: bytes("") };
      }
      return {
        exitCode: this.answer.exitCode,
        stdout: bytes(this.answer.stdout),
        stderr: bytes(this.answer.stderr),
      };
    }
    if (argv[0] === "test") {
      return {
        exitCode: this.files.has(argv[2] ?? "") ? 0 : 1,
        stdout: bytes(""),
        stderr: bytes(""),
      };
    }
    throw new Error(`unexpected argv ${JSON.stringify(argv)}`);
  }
}

class MapKv implements SyncKv {
  readonly map = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  put<T>(key: string, value: T): void {
    this.map.set(key, value);
  }
  delete(key: string): boolean {
    return this.map.delete(key);
  }
}

function setup() {
  const platform = new FakePlatform();
  const kv = new MapKv();
  const sandbox = new VoidSandbox({
    id: "build-abc",
    getSandbox: platform.getSandbox,
    kv,
    inactivityTimeoutMs: 30 * 60 * 1000,
    sleep: async () => {
      // The platform's sandbox stops while monitor() waits.
      platform.running = false;
    },
  });
  return { platform, kv, sandbox };
}

const EXEC = { cwd: "/workspace", env: { TOKEN: "t" }, timeoutSeconds: 60 };

describe("voidSandboxId", () => {
  test("is the agent's kind and the Durable Object's ID, within the platform's 63 characters", () => {
    const id = voidSandboxId("BuildAgent", "a".repeat(64));
    expect(id).toBe(`buildagent-${"a".repeat(48)}`);
    expect(id.length).toBeLessThanOrEqual(63);
    expect(voidSandboxId("very long kind name here", "F".repeat(64)).length).toBeLessThanOrEqual(
      63,
    );
  });
});

describe("VoidSandbox", () => {
  test("is not running until started, and records the start", async () => {
    const { platform, kv, sandbox } = setup();
    expect(sandbox.running).toBe(false);
    await sandbox.start({
      enableInternet: true,
      image: "ignored",
      entrypoint: ["sleep", "infinity"],
    });
    expect(sandbox.running).toBe(true);
    expect(kv.map.has(VOID_SANDBOX_KEY)).toBe(true);
    expect(platform.calls[0]?.options).toEqual({
      enableInternet: true,
      inactivityTimeoutMs: 30 * 60 * 1000,
    });
  });

  test("starts from a snapshot when one is named", async () => {
    const { platform, sandbox } = setup();
    await sandbox.start({ snapshot: "snap-1", enableInternet: true });
    expect(platform.calls[0]?.options.snapshot).toBe("snap-1");
  });

  test("refuses a second start while one is recorded", async () => {
    const { sandbox } = setup();
    await sandbox.start({});
    await expect(sandbox.start({})).rejects.toThrow(/still running/);
  });

  test("runs a command behind the marker check, under timeout, with its env and cwd", async () => {
    const { platform, sandbox } = setup();
    await sandbox.start({});
    await expect(sandbox.exec(["git", "status"], EXEC)).resolves.toEqual({
      exitCode: 0,
      stdout: "out",
      stderr: "",
    });
    const call = platform.calls.at(-1);
    expect(call?.argv.slice(5)).toEqual(["timeout", "--kill-after=5", "60", "git", "status"]);
    expect(call?.env).toEqual({ TOKEN: "t" });
  });

  test("throws SandboxStopped and forgets the sandbox when it restarted empty", async () => {
    const { platform, sandbox } = setup();
    await sandbox.start({});
    platform.restart();
    await expect(sandbox.exec(["ls"], EXEC)).rejects.toBeInstanceOf(SandboxStopped);
    expect(sandbox.running).toBe(false);
    // The empty container the command started is stopped again.
    expect(platform.destroyed).toBe(1);
  });

  test("returns a command's own exit 197 when the marker is still there", async () => {
    const { platform, sandbox } = setup();
    await sandbox.start({});
    platform.answer = { exitCode: VOID_SANDBOX_RESTARTED_EXIT, stdout: "", stderr: "mine" };
    await expect(sandbox.exec(["false"], EXEC)).resolves.toMatchObject({
      exitCode: VOID_SANDBOX_RESTARTED_EXIT,
    });
    expect(sandbox.running).toBe(true);
  });

  test("throws SandboxStopped for a command before any start", async () => {
    const { sandbox } = setup();
    await expect(sandbox.exec(["ls"], EXEC)).rejects.toBeInstanceOf(SandboxStopped);
    await expect(sandbox.snapshot({ name: "x" })).rejects.toBeInstanceOf(SandboxStopped);
  });

  test("destroy stops the sandbox and clears the record", async () => {
    const { platform, sandbox } = setup();
    await sandbox.start({});
    await sandbox.destroy();
    expect(sandbox.running).toBe(false);
    expect(platform.destroyed).toBe(1);
  });

  test("monitor settles at once when not running, and once the platform stops it", async () => {
    const { sandbox } = setup();
    await expect(sandbox.monitor()).resolves.toBeUndefined();
    await sandbox.start({});
    await expect(sandbox.monitor()).resolves.toBeUndefined();
  });

  test("an inactivity timeout applies from the next start, capped at six hours", async () => {
    const { platform, sandbox } = setup();
    await sandbox.setInactivityTimeout(24 * 60 * 60 * 1000);
    await sandbox.start({});
    expect(platform.calls[0]?.options.inactivityTimeoutMs).toBe(VOID_SANDBOX_MAX_IDLE_MS);
  });

  test("snapshots the running sandbox", async () => {
    const { sandbox } = setup();
    await sandbox.start({});
    await expect(sandbox.snapshot({ name: "tools" })).resolves.toEqual({
      id: "snap-tools",
      size: 42,
    });
  });

  test("deletes a snapshot through the platform, and does nothing without one", async () => {
    const deleted: string[] = [];
    const platform = new FakePlatform();
    const kv = new MapKv();
    const withDelete = new VoidSandbox({
      id: "x",
      getSandbox: platform.getSandbox,
      kv,
      inactivityTimeoutMs: 1000,
      sleep: async () => {},
      deleteSnapshot: async (id) => {
        deleted.push(id);
      },
    });
    await withDelete.deleteSnapshot("old");
    expect(deleted).toEqual(["old"]);
    await expect(setup().sandbox.deleteSnapshot("old")).resolves.toBeUndefined();
  });
});

describe("useVoidSandboxes", () => {
  test("registers the platform's sandboxes for every agent in the Worker", () => {
    expect(voidSandboxes()).toBeUndefined();
    const sandboxes = { getSandbox: new FakePlatform().getSandbox, deleteSnapshot: async () => {} };
    useVoidSandboxes(sandboxes);
    expect(voidSandboxes()).toBe(sandboxes);
  });
});
