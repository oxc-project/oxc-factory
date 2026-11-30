import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import type { BumpAgent } from "./agent.ts";
import {
  connect,
  createReadToken,
  parseRepo,
  toPluginFiles,
  type Octokit,
  type RepoRef,
} from "./github.ts";
import { prTitle, renderPrBody, reportSchema } from "./report.ts";

export const BRANCH = "factory/bump-deps";

export interface BumpParams {
  /** UTC date of the scheduled run, `YYYY-MM-DD`. */
  date: string;
}

export type BumpResult =
  | { status: "up-to-date" }
  | { status: "no-changes" }
  | { status: "verify-failed"; log: string }
  | { status: "pr-opened"; url: string };

const GITHUB_RETRY = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "5 minutes",
} as const;

export class BumpDepsWorkflow extends ThinkWorkflow<BumpAgent, BumpParams> {
  get #repo(): RepoRef {
    return parseRepo(this.env.TARGET_REPO);
  }

  /** Connects inside the step that uses it, so tokens are never returned from a step. */
  #github(): Promise<Octokit> {
    const { GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey } = this.env;
    return connect({ appId, privateKey }, this.#repo);
  }

  override async run(
    event: AgentWorkflowEvent<BumpParams>,
    step: ThinkWorkflowStep,
  ): Promise<BumpResult> {
    const repo = this.env.TARGET_REPO;
    const runId = event.instanceId;
    try {
      const { headSha } = await step.do(
        "prepare",
        { retries: { limit: 2, delay: "1 minute", backoff: "constant" }, timeout: "20 minutes" },
        // The read-only clone token is created and revoked inside this step and never returned,
        // so it is not stored in workflow state and is dead before the agent runs.
        async () => {
          const { GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey } = this.env;
          const read = await createReadToken({ appId, privateKey }, this.#repo);
          try {
            return await this.agent.prepare(repo, read.token);
          } finally {
            await read.revoke().catch((error: unknown) => {
              console.warn("Could not revoke the clone token; it expires within an hour", error);
            });
          }
        },
      );

      const outdated = await step.do("outdated", { timeout: "10 minutes" }, () =>
        this.agent.outdated(),
      );
      if (outdated.count === 0) {
        await step.do("close-stale-pr", GITHUB_RETRY, async () => {
          const github = await this.#github();
          const repo = this.#repo;
          const { data: open } = await github.rest.pulls.list({
            ...repo,
            state: "open",
            head: `${repo.owner}:${BRANCH}`,
          });
          for (const pr of open) {
            await github.rest.issues.createComment({
              ...repo,
              issue_number: pr.number,
              body: "All dependencies are up to date; closing.",
            });
            await github.rest.pulls.update({ ...repo, pull_number: pr.number, state: "closed" });
          }
        });
        return { status: "up-to-date" };
      }

      const report = await step.prompt("upgrade", {
        prompt: [
          `Repository: ${repo} (cloned at /workspace, commit ${headSha}).`,
          "",
          `These ${outdated.count} dependencies are outdated (output of \`vp outdated -r -w --format json\`):`,
          "",
          "```json",
          outdated.json,
          "```",
          "",
          "Upgrade them following your instructions, make sure `vp run ready` passes, then return the report.",
        ].join("\n"),
        output: reportSchema,
        timeout: "3 hours",
      });

      // Do not take the agent's word for it.
      const verify = await step.do("verify", { timeout: "40 minutes" }, () => this.agent.verify());
      if (!verify.ok) {
        console.error(`[${runId}] vp run ready failed after the agent turn:\n${verify.log}`);
        return { status: "verify-failed", log: verify.log };
      }

      const pr = await step.do("pull-request", GITHUB_RETRY, async () => {
        // Read and commit in one step so file contents never land in persisted step output.
        const files = await this.agent.changedFiles();
        if (files.length === 0) return null;
        const github = await this.#github();
        // Commits on the default branch head, force-updates BRANCH, and opens or updates the PR.
        const response = await github.createPullRequest({
          ...this.#repo,
          head: BRANCH,
          title: prTitle(report),
          body: renderPrBody(report, runId),
          update: true,
          changes: {
            files: toPluginFiles(files),
            commit: `${prTitle(report)}\n\nAutomated by the oxc-factory bump-deps agent (${runId}).`,
          },
        });
        if (!response) return null;
        const { number, node_id, html_url } = response.data;
        return { number, node_id, html_url };
      });
      if (!pr) return { status: "no-changes" };

      await step.do("auto-merge", GITHUB_RETRY, async () => {
        const github = await this.#github();
        // GitHub merges once the required checks pass.
        await github.graphql(
          `mutation($id: ID!) {
            enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) {
              pullRequest { number }
            }
          }`,
          { id: pr.node_id },
        );
      });

      return { status: "pr-opened", url: pr.html_url };
    } finally {
      await step.do(
        "cleanup",
        { retries: { limit: 3, delay: "10 seconds", backoff: "constant" } },
        () => this.agent.destroySandbox(),
      );
    }
  }
}
