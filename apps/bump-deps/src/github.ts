/**
 * GitHub access for the bump-deps workflow: Octokit authenticated as the GitHub App's
 * installation, with `octokit-plugin-create-pull-request` for commit-and-PR in one call.
 */
import { App, Octokit as OctokitCore } from "octokit";
import { DELETE_FILE, createPullRequest } from "octokit-plugin-create-pull-request";

export const Octokit = OctokitCore.plugin(createPullRequest).defaults({
  userAgent: "oxc-factory-bump-deps",
});
export type Octokit = InstanceType<typeof Octokit>;

export interface AppCredentials {
  appId: string;
  /** PKCS#8 PEM ("-----BEGIN PRIVATE KEY-----"); WebCrypto cannot read GitHub's PKCS#1 keys. */
  privateKey: string;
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

/** Returns Octokit authenticated as the App's installation on `ref`. */
export async function connect(creds: AppCredentials, ref: RepoRef): Promise<Octokit> {
  const app = new App({ appId: creds.appId, privateKey: creds.privateKey, Octokit });
  const { data: installation } = await app.octokit.rest.apps.getRepoInstallation(ref);
  // App builds installation clients from the `Octokit` class passed above, plugin included;
  // its return type just doesn't carry the plugin.
  return (await app.getInstallationOctokit(installation.id)) as Octokit;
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
export async function createReadToken(creds: AppCredentials, ref: RepoRef): Promise<ReadToken> {
  const app = new App({ appId: creds.appId, privateKey: creds.privateKey });
  const { data: installation } = await app.octokit.rest.apps.getRepoInstallation(ref);
  const { data } = await app.octokit.rest.apps.createInstallationAccessToken({
    installation_id: installation.id,
    repositories: [ref.repo],
    permissions: { contents: "read" },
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
    if ((error as { status?: number }).status === 404) return null;
    throw error;
  }
}

export interface FileChange {
  path: string;
  /** Base64 file content, or null when the file was deleted. */
  contentBase64: string | null;
}

/** Converts sandbox changes to the plugin's `files` map. */
export function toPluginFiles(files: FileChange[]) {
  return Object.fromEntries(
    files.map(({ path, contentBase64 }) => [
      path,
      contentBase64 === null
        ? DELETE_FILE
        : { content: contentBase64, encoding: "base64" as const },
    ]),
  );
}
