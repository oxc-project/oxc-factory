import { NonRetryableError } from "cloudflare:workflows";
import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import type { BumpAgent } from "./agent.ts";
import { reviewAgent, servesRepository } from "../agents.ts";
import { BUMP_DEPS_BRANCH } from "../branches.ts";
import {
  alreadyOnBranch,
  branchState,
  commitChanges,
  describeChanges,
  forceBranch,
  openOrUpdatePullRequest,
  restoreBranch,
  policyViolations,
} from "../changes.ts";
import {
  appCredentials,
  connectApp,
  decodeBase64Utf8,
  fileAt,
  parseRepo,
  resolveTagCommit,
  type FileChange,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import {
  checkManifestChange,
  decodeManifest,
  isManifestPath,
  patchedDependencyPaths,
} from "../manifests.ts";
import type { RepoPolicy } from "../policy.ts";
import {
  autoMergeAllows,
  bumpDepsForbidden,
  checkActionPinChange,
  isProtectedPath,
  isSamePath,
  type ActionPin,
} from "../protected.ts";
import { handOverId, type Trigger as ReviewTrigger } from "../review/webhook.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readChanges,
  readPolicy,
} from "../steps.ts";
import { SKILL_PATH, policyRules } from "./prompt.ts";
import { prTitle, renderPrBody, reportSchema } from "./report.ts";

export interface BumpParams {
  /** UTC date of the scheduled run, `YYYY-MM-DD`. */
  date: string;
}

export type BumpResult =
  | { status: "no-changes" }
  | { status: "verify-failed"; log: string; command: string }
  | { status: "pr-opened"; url: string }
  | { status: "human-pr"; url: string };

function rejectChange(runId: string, reason: string): never {
  log("protected-change-rejected", { runId, reason }, "error");
  throw new NonRetryableError(`No pull request was opened. ${reason}`);
}

/** Fails the run (without retries) if any change is under `bumpDepsForbidden(policy)`. */
function assertPathsAllowed(files: FileChange[], policy: RepoPolicy, runId: string): void {
  const forbidden = policyViolations(files, bumpDepsForbidden(policy));
  if (forbidden.length > 0) {
    rejectChange(
      runId,
      `bump-deps may not change ${forbidden.join(", ")} (see src/protected.ts and the repository's .agents/policy.json); a human has to make this upgrade.`,
    );
  }
}

/**
 * Turns off auto-merge on the App's open pull requests from `BUMP_DEPS_BRANCH`, which an earlier
 * run may have turned on. The run calls it before it moves the branch, whatever the paths are:
 * review decides the merge now, so a pull request an earlier run put GitHub auto-merge on must
 * never merge once this run's head lands on it.
 */
async function disableAutoMerge(
  github: Octokit,
  ref: RepoRef,
  botLogin: string,
  runId: string,
): Promise<void> {
  const { data: open } = await github.rest.pulls.list({
    ...ref,
    state: "open",
    head: `${ref.owner}:${BUMP_DEPS_BRANCH}`,
  });
  for (const pull of open) {
    if (pull.user?.login !== botLogin || !pull.auto_merge) continue;
    await github.graphql(
      `mutation($id: ID!) {
        disablePullRequestAutoMerge(input: { pullRequestId: $id }) {
          pullRequest { number }
        }
      }`,
      { id: pull.node_id },
    );
    log("auto-merge-disabled", { runId, pr: pull.html_url });
  }
}

export class BumpDepsWorkflow extends ThinkWorkflow<BumpAgent, BumpParams> {
  /**
   * The repository this run bumps, `owner/repo`: the agent's own, since one agent serves one
   * repository. Read at the start of `run()`, before any step, from the agent that started the
   * run; a read, so a replay reads the same.
   */
  #repository = "";

  get #repo(): RepoRef {
    return parseRepo(this.#repository);
  }

  /** Connects inside the step that uses it, so tokens are never returned from a step. */
  async #github(): Promise<Octokit> {
    return (await connectApp(appCredentials(this.env), this.#repo)).github;
  }

  /** `#github()` with the App's login, for telling its pull requests from people's. */
  async #app(): Promise<{ github: Octokit; botLogin: string }> {
    return connectApp(appCredentials(this.env), this.#repo);
  }

  /** Whether this run hands its pull request to review: only when review reviews this repository. */
  get #reviewRepo(): boolean {
    return servesRepository(this.env.REVIEW_REPO, this.#repository);
  }

  /**
   * Hands the pull request to the review agent with a `bump-deps` trigger named after the head
   * this run pushed, so a retried step finds its run instead of starting another. Review reviews
   * the head like any other change and merges it under the factory's rules. Best effort: a push
   * or a person's `/review` reviews it too.
   */
  async #requestReview(
    pr: number,
    headSha: string,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<void> {
    if (!this.#reviewRepo) return;
    await step
      .do("request-review", GITHUB_RETRY, async () => {
        const trigger: ReviewTrigger = {
          pr,
          kind: "bump-deps",
          deliveryId: handOverId("bump-deps", headSha),
        };
        const result = await (await reviewAgent(this.env, this.#repository, pr)).enqueue(trigger);
        log("review-requested", { runId, trigger, ...result });
      })
      .catch(() => {
        // The step's own error is recorded with the run; the run still reports its pull request.
      });
  }

  /**
   * Fails the run (without retries) unless the changes keep to bump-deps' policy:
   * - nothing under `bumpDepsForbidden(policy)`, nor a patch file the root manifests'
   *   `patchedDependencies` name;
   * - in package.json, pnpm-workspace.yaml and pnpm-lock.yaml, only registry versions
   *   (`checkManifestChange`);
   * - under `.github/`, only re-pins of existing GitHub Actions, each to the commit its `# <tag>`
   *   comment names in the action's own repository. Checking the tag matters: GitHub resolves a
   *   fork's commit SHA through the upstream repository's name, so a well-formed SHA alone
   *   proves nothing.
   * The old content is read from GitHub at `headSha`, the commit the pull request is built on,
   * never from the sandbox.
   */
  async #assertChangesAllowed(
    files: FileChange[],
    policy: RepoPolicy,
    github: Octokit,
    headSha: string,
    runId: string,
  ): Promise<void> {
    const reject = (reason: string): never => rejectChange(runId, reason);
    assertPathsAllowed(files, policy, runId);
    const patches: string[] = [];
    for (const path of ["package.json", "pnpm-workspace.yaml"]) {
      patches.push(
        ...patchedDependencyPaths(path, await fileAt(github, this.#repo, path, headSha)),
      );
    }
    const patched = files.filter((file) => isSamePath(file.path, patches));
    if (patched.length > 0) {
      reject(
        `bump-deps may not change ${patched.map((f) => f.path).join(", ")}, which patchedDependencies names; a human has to make this upgrade.`,
      );
    }
    const problems: string[] = [];
    for (const file of files.filter((f) => isManifestPath(f.path))) {
      if (file.contentBase64 !== null && file.mode !== "100644") {
        reject(`${file.path}: becomes mode ${file.mode}, not a regular file`);
      }
      const before = await fileAt(github, this.#repo, file.path, headSha);
      const after =
        file.contentBase64 === null ? null : decodeManifest(file.path, file.contentBase64);
      problems.push(...checkManifestChange(file.path, before, after));
    }
    if (problems.length > 0) {
      reject(
        `bump-deps may only change registry versions in package manager files: ${problems.join("; ")}. A human has to make this upgrade.`,
      );
    }
    const pins: ActionPin[] = [];
    for (const file of files.filter((f) => isProtectedPath(f.path))) {
      if (file.contentBase64 !== null && file.mode !== "100644") {
        reject(`${file.path}: becomes mode ${file.mode}, not a regular file`);
      }
      const before = await fileAt(github, this.#repo, file.path, headSha);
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
    this.#repository = await this.agent.repository();
    const repo = this.#repository;
    const runId = event.instanceId;
    try {
      // Each weekly run starts a fresh conversation rather than carrying every earlier run's
      // turns. A step, so a replay never clears a prompt this run already submitted.
      await step.do("reset-conversation", async () => {
        log("run-start", { runId, repo, params: event.payload });
        await this.agent.resetConversation();
      });

      const { headSha } = await step.do("prepare", PREPARE_STEP, () =>
        prepareSandbox(this.agent, appCredentials(this.env), repo, runId),
      );
      // The repository's config, stored with the environment file prepare read.
      const config = await step.do("read-config", async () => this.agent.repositoryConfig());

      // From GitHub at the cloned commit, before the agent runs; see readPolicy().
      const policy = await step.do("read-policy", GITHUB_RETRY, async () =>
        readPolicy(await this.#github(), this.#repo, headSha, runId),
      );

      const skill = await step.do("read-skill", { timeout: "2 minutes" }, async () => {
        const content = await this.agent.readSkill(SKILL_PATH);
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
          policyRules(policy),
          "",
          "Follow the skill: decide what to upgrade, upgrade it, make sure verification passes, then return the report.",
        ].join("\n"),
        output: reportSchema,
        timeout: "3 hours",
      });

      // Do not take the agent's word for it.
      // The step outlasts the largest check (`MAX_CHECK_MS`, 60 minutes), so a configured
      // check's own time limit is the one that ends it.
      const verify = await step.do("verify", { timeout: "65 minutes" }, async () => {
        log("agent-report", {
          runId,
          upgraded: report.upgraded,
          skipped: report.skipped,
          codeChanges: report.codeChanges,
        });
        // Fail before the long verification if the changes break the policy.
        const files = await readChanges(this.agent, headSha);
        await this.#assertChangesAllowed(files, policy, await this.#github(), headSha, runId);
        const result = await this.agent.verify({ checks: config.checks });
        log(
          "verify",
          { runId, ok: result.ok, command: result.command },
          result.ok ? "info" : "error",
        );
        if (!result.ok)
          log(
            "run-end",
            { runId, status: "verify-failed", command: result.command, log: result.log },
            "error",
          );
        return result;
      });
      if (!verify.ok) return { status: "verify-failed", log: verify.log, command: verify.command };

      const pr = await step.do("pull-request", GITHUB_RETRY, async () => {
        // Read and commit in one step so file contents never land in persisted step output.
        const files = await readChanges(this.agent, headSha);
        log("changed-files", { runId, files: describeChanges(files) });
        if (files.length === 0) return null;
        const { github, botLogin } = await this.#app();
        const ref = this.#repo;
        // Hard rule, independent of the prompt and the skill; see src/protected.ts.
        await this.#assertChangesAllowed(files, policy, github, headSha, runId);
        // Built on the cloned commit, so main's newer commits are merged, never reverted.
        const commit = await commitChanges(github, ref, {
          base: headSha,
          files,
          message: `${prTitle(report)}\n\nAutomated by the oxc-factory bump-deps agent (${runId}).`,
        });
        if (!commit) return null;
        const { data: repository } = await github.rest.repos.get(ref);
        const base = repository.default_branch;
        if (await alreadyOnBranch(github, ref, base, commit.entries)) {
          log("already-on-default-branch", { runId, branch: base });
          return null;
        }
        // The branch is force-updated below; never drop someone's commits on it, whether or not
        // a pull request is open for it.
        const { tip, foreign } = await branchState(github, ref, {
          branch: BUMP_DEPS_BRANCH,
          base,
          botLogin,
          formatterBots: config.formatter_bots,
        });
        if (foreign.length > 0) {
          // The pull request open from the branch, else the branch itself: a closed or merged
          // one never holds the commits that block it.
          const { data: open } = await github.rest.pulls.list({
            ...ref,
            state: "open",
            head: `${ref.owner}:${BUMP_DEPS_BRANCH}`,
          });
          const url =
            open[0]?.html_url ??
            `https://github.com/${ref.owner}/${ref.repo}/tree/${BUMP_DEPS_BRANCH}`;
          log("run-end", { runId, status: "human-pr", url, commits: foreign }, "error");
          return { status: "human-pr" as const, url };
        }
        // Paths the policy's `auto_merge["bump-deps"]` does not list. They no longer change the
        // run, since review decides the merge; the run's end still names them.
        const manual = policyViolations(
          files,
          (change) => !autoMergeAllows(policy, "bump-deps")(change),
        );
        // Before the branch moves, whatever the paths are, so auto-merge an earlier run turned on
        // never merges this head unreviewed.
        await disableAutoMerge(github, ref, botLogin, runId);
        const branch = { repositoryId: repository.node_id, branch: BUMP_DEPS_BRANCH };
        // Moves the branch only from the tip read above, so a push since then fails the step and
        // its retry finds that push; and only if no one else has a pull request open from it.
        const outcome = await openOrUpdatePullRequest(github, ref, {
          head: BUMP_DEPS_BRANCH,
          base,
          title: prTitle(report),
          body: renderPrBody(report, runId),
          botLogin,
          moveHead: () => forceBranch(github, { ...branch, from: tip, sha: commit.sha }),
          restoreHead: async (move) => {
            try {
              const restore = await restoreBranch(github, ref, { ...branch, move });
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
          log("run-end", { runId, status: "human-pr", url, restore }, "error");
          return { status: "human-pr" as const, url };
        }
        const { number, html_url } = outcome;
        log("pull-request", { runId, number, url: html_url, commit: commit.sha });
        // `sha` is the head this run pushed; the review hand-over is named after it.
        return { status: "pr-opened" as const, number, html_url, manual, sha: commit.sha };
      });
      if (pr?.status === "human-pr") return pr;
      if (!pr) {
        await step.do("close-stale-pr", GITHUB_RETRY, async () => {
          const { github, botLogin } = await this.#app();
          const ref = this.#repo;
          const { data: repository } = await github.rest.repos.get(ref);
          const { tip, foreign } = await branchState(github, ref, {
            branch: BUMP_DEPS_BRANCH,
            base: repository.default_branch,
            botLogin,
            formatterBots: config.formatter_bots,
          });
          const { data: open } = await github.rest.pulls.list({
            ...ref,
            state: "open",
            head: `${ref.owner}:${BUMP_DEPS_BRANCH}`,
          });
          // Only the App's own, at the tip read above, on a branch with no one else's commits:
          // anything else holds someone's work, and is theirs to close.
          const closable = foreign.length === 0 && tip !== null;
          for (const stale of open.filter((pull) => pull.user?.login === botLogin)) {
            if (!closable || stale.head.sha !== tip) {
              log("stale-pr-kept", { runId, pr: stale.html_url, tip, foreign }, "warn");
              continue;
            }
            await github.rest.issues.createComment({
              ...ref,
              issue_number: stale.number,
              body: "Everything is up to date; closing.",
            });
            await github.rest.pulls.update({ ...ref, pull_number: stale.number, state: "closed" });
            log("stale-pr-closed", { runId, pr: stale.html_url });
          }
          log("run-end", { runId, status: "no-changes" });
        });
        return { status: "no-changes" };
      }

      // Review decides the merge under the factory's rules; this run only hands the pull request
      // over.
      await this.#requestReview(pr.number, pr.sha, runId, step);
      await step.do("finish", async () => {
        log("run-end", {
          runId,
          status: "pr-opened",
          url: pr.html_url,
          reviewRepo: this.#reviewRepo,
          ...(pr.manual.length > 0
            ? {
                reason:
                  'the repository\'s .agents/policy.json does not list these paths under auto_merge["bump-deps"]; review decides the merge',
                paths: pr.manual,
              }
            : {}),
        });
      });

      return { status: "pr-opened", url: pr.html_url };
    } catch (error) {
      // Code outside steps reruns on every replay, and the cleanup step below replays the run.
      await step
        .do("record-failure", async () => {
          log("run-end", { runId, status: "error", ...describeError(error) }, "error");
        })
        .catch(() => {
          // Best effort; the run's own error is the one to report.
        });
      throw error;
    } finally {
      await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
    }
  }
}
