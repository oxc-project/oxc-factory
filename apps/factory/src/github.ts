/**
 * GitHub access for the factory's workflows: Octokit authenticated as the GitHub App's
 * installation. Commits go through `src/changes.ts`.
 */
import { App, Octokit as OctokitCore } from "octokit";
import { formerAppLogins, ownLogins, type OwnLogins } from "./app-logins.ts";
import { SANDBOX_BRANCH, SANDBOX_WORKFLOW_PATH } from "./runner/template.ts";
import type { FileMode } from "./tools.ts";

/**
 * Every client the factory makes, the App's own included (pass it to `new App()`).
 *
 * No client keeps state outside its own request. The Workflow steps, the Durable Objects and the
 * webhook share one isolate, and a promise or timer one request leaves in shared state is dead to
 * the others once that request ends: a call another request cancelled mid-flight (a run torn down
 * mid-step, a webhook whose sender hung up) would park every later call that waits on it, for the
 * isolate's life. So throttling is off: `@octokit/plugin-throttling` queues every client's calls
 * through isolate-wide limiters, one installation token request and one write at a time. A rate
 * limit fails the call instead of sleeping in it, and the step's own retry tries again.
 * `@octokit/plugin-retry` stays: its limiter is per request.
 */
export const Octokit = OctokitCore.defaults({
  userAgent: "oxc-factory",
  throttle: { enabled: false },
});
export type Octokit = InstanceType<typeof Octokit>;

export interface AppCredentials {
  appId: string;
  /** PKCS#8 PEM ("-----BEGIN PRIVATE KEY-----"); WebCrypto cannot read GitHub's PKCS#1 keys. */
  privateKey: string;
  /**
   * The logins of the Apps the factory acted as before this one (`FACTORY_FORMER_APP_LOGINS`),
   * whose objects still count as the factory's own (`ownLogins()`). None when absent.
   */
  formerLogins?: readonly string[];
}

/** The App's credentials, from the Worker secrets. Read them inside the step that uses them. */
export function appCredentials(env: Env): AppCredentials {
  return {
    appId: env.FACTORY_APP_ID,
    privateKey: env.FACTORY_APP_PRIVATE_KEY,
    formerLogins: formerAppLogins(env.FACTORY_FORMER_APP_LOGINS),
  };
}

// A type alias (not an interface) so it satisfies Octokit's index-signature parameter types.
export type RepoRef = {
  owner: string;
  repo: string;
};

export function parseRepo(fullName: string): RepoRef {
  const [owner, repo, ...rest] = fullName.split("/");
  if (!owner || !repo || rest.length > 0) {
    throw new Error(`Invalid repository "${fullName}", expected "owner/repo"`);
  }
  return { owner, repo };
}

/**
 * Octokit authenticated as the App's installation on `ref`, the login the App writes as
 * (`<slug>[bot]`), and every login whose objects are the factory's own (`ownLogins`: that login,
 * then `creds.formerLogins`), for telling the factory's own comments and commits from people's.
 *
 * The installation token is minted here, in the caller's request, never through
 * `app.getInstallationOctokit()`: `@octokit/auth-app` shares one in-flight token request per
 * installation across the isolate (a module-level map), so every caller waits on whichever asked
 * first, and if that request is cancelled before GitHub answers, its promise never settles and is
 * never removed: every later `connectApp()` for the installation hangs (see `Octokit` above). Each
 * call mints its own token, as each call's new `App` did before. It lasts an hour and is not
 * refreshed, so a client serves the step or the request that connected, not a longer one.
 */
export async function connectApp(creds: AppCredentials, ref: RepoRef): Promise<AppConnection> {
  const app = new App({ appId: creds.appId, privateKey: creds.privateKey, Octokit });
  const { data: installation } = await app.octokit.rest.apps.getRepoInstallation(ref);
  const { data: token } = await app.octokit.rest.apps.createInstallationAccessToken({
    installation_id: installation.id,
  });
  const botLogin = `${installation.app_slug}[bot]`;
  return {
    github: new Octokit({ auth: token.token }),
    botLogin,
    ownLogins: ownLogins(botLogin, creds.formerLogins),
  };
}

/** What `connectApp()` answers. */
export interface AppConnection {
  github: Octokit;
  /** The current App's login, the one its writes carry: the only author whose comments it edits. */
  botLogin: string;
  /** Every login whose objects are the factory's own, `botLogin` first (`OwnLogins`). */
  ownLogins: OwnLogins;
}

export interface ReadToken {
  token: string;
  /** Slug of the App the credentials belong to, logged so a wrong key shows up at once. */
  appSlug: string;
  /** Revokes the token right away instead of waiting for its 1-hour expiry. */
  revoke(): Promise<void>;
}

/**
 * A short-lived token that can only read `ref`'s contents, for cloning a private repository
 * into the sandbox. Revoke it as soon as the clone is done.
 */
export function createReadToken(creds: AppCredentials, ref: RepoRef): Promise<ReadToken> {
  return createScopedToken(creds, ref, { contents: "read" });
}

/**
 * Read-only permissions a scoped token may ask for. `issues`, `pull_requests`, `contents`,
 * `checks` and `actions` are what the captain's read tools need. `members` is the organization's
 * Members permission, which the captain's access check asks for so that a private member counts;
 * `createScopedToken()` leaves it out when the installation does not hold it.
 */
export type ReadPermissions = {
  contents?: "read";
  metadata?: "read";
  issues?: "read";
  pull_requests?: "read";
  checks?: "read";
  actions?: "read";
  members?: "read";
};

/** Revokes an installation token right away, instead of waiting for its 1-hour expiry. */
async function revokeInstallationToken(token: string): Promise<void> {
  await new Octokit({ auth: token }).rest.apps.revokeInstallationAccessToken();
}

/**
 * A short-lived installation token for `ref` alone, with only `permissions`, all read-only.
 * Revoke it as soon as its one use is done.
 *
 * `members` is asked for only when the installation holds it: GitHub refuses a token that asks
 * for a permission its installation lacks, and an App installed without the organization's
 * Members permission still makes every other token it made before.
 */
export async function createScopedToken(
  creds: AppCredentials,
  ref: RepoRef,
  permissions: ReadPermissions,
): Promise<ReadToken> {
  const app = new App({ appId: creds.appId, privateKey: creds.privateKey, Octokit });
  const { data: installation } = await app.octokit.rest.apps.getRepoInstallation(ref);
  const held = installation.permissions as Record<string, string | undefined> | undefined;
  const { members, ...rest } = permissions;
  const { data } = await app.octokit.rest.apps.createInstallationAccessToken({
    installation_id: installation.id,
    repositories: [ref.repo],
    permissions: members !== undefined && held?.members !== undefined ? { ...rest, members } : rest,
  });
  return {
    token: data.token,
    appSlug: installation.app_slug,
    revoke: async () => {
      await revokeInstallationToken(data.token);
    },
  };
}

/** A read-only token for one installation, and the repositories it covers. */
export interface InstallationReadToken extends ReadToken {
  /** The full names (`owner/repo`) of the repositories this token may read. */
  repositories: string[];
  /** The permissions the token was given: those asked for that the installation holds. */
  permissions: ReadPermissions;
}

/**
 * The permissions of `asked` that `held`, an installation's permissions as GitHub lists them,
 * grants at read level or above. GitHub refuses a whole token that asks for one permission its
 * installation lacks, so a token asks only for these. Without a list, all of `asked`.
 */
export function heldPermissions(
  asked: ReadPermissions,
  held: Readonly<Record<string, string | undefined>> | undefined,
): ReadPermissions {
  if (held === undefined) return { ...asked };
  const kept: Record<string, "read"> = {};
  for (const [name, level] of Object.entries(asked)) {
    if (level === undefined) continue;
    const grant = held[name];
    if (grant === "read" || grant === "write" || grant === "admin") kept[name] = level;
  }
  return kept as ReadPermissions;
}

/**
 * One short-lived read-only token per installation that `refs` reach, each covering every
 * repository in `refs` on that installation: the captain's read tools read this repository and
 * the allowlist's with one token per installation, not one per repository.
 *
 * A repository the App is not installed on is left out of the tokens, so the caller sees it by
 * comparing `repositories` with what it asked for. Each token asks only for the `permissions` its
 * installation holds (`heldPermissions()`), and says which it got, so a read that needs one the
 * App lacks can say so instead of every read failing. Revoke every token when the turn ends, and
 * never let a token's text reach a step's result: create, use and revoke it inside the Durable
 * Object or the step.
 */
export async function createInstallationReadTokens(
  creds: AppCredentials,
  refs: readonly RepoRef[],
  permissions: ReadPermissions,
): Promise<InstallationReadToken[]> {
  const app = new App({ appId: creds.appId, privateKey: creds.privateKey, Octokit });
  const installations = new Map<
    number,
    {
      appSlug: string;
      owner: string;
      repos: string[];
      permissions: ReadPermissions;
      held: Readonly<Record<string, string | undefined>> | undefined;
    }
  >();
  for (const ref of refs) {
    let installation: { id: number; app_slug: string; permissions?: object };
    try {
      ({ data: installation } = await app.octokit.rest.apps.getRepoInstallation(ref));
    } catch (error) {
      // 404: the App is not installed on this repository, so no token can read it.
      if (httpStatus(error) === 404) continue;
      throw error;
    }
    const held = installation.permissions as Record<string, string | undefined> | undefined;
    const known = installations.get(installation.id);
    if (known) {
      if (!known.repos.includes(ref.repo)) known.repos.push(ref.repo);
    } else {
      // One installation belongs to one account, so its repositories share this owner.
      installations.set(installation.id, {
        appSlug: installation.app_slug,
        owner: ref.owner,
        repos: [ref.repo],
        permissions: heldPermissions(permissions, held),
        held,
      });
    }
  }
  const tokens: InstallationReadToken[] = [];
  try {
    for (const [installationId, installation] of installations) {
      const { data } = await app.octokit.rest.apps
        .createInstallationAccessToken({
          installation_id: installationId,
          repositories: installation.repos,
          permissions: installation.permissions,
        })
        .catch((error: unknown) => {
          throw refusedTokenError(error, installation);
        });
      tokens.push({
        token: data.token,
        appSlug: installation.appSlug,
        repositories: installation.repos.map((repo) => `${installation.owner}/${repo}`),
        permissions: installation.permissions,
        revoke: async () => {
          await revokeInstallationToken(data.token);
        },
      });
    }
  } catch (error) {
    // Do not leave the tokens already made live behind when a later one fails.
    await Promise.all(tokens.map((token) => token.revoke().catch(() => {})));
    throw error;
  }
  return tokens;
}

/** `level` pairs as `name (level)`, sorted, or `none` for an empty or missing list. */
function permissionList(permissions: Readonly<Record<string, string | undefined>> | undefined) {
  const pairs = Object.entries(permissions ?? {})
    .filter((pair): pair is [string, string] => pair[1] !== undefined)
    .map(([name, level]) => `${name} (${level})`)
    .sort();
  return pairs.length === 0 ? "none" : pairs.join(", ");
}

/**
 * GitHub's refusal of a read token, with what the token asked for and what the installation
 * lists, so a reader of the error sees which permission is missing. GitHub's own message names
 * none. Permission names and levels only: never a token.
 */
export function refusedTokenError(
  error: unknown,
  installation: {
    owner: string;
    repos: readonly string[];
    permissions: ReadPermissions;
    held: Readonly<Record<string, string | undefined>> | undefined;
  },
): Error {
  const message = error instanceof Error ? error.message : String(error);
  const where = installation.repos.map((repo) => `${installation.owner}/${repo}`).join(", ");
  return new Error(
    `GitHub refused the captain's read token for ${where}: ${message} ` +
      `Asked for: ${permissionList(installation.permissions)}. ` +
      `The installation lists: ${installation.held === undefined ? "no permissions list" : permissionList(installation.held)}.`,
    { cause: error },
  );
}

/**
 * The commit `tag` points at in `ref`, following annotated tags, or null if `ref` has no such
 * tag. Only `refs/tags/` is looked up, so a branch or a bare SHA never matches.
 */
export async function resolveTagCommit(
  github: Octokit,
  ref: RepoRef,
  tag: string,
): Promise<string | null> {
  try {
    let { object } = (await github.rest.git.getRef({ ...ref, ref: `tags/${tag}` })).data;
    for (let depth = 0; object.type === "tag" && depth < 5; depth++) {
      object = (await github.rest.git.getTag({ ...ref, tag_sha: object.sha })).data.object;
    }
    return object.type === "commit" ? object.sha : null;
  } catch (error) {
    if (httpStatus(error) === 404) return null;
    throw error;
  }
}

/** A file as the sandbox changed it, for committing through the GitHub API. */
export interface FileChange {
  path: string;
  /** Base64 file content (a symbolic link's target), or null when the file was deleted. */
  contentBase64: string | null;
  /** The file's Git mode; for a deleted file, the mode it had. */
  mode: FileMode;
  /** Set when the path was a symbolic link before and is not one now. */
  wasLink?: true;
}

/** Decodes base64, as the sandbox and the contents API send files, to UTF-8 text. */
export function decodeBase64Utf8(base64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
}

/** The HTTP status of an Octokit request error, if it has one. */
export function httpStatus(error: unknown): number | undefined {
  return (error as { status?: number }).status;
}

/**
 * What the repository holds at `path` at commit `sha`: nothing, a file's text, or another kind of
 * entry (`dir`, `submodule`, or a `symlink` the contents API does not resolve to a file).
 */
export type RepoEntry =
  | { kind: "missing" }
  | { kind: "file"; text: string }
  | { kind: "other"; type: string };

/** The entry at `path` at commit `sha`; see `RepoEntry`. */
export async function entryAt(
  github: Octokit,
  ref: RepoRef,
  path: string,
  sha: string,
): Promise<RepoEntry> {
  try {
    const { data } = await github.rest.repos.getContent({ ...ref, path, ref: sha });
    if (Array.isArray(data)) return { kind: "other", type: "dir" };
    if (data.type !== "file") return { kind: "other", type: data.type };
    // Above 1 MB (a lockfile, say) the contents API leaves `content` empty; the blob has it.
    if (data.encoding === "none") {
      const { data: blob } = await github.rest.git.getBlob({ ...ref, file_sha: data.sha });
      return { kind: "file", text: decodeBase64Utf8(blob.content) };
    }
    return { kind: "file", text: decodeBase64Utf8(data.content) };
  } catch (error) {
    if (httpStatus(error) === 404) return { kind: "missing" };
    throw error;
  }
}

/** A file's text at commit `sha`, or null if there is no such file there. */
export async function fileAt(
  github: Octokit,
  ref: RepoRef,
  path: string,
  sha: string,
): Promise<string | null> {
  const entry = await entryAt(github, ref, path, sha);
  return entry.kind === "file" ? entry.text : null;
}

/** Whether `login` may push to `ref`: write, maintain or admin. */
export async function hasWriteAccess(
  github: Octokit,
  ref: RepoRef,
  login: string,
): Promise<boolean> {
  try {
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
      ...ref,
      username: login,
    });
    // `permission` folds maintain into write and triage into read.
    return data.permission === "admin" || data.permission === "write";
  } catch (error) {
    if (httpStatus(error) === 404) return false;
    throw error;
  }
}

/**
 * Whether `login` is a maintainer of `ref`: `maintain` or `admin`, read live. Stricter than
 * `hasWriteAccess()`, which folds maintain into write; only the captain's requests need it.
 */
export async function hasMaintainAccess(
  github: Octokit,
  ref: RepoRef,
  login: string,
): Promise<boolean> {
  try {
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
      ...ref,
      username: login,
    });
    // `permission` folds maintain into write, so only `role_name` tells a maintainer from a
    // writer.
    return data.role_name === "admin" || data.role_name === "maintain";
  } catch (error) {
    if (httpStatus(error) === 404) return false;
    throw error;
  }
}

/**
 * Whether `login` is a member of organization `org`, read live. A token that holds the
 * organization's Members permission sees private members; without it GitHub answers 403 or 404
 * for a private member, so the public membership is read next, which needs no permission. A user
 * account (no such organization), an outside collaborator or a non-member is false. Any other
 * read error is thrown, so a failed check never counts as yes.
 */
export async function isOrgMember(github: Octokit, org: string, login: string): Promise<boolean> {
  try {
    // 204 is a member. A requester GitHub does not count as a member gets 302 to the public
    // check instead; whether fetch followed it or not, the public check below decides.
    const answered: number = (
      await github.rest.orgs.checkMembershipForUser({ org, username: login })
    ).status;
    if (answered === 204) return true;
  } catch (error) {
    const status = httpStatus(error);
    if (status !== 404 && status !== 403) throw error;
  }
  try {
    const { status } = await github.rest.orgs.checkPublicMembershipForUser({
      org,
      username: login,
    });
    return status === 204;
  } catch (error) {
    if (httpStatus(error) === 404) return false;
    throw error;
  }
}

export interface LabelSpec {
  name: string;
  color: string;
  description: string;
}

/** Creates the labels in `specs` that `existing` lacks. Tolerates a concurrent create. */
export async function ensureLabels(
  github: Octokit,
  ref: RepoRef,
  existing: readonly string[],
  specs: readonly LabelSpec[],
): Promise<void> {
  const have = new Set(existing.map((name) => name.toLowerCase()));
  for (const spec of specs) {
    if (have.has(spec.name.toLowerCase())) continue;
    try {
      await github.rest.issues.createLabel({ ...ref, ...spec });
    } catch (error) {
      // 422: someone created it meanwhile.
      if (httpStatus(error) !== 422) throw error;
    }
  }
}

/** Removes `names` from an issue, ignoring labels it no longer has. */
export async function removeLabels(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  names: readonly string[],
): Promise<void> {
  for (const name of names) {
    try {
      await github.rest.issues.removeLabel({ ...ref, issue_number: issue, name });
    } catch (error) {
      if (httpStatus(error) !== 404) throw error;
    }
  }
}

/** A comment as `issues.listComments` returns it. */
export type IssueComment = Awaited<
  ReturnType<Octokit["rest"]["issues"]["listComments"]>
>["data"][number];

/**
 * The comment of `author` among `comments` that holds `marker`, or null: the one a write edits.
 * It reads comments the caller has already listed, so a write that also minimizes, or that has to
 * know whose comment the live one is, lists the issue once (`upsertMarkedComment()` below, and
 * `StatusOwner` in `status/owner.ts`).
 */
export function findMarkedComment<
  C extends { user?: { login: string } | null; body?: string | null },
>(comments: readonly C[], author: string, marker: string): C | null {
  return (
    comments.find(
      (comment) => comment.user?.login === author && (comment.body ?? "").includes(marker),
    ) ?? null
  );
}

/**
 * Updates the comment of `author` on `issue` that contains `marker`, or creates it. Looking
 * first makes a retried step update its comment instead of posting a second one. `render` may
 * be a function of the issue's comments, read once for both.
 */
export async function upsertMarkedComment(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  author: string,
  marker: string,
  render: string | ((comments: readonly IssueComment[]) => string),
): Promise<string> {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  const body = typeof render === "string" ? render : render(comments);
  const existing = findMarkedComment(comments, author, marker);
  if (existing) {
    const { data } = await github.rest.issues.updateComment({
      ...ref,
      comment_id: existing.id,
      body,
    });
    return data.html_url;
  }
  const { data } = await github.rest.issues.createComment({ ...ref, issue_number: issue, body });
  return data.html_url;
}

/**
 * The reason the runner's dispatch fails when the App may not start a workflow: GitHub answers 403
 * or 404 to `POST .../actions/workflows/{file}/dispatches` without the repository's Actions write
 * permission, and the factory says so in a fixed phrase rather than passing GitHub's text on.
 */
export const NO_ACTIONS_WRITE_REASON =
  "The App cannot dispatch the sandbox workflow: it needs the repository's Actions write permission.";

/** The sandbox workflow's file name, which the dispatch endpoint takes in place of an id. */
export const SANDBOX_WORKFLOW_FILE = SANDBOX_WORKFLOW_PATH.split("/").at(-1) ?? "";

/** What GitHub answers to a dispatch that asks for the run's details. */
interface WorkflowDispatchDetails {
  workflow_run_id?: number;
}

/**
 * Dispatches the repository's one sandbox workflow, on the fixed `factory/sandbox` branch, and
 * returns the run's id. `return_run_details` makes GitHub answer the new run instead of an empty
 * 204, so the coordinator records the run the dispatch started, not a guessed one. Only that one
 * file is ever dispatched: the path is built from `SANDBOX_WORKFLOW_FILE`, never from an argument.
 */
export async function dispatchSandboxWorkflow(
  github: Octokit,
  ref: RepoRef,
  inputs: Readonly<Record<string, string>> = {},
): Promise<string> {
  let data: WorkflowDispatchDetails;
  try {
    const response = await github.request<WorkflowDispatchDetails>({
      method: "POST",
      url: "/repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches",
      ...ref,
      workflow_id: SANDBOX_WORKFLOW_FILE,
      ref: SANDBOX_BRANCH,
      ...(Object.keys(inputs).length === 0 ? {} : { inputs }),
      return_run_details: true,
    });
    data = response.data ?? {};
  } catch (error) {
    const status = httpStatus(error);
    if (status === 403 || status === 404) throw new Error(NO_ACTIONS_WRITE_REASON);
    throw error;
  }
  const runId = data.workflow_run_id;
  if (typeof runId !== "number" || !Number.isSafeInteger(runId) || runId <= 0) {
    throw new Error("GitHub did not name the run the sandbox workflow dispatch started.");
  }
  return String(runId);
}

/** Cancels a sandbox run through the API, on the repository the dispatch recorded it for. */
export async function cancelSandboxRun(
  github: Octokit,
  ref: RepoRef,
  runId: string,
): Promise<void> {
  const id = Number(runId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Invalid sandbox run id "${runId}".`);
  }
  try {
    await github.rest.actions.cancelWorkflowRun({ ...ref, run_id: id });
  } catch (error) {
    // 409: the run already ended, so there is nothing left to cancel.
    if (httpStatus(error) === 409) return;
    throw error;
  }
}

/** A repository's numeric ids, which a runner record carries instead of its name. */
export interface RepositoryIds {
  /** The full name `owner/repo`, as every GitHub call and every record names the repository. */
  repository: string;
  /** The repository's numeric id, as a string: the coordinator's own name. */
  repositoryId: string;
  /** The repository owner's numeric id, as a string. */
  ownerId: string;
}

/**
 * Reads the repository's numeric id and its owner's, which a run's record carries: `RepoRef` holds
 * names only, and a record needs the ids. One read serves the coordinator's key and the token's
 * claims for the run.
 */
export async function repositoryIds(github: Octokit, ref: RepoRef): Promise<RepositoryIds> {
  const { data } = await github.rest.repos.get(ref);
  return {
    repository: `${ref.owner}/${ref.repo}`,
    repositoryId: String(data.id),
    ownerId: String(data.owner.id),
  };
}
