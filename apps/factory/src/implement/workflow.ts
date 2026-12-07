import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { featureBranch } from "../branches.ts";
import {
  appCredentials,
  connectApp,
  parseRepo,
  removeLabels,
  upsertMarkedComment,
} from "../github.ts";
import { IssueChanges } from "../issue-changes.ts";
import { describeError, log } from "../log.ts";
import { inlineCode } from "../markdown.ts";
import { isPlanLabel } from "../plan/webhook.ts";
import { POLICY_PATH } from "../policy.ts";
import { isSensitivePath } from "../protected.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readPolicyFile,
  readSkillAt,
} from "../steps.ts";
import type { IssueContext } from "../triage/context.ts";
import type { FixOutcome } from "../triage/report.ts";
import { hasLabel, labelNames } from "../webhook.ts";
import type { ImplementAgent } from "./agent.ts";
import {
  currentClosedPull,
  implementationProblem,
  loadImplementation,
  setImplementState,
  type Approval,
} from "./issue.ts";
import { RUN_LABEL, STATES, stateAfterPullRequest } from "./labels.ts";
import { implementPrompt, SKILL_PATH } from "./prompt.ts";
import {
  commentMarker,
  featurePrTitle,
  featureSchema,
  renderFeaturePrBody,
  renderImplementComment,
  type FeatureReport,
} from "./report.ts";
import type { ImplementTrigger } from "./webhook.ts";

type Result =
  | { status: "skipped"; reason: string }
  | { status: "implemented" | "not-implemented"; pr: string | null }
  | { status: "closed" | "merged" };

/** Approve a standalone issue, implement it with Think, and verify before publishing. */
export class ImplementWorkflow extends ThinkWorkflow<ImplementAgent, ImplementTrigger> {
  get #repo() {
    return parseRepo(this.env.TRIAGE_REPO);
  }
  get #creds() {
    return appCredentials(this.env);
  }

  override async run(
    event: AgentWorkflowEvent<ImplementTrigger>,
    step: ThinkWorkflowStep,
  ): Promise<Result> {
    const trigger = event.payload;
    const runId = event.instanceId;
    const result =
      trigger.kind === "closed"
        ? await this.#closed(trigger, runId, step)
        : await this.#run(trigger, runId, step);
    await step.reportComplete(result);
    return result;
  }

  async #run(
    trigger: Extract<ImplementTrigger, { kind: "run" }>,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<Result> {
    const loaded = await step.do("load-issue", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const result = await loadImplementation(github, this.#repo, trigger.issue, trigger.labeler);
      log("run-start", { runId, repo: this.env.TRIAGE_REPO, trigger });
      if ("skip" in result) log("run-end", { runId, status: "skipped", reason: result.skip });
      return result;
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    const issue = trigger.issue;
    let build: { headSha: string; report: FeatureReport | null; outcome: FixOutcome };
    try {
      await step.do("accept", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        await setImplementState(github, this.#repo, issue, "running");
        await removeLabels(github, this.#repo, issue, [RUN_LABEL]);
      });
      build = await this.#build(loaded.issue, loaded.approval, runId, step);
    } catch (error) {
      await step
        .do("record-failure", GITHUB_RETRY, async () => {
          log("run-end", { runId, status: "error", ...describeError(error) }, "error");
          const { github, botLogin } = await connectApp(this.#creds, this.#repo);
          await setImplementState(github, this.#repo, issue, "attention");
          await upsertMarkedComment(
            github,
            this.#repo,
            issue,
            botLogin,
            commentMarker(runId),
            `${commentMarker(runId)}\nImplementation run ${inlineCode(runId)} failed. Check its workflow log before adding \`${RUN_LABEL}\` again.`,
          );
        })
        .catch(() => {
          /* Do not hide the original error. */
        });
      throw error;
    } finally {
      await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
    }
    const { outcome, report, headSha } = build;
    await step.do("report", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      let state =
        outcome.status === "pr-opened"
          ? stateAfterPullRequest(
              (await github.rest.pulls.get({ ...this.#repo, pull_number: outcome.number })).data,
            )
          : ("attention" as const);
      const { data: current } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: issue,
      });
      if (current.state !== "open" || labelNames(current.labels).some(isPlanLabel)) state = null;
      await setImplementState(github, this.#repo, issue, state);
      let body = renderImplementComment({
        runId,
        repo: this.env.TRIAGE_REPO,
        headSha,
        approver: loaded.approval.approver,
        report,
        outcome,
      });
      if (outcome.status === "pr-opened" && state === "attention")
        body += `\n\nThe PR closed without merging. Add \`${RUN_LABEL}\` again to retry.`;
      await upsertMarkedComment(github, this.#repo, issue, botLogin, commentMarker(runId), body);
      log("run-end", {
        runId,
        status: outcome.status,
        pr: outcome.status === "pr-opened" ? outcome.url : undefined,
      });
    });
    return outcome.status === "pr-opened"
      ? { status: "implemented", pr: outcome.url }
      : { status: "not-implemented", pr: null };
  }

  async #build(
    issue: IssueContext,
    approval: Approval,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<{ headSha: string; report: FeatureReport | null; outcome: FixOutcome }> {
    const repo = this.env.TRIAGE_REPO;
    await step.do("reset-conversation", () => this.agent.resetConversation());
    const { headSha } = await step.do("prepare", PREPARE_STEP, () =>
      prepareSandbox(this.agent, this.#creds, repo, runId, { history: true }),
    );
    const read = await step.do("read-policy", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return readPolicyFile(github, this.#repo, headSha, runId);
    });
    if (!read.ok)
      return {
        headSha,
        report: null,
        outcome: {
          status: "not-attempted",
          policyInvalid: true,
          reason: `${inlineCode(POLICY_PATH)} is invalid. Fix it on the default branch before retrying.`,
        },
      };
    const skill = await step.do("read-skill", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return readSkillAt(github, this.#repo, headSha, SKILL_PATH);
    });
    const report = await step.prompt("implement", {
      prompt: implementPrompt({ repo, headSha, skill, issue, approval }),
      output: featureSchema,
      timeout: "3 hours",
    });
    const changes = new IssueChanges(this.agent, this.env, this.#repo, "implement");
    const verified = await step.do("verify", { timeout: "40 minutes" }, () => {
      log("feature-report", { runId, approver: approval.approver, ...report });
      return changes.verify(report.implemented, report.reason, read.policy, headSha, runId);
    });
    if (!verified.ok) return { headSha, report, outcome: verified.outcome };
    const result = await changes.pullRequest(read.policy, headSha, runId, step, {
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
      mayPublish: async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        const { data: current } = await github.rest.issues.get({
          ...this.#repo,
          issue_number: issue.number,
        });
        return (
          (await implementationProblem(github, this.#repo, current, approval.approver)) === null
        );
      },
    });
    if (result.status === "pr-opened") {
      await step
        .do("request-approver-review", GITHUB_RETRY, async () => {
          const { github } = await connectApp(this.#creds, this.#repo);
          await github.rest.pulls.requestReviewers({
            ...this.#repo,
            pull_number: result.number,
            reviewers: [approval.approver],
          });
        })
        .catch(() => {
          /* The PR stands. */
        });
      await changes.requestReview(result.number, runId, step);
    }
    return {
      headSha,
      report,
      outcome:
        result.status === "up-to-date" ? { status: "discarded", reason: result.reason } : result,
    };
  }

  #closed(
    trigger: Extract<ImplementTrigger, { kind: "closed" }>,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<Result> {
    return step.do("reconcile-pull-request", GITHUB_RETRY, async (): Promise<Result> => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const pull = await currentClosedPull(
        github,
        this.#repo,
        trigger.issue,
        trigger.pull,
        botLogin,
      );
      if (!pull) return { status: "skipped", reason: "not the current factory feature PR" };
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      const labels = labelNames(issue.labels);
      if (!hasLabel(labels, STATES.ready.name) || labels.some(isPlanLabel))
        return { status: "skipped", reason: "the issue is not awaiting implementation review" };
      const state = issue.state === "open" ? stateAfterPullRequest(pull) : null;
      if (state === "attention") {
        await upsertMarkedComment(
          github,
          this.#repo,
          trigger.issue,
          botLogin,
          commentMarker(runId),
          `${commentMarker(runId)}\nImplementation PR #${trigger.pull} closed without merging. Add \`${RUN_LABEL}\` again to retry.`,
        );
      }
      await setImplementState(github, this.#repo, trigger.issue, state);
      const status = pull.merged ? "merged" : "closed";
      log("run-end", { runId, status, pr: trigger.pull });
      return { status };
    });
  }
}
