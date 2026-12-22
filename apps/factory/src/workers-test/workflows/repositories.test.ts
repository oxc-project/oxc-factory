/**
 * One deployment, several repositories: which repositories the factory serves (`src/served.ts`),
 * and what each agent keys by the repository it serves.
 *
 * No binding lists the repositories: the factory serves every repository of its own repository's
 * owner with the App installed and a valid `.agents/environment.json`, and each agent only where
 * that file leaves it on. The reads go to the fake GitHub, which serves one repository at a time; another
 * installed repository reads as having no config.
 *
 * A run's repository is the agent's own, read from the agent's name (`${repository}#${issue}`),
 * so two repositories' issues with the same number never share a conversation, a sandbox, a run
 * queue or a rebase queue. The agent's `repository()` is the only place a run learns it, so this
 * file asks each lookup for its agent on a repository the factory does not even serve: what comes
 * back must still name that repository.
 */
import { env } from "cloudflare:workers";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { captainAgent, rebaseAgent, rebaseQueueAgent, triageAgent } from "../../agents.ts";
import { ownRepository } from "../../captain/config.ts";
import { UNSERVED_CONFIG } from "../../environment.ts";
import { weeklyListRunId, weeklyRunId } from "../../filing/weekly.ts";
import { appCredentials, connectApp, parseRepo } from "../../github.ts";
import {
  agentServes,
  canonicalRepository,
  factoryRepository,
  INSTALLED_PAGE,
  listServedRepositories,
  ownedByFactory,
  readDeliveryServed,
} from "../../served.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { reset, setupFakes, teardownFakes } from "../fakes/runs.ts";
import { REPO, SECOND_REPO } from "../queues/support.ts";

const CONFIG = ".agents/environment.json";

/** Seeds the factory's own repository's default branch, with `files` on it. */
async function seedMain(files: Record<string, string> = {}): Promise<void> {
  const github = fakeGitHub();
  github.seedBranch(
    "main",
    await github.seedCommit({ message: "Seed", files: { "AGENTS.md": "# Agents\n", ...files } }),
  );
}

/** The log entries of every level a test's code wrote, oldest first. */
function captureLogs(): Record<string, unknown>[] {
  const logs: Record<string, unknown>[] = [];
  const push = (entry?: unknown) => {
    logs.push(entry as Record<string, unknown>);
  };
  vi.spyOn(console, "log").mockImplementation(push);
  vi.spyOn(console, "warn").mockImplementation(push);
  vi.spyOn(console, "error").mockImplementation(push);
  return logs;
}

beforeAll(setupFakes);
afterAll(teardownFakes);
beforeEach(() => {
  reset();
  fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the repositories the factory serves", () => {
  it("names the factory's own repository from FACTORY_REPO, and serves only its owner's", () => {
    expect(factoryRepository(env)).toBe(REPO);
    expect(ownRepository(env)).toBe(REPO);
    expect(() => factoryRepository({ FACTORY_REPO: " " })).toThrow(/owner\/repo/);
    // The owner decides, whatever the case of either name.
    expect(ownedByFactory(env, SECOND_REPO)).toBe(true);
    expect(ownedByFactory(env, "OXC-Project/anything")).toBe(true);
    expect(ownedByFactory(env, "someone/oxc-factory")).toBe(false);
    expect(ownedByFactory(env, "oxc-project-fork/oxc")).toBe(false);
    // The factory's own keeps FACTORY_REPO's spelling, so its queues keep their names; any other
    // is lower case, so a delivery and a `POST /triage` that spell it differently reach one agent.
    expect(canonicalRepository(env, "OXC-PROJECT/OXC-FACTORY")).toBe(REPO);
    expect(canonicalRepository(env, "oxc-project/Oxc")).toBe("oxc-project/oxc");
  });

  it("serves a repository with a valid config, and none of another owner's, unread", async () => {
    await seedMain({ [CONFIG]: JSON.stringify({ setup: "true", agents: { triage: false } }) });

    const served = await readDeliveryServed(env, REPO, "test");
    expect(served.served).toBe(true);
    if (!served.served) throw new Error("not served");
    // Keys the file leaves out keep their defaults: every agent on but the one it turns off.
    expect(served.config.agents).toMatchObject({ plan: true, review: true, triage: false });
    expect(served.config.agents.self_filing).toBe(false);
    // The read's token was revoked.
    expect(fakeGitHub().tokens).toEqual([]);

    // Another owner's repository is never served, and costs no GitHub read.
    const before = fakeGitHub().requests.length;
    expect(await readDeliveryServed(env, "someone/oxc-factory", "test")).toEqual({
      served: false,
      reason: "owner",
    });
    expect(fakeGitHub().requests.length).toBe(before);
  });

  it("serves no repository whose config is missing or invalid, nor one the App is not on", async () => {
    const logs = captureLogs();
    fakeGitHub().seedNoConfig();
    await seedMain();
    expect(await readDeliveryServed(env, REPO, "missing")).toEqual({
      served: false,
      reason: "no-config",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "environment-missing", runId: "missing", repo: REPO }),
    );

    await seedMain({ [CONFIG]: JSON.stringify({ agents: { plan: "yes" } }) });
    expect(await readDeliveryServed(env, REPO, "invalid")).toEqual({
      served: false,
      reason: "invalid-config",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "environment-invalid", runId: "invalid", repo: REPO }),
    );

    // An owner's repository the App is not installed on.
    expect(await readDeliveryServed(env, "oxc-project/elsewhere", "test")).toEqual({
      served: false,
      reason: "not-installed",
    });
    // A private repository of the owner is never served, whatever its config.
    fakeGitHub().seedInstalledRepository("oxc-project/secret", { private: true });
    expect(await readDeliveryServed(env, "oxc-project/secret", "test")).toEqual({
      served: false,
      reason: "private",
    });
  });

  it("throws on a GitHub failure instead of reading it as served or not served", async () => {
    await seedMain({ [CONFIG]: JSON.stringify({ setup: "true" }) });
    fakeGitHub().failNext("GET", "environment.json", 403, { message: "Server Error" });
    await expect(readDeliveryServed(env, REPO, "outage")).rejects.toThrow();
    // The step's own read throws the same way, so its retries try again.
    fakeGitHub().failNext("GET", "environment.json", 403, { message: "Server Error" });
    const { github } = await connectApp(appCredentials(env), parseRepo(REPO));
    await expect(agentServes(github, env, REPO, "plan", "outage")).rejects.toThrow();
  });

  it("reads each agent's switch in a step, every one off without a config", async () => {
    await seedMain({ [CONFIG]: JSON.stringify({ setup: "true", agents: { review: false } }) });
    const { github } = await connectApp(appCredentials(env), parseRepo(REPO));
    expect(await agentServes(github, env, REPO, "plan", "test")).toBe(true);
    expect(await agentServes(github, env, REPO, "review", "test")).toBe(false);
    // Another owner's repository is off without a read.
    expect(await agentServes(github, env, "someone/else", "plan", "test")).toBe(false);

    fakeGitHub().seedNoConfig();
    await seedMain();
    for (const agent of ["build", "captain", "plan", "rebase", "review", "triage"] as const) {
      expect(await agentServes(github, env, REPO, agent, "test")).toBe(false);
    }
    expect(Object.values(UNSERVED_CONFIG.agents).every((on) => !on)).toBe(true);
  });

  it("lists the installation's served repositories with the agent on, every page", async () => {
    const logs = captureLogs();
    await seedMain({ [CONFIG]: JSON.stringify({ setup: "true", agents: { "bump-deps": false } }) });
    const github = fakeGitHub();
    // The owner's other repository has no config here (the fake serves one repository); an
    // archived one is left out unread; another owner's is left out unread too. Enough of those
    // that the list takes two pages.
    github.seedInstalledRepository(SECOND_REPO);
    github.seedInstalledRepository("oxc-project/old", { archived: true });
    // A private one is never served, never read and never named: its runs would show publicly.
    github.seedInstalledRepository("oxc-project/secret", { private: true });
    for (let n = 0; n < INSTALLED_PAGE; n++) github.seedInstalledRepository(`someone/repo-${n}`);

    expect(await listServedRepositories(env, "plan", "list")).toEqual([REPO]);
    const pages = github.requests.filter((request) =>
      request.url.includes("/installation/repositories"),
    );
    expect(pages).toHaveLength(2);
    // The listing's token was revoked.
    expect(github.tokens).toEqual([]);
    const listed = logs.find((entry) => entry.event === "served-repositories");
    expect(listed).toMatchObject({
      runId: "list",
      agent: "plan",
      installed: INSTALLED_PAGE + 4,
      private: 1,
    });
    expect(JSON.stringify(listed)).not.toContain("secret");
    expect(github.requests.some((request) => request.url.includes("/oxc-project/secret"))).toBe(
      false,
    );
    const left = listed?.left as { repo: string; reason: string }[];
    expect(left).toContainEqual({ repo: SECOND_REPO, reason: "no-config" });
    expect(left).toContainEqual({ repo: "oxc-project/old", reason: "archived" });
    expect(left).toContainEqual({ repo: "someone/repo-0", reason: "owner" });
    // Only the owner's repositories were read: no other owner's config was asked for.
    expect(github.requests.some((request) => request.url.includes("/repos/someone/"))).toBe(false);

    // The agent's own switch decides too: this repository turns the weekly upgrade off.
    expect(await listServedRepositories(env, "bump-deps", "list")).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "served-repositories",
        agent: "bump-deps",
        left: expect.arrayContaining([{ repo: REPO, reason: "agent-off" }]),
      }),
    );
  });

  it("fails the listing on a GitHub failure, so its step retries", async () => {
    await seedMain({ [CONFIG]: JSON.stringify({ setup: "true" }) });
    fakeGitHub().failNext("GET", "/installation/repositories", 403, { message: "Server Error" });
    await expect(listServedRepositories(env, "plan", "outage")).rejects.toThrow();
  });
});

describe("the agents of one deployment's repositories", () => {
  it("gives each agent its own repository, whichever the deployment lists", async () => {
    // A repository the factory does not serve: the agent still serves it, named after it.
    const repository = "someone/else";
    expect(await (await triageAgent(env, repository, 7)).repository()).toBe(repository);
    expect(await (await captainAgent(env, repository, 7)).repository()).toBe(repository);
    expect(await (await rebaseAgent(env, repository, 7)).repository()).toBe(repository);
    // Two repositories' agents for the same issue number each answer their own.
    expect(await (await triageAgent(env, REPO, 7)).repository()).toBe(REPO);
    expect(await (await triageAgent(env, SECOND_REPO, 7)).repository()).toBe(SECOND_REPO);
  });

  it("gives each repository its own rebase queue", () => {
    const first = rebaseQueueAgent(env, REPO);
    const second = rebaseQueueAgent(env, SECOND_REPO);
    // One Durable Object per repository, named after it: the queue reads its own name.
    expect(first.id.name).toBe(REPO);
    expect(second.id.name).toBe(SECOND_REPO);
    expect(first.id.equals(second.id)).toBe(false);
    expect(rebaseQueueAgent(env, REPO).id.equals(first.id)).toBe(true);
    // A delivery's spelling of the factory's own reaches the queue it had under the old list
    // binding: FACTORY_REPO's spelling, so the stored queue survives the change.
    const delivered = canonicalRepository(env, "OXC-Project/OXC-Factory");
    expect(rebaseQueueAgent(env, delivered).id.equals(first.id)).toBe(true);
  });

  it("names each repository in the id its weekly run gets", () => {
    // The cron passes the date alone. Two repositories' weekly runs of that day must not share one
    // Workflows instance: the second would join the first, and its dependencies never bump.
    const date = "2026-01-01";
    expect(weeklyRunId(REPO, date)).toBe("weekly-oxc-project-oxc-factory-2026-01-01");
    expect(weeklyRunId(SECOND_REPO, date)).toBe("weekly-oxc-project-oxc-2026-01-01");
    // A re-delivered cron of one repository and day joins that day's run: the id repeats.
    expect(weeklyRunId(REPO, date)).toBe(weeklyRunId(REPO, date));
    // The list run that starts them names no repository, and never one's run.
    expect(weeklyListRunId(date)).toBe("weekly--list-2026-01-01");
    expect(weeklyListRunId(date)).not.toBe(weeklyRunId("list/x", date));
  });
});
