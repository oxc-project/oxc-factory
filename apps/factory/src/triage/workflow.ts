import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { planAgent } from "../agents.ts";
import { CODEOWNERS_PATHS, changeOwners, parseCodeowners, type OwnerRule } from "../codeowners.ts";
import {
  appCredentials,
  connectApp,
  fileAt,
  hasWriteAccess,
  parseRepo,
  upsertMarkedComment,
  type AppCredentials,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import { inlineCode } from "../markdown.ts";
import type { BugTrigger } from "../plan/webhook.ts";
import { CLEANUP_STEP, GITHUB_RETRY, PREPARE_STEP, prepareSandbox } from "../steps.ts";
import type { TriageAgent } from "./agent.ts";
import type { IssueContext } from "./context.ts";
import { handOffToPlan, loadIssue, setState } from "./issue.ts";
import {
  STATE_LABELS,
  finalState,
  selectClassificationLabels,
  type TriageState,
} from "./labels.ts";
import { SKILL_PATH, investigatePrompt } from "./prompt.ts";
import {
  bugHandOff,
  commentMarker,
  MAX_COMMENTER_CHECKS,
  handOffApproves,
  investigationSchema,
  isSmallBug,
  noHandOffReason,
  renderComment,
  shouldHandOff,
  type HandOff,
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
      /** Whether a confirmed bug was handed to the plan agent; null for anything else. */
      handOff: HandOff["status"] | null;
      /** Whether the hand-off approved the bug's board, so its build starts on its own. */
      approved: boolean;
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
 * One triage run on one issue: investigate in the sandbox, hand a confirmed bug to the issue's
 * plan agent, which writes a one-task board for its fix (`BugTrigger`), then report on the issue. The agent never writes to GitHub;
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
    // When load-issue read the issue, once it has; from its cached result on a replay.
    const loadedAt: { since: string | null } = { since: null };
    try {
      result = await this.#triage(trigger, runId, step, loadedAt);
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
          // An issue the plan agent now has gets no triage state, not even `triage: failed`.
          if (await handOffToPlan(github, this.#repo, trigger.issue, loadedAt.since)) return;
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

  async #triage(
    trigger: Trigger,
    runId: string,
    step: ThinkWorkflowStep,
    loadedAt: { since: string | null },
  ): Promise<TriageResult> {
    const repo = this.env.TRIAGE_REPO;

    const loaded = await step.do("load-issue", GITHUB_RETRY, async () => {
      log("run-start", { runId, repo, trigger });
      const { github } = await connectApp(this.#creds, this.#repo);
      const loaded = await loadIssue(github, this.#repo, trigger, new Date().toISOString());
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
    // A run whose load-issue ran before `since` existed replays without it.
    const since: string | null = loaded.since ?? null;
    loadedAt.since = since;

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

    // A writer may have handed the issue to the plan agent while the agent investigated.
    const handedOff = await this.#handedToPlan(
      "check-plan-label",
      issue.number,
      since,
      runId,
      step,
    );
    if (handedOff) return handedOff;

    // What happens to a bug is decided before the report, which says it; the hand-off itself is
    // the run's last write, after the report, so the plan run it starts never races it.
    const handOff: HandOff | null =
      investigation.kind === "feature"
        ? null
        : shouldHandOff(investigation)
          ? await this.#classify(issue, investigation, runId, step)
          : { status: "not-handed-off", reason: noHandOffReason(investigation) };

    const state = finalState(investigation);
    const duplicateOf =
      investigation.duplicateOf !== issue.number &&
      issue.openIssues.some((other) => other.number === investigation.duplicateOf)
        ? investigation.duplicateOf
        : null;

    const owners =
      investigation.kind === "feature"
        ? await this.#assignOwners(issue.number, investigation.feature.paths, headSha, runId, step)
        : null;

    // The run's one comment, under its marker: posted with the decided hand-off, and posted again
    // when the hand-off did not happen after all, so it never claims one that did not.
    const postComment = (name: string, outcome: HandOff | null) =>
      step.do(name, GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        const body = renderComment({
          runId,
          repo,
          headSha,
          state,
          investigation,
          handOff: outcome,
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
    const comment = await postComment("comment", handOff);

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
    });

    // The hand-off is the run's last write, after the comment and labels.
    let outcome = handOff;
    if (handOff?.status === "handed-off") {
      try {
        outcome = await this.#handOff(issue.number, investigation, handOff, since, runId, step);
      } catch (error) {
        await postComment("comment-hand-off-failed", {
          status: "not-handed-off",
          reason:
            "the hand-off to the plan agent failed. A maintainer can comment `/triage` to try again",
        }).catch(() => {
          // Best effort; the hand-off's own error is the one to report.
        });
        throw error;
      }
      if (outcome.status !== "handed-off") await postComment("comment-not-handed-off", outcome);
    }
    await step.do("record-end", async () => {
      log("run-end", {
        runId,
        status: state,
        handOff: outcome?.status ?? null,
        approved: outcome?.status === "handed-off" && outcome.approved,
      });
    });

    return {
      status: "triaged",
      state,
      kind: investigation.kind,
      reproduction: investigation.reproduction.status,
      handOff: outcome?.status ?? null,
      approved: outcome?.status === "handed-off" && outcome.approved,
      owners: owners?.status === "assigned" ? owners.owners : [],
      comment,
    };
  }

  /**
   * Whether a `plan:` or `implement:` label now hands the issue to the plan agent. If so, the run
   * stops as skipped, posting nothing, after removing `triage: in progress` (`handOffToPlan()`).
   */
  async #handedToPlan(
    name: string,
    issue: number,
    since: string | null,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<TriageResult | null> {
    const label = await step.do(name, GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const label = await handOffToPlan(github, this.#repo, issue, since);
      if (label) log("run-end", { runId, status: "skipped", reason: `labeled ${label}` });
      return label;
    });
    return label ? { status: "skipped", reason: `the issue was labeled ${label}` } : null;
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

  /**
   * Decides the hand-off of a confirmed, reproduced bug, per q2 of #137: whether it approves the
   * board the plan agent writes (`handOffApproves()`), which only a small bug (`isSmallBug()`)
   * does whose author can push and whose every comment the investigation read is the App's own or
   * a writer's, all checked live; every other bug's board waits for a writer's `plan: approved`.
   * No hand-off when the plan agent serves another repository.
   */
  async #classify(
    issue: IssueContext,
    investigation: Investigation,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<HandOff> {
    return step.do("classify-bug", GITHUB_RETRY, async (): Promise<HandOff> => {
      if (this.env.PLAN_REPO.toLowerCase() !== this.env.TRIAGE_REPO.toLowerCase()) {
        const reason = "the factory's plan agent serves another repository";
        log("bug-not-handed-off", { runId, reason }, "warn");
        return { status: "not-handed-off", reason };
      }
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const { data } = await github.rest.issues.get({ ...this.#repo, issue_number: issue.number });
      const author = data.user?.type === "User" ? data.user.login : null;
      const authorCanPush = author !== null && (await hasWriteAccess(github, this.#repo, author));
      const small = isSmallBug(investigation);
      // Only worth the checks when they decide something.
      const commentsFromWriters =
        small && authorCanPush && (await this.#commentsFromWriters(github, issue, botLogin));
      const approved = handOffApproves(investigation, authorCanPush, commentsFromWriters);
      log("bug-classified", { runId, approved, small, authorCanPush, commentsFromWriters });
      return { status: "handed-off", approved, small, authorCanPush, commentsFromWriters };
    });
  }

  /**
   * Whether every comment the investigation read (`issue.comments`, as load-issue gave them to the
   * prompt) is the App's own or by someone who can push, checked live: at most
   * `MAX_COMMENTER_CHECKS` people, and more counts as no. A bot other than the App counts as
   * someone who cannot push.
   */
  async #commentsFromWriters(
    github: Octokit,
    issue: IssueContext,
    botLogin: string,
  ): Promise<boolean> {
    const others = [
      ...new Set(
        issue.comments.map((comment) => comment.author).filter((login) => login !== botLogin),
      ),
    ];
    if (others.length > MAX_COMMENTER_CHECKS) return false;
    for (const login of others) {
      const bot = issue.comments.some((comment) => comment.author === login && comment.bot);
      if (bot || !(await hasWriteAccess(github, this.#repo, login))) return false;
    }
    return true;
  }

  /**
   * Hands the bug to the issue's plan agent: a `bug` trigger carrying the capped investigation
   * (`bugHandOff()`) and the approval `#classify()` decided, named after this run, so a retried
   * step finds the run it started instead of starting another. Directly, not through a webhook:
   * the plan run reads the issue and the policy live and refuses an issue that already has a
   * board. A `plan:` or `implement:` label added since the run loaded the issue (checked in a step
   * of its own just before) hands it to the plan agent already, so nothing is enqueued then. A
   * trigger the queue drops fails the step, so it is tried again.
   */
  async #handOff(
    issue: number,
    investigation: Investigation,
    decided: Extract<HandOff, { status: "handed-off" }>,
    since: string | null,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<HandOff> {
    // Its own step, before the one that enqueues: a retry of that one must not read the label its
    // own plan run added as a writer's.
    const label = await step.do("check-plan-label-again", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const label = await handOffToPlan(github, this.#repo, issue, since);
      if (label) log("bug-not-handed-off", { runId, reason: `labeled ${label}` });
      return label;
    });
    if (label) {
      return {
        status: "not-handed-off",
        reason: `a writer labeled it ${inlineCode(label, { comment: true })} meanwhile, so the plan agent has it`,
      };
    }
    return step.do("hand-off", GITHUB_RETRY, async (): Promise<HandOff> => {
      const trigger: BugTrigger = {
        issue,
        kind: "bug",
        deliveryId: runId,
        bug: bugHandOff(investigation, decided.approved),
      };
      const result = await (await planAgent(this.env, issue)).enqueue(trigger);
      if (result.disposition === "dropped") {
        log("bug-not-handed-off", { runId, approved: decided.approved, ...result }, "warn");
        throw new Error("the plan agent's queue did not take the bug hand-off");
      }
      log("bug-handed-off", { runId, approved: decided.approved, ...result });
      return decided;
    });
  }
}
