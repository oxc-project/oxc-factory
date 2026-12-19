/**
 * The fake sandbox's self-check: `SandboxAgent.prepare()` — the production command path — runs
 * against the fake container from a real Durable Object, its bootstrap and install commands run,
 * and the answers the test scripted come back. The `ContainerSandbox` tests at the end then call
 * the production wrapper over the fake directly, one sandbox operation at a time.
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_CONFIG } from "../../environment.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { ContainerSandbox, NO_CONTAINER_REASON } from "../../sandbox.ts";
import { fakeSandbox } from "./container.ts";

const REPO = "oxc-project/oxc-factory";
const HEAD = "1".repeat(40);

/** The plan agent's Durable Object, the one a plan run's prepare step talks to. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  // The binding refers to this Worker by name, so its generated type is untyped.
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

describe("the fake sandbox", () => {
  beforeEach(() => {
    fakeSandbox().reset();
  });

  it("runs prepare()'s bootstrap and returns the scripted git answer", async () => {
    const sandbox = fakeSandbox().scriptPrepare({ headSha: HEAD });

    const agent = planAgent("fake-container-prepare");
    const prepared = await agent.prepare(REPO, "run-1");

    // The sandbox started from the managed image, as production does, and stayed up.
    expect(sandbox.starts).toHaveLength(1);
    expect(sandbox.starts[0]?.options.image).toBe("cloudflare/debian-trixie");
    expect(sandbox.starts[0]?.options.entrypoint).toEqual(["sleep", "infinity"]);
    expect(sandbox.running).toBe(true);

    // The bootstrap ran, as the one command with the install script.
    const bootstrap = sandbox.commands.find((command) => command.line.startsWith("sh -c "));
    expect(bootstrap?.line).toContain("apt-get install -qq --yes --no-install-recommends");
    expect(bootstrap?.line).toContain("vp node --version");
    expect(bootstrap?.cwd).toBe("/");

    // The clone and the install ran, and the commands carried the sandbox's own environment.
    expect(sandbox.ran("clone --depth=1")).toHaveLength(1);
    expect(sandbox.ran("vp install")).toHaveLength(1);
    expect(bootstrap?.env?.CI).toBe("1");
    expect(bootstrap?.env?.PATH).toContain("/opt/vite-plus/bin");

    // The tools snapshot was taken right after the bootstrap, before the clone.
    expect(sandbox.snapshots).toHaveLength(1);
    expect(sandbox.snapshots[0]?.name).toBe("plan");
    const cloned = sandbox.commands.findIndex((command) => command.line.includes("clone"));
    const bootstrapped = sandbox.commands.findIndex((command) => command.line.startsWith("sh -c "));
    expect(bootstrapped).toBeGreaterThanOrEqual(0);
    expect(bootstrapped).toBeLessThan(cloned);

    // The scripted answer is what prepare() returned, with the defaults a repository without a
    // config keeps.
    expect(prepared).toEqual({ headSha: HEAD, baseSha: HEAD });
    expect(await agent.repositoryConfig()).toEqual(DEFAULT_CONFIG);
    // A repository without a config starts the instance the factory has always used.
    expect(sandbox.starts[0]?.options.instance).toBe("standard-2");
  });

  it("starts the configured instance and builds within the configured limit", async () => {
    const sandbox = fakeSandbox().scriptPrepare({ headSha: HEAD });
    const entries: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((entry?: unknown) => {
      const fields = entry as Record<string, unknown> | undefined;
      if (fields?.event !== undefined) entries.push(fields);
    });
    const environment = {
      ...DEFAULT_CONFIG,
      setup: "vp install --frozen-lockfile # configured instance test",
      instance: "standard-4" as const,
      build_timeout_ms: 20 * 60 * 1000,
      checks: {
        full: { command: "just lint", timeout_ms: 60 * 1000 },
        fix: { command: "just fmt", timeout_ms: 60 * 1000 },
      },
    };
    try {
      const agent = planAgent("fake-container-configured");
      await agent.prepare(REPO, "run-configured", undefined, {
        environment: {
          environment,
          defaultBranch: "main",
          commit: HEAD,
          cacheFiles: {},
        },
      });

      // Every start, the tools build's and the environment's, asks for the configured size.
      expect(sandbox.starts.length).toBeGreaterThan(0);
      for (const start of sandbox.starts) expect(start.options.instance).toBe("standard-4");
      expect(await agent.repositoryConfig()).toMatchObject({ instance: "standard-4" });
      // The build's own limit is the configured one, inside the deployment's cap.
      expect(entries.find((entry) => entry.event === "sandbox-limits")).toMatchObject({
        instance: "standard-4",
        buildMs: 20 * 60 * 1000,
        requestedInstance: "standard-4",
        requestedBuildMs: 20 * 60 * 1000,
      });
      // verify() runs the check the config names, read back from what prepare stored.
      expect(await agent.verify()).toMatchObject({ ok: true, command: "just lint" });
      expect(sandbox.ran("just lint")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("answers a scripted command per command, and records what ran", async () => {
    const sandbox = fakeSandbox().scriptPrepare({
      headSha: HEAD,
      revisions: { "refs/remotes/origin/pull/7": "2".repeat(40) },
    });
    const agent = planAgent("fake-container-pull-request");

    const prepared = await agent.prepare(REPO, "run-2", undefined, {
      pullRequest: { number: 7, sha: "2".repeat(40) },
    });

    // prepare() fetched the pull request, and the revision's own scripted sha passed the check
    // that the fetch found the pull request's commit: prepare() throws when it did not.
    expect(sandbox.ran("fetch --no-tags origin +refs/pull/7/head")).toHaveLength(1);
    expect(sandbox.ran("rev-parse --verify refs/remotes/origin/pull/7")).toHaveLength(1);
    expect(sandbox.ran("checkout --quiet --detach")).toHaveLength(1);
    expect(prepared.baseSha).toBe(HEAD);
  });

  it("destroys the sandbox through the production cleanup path", async () => {
    const sandbox = fakeSandbox().scriptPrepare({ headSha: HEAD });
    const agent = planAgent("fake-container-destroy");
    await agent.prepare(REPO, "run-3");

    await agent.destroySandbox();

    expect(sandbox.running).toBe(false);
    expect(sandbox.destroys).toBe(1);
  });
});

describe("the container sandbox", () => {
  beforeEach(() => {
    fakeSandbox().reset();
  });

  it("starts the container from an image, from a snapshot, or from nothing", () => {
    const fake = fakeSandbox();

    new ContainerSandbox(fake).start({
      image: "cloudflare/debian-trixie",
      instance: "standard-2",
      entrypoint: ["sleep", "infinity"],
      enableInternet: true,
    });

    expect(fake.starts[0]?.options).toEqual({
      image: "cloudflare/debian-trixie",
      instance: "standard-2",
      entrypoint: ["sleep", "infinity"],
      enableInternet: true,
    });
    fake.reset();

    new ContainerSandbox(fake).start({ snapshot: "snapshot-9" });

    expect(fake.starts[0]?.options).toEqual({ containerSnapshot: { id: "snapshot-9" } });
    fake.reset();

    new ContainerSandbox(fake).start({});

    expect(fake.starts[0]?.options).toEqual({});
  });

  it("runs a command with its cwd, env, stdin and time limit, and returns its output", async () => {
    const fake = fakeSandbox().script([
      { command: "git status", answer: { stdout: "clean\n", stderr: "warn\n", exitCode: 3 } },
    ]);

    const result = await new ContainerSandbox(fake).exec(["git", "status"], {
      cwd: "/workspace",
      env: { CI: "1" },
      stdin: "input",
      timeoutSeconds: 30,
    });

    expect(result).toEqual({ exitCode: 3, stdout: "clean\n", stderr: "warn\n" });
    const [command] = fake.commands;
    // The command runs behind the factory's `timeout` wrapper, as it did before the interface.
    expect(command?.argv).toEqual(["timeout", "--kill-after=5", "30", "git", "status"]);
    expect(command?.cwd).toBe("/workspace");
    expect(command?.env).toEqual({ CI: "1" });
    expect(command?.stdin).toBe("input");
  });

  it("sets the inactivity timeout, snapshots by name, watches the exit and destroys", async () => {
    const fake = fakeSandbox();
    const sandbox = new ContainerSandbox(fake);
    sandbox.start({ image: "cloudflare/debian-trixie" });

    await sandbox.setInactivityTimeout(1000);

    expect(fake.inactivityTimeouts).toEqual([1000]);
    expect(sandbox.running).toBe(true);

    expect(await sandbox.snapshot({ name: "plan" })).toEqual({ id: "snapshot-1", size: 1024 });
    expect(fake.snapshots).toEqual([{ name: "plan" }]);

    // The watch settles when the destroy stops the sandbox.
    const exited = sandbox.monitor();
    await sandbox.destroy();
    await exited;

    expect(sandbox.running).toBe(false);
    expect(fake.destroys).toBe(1);
  });

  it("fails every ask with a fixed reason when the deployment binds no container", async () => {
    const sandbox = new ContainerSandbox(undefined);

    expect(sandbox.running).toBe(false);
    expect(() => sandbox.start({ image: "cloudflare/debian-trixie" })).toThrow(NO_CONTAINER_REASON);
    for (const ask of [
      () => sandbox.exec(["true"], { cwd: "/", env: {}, timeoutSeconds: 1 }),
      () => sandbox.destroy(),
      () => sandbox.monitor(),
      () => sandbox.setInactivityTimeout(1000),
      () => sandbox.snapshot({ name: "plan" }),
    ]) {
      await expect(ask()).rejects.toThrow(NO_CONTAINER_REASON);
    }
  });
});
