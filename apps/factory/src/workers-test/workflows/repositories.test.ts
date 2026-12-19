/**
 * One deployment, several repositories: what each agent keys by the repository it serves.
 *
 * A run's repository is the agent's own, read from the agent's name (`${repository}#${issue}`),
 * so two repositories' issues with the same number never share a conversation, a sandbox, a run
 * queue or a rebase queue. The agent's `repository()` is the only place a run learns it, so this
 * file asks each lookup for its agent on a repository the bindings do not even list: what comes
 * back must still name that repository.
 *
 * The fake GitHub serves one repository at a time, so nothing here starts a run that reads it:
 * the agents are asked their repository, and the id a cron's run of it gets, and nothing else.
 */
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  bumpAgent,
  captainAgent,
  matchRepository,
  rebaseAgent,
  rebaseQueueAgent,
  repositories,
  servesRepository,
} from "../../agents.ts";
import { ownRepository } from "../../captain/config.ts";
import { setupFakes, teardownFakes } from "../fakes/runs.ts";
import { REPO, SECOND_REPO } from "../queues/support.ts";

describe("the repositories one deployment serves", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);

  it("lists the repositories a binding names, commas or whitespace apart", () => {
    expect(repositories(`${REPO}, ${SECOND_REPO}`)).toEqual([REPO, SECOND_REPO]);
    expect(repositories(`  ${REPO}  `)).toEqual([REPO]);
    expect(repositories("")).toEqual([]);
    expect(matchRepository(`${REPO},${SECOND_REPO}`, SECOND_REPO.toUpperCase())).toBe(SECOND_REPO);
    expect(servesRepository(`${REPO},${SECOND_REPO}`, "other/repo")).toBe(false);
  });

  it("names the factory's own as the first TARGET_REPO lists", () => {
    // The test Worker's binding lists both, the factory's own first, as production does.
    expect(repositories(env.TARGET_REPO)).toEqual([REPO, SECOND_REPO]);
    expect(ownRepository(env)).toBe(REPO);
    // One repository is the factory's own, and a list of several still names it first.
    expect(ownRepository({ TARGET_REPO: SECOND_REPO } as unknown as Env)).toBe(SECOND_REPO);
    expect(ownRepository({ TARGET_REPO: `${SECOND_REPO} ${REPO}` } as unknown as Env)).toBe(
      SECOND_REPO,
    );
    expect(() => ownRepository({ TARGET_REPO: " " } as unknown as Env)).toThrow(/TARGET_REPO/);
  });

  it("gives each agent its own repository, whichever the deployment lists", async () => {
    // A repository no binding lists: the agent still serves it, named after it.
    const repository = "someone/else";
    expect(await (await bumpAgent(env, repository)).repository()).toBe(repository);
    expect(await (await captainAgent(env, repository, 7)).repository()).toBe(repository);
    expect(await (await rebaseAgent(env, repository, 7)).repository()).toBe(repository);
    // A bump-deps agent is named after its repository alone, and still answers its own.
    expect(await (await bumpAgent(env, REPO)).repository()).toBe(REPO);
    expect(await (await bumpAgent(env, SECOND_REPO)).repository()).toBe(SECOND_REPO);
  });

  it("gives each repository its own rebase queue", () => {
    const first = rebaseQueueAgent(env, REPO);
    const second = rebaseQueueAgent(env, SECOND_REPO);
    // One Durable Object per repository, named after it: the queue reads its own name.
    expect(first.id.name).toBe(REPO);
    expect(second.id.name).toBe(SECOND_REPO);
    expect(first.id.equals(second.id)).toBe(false);
    expect(rebaseQueueAgent(env, REPO).id.equals(first.id)).toBe(true);
  });

  it("names each repository in the id its cron run gets", async () => {
    // The cron passes the date alone. Two repositories' runs of that day must not share one
    // Workflows instance: the second would join the first, and its dependencies never bump.
    const date = "2026-01-01";
    const first = await bumpAgent(env, REPO);
    const second = await bumpAgent(env, SECOND_REPO);
    expect(await first.runId(date)).toBe("bump-oxc-project-oxc-factory-2026-01-01");
    expect(await second.runId(date)).toBe("bump-oxc-project-oxc-2026-01-01");
    // A re-delivered cron of one repository and day joins that day's run: the id repeats.
    expect(await (await bumpAgent(env, REPO)).runId(date)).toBe(await first.runId(date));
  });
});
