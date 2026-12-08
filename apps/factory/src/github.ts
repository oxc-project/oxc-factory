/**
 * GitHub access for the factory's workflows: Octokit authenticated as the GitHub App's
 * installation. Commits go through `src/changes.ts`.
 */
import { App, Octokit as OctokitCore } from "octokit";
import type { FileMode } from "./tools.ts";

export const Octokit = OctokitCore.defaults({
  userAgent: "oxc-factory",
});
export type Octokit = InstanceType<typeof Octokit>;

export interface AppCredentials {
  appId: string;
  /** PKCS#8 PEM ("-----BEGIN PRIVATE KEY-----"); WebCrypto cannot read GitHub's PKCS#1 keys. */
  privateKey: string;
}

/** The App's credentials, from the Worker secrets. Read them inside the step that uses them. */
export function appCredentials(env: Env): AppCredentials {
  return { appId: env.FACTORY_APP_ID, privateKey: env.FACTORY_APP_PRIVATE_KEY };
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
 * Octokit authenticated as the App's installation on `ref`, and the login the App writes as
 * (`<slug>[bot]`), for telling the factory's own comments and commits from people's.
 */
export async function connectApp(
  creds: AppCredentials,
  ref: RepoRef,
): Promise<{ github: Octokit; botLogin: string }> {
  const app = new App({ appId: creds.appId, privateKey: creds.privateKey, Octokit });
  const { data: installation } = await app.octokit.rest.apps.getRepoInstallation(ref);
  // App builds installation clients from the `Octokit` class passed above, defaults included;
  // its return type just doesn't say so.
  const github = (await app.getInstallationOctokit(installation.id)) as Octokit;
  return { github, botLogin: `${installation.app_slug}[bot]` };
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

/** Read-only permissions a scoped token may ask for. */
export type ReadPermissions = { contents?: "read"; metadata?: "read" };

/**
 * A short-lived installation token for `ref` alone, with only `permissions`, all read-only.
 * Revoke it as soon as its one use is done.
 */
export async function createScopedToken(
  creds: AppCredentials,
  ref: RepoRef,
  permissions: ReadPermissions,
): Promise<ReadToken> {
  const app = new App({ appId: creds.appId, privateKey: creds.privateKey });
  const { data: installation } = await app.octokit.rest.apps.getRepoInstallation(ref);
  const { data } = await app.octokit.rest.apps.createInstallationAccessToken({
    installation_id: installation.id,
    repositories: [ref.repo],
    permissions,
  });
  return {
    token: data.token,
    appSlug: installation.app_slug,
    revoke: async () => {
      await new OctokitCore({ auth: data.token }).rest.apps.revokeInstallationAccessToken();
    },
  };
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
  const existing = comments.find(
    (comment) => comment.user?.login === author && comment.body?.includes(marker),
  );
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
