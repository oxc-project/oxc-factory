import { describe, expect, it } from "vite-plus/test";
import {
  SNAPSHOT_MAX_AGE_MS,
  TOKEN_GIT,
  TOKEN_GIT_ENV,
  chooseSandboxSource,
  runnerCheckoutSteps,
  shouldSaveSnapshot,
  tokenGitEnv,
  tokenMask,
} from "./sandbox-start.ts";
import type { StoredSnapshot } from "./snapshots.ts";

const NOW = 1_800_000_000_000;
const stored: StoredSnapshot = { id: "snap-1", key: "k1", createdAt: NOW - 1000, size: 1 };

describe("chooseSandboxSource", () => {
  it("restores a current snapshot", () => {
    expect(chooseSandboxSource(stored, "k1", NOW)).toEqual({ from: "snapshot", snapshot: stored });
  });

  it("starts from the image without a snapshot", () => {
    expect(chooseSandboxSource(null, "k1", NOW)).toEqual({ from: "image" });
  });

  it("starts from the image when the image or bootstrap changed", () => {
    expect(chooseSandboxSource(stored, "k2", NOW)).toEqual({ from: "image" });
  });

  it("starts from the image when the snapshot is over a week old", () => {
    const old = { ...stored, createdAt: NOW - SNAPSHOT_MAX_AGE_MS - 1 };
    expect(chooseSandboxSource(old, "k1", NOW)).toEqual({ from: "image" });
    const edge = { ...stored, createdAt: NOW - SNAPSHOT_MAX_AGE_MS };
    expect(chooseSandboxSource(edge, "k1", NOW).from).toBe("snapshot");
  });

  it("ages an environment snapshot by the tools it was built on", () => {
    const built = { ...stored, toolsCreatedAt: NOW - SNAPSHOT_MAX_AGE_MS - 1 };
    expect(chooseSandboxSource(built, "k1", NOW)).toEqual({ from: "image" });
    const fresh = { ...stored, toolsCreatedAt: NOW - 2000 };
    expect(chooseSandboxSource(fresh, "k1", NOW).from).toBe("snapshot");
  });

  it("starts from the image when told to ignore the snapshot", () => {
    expect(chooseSandboxSource(stored, "k1", NOW, { ignoreSnapshot: true })).toEqual({
      from: "image",
    });
  });
});

describe("shouldSaveSnapshot", () => {
  it("saves only a sandbox started from the image", () => {
    expect(shouldSaveSnapshot({ from: "image" })).toBe(true);
    expect(shouldSaveSnapshot({ from: "snapshot", snapshot: stored })).toBe(false);
  });
});

describe("runnerCheckoutSteps", () => {
  const REPO = "oxc-project/oxc-factory";
  const COMMIT = "1".repeat(40);
  const PR_SHA = "2".repeat(40);
  const TOKEN = "ghs_runner_token";
  /** The header git carries the token in, which is the token in base64. */
  const HEADER = `AUTHORIZATION: basic ${btoa(`x-access-token:${TOKEN}`)}`;
  /** The environment of every request that carries the token. */
  const TOKEN_ENV = {
    ...TOKEN_GIT_ENV,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: HEADER,
  };

  it("moves the mounted checkout to the run's commit through the token-carrying git", () => {
    const steps = runnerCheckoutSteps({ repo: REPO, commit: COMMIT, cloneToken: TOKEN });

    expect(steps.move.map((step) => step.argv)).toEqual([
      [...TOKEN_GIT, "fetch", "--depth=1", "--no-tags", "origin", COMMIT],
      [...TOKEN_GIT, "checkout", "--quiet", "--force", "--detach", COMMIT],
    ]);
    for (const step of steps.move) {
      expect(step.cwd).toBe("/workspace");
      expect(step.env).toEqual(TOKEN_ENV);
    }
    // The mounted checkout is moved, not cloned, and no pull request is fetched.
    expect(steps.clone).toHaveLength(1);
    expect(steps.pullRequest).toEqual([]);
  });

  it("fetches the pull request's head and checks it out", () => {
    const steps = runnerCheckoutSteps({
      repo: REPO,
      commit: COMMIT,
      pullRequest: { number: 7, sha: PR_SHA },
      cloneToken: TOKEN,
    });

    // The fetch and the checkout are separate steps: prepare verifies the fetched head between
    // them, as it does on a container, so a moved pull request fails before its head is checked out.
    expect(steps.pullRequest.map((step) => step.argv)).toEqual([
      [
        ...TOKEN_GIT,
        "fetch",
        "--no-tags",
        "origin",
        "+refs/pull/7/head:refs/remotes/origin/pull/7",
      ],
    ]);
    expect(steps.pullRequestCheckout.map((step) => step.argv)).toEqual([
      [...TOKEN_GIT, "checkout", "--quiet", "--detach", PR_SHA],
    ]);
    for (const step of [...steps.pullRequest, ...steps.pullRequestCheckout]) {
      expect(step.cwd).toBe("/workspace");
      expect(step.env).toEqual(TOKEN_ENV);
    }
  });

  it("clones the repository with the token when the mounted checkout is missing", () => {
    const [clone, ...rest] = runnerCheckoutSteps({
      repo: REPO,
      commit: COMMIT,
      cloneToken: TOKEN,
    }).clone;

    // A private repository's plain checkout cannot clone with `id-token: write` alone, so
    // prepare clones it itself, in `/`, with the token.
    expect(rest).toEqual([]);
    expect(clone?.argv).toEqual([
      ...TOKEN_GIT,
      "clone",
      "--depth=1",
      "--",
      `https://github.com/${REPO}.git`,
      "/workspace",
    ]);
    expect(clone?.cwd).toBe("/");
    expect(clone?.env).toEqual(TOKEN_ENV);
  });

  it("masks exactly the token and the header on every request that carries it", () => {
    const steps = runnerCheckoutSteps({
      repo: REPO,
      commit: COMMIT,
      pullRequest: { number: 7, sha: PR_SHA },
      cloneToken: TOKEN,
    });
    const all = [...steps.clone, ...steps.move, ...steps.pullRequest, ...steps.pullRequestCheckout];

    expect(all.length).toBe(5);
    for (const step of all) {
      expect(step.env.GIT_CONFIG_VALUE_0).toBe(HEADER);
      expect(step.mask).toEqual([TOKEN, HEADER]);
      // The token reaches git's environment only, never argv.
      expect(step.argv.join(" ")).not.toContain(TOKEN);
      expect(step.argv.join(" ")).not.toContain(HEADER);
    }
  });

  it("carries no token, and masks nothing, without a clone token", () => {
    const steps = runnerCheckoutSteps({ repo: REPO, commit: COMMIT });
    const all = [...steps.clone, ...steps.move, ...steps.pullRequest, ...steps.pullRequestCheckout];

    for (const step of all) {
      expect(step.env).toEqual({ ...TOKEN_GIT_ENV });
      expect(step.mask).toEqual([]);
    }
    expect(tokenGitEnv()).toEqual({ ...TOKEN_GIT_ENV });
    expect(tokenMask()).toEqual([]);
  });

  it("fetches the commit's history when the run needs it, and nothing without a commit", () => {
    const history = runnerCheckoutSteps({ repo: REPO, commit: COMMIT, history: true });
    expect(history.move[0]?.argv).toEqual([...TOKEN_GIT, "fetch", "--no-tags", "origin", COMMIT]);
    expect(history.clone[0]?.argv).toContain("--single-branch");
    // A repository without `.agents/environment.json` names no commit: the mounted checkout is
    // where the workflow left it.
    expect(runnerCheckoutSteps({ repo: REPO }).move).toEqual([]);
  });
});
