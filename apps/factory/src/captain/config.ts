/**
 * The captain's allowlist: `.agents/captain.json` in the factory's own repository, read through
 * the API at the default branch's head, never from a target repository, so a target's maintainer
 * cannot widen it. It lists other repositories the captain may read. Each one is checked live
 * before it is read: the App must be installed there, and the repository must be public, because
 * a private repository's text would otherwise reach a public reply.
 */
import { z } from "zod";
import { fileAt, httpStatus, parseRepo, type Octokit, type RepoRef } from "../github.ts";

/** Where the factory lists the repositories the captain may read. */
export const CAPTAIN_CONFIG_PATH = ".agents/captain.json";

/** The file's size cap, in UTF-8 bytes. */
export const MAX_CAPTAIN_CONFIG_BYTES = 16 * 1024;

/** Most repositories the list may name. */
export const MAX_CAPTAIN_REPOSITORIES = 20;

/** A repository's full name, `owner/repo`, as GitHub writes one. */
const FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

const configSchema = z
  .object({
    /** `owner/repo` names, other than this repository, which the captain may always read. */
    repositories: z.array(z.string().regex(FULL_NAME)).max(MAX_CAPTAIN_REPOSITORIES).default([]),
  })
  .strict();

/** The allowlist a file gives, or why it gives none. Plain JSON, so a Workflow step can return it. */
export type ParsedCaptainConfig =
  | { ok: true; repositories: string[] }
  | { ok: false; error: string };

/**
 * The first spelling of each repository, so a list that names one twice is read once: a
 * repository compares without case, as GitHub's do.
 */
function distinct(repositories: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const repository of repositories) {
    const key = repository.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(repository);
  }
  return kept;
}

/**
 * Parses and validates the file's text. A file that does not parse, or that breaks a cap, allows
 * nothing: the caller logs `error` and reads this repository alone.
 */
export function parseCaptainConfig(text: string): ParsedCaptainConfig {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_CAPTAIN_CONFIG_BYTES) {
    return { ok: false, error: `${bytes} bytes, over the ${MAX_CAPTAIN_CONFIG_BYTES}-byte cap` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${String(error)}` };
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; "),
    };
  }
  return { ok: true, repositories: distinct(parsed.data.repositories) };
}

/**
 * The factory's own repository: the first `TARGET_REPO` lists. A deployment of several
 * repositories bumps each one's dependencies (`repositories()` in `src/agents.ts` reads the
 * list), and the factory's own holds what the deployment itself needs, never a target's.
 * Throws when the binding lists none.
 */
export function ownRepository(env: Env): string {
  // The list's own spelling, as `repositories()` reads it: commas or whitespace apart.
  const [first = ""] = env.TARGET_REPO.split(/[\s,]+/).filter((repository) => repository !== "");
  if (first === "") throw new Error("TARGET_REPO lists no repository");
  return first;
}

/**
 * The factory's own repository, where the allowlist lives (`ownRepository()`). Its
 * `.agents/captain.json` is the one allowlist every repository the captain answers on reads, so
 * no target repository's maintainer can widen it.
 */
export function allowlistRepo(env: Env): RepoRef {
  return parseRepo(ownRepository(env));
}

/**
 * The allowlist as the factory's repository has it at its default branch's head, through the API:
 * a missing file is an empty list, and a file that does not parse is `ok: false`, which allows
 * nothing.
 */
export async function readCaptainConfig(
  github: Octokit,
  ref: RepoRef,
): Promise<ParsedCaptainConfig> {
  const { data } = await github.rest.repos.get(ref);
  const { data: branch } = await github.rest.repos.getBranch({
    ...ref,
    branch: data.default_branch,
  });
  const text = await fileAt(github, ref, CAPTAIN_CONFIG_PATH, branch.commit.sha);
  if (text === null) return { ok: true, repositories: [] };
  return parseCaptainConfig(text);
}

/**
 * The App's own client: `new App({ appId, privateKey, Octokit }).octokit`, with the unthrottled
 * `Octokit` from `../github.ts`, which `getRepoInstallation` takes, since it needs a JWT rather
 * than an installation token. A test's fake fits it too.
 */
export interface AppClient {
  rest: {
    apps: {
      getRepoInstallation(ref: RepoRef): Promise<{ data: { id: number } }>;
    };
  };
}

/**
 * Whether the App is installed on `fullName`, read live: false when GitHub answers 404. Needs the
 * App's own client (`app.octokit`), since `getRepoInstallation` takes a JWT.
 */
export async function appInstalled(app: AppClient, fullName: string): Promise<boolean> {
  try {
    await app.rest.apps.getRepoInstallation(parseRepo(fullName));
    return true;
  } catch (error) {
    if (httpStatus(error) === 404) return false;
    throw error;
  }
}

/**
 * Whether `fullName` is public, read live with a client that can read it (an installation's):
 * false when it is private, or when GitHub does not find it.
 */
export async function repositoryPublic(github: Octokit, fullName: string): Promise<boolean> {
  try {
    const { data } = await github.rest.repos.get(parseRepo(fullName));
    return !data.private;
  } catch (error) {
    if (httpStatus(error) === 404) return false;
    throw error;
  }
}
