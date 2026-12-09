/**
 * The fake sandbox's self-check: `SandboxAgent.prepare()` — the production command path — runs
 * against the fake container from a real Durable Object, its bootstrap and install commands run,
 * and the answers the test scripted come back.
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { PlanAgent } from "../../plan/agent.ts";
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

    const prepared = await planAgent("fake-container-prepare").prepare(REPO, "run-1");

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

    // The scripted answer is what prepare() returned.
    expect(prepared).toEqual({ headSha: HEAD, baseSha: HEAD });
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
