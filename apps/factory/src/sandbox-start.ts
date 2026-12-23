/**
 * What `prepare()` starts a sandbox from, when it snapshots, and — on the runner backend, which
 * has no snapshot — the git steps it runs on the workflow's mounted checkout.
 */
import type { StoredSnapshot } from "./snapshots.ts";
import { WORKSPACE } from "./tools.ts";

/** Retake the snapshot weekly, so the tools in it stay current. */
export const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** What `prepare()` starts a fresh sandbox from. */
export type SandboxSource = { from: "image" } | { from: "snapshot"; snapshot: StoredSnapshot };

/**
 * Restores the stored snapshot only when the current image and bootstrap produced it (`key`) and
 * it is under a week old. Otherwise the sandbox starts from the image, whose bootstrap installs
 * current tools: restoring an old snapshot would keep its tools, since the bootstrap skips tools
 * that are already there.
 */
export function chooseSandboxSource(
  stored: StoredSnapshot | null,
  key: string,
  now: number,
  options: { ignoreSnapshot?: boolean } = {},
): SandboxSource {
  if (options.ignoreSnapshot || !stored || stored.key !== key) return { from: "image" };
  // An environment snapshot is as old as the tools snapshot it was built on.
  const age = now - Math.min(stored.createdAt, stored.toolsCreatedAt ?? stored.createdAt);
  if (age > SNAPSHOT_MAX_AGE_MS) return { from: "image" };
  return { from: "snapshot", snapshot: stored };
}

/**
 * Whether to snapshot a sandbox that `prepare()` started from `source` and bootstrapped. Only a
 * sandbox started from the image is snapshotted: one restored from a snapshot adds nothing, and
 * one that ran anything but the bootstrap must never become every later run's starting point.
 */
export function shouldSaveSnapshot(source: SandboxSource): boolean {
  return source.from === "image";
}

/**
 * Environment for every git command that carries the clone token, and for the build's checks
 * of what the setup left (`#cleanGitDir()`), besides `SANDBOX_ENV` and nothing of the
 * repository's `env`. PATH holds only system directories, so neither `timeout` nor git resolves
 * to a file a setup or a lifecycle script wrote under `$VP_HOME/bin`. git reads no global or
 * system config, so nothing left in `$HOME` or `/etc` (an `http.proxy`, a `core.hooksPath`)
 * applies. A setup runs as root and can still change the system files themselves; that is the
 * accepted trust model (apps/factory/AGENTS.md, README's "Repository environments").
 */
export const TOKEN_GIT_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/** The start of those commands: the system git by absolute path, with hooks disabled. */
export const TOKEN_GIT = ["/usr/bin/git", "-c", "core.hooksPath=/dev/null"];

/**
 * The environment for one git command that carries `cloneToken`: `TOKEN_GIT_ENV`, plus git's own
 * `http.extraheader` config, so the token is in the process's environment and never in argv,
 * `.git/config` or a file. Without a token, `TOKEN_GIT_ENV` alone.
 */
export function tokenGitEnv(cloneToken?: string): Record<string, string> {
  if (cloneToken === undefined || cloneToken === "") return { ...TOKEN_GIT_ENV };
  return {
    ...TOKEN_GIT_ENV,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: authorization(cloneToken),
  };
}

/** The `AUTHORIZATION` header value git carries for `cloneToken`: the token in base64. */
function authorization(cloneToken: string): string {
  return `AUTHORIZATION: basic ${btoa(`x-access-token:${cloneToken}`)}`;
}

/**
 * The exact strings a git command's output must never show: the token, and the `AUTHORIZATION`
 * header git holds, which is the token in base64 and just as secret. Empty without a token.
 */
export function tokenMask(cloneToken?: string): string[] {
  if (cloneToken === undefined || cloneToken === "") return [];
  return [cloneToken, authorization(cloneToken)];
}

/** One command a runner prepare runs: what to run, where, with what, and what to mask. */
export interface SandboxRequest {
  /** How a failure names this command, such as `git fetch`. */
  step: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** The exact strings to mask in this command's output: the clone token, never a key name. */
  mask: string[];
}

/** What a runner prepare's checkout needs: the repository, where it must go, and the token. */
export interface RunnerCheckoutRequest {
  /** The repository, `owner/repo`, as the clone URL names it. */
  repo: string;
  /**
   * The commit the run's sandbox must hold, as the prepare step read it. Unknown for a repository
   * without `.agents/environment.json`, where the mounted checkout is already at the branch head.
   */
  commit?: string;
  /** The pull request the run prepares, whose head the sandbox must hold instead. */
  pullRequest?: { number: number; sha: string };
  /** Whether the checkout needs the clone's history, as a review's or a rebase's does. */
  history?: boolean;
  /** The read-only clone token, which reaches only the git processes' environment. */
  cloneToken?: string;
}

/** The git steps a runner prepare runs, in the order it runs them. */
export interface RunnerCheckoutSteps {
  /** The full clone a missing mounted checkout falls back to, run in `/`. */
  clone: SandboxRequest[];
  /** Moves the mounted checkout to the run's commit. Empty when no commit is known. */
  move: SandboxRequest[];
  /**
   * Fetches the pull request's head into `refs/remotes/origin/pull/<number>`. Empty without a
   * pull request.
   */
  pullRequest: SandboxRequest[];
  /**
   * Checks the fetched head out, once prepare has verified it is the head the workflow read.
   * Empty without a pull request.
   */
  pullRequestCheckout: SandboxRequest[];
}

/**
 * The git steps a runner prepare runs on the checkout its workflow mounted at `/workspace`, each
 * carrying the clone token the way a restored snapshot's fetch does (`TOKEN_GIT`, `TOKEN_GIT_ENV`):
 * the workflow's own setup steps took the environment's place, so prepare only moves the mounted
 * checkout to the run's commit, then to the pull request's head. A missing checkout — a private
 * repository, whose plain checkout cannot clone with `id-token: write` alone, or a checkout that
 * failed — is cloned in full with the token instead. The pull request's fetch and its checkout are
 * separate, because prepare reads the run's commit between them and fails when the fetched head is
 * not the one the workflow read, as it does on a container. Pure, so the Node test covers every
 * request the runner issues.
 */
export function runnerCheckoutSteps(request: RunnerCheckoutRequest): RunnerCheckoutSteps {
  const { repo, commit, pullRequest, history = false, cloneToken } = request;
  const env = tokenGitEnv(cloneToken);
  const mask = tokenMask(cloneToken);
  const step = (name: string, argv: string[], cwd: string): SandboxRequest => ({
    step: name,
    argv,
    cwd,
    env: { ...env },
    mask: [...mask],
  });
  // A shallow fetch is enough for a build, which reads one commit; a review or a rebase reads
  // the history, so it fetches the commit with all of it.
  const depth = history ? [] : ["--depth=1"];
  return {
    clone: [
      step(
        "git clone",
        [
          ...TOKEN_GIT,
          "clone",
          ...(history ? ["--single-branch"] : ["--depth=1"]),
          "--",
          `https://github.com/${repo}.git`,
          WORKSPACE,
        ],
        "/",
      ),
    ],
    move:
      commit === undefined
        ? []
        : [
            step(
              "git fetch",
              [...TOKEN_GIT, "fetch", ...depth, "--no-tags", "origin", commit],
              WORKSPACE,
            ),
            step(
              "git checkout",
              [...TOKEN_GIT, "checkout", "--quiet", "--force", "--detach", commit],
              WORKSPACE,
            ),
          ],
    pullRequest:
      pullRequest === undefined
        ? []
        : [
            step(
              "git fetch",
              [
                ...TOKEN_GIT,
                "fetch",
                "--no-tags",
                "origin",
                // GitHub keeps every pull request's head under refs/pull/, forks included.
                `+refs/pull/${pullRequest.number}/head:refs/remotes/origin/pull/${pullRequest.number}`,
              ],
              WORKSPACE,
            ),
          ],
    pullRequestCheckout:
      pullRequest === undefined
        ? []
        : [
            step(
              "git checkout",
              [...TOKEN_GIT, "checkout", "--quiet", "--detach", pullRequest.sha],
              WORKSPACE,
            ),
          ],
  };
}
