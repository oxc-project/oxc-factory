import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { reviewAgent } from "../agents.ts";
import { featureBranch, triageFixBranch } from "../branches.ts";
import {
  alreadyOnBranch,
  branchState,
  commitChanges,
  describeChanges,
  forceBranch,
  openOrUpdatePullRequest,
  isLinkFileChange,
  isUnsupportedModeError,
  restoreBranch,
  unsupportedPaths,
} from "../changes.ts";
import { CODEOWNERS_PATHS, changeOwners, parseCodeowners, type OwnerRule } from "../codeowners.ts";
import {
  appCredentials,
  connectApp,
  fileAt,
  hasWriteAccess,
  parseRepo,
  removeLabels,
  upsertMarkedComment,
  type AppCredentials,
  type FileChange,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import { inlineCode } from "../markdown.ts";
import { POLICY_PATH, type RepoPolicy } from "../policy.ts";
import { isLinkChange, isSensitivePath, triageForbidden, type PathChange } from "../protected.ts";
import type { Trigger as ReviewTrigger } from "../review/webhook.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readChanges,
  readPolicyFile,
} from "../steps.ts";
import type { TriageAgent } from "./agent.ts";
import type { IssueContext } from "./context.ts";
import { loadIssue, setState, type Approval } from "./issue.ts";
import {
  IMPLEMENT_LABEL,
  STATE_LABELS,
  finalState,
  selectClassificationLabels,
  type TriageState,
} from "./labels.ts";
import { SKILL_PATH, fixPrompt, implementPrompt, investigatePrompt } from "./prompt.ts";
import {
  commentMarker,
  featurePrTitle,
  featureSchema,
  fixSchema,
  investigationSchema,
  isPolicyInvalid,
  noFixReason,
  prTitle,
  renderComment,
  renderFeaturePrBody,
  renderImplementComment,
  renderPrBody,
  shouldFix,
  type FeatureReport,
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
    }
  | {
      status: "implemented" | "not-implemented";
      approver: string;
      state: TriageState;
      fix: FixOutcome["status"];
      policyInvalid: boolean;
      pr: string | null;
      comment: string;
    };

/**
 * A fix that leaves nothing to change on the default branch. It is discarded like any other, and
 * an earlier run's pull request for the issue is closed (`#closeStalePullRequest`).
 */
type UpToDate = { status: "up-to-date"; reason: string };

type VerifyResult = { ok: true } | { ok: false; outcome: FixOutcome };

/** Most code owners a feature request is assigned to. */
const MAX_ASSIGNEES = 3;
/** Most of the agent's paths, and of their owners, that are looked at. */
const MAX_FEATURE_PATHS = 50;
const MAX_OWNER_CHECKS = 10;

/**
 * The outcome for a fix that changes paths no triage fix may change (see src/protected.ts and
 * the repository's `.agents/policy.json`), or null if it changes none. A hard rule, independent
 * of the prompt and the skill.
 */
function forbiddenChange(
  changes: readonly PathChange[],
  policy: RepoPolicy,
  runId: string,
): FixOutcome | null {
  const forbidden = changes.filter(triageForbidden(policy)).map((change) => change.path);
  if (forbidden.length === 0) return null;
  log("protected-change-rejected", { runId, paths: forbidden }, "error");
  return {
    status: "discarded",
    reason: `it changed ${forbidden.map((path) => inlineCode(path)).join(", ")}, which a triage fix may not touch.`,
  };
}

const NOT_COMMITTED = "(a submodule, say), which the factory does not commit.";

/** `paths`, and that they are not files: what the factory does not commit. */
function notFiles(paths: readonly string[]): string {
  const list = paths.map((path) => inlineCode(path)).join(", ");
  return paths.length === 1
    ? `${list}, which is not a file or a symbolic link ${NOT_COMMITTED}`
    : `${list}, which are not files or symbolic links ${NOT_COMMITTED}`;
}

/** The outcome for a fix that changed `paths`, which are not files (`unsupportedPaths()`). */
function unsupportedChange(paths: readonly string[], runId: string): FixOutcome | null {
  if (paths.length === 0) return null;
  log("unsupported-change-rejected", { runId, paths }, "error");
  return {
    status: "discarded",
    reason: `it changed ${notFiles(paths)}`,
  };
}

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
    const { issue, approval, previousState } = loaded;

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

    if (approval) {
      return this.#implement(issue, approval, previousState, headSha, skill, runId, step);
    }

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

    // Do not take the agent's word for it.
    const verified = await step.do("verify", { timeout: "40 minutes" }, async () => {
      log("fix-report", { runId, ...report });
      return this.#verify(report.fixed, report.reason, policy, headSha, runId);
    });
    const result = verified.ok
      ? await this.#pullRequest(policy, headSha, runId, step, {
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
    if (result.status === "pr-opened") await this.#requestReview(result.number, runId, step);
    return result;
  }

  /**
   * Implements a feature request its assignee approved: the agent builds it on the cloned
   * commit, the factory verifies it and opens a pull request from `featureBranch()`, and asks
   * the approver and the review agent to review it. Review never merges it (see
   * `eligibility()`): the code owner does.
   */
  async #implement(
    issue: IssueContext,
    approval: Approval,
    previousState: TriageState | null,
    headSha: string,
    skill: string,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<TriageResult> {
    const repo = this.env.TRIAGE_REPO;
    // From GitHub at the cloned commit, before the agent writes anything; see readPolicyFile().
    const read = await step.do("read-policy", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return readPolicyFile(github, this.#repo, headSha, runId);
    });

    let outcome: FixOutcome;
    if (!read.ok) {
      outcome = {
        status: "not-attempted",
        policyInvalid: true,
        reason: `the repository's ${inlineCode(POLICY_PATH)} at ${headSha.slice(0, 7)} is invalid, so the factory cannot tell which paths a change may touch; fix it on the default branch`,
      };
    } else {
      const policy = read.policy;
      const report = await step.prompt("implement", {
        prompt: implementPrompt({ repo, headSha, skill, issue, approval }),
        output: featureSchema,
        timeout: "3 hours",
      });
      // Do not take the agent's word for it.
      const verified = await step.do("verify", { timeout: "40 minutes" }, async () => {
        log("feature-report", { runId, approver: approval.approver, ...report });
        return this.#verify(report.implemented, report.reason, policy, headSha, runId);
      });
      const result = verified.ok
        ? await this.#pullRequest(policy, headSha, runId, step, {
            issue: issue.number,
            branch: featureBranch(issue.number),
            title: featurePrTitle(report, issue.title, issue.number),
            body: (paths) =>
              renderFeaturePrBody({
                runId,
                issue: issue.number,
                repo,
                headSha,
                approver: approval.approver,
                report,
                paths,
                sensitive: paths.filter(isSensitivePath),
              }),
          })
        : verified.outcome;
      outcome =
        result.status === "up-to-date" ? { status: "discarded", reason: result.reason } : result;
      if (outcome.status === "pr-opened") {
        await this.#requestApproverReview(outcome.number, approval.approver, runId, step);
        await this.#requestReview(outcome.number, runId, step);
      }
      await step.do("record-feature", async () => {
        log("feature-outcome", { runId, status: outcome.status, notes: report.maintainerNotes });
      });
      return this.#reportImplement(
        issue.number,
        approval,
        previousState,
        headSha,
        report,
        outcome,
        runId,
        step,
      );
    }
    return this.#reportImplement(
      issue.number,
      approval,
      previousState,
      headSha,
      null,
      outcome,
      runId,
      step,
    );
  }

  /** Comments the implement run's outcome, sets the state, and uses up `triage: implement`. */
  async #reportImplement(
    issue: number,
    approval: Approval,
    previousState: TriageState | null,
    headSha: string,
    report: FeatureReport | null,
    outcome: FixOutcome,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<TriageResult> {
    const repo = this.env.TRIAGE_REPO;
    // Opened: the feature is proposed. Otherwise the issue goes back to where it was.
    const state: TriageState =
      outcome.status === "pr-opened" ? "featureProposed" : (previousState ?? "discuss");
    const comment = await step.do("comment", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const body = renderImplementComment({
        runId,
        repo,
        headSha,
        approver: approval.approver,
        report,
        outcome,
      });
      const url = await upsertMarkedComment(
        github,
        this.#repo,
        issue,
        botLogin,
        commentMarker(runId),
        body,
      );
      log("comment", { runId, url });
      return url;
    });
    await step.do("labels", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await setState(github, this.#repo, issue, state);
      // The approval is used up; labeling the issue again retries.
      await removeLabels(github, this.#repo, issue, [IMPLEMENT_LABEL.name]);
      log("labels", { runId, state: STATE_LABELS[state].name, removed: [IMPLEMENT_LABEL.name] });
      log("run-end", {
        runId,
        status: state,
        fix: outcome.status,
        policyInvalid: isPolicyInvalid(outcome),
      });
    });
    return {
      status: outcome.status === "pr-opened" ? "implemented" : "not-implemented",
      approver: approval.approver,
      state,
      fix: outcome.status,
      policyInvalid: isPolicyInvalid(outcome),
      pr: outcome.status === "pr-opened" ? outcome.url : null,
      comment,
    };
  }

  /** Asks the approver to review the feature's pull request. Best effort. */
  async #requestApproverReview(
    pr: number,
    approver: string,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<void> {
    await step
      .do("request-approver-review", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        await github.rest.pulls.requestReviewers({
          ...this.#repo,
          pull_number: pr,
          reviewers: [approver],
        });
        log("approver-review-requested", { runId, pr, approver });
      })
      .catch(() => {
        // The step's own error is recorded with the run; the pull request stands.
      });
  }

  /**
   * Commits a verified change (a fix, or an approved feature) on `headSha` to `pr.branch`, and
   * opens its pull request.
   */
  async #pullRequest(
    policy: RepoPolicy,
    headSha: string,
    runId: string,
    step: ThinkWorkflowStep,
    pr: { issue: number; branch: string; title: string; body: (paths: string[]) => string },
  ): Promise<FixOutcome | UpToDate> {
    return step.do("pull-request", GITHUB_RETRY, async (): Promise<FixOutcome | UpToDate> => {
      // Checked again here because verification itself can move HEAD.
      const moved = await this.#movedHead(headSha, runId);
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

      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const repo = this.#repo;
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
        message: `${title}\n\nAutomated by the oxc-factory triage agent (${runId}) for #${pr.issue}.`,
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

  /**
   * Hands the fix pull request to the review agent, which merges it if it approves. Directly,
   * not through a webhook: the relay ignores the factory's own events. A failure here leaves
   * the fix for a maintainer (or their `/review`) and does not fail the triage.
   */
  async #requestReview(pr: number, runId: string, step: ThinkWorkflowStep): Promise<void> {
    if (this.env.REVIEW_REPO.toLowerCase() !== this.env.TRIAGE_REPO.toLowerCase()) return;
    await step
      .do("request-review", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        const { data } = await github.rest.pulls.get({ ...this.#repo, pull_number: pr });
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

  /**
   * The outcome for a fix whose workspace HEAD is no longer `headSha` or a descendant of it, or
   * null if it is: the diff against `headSha` would then revert or re-add others' commits.
   */
  async #movedHead(headSha: string, runId: string): Promise<FixOutcome | null> {
    if (await this.agent.headDescendsFrom(headSha)) return null;
    log("fix-moved-head", { runId, headSha }, "error");
    return {
      status: "discarded",
      reason: `it moved the workspace off ${inlineCode(headSha)}, the commit it was to fix.`,
    };
  }

  /** The factory's own check of the agent's change; `done` is whether the agent says it is. */
  async #verify(
    done: boolean,
    reason: string,
    policy: RepoPolicy,
    headSha: string,
    runId: string,
  ): Promise<VerifyResult> {
    if (!done) {
      return {
        ok: false,
        outcome: { status: "not-fixed", reason: reason.trim() || "no reason given." },
      };
    }
    // First, so a diff from another commit is reported as that, not as what it touches.
    const moved = await this.#movedHead(headSha, runId);
    if (moved) return { ok: false, outcome: moved };
    const entries = await this.agent.changedPaths(headSha);
    const changes = entries.map((entry) => ({
      path: entry.path,
      link: isLinkChange(entry.oldMode, entry.newMode),
    }));
    if (changes.length === 0) {
      return { ok: false, outcome: { status: "discarded", reason: "it changed no files." } };
    }
    // The pull-request step cannot commit these, so a fix that has them is discarded here.
    const unsupported = unsupportedChange(unsupportedPaths(entries), runId);
    if (unsupported) return { ok: false, outcome: unsupported };
    const forbidden = forbiddenChange(changes, policy, runId);
    if (forbidden) return { ok: false, outcome: forbidden };
    const result = await this.agent.verify();
    log(
      "verify",
      { runId, ok: result.ok, log: result.ok ? undefined : result.log },
      result.ok ? "info" : "warn",
    );
    if (!result.ok) {
      return {
        ok: false,
        outcome: { status: "discarded", reason: "`vp run ready` failed on it in the sandbox." },
      };
    }
    return { ok: true };
  }
}
