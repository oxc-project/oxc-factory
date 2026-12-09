/**
 * The fake GitHub's self-check: production code (`src/github.ts`) mints an installation token and
 * reads the repository through it from inside a Durable Object, and the factory's writes land in
 * the fake for the next step to read.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  appCredentials,
  connectApp,
  createReadToken,
  ensureLabels,
  fileAt,
  hasWriteAccess,
  parseRepo,
  upsertMarkedComment,
} from "../../github.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { fakeGitHub } from "./github.ts";
import { reset, setupFakes, teardownFakes } from "./runs.ts";

const REPO = "oxc-project/oxc-factory";
const POLICY = '{"paths": []}';
let head = "";

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

describe("the fake GitHub", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    head = await github.seedCommit({
      message: "Seed the repository",
      files: { ".agents/policy.json": POLICY, "AGENTS.md": "# Agents\n" },
    });
    github.seedBranch("main", head);
  });

  it("mints an App installation token and reads the repository from a Durable Object", async () => {
    const read = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const creds = appCredentials(env);
      const token = await createReadToken(creds, ref);
      const { github, botLogin } = await connectApp(creds, ref);
      const policy = await fileAt(github, ref, ".agents/policy.json", head);
      const missing = await fileAt(github, ref, "nope.txt", head);
      const writable = await hasWriteAccess(github, ref, "maintainer");
      const anonymous = await hasWriteAccess(github, ref, "stranger");
      await token.revoke();
      return {
        token: token.token,
        appSlug: token.appSlug,
        botLogin,
        policy,
        missing,
        writable,
        anonymous,
      };
    });

    expect(read.policy).toBe(POLICY);
    expect(read.missing).toBeNull();
    expect(read.appSlug).toBe("oxc-factory");
    expect(read.botLogin).toBe("oxc-factory[bot]");
    expect(read.writable).toBe(true);
    expect(read.anonymous).toBe(false);
    expect(read.token.startsWith("ghs_")).toBe(true);
    expect(fakeGitHub().tokens).toHaveLength(0);
    // Every call the Durable Object made is recorded, oldest first.
    const requests = fakeGitHub().requests;
    expect(
      requests.some(
        (request) => request.method === "POST" && request.url.endsWith("/access_tokens"),
      ),
    ).toBe(true);
    expect(
      requests.some((request) => request.method === "GET" && request.url.includes("/contents/")),
    ).toBe(true);
    expect(
      requests.some(
        (request) => request.method === "DELETE" && request.url.endsWith("/installation/token"),
      ),
    ).toBe(true);
  });

  it("keeps the factory's writes: labels and a marked comment it updates", async () => {
    fakeGitHub().seedIssue({
      number: 7,
      title: "A direction",
      body: "Plan this",
      labels: ["plan: run"],
    });
    const result = await runInDurableObject(planAgent("fake-github"), async () => {
      const { github } = await connectApp(appCredentials(env), parseRepo(REPO));
      const ref = parseRepo(REPO);
      await ensureLabels(
        github,
        ref,
        [],
        [{ name: "plan: ready", color: "c5def5", description: "ready" }],
      );
      const first = await upsertMarkedComment(
        github,
        ref,
        7,
        "oxc-factory[bot]",
        "<!-- mark -->",
        "<!-- mark --> one",
      );
      const second = await upsertMarkedComment(
        github,
        ref,
        7,
        "oxc-factory[bot]",
        "<!-- mark -->",
        "<!-- mark --> two",
      );
      return { first, second };
    });

    const issue = fakeGitHub().issue(7);
    expect(result.first).toBe(result.second);
    expect(issue?.comments).toHaveLength(1);
    expect(issue?.comments[0]?.body).toBe("<!-- mark --> two");
  });
});
