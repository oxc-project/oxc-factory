/**
 * Which repositories the factory serves. A repository is served when all four hold:
 *
 * 1. its owner is the owner of the factory's own repository (`FACTORY_REPO`), whatever the case:
 *    an outsider who installs the App spends none of the deployment's model or sandbox time;
 * 2. it is public: its runs' reports and logs show on the public website;
 * 3. the GitHub App is installed on it;
 * 4. its default branch has a valid `.agents/environment.json`.
 *
 * Then each agent runs only where that file's `agents` switches leave it on (`agentEnabled()` in
 * `./agents.ts`).
 * A missing file and an invalid one both mean every agent is off. A failed read is never either:
 * it throws, so the webhook answers 503 and a step retries.
 *
 * No list names the served repositories: the webhook checks the one a delivery names
 * (`readDeliveryServed()`), and a cron's loop lists the App's installation on the factory's owner
 * (`listServedRepositories()`).
 */
import { App } from "octokit";
import type { AgentName } from "./agents.ts";
import { readConfig, readRepositoryConfig, type RepositoryConfig } from "./environment.ts";
import { appCredentials, createScopedToken, httpStatus, Octokit, parseRepo } from "./github.ts";
import { describeError, log } from "./log.ts";

/** The one binding that names the factory's own repository, as these helpers read it. */
export interface FactoryBinding {
  FACTORY_REPO: string;
}

/** Why the factory does not serve a repository. */
export type NotServedReason =
  | "owner"
  | "private"
  | "not-installed"
  | "no-config"
  | "invalid-config";

/** Whether the factory serves a repository, and its config when it does. */
export type Served =
  | { served: true; config: RepositoryConfig }
  | { served: false; reason: NotServedReason };

/**
 * The factory's own repository, `owner/repo`, from the `FACTORY_REPO` binding: whose owner every
 * served repository shares, where the captain's allowlist lives, and the repository `POST /triage`
 * works on when it names none. Throws when the binding names no repository.
 */
export function factoryRepository(env: FactoryBinding): string {
  const repository = env.FACTORY_REPO.trim();
  parseRepo(repository);
  return repository;
}

/** Whether `fullName` shares the factory's own repository's owner, whatever the case of either. */
export function ownedByFactory(env: FactoryBinding, fullName: string): boolean {
  const [owner = ""] = fullName.split("/");
  const factoryOwner = parseRepo(factoryRepository(env)).owner;
  return owner.toLowerCase() === factoryOwner.toLowerCase();
}

/**
 * `fullName` as the factory names the repository's agents and queues: `FACTORY_REPO`'s own
 * spelling for the factory's repository, so the names its Durable Objects had under the old list
 * bindings stay the same, and lower case otherwise, so a webhook delivery and a `POST /triage`
 * that spells the repository differently reach the same agent (GitHub ignores the case).
 */
export function canonicalRepository(env: FactoryBinding, fullName: string): string {
  const own = factoryRepository(env);
  return own.toLowerCase() === fullName.toLowerCase() ? own : fullName.toLowerCase();
}

/** What the config read says of a repository the factory's owner owns. */
function servedOf(read: Awaited<ReturnType<typeof readConfig>>): Served {
  if (read.status === "ok") return { served: true, config: read.config };
  return { served: false, reason: read.status === "missing" ? "no-config" : "invalid-config" };
}

/**
 * Whether the factory serves `repository`, on `github`, a client that may read its contents. The
 * owner check comes first, so a repository of another owner costs no read. A failed read throws.
 */
export async function readServed(
  github: Octokit,
  env: FactoryBinding,
  repository: string,
  runId: string,
): Promise<Served> {
  if (!ownedByFactory(env, repository)) return { served: false, reason: "owner" };
  return servedOf(await readConfig(github, repository, runId));
}

/**
 * Whether the factory serves the repository a webhook delivery names, read on a contents:read
 * token for that repository alone, made here and revoked after the read. A repository the App is
 * not installed on is not served; any other failed read throws, so the delivery fails where a
 * person sees it (nothing retries it on its own: a person redelivers it from the App's settings),
 * and it never reads as served or as not served.
 */
export async function readDeliveryServed(
  env: Env,
  repository: string,
  deliveryId: string,
): Promise<Served> {
  if (!ownedByFactory(env, repository)) return { served: false, reason: "owner" };
  let token: Awaited<ReturnType<typeof createScopedToken>>;
  try {
    token = await createScopedToken(appCredentials(env), parseRepo(repository), {
      contents: "read",
    });
  } catch (error) {
    // `getRepoInstallation()` answers 404 for a repository the App is not installed on.
    if (httpStatus(error) === 404) return { served: false, reason: "not-installed" };
    throw error;
  }
  try {
    const github = new Octokit({ auth: token.token });
    // A private repository is never served: its runs' reports show on the public website.
    const { data } = await github.rest.repos.get(parseRepo(repository));
    if (data.private) return { served: false, reason: "private" };
    return servedOf(await readConfig(github, repository, deliveryId));
  } finally {
    await token.revoke().catch((error: unknown) => {
      log("config-token-revoke-failed", { deliveryId, ...describeError(error) }, "warn");
    });
  }
}

/**
 * Whether `agent` may act on `repository` now: the factory serves it and its config leaves the
 * agent on. For a step, on the client it connected; a failed read throws, so the step retries.
 */
export async function agentServes(
  github: Octokit,
  env: FactoryBinding,
  repository: string,
  agent: AgentName,
  runId: string,
): Promise<boolean> {
  if (!ownedByFactory(env, repository)) return false;
  return (await readRepositoryConfig(github, repository, runId)).agents[agent];
}

/** One repository the App's installation lists, as `listServedRepositories()` reads it. */
interface Installed {
  full_name: string;
  archived?: boolean;
  private?: boolean;
}

/** How many repositories one page of the installation's list holds: GitHub's largest page. */
export const INSTALLED_PAGE = 100;

/**
 * The repositories the factory serves with `agent` on: every repository the App's installation on
 * the factory's owner lists, paginated, each one read for its config. The App has one
 * installation per account, and every served repository shares the factory's owner, so the
 * installation on the factory's own repository is the one to list: no other installation's
 * repositories are read. An archived repository is left out, since the factory can write nothing
 * there. Every installed repository's outcome is logged once (`served-repositories`).
 *
 * For a step: it mints one installation token, metadata and contents read only, for the listing
 * and the config reads, and revokes it before it returns. A failed read throws, so the step
 * retries, and no repository is left out for an outage.
 */
export async function listServedRepositories(
  env: Env,
  agent: AgentName,
  runId: string,
): Promise<string[]> {
  const creds = appCredentials(env);
  const own = factoryRepository(env);
  const app = new App({ appId: creds.appId, privateKey: creds.privateKey, Octokit });
  const { data: installation } = await app.octokit.rest.apps.getRepoInstallation(parseRepo(own));
  const { data: token } = await app.octokit.rest.apps.createInstallationAccessToken({
    installation_id: installation.id,
    permissions: { contents: "read", metadata: "read" },
  });
  const github = new Octokit({ auth: token.token });
  try {
    const installed = (await github.paginate(github.rest.apps.listReposAccessibleToInstallation, {
      per_page: INSTALLED_PAGE,
    })) as unknown as Installed[];
    const served: string[] = [];
    const left: { repo: string; reason: NotServedReason | "archived" | "agent-off" }[] = [];
    // A private repository is never served: its runs' reports and logs show on the public
    // website. It is counted, never named, and its config is never read.
    let privateRepos = 0;
    for (const repo of installed) {
      if (repo.private === true) {
        privateRepos += 1;
        continue;
      }
      const repository = canonicalRepository(env, repo.full_name);
      if (repo.archived === true) {
        left.push({ repo: repository, reason: "archived" });
        continue;
      }
      const read = await readServed(github, env, repository, runId);
      if (!read.served) left.push({ repo: repository, reason: read.reason });
      else if (!read.config.agents[agent]) {
        left.push({ repo: repository, reason: "agent-off" });
      } else served.push(repository);
    }
    log("served-repositories", {
      runId,
      agent,
      installed: installed.length,
      private: privateRepos,
      served,
      left,
    });
    return served;
  } finally {
    await github.rest.apps.revokeInstallationAccessToken().catch((error: unknown) => {
      log("served-token-revoke-failed", { runId, ...describeError(error) }, "warn");
    });
  }
}
