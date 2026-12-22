import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { agentEnabled, planAgent } from "../agents.ts";
import { CODEOWNERS_PATHS, changeOwners, parseCodeowners, type OwnerRule } from "../codeowners.ts";
import { readRepositoryConfig, triageSkillPath } from "../environment.ts";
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
import { labelNames } from "../webhook.ts";
import type { BugTrigger } from "../plan/webhook.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readSkillsAt,
  storeGuidesAt,
} from "../steps.ts";
import type { TriageAgent } from "./agent.ts";
import { handOffToPlan, loadIssue, setState } from "./issue.ts";
import {
  STATE_LABELS,
  fastPathAllowed,
  finalState,
  keptState,
  labelRules,
  selectClassificationLabels,
  type TriageState,
} from "./labels.ts";
import { SKILL_PATH, investigatePrompt } from "./prompt.ts";
import {
  assignedReason,
  bugHandOff,
  commentMarker,
  failureComment,
  failureMarker,
  investigationSchema,
  lastReportAt,
  noHandOffReason,
  renderComment,
  shouldHandOff,
  type HandOff,
  type Investigation,
  type OwnerOutcome,
} from "./report.ts";
import { rerunRefusal, type Trigger } from "./webhook.ts";

/** Why a run ends at once: the repository turns triage off, or is no longer served. */
const TRIAGE_OFF = "the repository turns triage off or is not served";

export type TriageResult =
  | { status: "skipped"; reason: string }
  | {
      status: "triaged";
      state: TriageState;
      kind: Investigation["kind"];
      reproduction: Investigation["reproduction"]["status"];
      /** Whether a confirmed bug was handed to the plan agent; null for anything else. */
      handOff: HandOff["status"] | null;
      /** Who the run assigned the issue to, for a feature request. */
      owners: string[];
      comment: string;
    };

/**
 * `github`, with label creation a no-op: `loadIssue()` creates the state labels a repository
 * lacks, and a shadow run writes nothing to GitHub. Every other call is `github`'s own.
 */
function shadowClient(github: Octokit): Octokit {
  const issues = new Proxy(github.rest.issues, {
    get(target, property, receiver) {
      if (property === "createLabel") return async () => undefined;
      return Reflect.get(target, property, receiver);
    },
  });
  return new Proxy(github, {
    get(target, property, receiver) {
      if (property === "rest") return { ...target.rest, issues };
      return Reflect.get(target, property, receiver);
    },
  });
}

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
  /**
   * The repository this run works on, `owner/repo`: the agent's own, since one agent serves one
   * repository. Read at the start of `run()`, before any step, from the agent that started the
   * run; a read, so a replay reads the same.
   */
  #repository = "";

  /**
   * Whether this run is a shadow run (`triage.shadow` in the repository's config), read in the
   * run's first step: such a run investigates and records, and writes nothing to GitHub. Null
   * until that step has answered, so the failure path knows whether it must read the config again
   * (`#shadowAt()`).
   */
  #shadow: boolean | null = null;

  get #repo(): RepoRef {
    return parseRepo(this.#repository);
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
    this.#repository = await this.agent.repository();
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
          // Counted for the cap on comment-started runs (`MAX_FAILED_RUNS`).
          await this.agent.recordRunEnd(runId, true);
        })
        .catch(() => {
          // Best effort; the run's own error is the one to report.
        });
      try {
        await step.do("mark-failed", GITHUB_RETRY, async () => {
          // A shadow run writes nothing, not even a failure comment or `triage: failed`.
          let shadow: boolean;
          try {
            shadow = await this.#shadowAt(runId);
          } catch (error) {
            // The config could not be read even now: write nothing, since a repository that keeps
            // triage in shadow mode must not get a failure comment. The retry reads it again.
            log(
              "failure-not-marked",
              {
                runId,
                reason: "the repository's config could not be read",
                ...describeError(error),
              },
              "warn",
            );
            throw error;
          }
          if (shadow) {
            log("failure-not-marked", {
              runId,
              reason: "the repository's triage runs in shadow mode",
            });
            return;
          }
          const { github, botLogin } = await connectApp(this.#creds, this.#repo);
          // An issue the plan agent now has gets no triage state and no failure comment, not even
          // `triage: failed`.
          if (await handOffToPlan(github, this.#repo, trigger.issue, loadedAt.since)) return;
          await setState(github, this.#repo, trigger.issue, "failed");
          // One short comment, under a marker of its own (`failureMarker()`), so it never replaces
          // the run's report and repeated failures keep one comment. It names no error: the run
          // log has it, and the error's text can hold anything the agent read.
          const url = await upsertMarkedComment(
            github,
            this.#repo,
            trigger.issue,
            botLogin,
            failureMarker(),
            failureComment(runId),
          );
          log("failure-comment", { runId, url });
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
    const repo = this.#repository;

    // The repository's own rules, read live in a step of their own: its label families, what
    // re-runs triage, the bug fast path, whether the plan agent is on, and shadow mode, which the
    // run's failure path needs too.
    const config = await step.do("read-config", GITHUB_RETRY, async () => {
      log("run-start", { runId, repo, trigger });
      const { github } = await connectApp(this.#creds, this.#repo);
      const config = await readRepositoryConfig(github, repo, runId);
      const rules = labelRules(config.labels);
      const skillPath = triageSkillPath(config.triage.skill);
      // A repository that turns triage off, or is no longer served (its config went missing or
      // invalid after the delivery was queued), gets no run at all: the webhook checked the switch
      // when the delivery came, and this checks it again when the run starts.
      const triage = agentEnabled(config, "triage");
      log("config", {
        runId,
        triage,
        shadow: config.triage.shadow,
        plan: agentEnabled(config, "plan"),
        skillPath,
        rules,
      });
      return {
        triage,
        shadow: config.triage.shadow,
        plan: agentEnabled(config, "plan"),
        rerun: config.triage.rerun,
        fastPath: config.triage.fast_path,
        skillPath,
        rules,
      };
    });
    // A local, so the rest of the run reads the answer the step gave on a replay too. A run that
    // began before `triage.skill` existed replays a step result without `skillPath`: the default.
    // A run whose read-config ran before the switch was read replays without it: on, as then.
    if (config.triage === false) {
      this.#shadow = true;
      await step.do("triage-off", async () => {
        log("run-end", { runId, status: "skipped", reason: TRIAGE_OFF });
      });
      return { status: "skipped", reason: TRIAGE_OFF };
    }
    const shadow = config.shadow;
    const skillPath = config.skillPath ?? SKILL_PATH;
    this.#shadow = shadow;

    const loaded = await step.do("load-issue", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const refusal = rerunRefusal(
        trigger,
        config.rerun,
        trigger.kind === "comment" ? await this.agent.failedRuns() : 0,
      );
      if (refusal !== null) {
        log("run-end", { runId, status: "skipped", reason: refusal });
        return { skip: refusal };
      }
      // A shadow run reads the issue as any other run does. `loadIssue()` also creates the state
      // labels a repository lacks, which a shadow run must not: it reads through a client whose
      // label creation does nothing.
      const client = config.shadow ? shadowClient(github) : github;
      const loaded = await loadIssue(client, this.#repo, trigger, new Date().toISOString());
      if ("skip" in loaded) {
        log("run-end", { runId, status: "skipped", reason: loaded.skip });
        return loaded;
      }
      // Read before `triage: in progress` replaces it: what a comment that changes nothing keeps.
      const kept = trigger.kind === "comment" ? keptState(loaded.issue.labels) : null;
      if (!config.shadow) await setState(github, this.#repo, trigger.issue, "inProgress");
      log("issue-loaded", {
        runId,
        issue: loaded.issue.url,
        comments: loaded.issue.comments.length,
        labels: loaded.issue.labels,
        kept,
      });
      return { ...loaded, kept };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    const { issue } = loaded;
    const rules = config.rules;
    // Whether this repository builds a confirmed bug with no writer's approval (`triage.fast_path`).
    const fastPath = config.fastPath;
    const kept: TriageState | null = loaded.kept ?? null;
    // A run whose load-issue ran before `since` existed replays without it.
    const since: string | null = loaded.since ?? null;
    loadedAt.since = since;

    // Earlier runs are on the issue as comments; this run starts a fresh conversation. A step,
    // so a replay never clears a prompt this run already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());

    const { headSha } = await step.do("prepare", PREPARE_STEP, () =>
      prepareSandbox(this.agent, this.#creds, repo, runId, { history: true }),
    );

    // The triager's skills at the commit it cloned, through the API, never from the sandbox, where
    // the repository's install has run: the core skill pasted whole into the prompt and the index
    // of the extras `load_skill` answers from. The bodies go into the agent's own store inside this
    // step, so no later step carries them and the log keeps only names and sizes. A repository
    // with no triage skill gets the factory's default (`readSkills()`), logged as
    // `core-skill-default`.
    const skills = await step.do("read-skills", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const read = await readSkillsAt(github, this.#repo, headSha, runId, "triage", skillPath);
      await this.agent.storeSkills(runId, "triage", read.skills);
      await storeGuidesAt(this.agent, github, this.#repo, headSha, runId);
      log("skill", {
        runId,
        path: skillPath,
        at: headSha,
        chars: read.core.text.length,
        source: read.core.source,
        extras: read.index.length,
      });
      return { core: read.core.text, index: read.index };
    });

    const investigation = await step.prompt("investigate", {
      prompt: investigatePrompt({
        repo,
        headSha,
        skill: skills.core,
        skillPath,
        index: skills.index,
        issue,
        rules,
        rerun:
          kept !== null
            ? { commenter: trigger.commenter ?? "", reportedAt: lastReportAt(issue.comments) }
            : null,
      }),
      output: investigationSchema,
      timeout: "90 minutes",
    });
    await step.do("record-investigation", async () => {
      log("investigation", { runId, ...investigation });
    });

    // A writer may have handed the issue to the plan agent while the agent investigated. A shadow
    // run wrote no `triage: in progress` to take back, and hands nothing to the plan agent.
    const handedOff = shadow
      ? null
      : await this.#handedToPlan("check-plan-label", issue.number, since, runId, step);
    if (handedOff) return handedOff;

    // A comment the model judged to change nothing leaves the earlier triage as it was: its state
    // label back, no comment, no labels, no hand-off. A shadow run writes nothing, and keeps its
    // answer to the log alone.
    if (kept !== null && !investigation.newInformation) {
      const reason = "the comment changes nothing in the earlier triage";
      await step.do("keep-triage", GITHUB_RETRY, async () => {
        if (!shadow) {
          const { github } = await connectApp(this.#creds, this.#repo);
          await setState(github, this.#repo, issue.number, kept);
        }
        await this.agent.recordRunEnd(runId, false);
        log("run-end", { runId, status: "skipped", reason, kept: STATE_LABELS[kept].name });
      });
      return { status: "skipped", reason };
    }

    // Whether a bug is handed over is decided before the report, which says it; the hand-off
    // itself is the run's last write, after the report, so the plan run it starts never races it.
    // A shadow run hands nothing over, so its report says no hand-off was made.
    const handOff: HandOff | null = shadow
      ? null
      : investigation.kind === "feature"
        ? null
        : !shouldHandOff(investigation)
          ? { status: "not-handed-off", reason: noHandOffReason(investigation) }
          : // In a step, so a replay reads the decision the comment was posted with, never the
            // issue as a later read has it.
            await step.do("decide-hand-off", GITHUB_RETRY, async (): Promise<HandOff> => {
              // Read live, never from the agent or the issue's text: an assigned bug's fix is its
              // assignees', as an assigned feature request is left to them (`#assignOwners()`),
              // and the fast path reads the issue's author and labels.
              const { github, botLogin } = await connectApp(this.#creds, this.#repo);
              const { data: current } = await github.rest.issues.get({
                ...this.#repo,
                issue_number: issue.number,
              });
              const assignees = (current.assignees ?? []).map((user) => user.login);
              if (!config.plan) {
                const reason = "the repository turns the plan agent off";
                log("bug-not-handed-off", { runId, reason });
                return { status: "not-handed-off", reason };
              }
              if (assignees.length > 0) {
                log("bug-not-handed-off", { runId, reason: "assigned", assignees });
                return { status: "not-handed-off", reason: assignedReason(assignees) };
              }
              // Where the repository opts in, the hand-off approves the board it writes, so the
              // factory builds it with no writer in between. Never for the factory's own issue:
              // that is its report, filed for a person (`fastPathAllowed()`).
              const approved =
                fastPath &&
                fastPathAllowed(
                  { user: current.user ?? undefined, labels: current.labels },
                  botLogin,
                );
              log("bug-approval", { runId, fastPath, approved });
              return { status: "handed-off", approved };
            });

    const state = finalState(investigation);
    const duplicateOf =
      investigation.duplicateOf !== issue.number &&
      issue.openIssues.some((other) => other.number === investigation.duplicateOf)
        ? investigation.duplicateOf
        : null;

    const owners =
      investigation.kind === "feature"
        ? await this.#assignOwners(
            issue.number,
            investigation.feature.paths,
            headSha,
            runId,
            step,
            shadow,
          )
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
    // A shadow run writes nothing to GitHub: its report goes to the run's log, which the website
    // shows, and the run's answer says no comment was posted.
    const comment = shadow
      ? await step.do("shadow-report", async () => {
          const body = renderComment({
            runId,
            repo,
            headSha,
            state,
            investigation,
            handOff,
            duplicateOf,
            owners,
          });
          log("shadow-report", { runId, issue: issue.number, body });
          return "";
        })
      : await postComment("comment", handOff);

    // The state label and the agent's classification labels: a shadow run's log holds them.
    if (!shadow) {
      await step.do("labels", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        await setState(github, this.#repo, issue.number, state);
        const current = labelNames(
          await github.paginate(github.rest.issues.listLabelsOnIssue, {
            ...this.#repo,
            issue_number: issue.number,
            per_page: 100,
          }),
        );
        const added = selectClassificationLabels(
          investigation.labels,
          issue.repoLabels.map((label) => label.name),
          { rules, current },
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
    }

    // The hand-off is the run's last write, after the comment and labels.
    let outcome = handOff;
    if (handOff?.status === "handed-off") {
      try {
        outcome = await this.#handOff(
          issue.number,
          investigation,
          since,
          runId,
          handOff.approved === true,
          step,
        );
      } catch (error) {
        await postComment("comment-hand-off-failed", {
          status: "not-handed-off",
          reason:
            "the hand-off to the plan agent did not complete. A maintainer can comment `/triage` to try again",
        }).catch(() => {
          // Best effort; the hand-off's own error is the one to report.
        });
        throw error;
      }
      if (outcome.status !== "handed-off") await postComment("comment-not-handed-off", outcome);
    }
    await step.do("record-end", async () => {
      await this.agent.recordRunEnd(runId, false);
      log("run-end", {
        runId,
        status: state,
        handOff: outcome?.status ?? null,
      });
    });

    return {
      status: "triaged",
      state,
      kind: investigation.kind,
      reproduction: investigation.reproduction.status,
      handOff: outcome?.status ?? null,
      owners: owners?.status === "assigned" ? owners.owners : [],
      comment,
    };
  }

  /**
   * Whether the repository's triage runs in shadow mode: the answer `read-config` gave, or, for a
   * run that failed before that step, a read of its own, so a shadow run writes nothing even then.
   * Throws when the config cannot be read, and `mark-failed` writes nothing then.
   */
  async #shadowAt(runId: string): Promise<boolean> {
    if (this.#shadow !== null) return this.#shadow;
    const { github } = await connectApp(this.#creds, this.#repo);
    const config = await readRepositoryConfig(github, this.#repository, runId);
    // A repository that turns triage off, or is not served, gets nothing written either.
    return config.triage.shadow || !agentEnabled(config, "triage");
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

  /** The issue's assignees, read live. */
  async #assignees(github: Octokit, issue: number): Promise<string[]> {
    const { data } = await github.rest.issues.get({ ...this.#repo, issue_number: issue });
    return (data.assignees ?? []).map((user) => user.login);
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
    shadow: boolean,
  ): Promise<OwnerOutcome> {
    const owners = await step.do("find-owners", GITHUB_RETRY, async (): Promise<OwnerOutcome> => {
      const { github } = await connectApp(this.#creds, this.#repo);
      if ((await this.#assignees(github, issue)).length > 0) {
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
    // A shadow run reads the owners as any run does, and assigns nobody.
    if (owners.status === "assigned" && !shadow) {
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
   * Hands the bug to the issue's plan agent: a `bug` trigger carrying the capped investigation
   * (`bugHandOff()`), which approves the board only where `approved` says the repository
   * opts in, named after this run, so a retried step finds the run it started instead of starting
   * another. Directly, not through a webhook: the plan run reads the issue and the policy live
   * and refuses an issue that already has a board. A `plan:` or `implement:` label added since
   * the run loaded the issue (checked in a step of its own just before) hands it to the plan
   * agent already, so nothing is enqueued then; nor is anything when the issue has an assignee,
   * read live in each attempt of the step. A trigger the queue drops fails the step, so it is
   * tried again.
   */
  async #handOff(
    issue: number,
    investigation: Investigation,
    since: string | null,
    runId: string,
    approved: boolean,
    step: ThinkWorkflowStep,
  ): Promise<HandOff> {
    // Its own step, before the one that enqueues: a retry of that one must not read the label its
    // own plan run added as a writer's.
    const label = await step.do("check-plan-label-before-hand-off", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const label = await handOffToPlan(github, this.#repo, issue, since);
      if (label) log("bug-not-handed-off", { runId, reason: `labeled ${label}` });
      return label;
    });
    if (label) {
      return {
        status: "not-handed-off",
        reason: `it was labeled ${inlineCode(label, { comment: true })} meanwhile, which is the plan agent's`,
      };
    }
    return step.do("hand-off", GITHUB_RETRY, async (): Promise<HandOff> => {
      // Someone may have taken the bug since decide-hand-off, or since an attempt of this step
      // that failed: read live on every attempt, before the enqueue, so an assigned bug's fix stays
      // theirs. The trigger stays named after this run, so an attempt after one that enqueued finds
      // that plan run instead of starting another.
      const { github } = await connectApp(this.#creds, this.#repo);
      const assignees = await this.#assignees(github, issue);
      if (assignees.length > 0) {
        log("bug-not-handed-off", { runId, reason: "assigned", assignees });
        return { status: "not-handed-off", reason: assignedReason(assignees) };
      }
      const trigger: BugTrigger = {
        issue,
        kind: "bug",
        deliveryId: runId,
        bug: bugHandOff(investigation, approved),
      };
      const result = await (await planAgent(this.env, this.#repository, issue)).enqueue(trigger);
      if (result.disposition === "dropped") {
        log("bug-not-handed-off", { runId, ...result }, "warn");
        throw new Error("the plan agent's queue did not take the bug hand-off");
      }
      log("bug-handed-off", { runId, approved, ...result });
      return { status: "handed-off", approved };
    });
  }
}
