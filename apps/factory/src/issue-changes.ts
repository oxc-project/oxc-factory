import type { ThinkWorkflowStep } from "@cloudflare/think/workflows";
import { reviewAgent } from "./agents.ts";
import {
  alreadyOnBranch,
  branchState,
  commitChanges,
  describeChanges,
  forceBranch,
  isLinkFileChange,
  isUnsupportedModeError,
  openOrUpdatePullRequest,
  restoreBranch,
} from "./changes.ts";
import { appCredentials, connectApp, type FileChange, type RepoRef } from "./github.ts";
import {
  forbiddenChange,
  movedHead,
  NOT_COMMITTED,
  verifyIssueChange,
} from "./issue-change-verification.ts";
import { describeError, log } from "./log.ts";
import { inlineCode } from "./markdown.ts";
import type { RepoPolicy } from "./policy.ts";
import type { Trigger as ReviewTrigger } from "./review/webhook.ts";
import type { SandboxAgent } from "./sandbox-agent.ts";
import { GITHUB_RETRY, readChanges } from "./steps.ts";
import type { FixOutcome } from "./triage/report.ts";

type UpToDate = { status: "up-to-date"; reason: string };

/** Shared hard checks and GitHub publication for issue fixes and implementations. */
export class IssueChanges {
  constructor(
    private readonly agent: Pick<
      SandboxAgent,
      "changedFiles" | "changedPaths" | "headDescendsFrom" | "verify"
    >,
    private readonly env: Env,
    private readonly repo: RepoRef,
    private readonly source: "triage" | "implement",
  ) {}

  verify(done: boolean, reason: string, policy: RepoPolicy, headSha: string, runId: string) {
    return verifyIssueChange(this.agent, done, reason, policy, headSha, runId);
  }

  /**
   * Commits a verified change (a fix, or an approved feature) on `headSha` to `pr.branch`, and
   * opens its pull request.
   */
  async pullRequest(
    policy: RepoPolicy,
    headSha: string,
    runId: string,
    step: ThinkWorkflowStep,
    pr: {
      issue: number;
      branch: string;
      title: string;
      body: (paths: string[]) => string;
      mayPublish?: () => Promise<boolean>;
    },
  ): Promise<FixOutcome | UpToDate> {
    return step.do("pull-request", GITHUB_RETRY, async (): Promise<FixOutcome | UpToDate> => {
      // Checked again here because verification itself can move HEAD.
      const moved = await movedHead(this.agent, headSha, runId);
      if (moved) return moved;
      // Read and commit in one step so file contents never land in persisted step output.
      let files: FileChange[];
      try {
        files = await readChanges(this.agent, headSha);
      } catch (error) {
        // Verification itself can add a submodule after verify's check.
        if (!isUnsupportedModeError(error)) throw error;
        log("unsupported-change-rejected", { runId, error: (error as Error).message }, "error");
        return {
          status: "discarded",
          reason: `it changed something that is not a file or a symbolic link ${NOT_COMMITTED}`,
        };
      }
      const paths = files.map((file) => file.path);
      log("changed-files", { runId, files: describeChanges(files) });
      // Checked again here because verification itself can change files.
      const changes = files.map((file) => ({ path: file.path, link: isLinkFileChange(file) }));
      const forbidden = forbiddenChange(changes, policy, runId);
      if (forbidden) return forbidden;
      // Nothing to commit is the agent failing to fix a bug it just reproduced, not the default
      // branch having the fix: only `alreadyOnBranch` below says that.
      if (files.length === 0) return { status: "discarded", reason: "it changed no files." };

      if (pr.mayPublish && !(await pr.mayPublish())) {
        return {
          status: "discarded",
          reason: "the issue is no longer eligible for implementation.",
        };
      }
      const { github, botLogin } = await connectApp(appCredentials(this.env), this.repo);
      const repo = this.repo;
      const branch = pr.branch;
      const { data: repository } = await github.rest.repos.get(repo);
      const base = repository.default_branch;
      // A person's open pull request from the branch is theirs, whatever commits it holds:
      // taking it over would retitle it and merge the App's fix under their authorship.
      const { data: open } = await github.rest.pulls.list({
        ...repo,
        state: "open",
        head: `${repo.owner}:${branch}`,
      });
      const theirs = open.find((pull) => pull.user?.login !== botLogin);
      if (theirs) {
        log("fix-branch-has-other-pr", { runId, branch, url: theirs.html_url });
        return { status: "human-pr", url: theirs.html_url };
      }
      // The branch is force-updated below; never drop someone's commits on it, whether or not
      // a pull request is open for it.
      const { tip, foreign: others } = await branchState(github, repo, { branch, base, botLogin });
      if (others.length > 0) {
        // The App's open pull request, else the branch itself: a closed or merged one never
        // holds the commits that block it.
        const url =
          open[0]?.html_url ?? `https://github.com/${repo.owner}/${repo.repo}/tree/${branch}`;
        log("fix-branch-has-other-commits", { runId, branch, url, commits: others });
        return { status: "human-pr", url };
      }

      const title = pr.title;
      // Built on the cloned commit, so main's newer commits are merged, never reverted.
      const commit = await commitChanges(github, repo, {
        base: headSha,
        files,
        message: `${title}\n\nAutomated by the oxc-factory ${this.source} agent (${runId}) for #${pr.issue}.`,
      });
      if (!commit) return { status: "discarded", reason: "GitHub saw no changes in it." };
      if (await alreadyOnBranch(github, repo, base, commit.entries)) {
        log("already-on-default-branch", { runId, branch: base });
        return { status: "up-to-date", reason: `${inlineCode(base)} already has the same change.` };
      }
      const branchRef = { repositoryId: repository.node_id, branch };
      // Moves the branch only from the tip read above, so a push since then fails the step and
      // its retry finds that push; and only if no one else has a pull request open from it.
      const outcome = await openOrUpdatePullRequest(github, repo, {
        head: branch,
        base,
        title,
        body: pr.body(paths),
        botLogin,
        moveHead: () => forceBranch(github, { ...branchRef, from: tip, sha: commit.sha }),
        restoreHead: async (move) => {
          try {
            const restore = await restoreBranch(github, repo, { ...branchRef, move });
            log("branch-restore", { runId, ...move, restore });
            return restore;
          } catch (error) {
            log(
              "branch-restore",
              { runId, ...move, restore: "failed", ...describeError(error) },
              "error",
            );
            throw error;
          }
        },
      });
      if (outcome.status === "human-pr") {
        const { url, restore } = outcome;
        log("fix-branch-has-other-pr", { runId, branch, url, restore }, restore ? "warn" : "info");
        return { status: "human-pr", url };
      }
      const { number, html_url } = outcome;
      log("pull-request", { runId, number, url: html_url, commit: commit.sha });
      return { status: "pr-opened", number, url: html_url };
    });
  }

  /**
   * Hands the fix pull request to the review agent, which merges it if it approves. Directly,
   * not through a webhook: the relay ignores the factory's own events. A failure here leaves
   * the fix for a maintainer (or their `/review`) and does not fail the triage.
   */
  async requestReview(pr: number, runId: string, step: ThinkWorkflowStep): Promise<void> {
    if (this.env.REVIEW_REPO.toLowerCase() !== this.env.TRIAGE_REPO.toLowerCase()) return;
    await step
      .do("request-review", GITHUB_RETRY, async () => {
        const { github } = await connectApp(appCredentials(this.env), this.repo);
        const { data } = await github.rest.pulls.get({ ...this.repo, pull_number: pr });
        // Named after the commit, so a retried step finds its run instead of starting another.
        const trigger: ReviewTrigger = {
          pr,
          kind: "fix",
          deliveryId: `fix-${data.head.sha.slice(0, 12)}`,
        };
        const result = await (await reviewAgent(this.env, pr)).enqueue(trigger);
        log("review-requested", { runId, trigger, ...result });
      })
      .catch(() => {
        // The step's own error is recorded with the run; the triage carries on.
      });
  }
}
