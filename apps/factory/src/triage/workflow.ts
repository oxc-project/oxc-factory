import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { triageFixBranch } from "../branches.ts";
import { branchState } from "../changes.ts";
import { IssueChanges } from "../issue-changes.ts";
import { CODEOWNERS_PATHS, changeOwners, parseCodeowners, type OwnerRule } from "../codeowners.ts";
import {
  appCredentials,
  connectApp,
  fileAt,
  hasWriteAccess,
  parseRepo,
  upsertMarkedComment,
  type AppCredentials,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import { inlineCode } from "../markdown.ts";
import { POLICY_PATH } from "../policy.ts";
import { isSensitivePath } from "../protected.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readPolicyFile,
} from "../steps.ts";
import type { TriageAgent } from "./agent.ts";
import type { IssueContext } from "./context.ts";
import { loadIssue, setState } from "./issue.ts";
import {
  STATE_LABELS,
  finalState,
  selectClassificationLabels,
  type TriageState,
} from "./labels.ts";
import { SKILL_PATH, fixPrompt, investigatePrompt } from "./prompt.ts";
import {
  commentMarker,
  fixSchema,
  investigationSchema,
  isPolicyInvalid,
  noFixReason,
  prTitle,
  renderComment,
  renderPrBody,
  shouldFix,
  type FixOutcome,
  type Investigation,
  type OwnerOutcome,
} from "./report.ts";
import type { Trigger } from "./webhook.ts";

export type TriageResult =
  | { status: "skipped"; reason: string }
  | {
      status: "triaged";
      state: TriageState;
      kind: Investigation["kind"];
      reproduction: Investigation["reproduction"]["status"];
      fix: FixOutcome["status"];
      /** Whether the fix was not attempted because the repository's policy file is invalid. */
      policyInvalid: boolean;
      pr: string | null;
      /** Who the run assigned the issue to, for a feature request. */
      owners: string[];
      comment: string;
    };

/** Most code owners a feature request is assigned to. */
const MAX_ASSIGNEES = 3;
/** Most of the agent's paths, and of their owners, that are looked at. */
const MAX_FEATURE_PATHS = 50;
const MAX_OWNER_CHECKS = 10;

/**
 * One triage run on one issue: investigate in the sandbox, fix when the bug is confirmed,
 * verify the fix independently, then report on the issue. The agent never writes to GitHub;
 * every write happens in a step here, from what the agent returned.
 */
export class TriageWorkflow extends ThinkWorkflow<TriageAgent, Trigger> {
  get #repo(): RepoRef {
    return parseRepo(this.env.TRIAGE_REPO);
  }

  get #creds(): AppCredentials {
    return appCredentials(this.env);
  }

  override async run(
    event: AgentWorkflowEvent<Trigger>,
    step: ThinkWorkflowStep,
  ): Promise<TriageResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    let result: TriageResult;
    try {
      result = await this.#triage(trigger, runId, step);
    } catch (error) {
      // Code outside steps reruns on every replay, and the steps below replay the run.
      await step
        .do("record-failure", async () => {
          log("run-end", { runId, status: "error", ...describeError(error) }, "error");
        })
        .catch(() => {
          // Best effort; the run's own error is the one to report.
        });
      try {
        await step.do("mark-failed", GITHUB_RETRY, async () => {
          const { github } = await connectApp(this.#creds, this.#repo);
          await setState(github, this.#repo, trigger.issue, "failed");
        });
      } catch {
        // Best effort; the run's own error is the one to report.
      }
      throw error;
    } finally {
      await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
    }
    // After cleanup, so the next queued run on this issue never meets this run's sandbox.
    await step.reportComplete(result);
    return result;
  }

  async #triage(trigger: Trigger, runId: string, step: ThinkWorkflowStep): Promise<TriageResult> {
    const repo = this.env.TRIAGE_REPO;

    const loaded = await step.do("load-issue", GITHUB_RETRY, async () => {
      log("run-start", { runId, repo, trigger });
      const { github } = await connectApp(this.#creds, this.#repo);
      const loaded = await loadIssue(github, this.#repo, trigger);
      if ("skip" in loaded) {
        log("run-end", { runId, status: "skipped", reason: loaded.skip });
        return loaded;
      }
      await setState(github, this.#repo, trigger.issue, "inProgress");
      log("issue-loaded", {
        runId,
        issue: loaded.issue.url,
        comments: loaded.issue.comments.length,
        labels: loaded.issue.labels,
      });
      return loaded;
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    const { issue } = loaded;

    // Earlier runs are on the issue as comments; this run starts a fresh conversation. A step,
    // so a replay never clears a prompt this run already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());

    const { headSha } = await step.do("prepare", PREPARE_STEP, () =>
      prepareSandbox(this.agent, this.#creds, repo, runId, { history: true }),
    );

    const skill = await step.do("read-skill", { timeout: "2 minutes" }, async () => {
      const content = await this.agent.readSkill(SKILL_PATH);
      log("skill", { runId, path: SKILL_PATH, content });
      return content;
    });

    const investigation = await step.prompt("investigate", {
      prompt: investigatePrompt({ repo, headSha, skill, issue }),
      output: investigationSchema,
      timeout: "90 minutes",
    });
    await step.do("record-investigation", async () => {
      log("investigation", { runId, ...investigation });
    });

    const fix: FixOutcome = shouldFix(investigation)
      ? await this.#fix(issue, investigation, headSha, runId, step)
      : { status: "not-attempted", reason: noFixReason(investigation) };

    const state = finalState(investigation, fix.status === "pr-opened");
    const duplicateOf =
      investigation.duplicateOf !== issue.number &&
      issue.openIssues.some((other) => other.number === investigation.duplicateOf)
        ? investigation.duplicateOf
        : null;

    const owners =
      investigation.kind === "feature"
        ? await this.#assignOwners(issue.number, investigation.feature.paths, headSha, runId, step)
        : null;

    const comment = await step.do("comment", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const body = renderComment({
        runId,
        repo,
        headSha,
        state,
        investigation,
        fix,
        duplicateOf,
        owners,
      });
      const url = await upsertMarkedComment(
        github,
        this.#repo,
        issue.number,
        botLogin,
        commentMarker(runId),
        body,
      );
      log("comment", { runId, url });
      return url;
    });

    await step.do("labels", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await setState(github, this.#repo, issue.number, state);
      const added = selectClassificationLabels(
        investigation.labels,
        issue.repoLabels.map((label) => label.name),
      );
      if (added.length > 0) {
        await github.rest.issues.addLabels({
          ...this.#repo,
          issue_number: issue.number,
          labels: added,
        });
      }
      log("labels", { runId, state: STATE_LABELS[state].name, added });
      log("run-end", {
        runId,
        status: state,
        fix: fix.status,
        policyInvalid: isPolicyInvalid(fix),
      });
    });

    return {
      status: "triaged",
      state,
      kind: investigation.kind,
      reproduction: investigation.reproduction.status,
      fix: fix.status,
      policyInvalid: isPolicyInvalid(fix),
      pr: fix.status === "pr-opened" ? fix.url : null,
      owners: owners?.status === "assigned" ? owners.owners : [],
      comment,
    };
  }

  /**
   * Assigns a feature request to its code owners, who decide whether to take it: the users the
   * CODEOWNERS file names, at the commit the agent read, for the files the agent says the
   * feature would change, and only those who can push. The agent names files, never people.
   * An issue that already has an assignee is left alone.
   */
  async #assignOwners(
    issue: number,
    paths: readonly string[],
    headSha: string,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<OwnerOutcome> {
    const owners = await step.do("find-owners", GITHUB_RETRY, async (): Promise<OwnerOutcome> => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const { data } = await github.rest.issues.get({ ...this.#repo, issue_number: issue });
      if ((data.assignees ?? []).length > 0) {
        log("owners", { runId, skipped: "the issue already has an assignee" });
        return { status: "already-assigned" };
      }
      let codeowners: string | null = null;
      let rules: OwnerRule[] = [];
      for (const path of CODEOWNERS_PATHS) {
        const text = await fileAt(github, this.#repo, path, headSha);
        if (text === null) continue;
        codeowners = path;
        rules = parseCodeowners(text);
        break;
      }
      const candidates = changeOwners(rules, paths.slice(0, MAX_FEATURE_PATHS));
      const owners: string[] = [];
      for (const login of candidates.slice(0, MAX_OWNER_CHECKS)) {
        if (owners.length === MAX_ASSIGNEES) break;
        if (await hasWriteAccess(github, this.#repo, login)) owners.push(login);
      }
      log("owners", { runId, codeowners, paths, candidates, owners });
      return owners.length > 0 ? { status: "assigned", owners } : { status: "no-owner" };
    });
    if (owners.status === "assigned") {
      await step.do("assign", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        await github.rest.issues.addAssignees({
          ...this.#repo,
          issue_number: issue,
          assignees: owners.owners,
        });
        log("assigned", { runId, owners: owners.owners });
      });
    }
    return owners;
  }

  /** Has the agent fix the bug, checks the fix independently, and opens the pull request. */
  async #fix(
    issue: IssueContext,
    investigation: Investigation,
    headSha: string,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<FixOutcome> {
    // From GitHub at the cloned commit, before the agent writes the fix; see readPolicyFile().
    const read = await step.do("read-policy", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return readPolicyFile(github, this.#repo, headSha, runId);
    });
    // An invalid policy stops the fix, never the run: the investigation is still posted. The
    // error itself stays in the `policy-invalid` log, since it can quote the file.
    if (!read.ok) {
      return {
        status: "not-attempted",
        policyInvalid: true,
        reason: `the repository's ${inlineCode(POLICY_PATH)} at ${headSha.slice(0, 7)} is invalid, so the factory cannot tell which paths a fix may change; fix it on the default branch`,
      };
    }
    const policy = read.policy;

    // Investigation leaves scratch files behind, and may have checked out another commit (a
    // bisect); the fix starts from the cloned commit, as its prompt says.
    await step.do("reset-workspace", { timeout: "20 minutes" }, () =>
      this.agent.resetWorkspace(headSha),
    );

    const report = await step.prompt("fix", {
      prompt: fixPrompt(headSha, investigation),
      output: fixSchema,
      timeout: "2 hours",
    });

    const changes = new IssueChanges(this.agent, this.env, this.#repo, "triage");
    // Do not take the agent's word for it.
    const verified = await step.do("verify", { timeout: "40 minutes" }, async () => {
      log("fix-report", { runId, ...report });
      return changes.verify(report.fixed, report.reason, policy, headSha, runId);
    });
    const result = verified.ok
      ? await changes.pullRequest(policy, headSha, runId, step, {
          issue: issue.number,
          branch: triageFixBranch(issue.number),
          title: prTitle(report, issue.title, issue.number),
          body: (paths) =>
            renderPrBody({
              runId,
              issue: issue.number,
              repo: this.env.TRIAGE_REPO,
              headSha,
              investigation,
              fix: report,
              paths,
              sensitive: paths.filter(isSensitivePath),
            }),
        })
      : verified.outcome;
    if (result.status === "up-to-date") {
      await this.#closeStalePullRequest(issue.number, runId, step);
      return { status: "discarded", reason: result.reason };
    }
    if (result.status === "pr-opened") await changes.requestReview(result.number, runId, step);
    return result;
  }

  /**
   * Closes the issue's open fix pull request when a new run finds the default branch already
   * has the fix. Only the App's own pull request, at the branch tip it read, and only when no
   * one else's commits or pull request are on the branch. A failure here leaves the pull request
   * open and does not fail the triage.
   */
  async #closeStalePullRequest(
    issue: number,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<void> {
    await step
      .do("close-stale-pr", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        const repo = this.#repo;
        const branch = triageFixBranch(issue);
        const { data: repository } = await github.rest.repos.get(repo);
        const base = repository.default_branch;
        const { tip, foreign } = await branchState(github, repo, { branch, base, botLogin });
        // No branch, or a person's work on it: theirs to close.
        if (tip === null || foreign.length > 0) return;
        const { data: open } = await github.rest.pulls.list({
          ...repo,
          state: "open",
          head: `${repo.owner}:${branch}`,
        });
        if (open.some((pull) => pull.user?.login !== botLogin)) return;
        for (const stale of open) {
          // Pushed to since `tip` was read: someone's work, so theirs to close.
          if (stale.head.sha !== tip) {
            log("stale-pr-moved", { runId, pr: stale.html_url, tip, head: stale.head.sha }, "warn");
            continue;
          }
          await github.rest.issues.createComment({
            ...repo,
            issue_number: stale.number,
            body: `A new triage run of #${issue} found that ${inlineCode(base)} already has this fix. Closing.`,
          });
          await github.rest.pulls.update({ ...repo, pull_number: stale.number, state: "closed" });
          log("stale-pr-closed", { runId, pr: stale.html_url });
        }
      })
      .catch(() => {
        // The step's own error is recorded with the run; the triage carries on.
      });
  }
}
