import { NonRetryableError } from "cloudflare:workflows";
import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import type { BumpAgent } from "./agent.ts";
import {
  connect,
  createReadToken,
  parseRepo,
  resolveTagCommit,
  toPluginFiles,
  type FileChange,
  type Octokit,
  type RepoRef,
} from "./github.ts";
import { describeError, log } from "./log.ts";
import { SKILL_PATH } from "./prompt.ts";
import { prTitle, renderPrBody, reportSchema } from "./report.ts";
import {
  checkActionPinChange,
  decodeBase64Utf8,
  isProtectedPath,
  type ActionPin,
} from "./protected.ts";

export const BRANCH = "factory/bump-deps";

export interface BumpParams {
  /** UTC date of the scheduled run, `YYYY-MM-DD`. */
  date: string;
}

export type BumpResult =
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

  /**
   * Fails the run (without retries) unless every change under `.github/` only re-pins existing
   * GitHub Actions, each to the commit its `# <tag>` comment names in the action's own
   * repository. Checking the tag matters: GitHub resolves a fork's commit SHA through the
   * upstream repository's name, so a well-formed SHA alone proves nothing.
   */
  async #assertProtectedChangesAllowed(
    files: FileChange[],
    github: Octokit,
    runId: string,
  ): Promise<void> {
    const reject = (reason: string): never => {
      log("protected-change-rejected", { runId, reason }, "error");
      throw new NonRetryableError(`No pull request was opened. ${reason}`);
    };
    const pins: ActionPin[] = [];
    for (const file of files.filter((f) => isProtectedPath(f.path))) {
      const before = await this.agent.headFile(file.path);
      const after = file.contentBase64 === null ? null : decodeBase64Utf8(file.contentBase64);
      const check = checkActionPinChange(file.path, before, after);
      if (!check.ok) reject(check.reason);
      else pins.push(...check.pins);
    }
    for (const pin of pins) {
      const commit = await resolveTagCommit(github, { owner: pin.owner, repo: pin.repo }, pin.tag);
      if (commit !== pin.sha) {
        reject(
          `${pin.path}:${pin.line}: ${pin.action}@${pin.sha} is not tag ${pin.tag} of ${pin.owner}/${pin.repo}` +
            (commit ? ` (the tag points at ${commit})` : " (no such tag)"),
        );
      }
    }
    if (pins.length > 0) {
      log("action-pins-verified", {
        runId,
        pins: pins.map((p) => `${p.path}:${p.line} ${p.action}@${p.sha} # ${p.tag}`),
      });
    }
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
          log("run-start", { runId, repo, params: event.payload });
          const { GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey } = this.env;
          const read = await createReadToken({ appId, privateKey }, this.#repo);
          log("github-app", { runId, app: read.appSlug });
          try {
            const prepared = await this.agent.prepare(repo, runId, read.token);
            log("prepared", { runId, headSha: prepared.headSha });
            return prepared;
          } finally {
            await read.revoke().catch((error: unknown) => {
              log("clone-token-revoke-failed", { runId, ...describeError(error) }, "warn");
            });
          }
        },
      );

      const skill = await step.do("read-skill", { timeout: "2 minutes" }, async () => {
        const content = await this.agent.readSkill();
        log("skill", { runId, path: SKILL_PATH, content });
        return content;
      });

      const report = await step.prompt("upgrade", {
        prompt: [
          `Repository: ${repo} (cloned at /workspace, commit ${headSha}).`,
          "",
          `The repository's skill, \`${SKILL_PATH}\`:`,
          "",
          "<skill>",
          skill.trim(),
          "</skill>",
          "",
          "Follow the skill: decide what to upgrade, upgrade it, make sure verification passes, then return the report.",
        ].join("\n"),
        output: reportSchema,
        timeout: "3 hours",
      });

      // Do not take the agent's word for it.
      const verify = await step.do("verify", { timeout: "40 minutes" }, async () => {
        log("agent-report", {
          runId,
          upgraded: report.upgraded,
          skipped: report.skipped,
          codeChanges: report.codeChanges,
        });
        const result = await this.agent.verify();
        log("verify", { runId, ok: result.ok }, result.ok ? "info" : "error");
        if (!result.ok)
          log("run-end", { runId, status: "verify-failed", log: result.log }, "error");
        return result;
      });
      if (!verify.ok) return { status: "verify-failed", log: verify.log };

      const pr = await step.do("pull-request", GITHUB_RETRY, async () => {
        // Read and commit in one step so file contents never land in persisted step output.
        const files = await this.agent.changedFiles();
        log("changed-files", {
          runId,
          files: files.map((f) => (f.contentBase64 === null ? `D ${f.path}` : f.path)),
        });
        if (files.length === 0) return null;
        const github = await this.#github();
        // Hard rule, independent of the prompt and the skill; see src/protected.ts.
        await this.#assertProtectedChangesAllowed(files, github, runId);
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
        log("pull-request", { runId, number, url: html_url });
        return { number, node_id, html_url };
      });
      if (!pr) {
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
              body: "Everything is up to date; closing.",
            });
            await github.rest.pulls.update({ ...repo, pull_number: pr.number, state: "closed" });
            log("stale-pr-closed", { runId, pr: pr.html_url });
          }
          log("run-end", { runId, status: "no-changes" });
        });
        return { status: "no-changes" };
      }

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
        log("run-end", { runId, status: "pr-opened", url: pr.html_url });
      });

      return { status: "pr-opened", url: pr.html_url };
    } catch (error) {
      // Reached once, when a step has run out of retries and the run is failing.
      log("run-end", { runId, status: "error", ...describeError(error) }, "error");
      throw error;
    } finally {
      await step.do(
        "cleanup",
        { retries: { limit: 3, delay: "10 seconds", backoff: "constant" } },
        () => this.agent.destroySandbox(),
      );
    }
  }
}
