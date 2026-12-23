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
import { openClosingPull, type ClosingPull } from "../pulls.ts";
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
import { promptReportAgain, type ReportAsks } from "../report-again.ts";
import type { TriageAgent } from "./agent.ts";
import { openFastPathBoards } from "./boards.ts";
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
  closingPullReason,
  commentMarker,
  failureComment,
  failureMarker,
  fastPathCap,
  fastPathDecision,
  investigationSchema,
  lastReportAt,
  noHandOffReason,
  noHandOffRule,
  renderComment,
  shouldHandOff,
  type HandOff,
  type Investigation,
  type OwnerOutcome,
  type ShadowRecord,
} from "./report.ts";
import { rerunRefusal, type Trigger, type TriggerKind } from "./webhook.ts";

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

/** What the rules a hand-off reads of a repository's config are. */
interface HandOffRules {
  /** `triage.fast_path`: the repository builds such a bug with no writer in between. */
  fastPath: boolean;
  /** `triage.fast_path_paths`: the patterns a fast-path bug may touch; null for every path. */
  paths: readonly string[] | null;
  /** `triage.fast_path_max_open`: the most unfinished fast-path boards; null for no cap. */
  maxOpen: number | null;
  /** Whether the repository's plan agent is on. */
  plan: boolean;
  /** Whether this run only records its decision (`triage.shadow`). */
  shadow: boolean;
}

/**
 * What `decide-hand-off` decided, before the cap on unfinished fast-path boards is counted: the
 * workflow counts it in a step of its own, and only when this says every other rule passed.
 */
interface HandOffDecision {
  /** The hand-off the rules before the cap leave: handed off, and approved when all passed. */
  handOff: HandOff;
  /** `triage.fast_path_max_open` to count against, when every other rule passed; null otherwise. */
  maxOpen: number | null;
  /** The reads whose retries were spent, for the `bug-approval` log. */
  unreadable: string[];
}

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
        build: agentEnabled(config, "build"),
        fastPath: config.triage.fast_path,
        fastPathPaths: config.triage.fast_path_paths,
        fastPathMaxOpen: config.triage.fast_path_max_open,
        commentOnWriterFeatures: config.triage.comment_on_writer_features,
        assignOwners: config.triage.assign_owners,
        skillPath,
        rules,
      });
      return {
        triage,
        shadow: config.triage.shadow,
        plan: agentEnabled(config, "plan"),
        build: agentEnabled(config, "build"),
        rerun: config.triage.rerun,
        fastPath: config.triage.fast_path,
        fastPathPaths: config.triage.fast_path_paths,
        fastPathMaxOpen: config.triage.fast_path_max_open,
        commentOnWriterFeatures: config.triage.comment_on_writer_features,
        assignOwners: config.triage.assign_owners,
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
    // A run whose read-config ran before `triage.comment_on_writer_features` was read replays
    // without it: on, as then. The same for `triage.assign_owners`.
    const commentOnWriterFeatures = config.commentOnWriterFeatures ?? true;
    const assignOwners = config.assignOwners ?? true;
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
      const loaded = await loadIssue(
        client,
        this.#repo,
        trigger,
        new Date().toISOString(),
        config.rerun,
      );
      if ("skip" in loaded) {
        log("run-end", { runId, status: "skipped", reason: loaded.skip });
        return loaded;
      }
      // The kind of run this is, as `loadIssue()` settled it: a `reply` on an issue no longer
      // `triage: needs info` goes on as a `comment` run where the repository re-runs on any
      // comment. A run whose load-issue ran before that was read replays without it: its own kind.
      const kind: TriggerKind = loaded.kind ?? trigger.kind;
      // What a comment that changes nothing keeps. A comment's run sets no `triage: in progress`
      // at all, so the state label the earlier triage left is still on the issue, and an author's
      // reply still finds `triage: needs info` there.
      const kept = kind === "comment" ? keptState(loaded.issue.labels) : null;
      if (!config.shadow && kind !== "comment") {
        await setState(github, this.#repo, trigger.issue, "inProgress");
      }
      log("issue-loaded", {
        runId,
        kind,
        issue: loaded.issue.url,
        comments: loaded.issue.comments.length,
        labels: loaded.issue.labels,
        kept,
        hasReport: loaded.hasReport,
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
    // of the extras `activate_skill` answers from. The bodies go into the agent's own store inside this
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
        extras: read.names.length,
      });
      return { core: read.core.text };
    });

    // The investigation, and a report the schema refuses or a turn that sends none asked for again
    // in the same conversation: at most `REPORT_ASKS` times, each an `investigate-ask-<n>` turn of
    // its own with its own limit. The counter is this phase's, created once for the run, so every
    // ask counts toward the same two; a replay rebuilds it, which is why the names stay the same.
    const asks: ReportAsks = { asked: 0 };
    const investigation = await promptReportAgain(
      step,
      this.agent,
      runId,
      "investigate",
      {
        prompt: investigatePrompt({
          repo,
          headSha,
          skill: skills.core,
          skillPath,
          issue,
          rules,
          rerun:
            kept !== null
              ? {
                  commenter: trigger.commenter ?? "",
                  reportedAt: lastReportAt(issue.comments),
                  // A run whose load-issue ran before this was read replays without it: an
                  // earlier report, as the prompt said then.
                  hasReport: loaded.hasReport ?? true,
                }
              : null,
        }),
        output: investigationSchema,
        timeout: "90 minutes",
      },
      asks,
    );
    await step.do("record-investigation", async () => {
      log("investigation", { runId, ...investigation });
    });

    // A writer may have handed the issue to the plan agent while the agent investigated. A shadow
    // run wrote no `triage: in progress` to take back, and hands nothing to the plan agent.
    const handedOff = shadow
      ? null
      : await this.#handedToPlan("check-plan-label", issue.number, since, runId, step);
    if (handedOff) return handedOff;

    // A comment the model judged to change nothing leaves the earlier triage as it was: no
    // comment, no labels, no hand-off. A comment's run set no `triage: in progress` when it
    // loaded the issue, so the state label it keeps is still there, and the step writes nothing
    // to GitHub at all. It still records the run's end and logs the skip. A run whose load-issue
    // ran before `kind` existed did set `triage: in progress`: it puts the kept state back.
    if (kept !== null && !investigation.newInformation) {
      const reason = "the comment changes nothing in the earlier triage";
      await step.do("keep-triage", GITHUB_RETRY, async () => {
        if (!shadow && loaded.kind === undefined) {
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
    // A shadow run asks the same question and keeps the answer for its record: it hands nothing
    // over, so its report says what the rules would have decided, and writes nothing.
    const decided: HandOff | null =
      investigation.kind === "feature"
        ? null
        : await this.#decideHandOff(
            issue.number,
            issue.author,
            investigation,
            {
              fastPath,
              // A run whose read-config ran before `triage.fast_path_paths` was read replays
              // without it: every path counted then, as now.
              paths: config.fastPathPaths ?? null,
              // A run whose read-config ran before `triage.fast_path_max_open` was read replays
              // without it: no cap applied then, as now.
              maxOpen: config.fastPathMaxOpen ?? null,
              plan: config.plan,
              shadow,
            },
            runId,
            step,
          );
    const handOff: HandOff | null = shadow ? null : decided;
    // What a shadow run would have decided, for its log-only report. Never in `handOff`: a
    // handed-off value there would start the real hand-off.
    const shadowRecord: ShadowRecord | null =
      shadow && decided !== null
        ? { handOff: decided, plan: config.plan, build: config.build ?? true }
        : null;

    const state = finalState(investigation);
    const duplicateOf =
      investigation.duplicateOf !== issue.number &&
      issue.openIssues.some((other) => other.number === investigation.duplicateOf)
        ? investigation.duplicateOf
        : null;

    // Whether this run is quiet: a feature request from a writer, on a repository whose config
    // asks for a writer's own feature to get labels only (`triage.comment_on_writer_features:
    // false`), started by anything but a command. A shadow run is never quiet: it is a shadow run
    // as any other, and writes nothing whatever the key says.
    const quiet =
      !shadow &&
      (await this.#quietRun(
        issue.number,
        issue.author,
        investigation,
        trigger,
        commentOnWriterFeatures,
        runId,
        step,
      ));
    // A quiet run assigns nobody, and its report says a maintainer decides (`assignment-off`).
    const owners: OwnerOutcome | null =
      investigation.kind === "feature"
        ? quiet
          ? { status: "assignment-off" }
          : await this.#assignOwners(
              issue.number,
              investigation.feature.paths,
              headSha,
              runId,
              step,
              shadow,
              assignOwners,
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
    // A quiet run posts no comment either, and logs its report the same way. Its one exception is
    // `triage: needs info`: the questions are new to the author, who is the reporter, so the
    // comment with them posts, and the run assigns nobody all the same.
    const comment = shadow
      ? await step.do("shadow-report", async () => {
          const body = renderComment({
            runId,
            repo,
            headSha,
            state,
            investigation,
            handOff,
            shadow: shadowRecord,
            duplicateOf,
            owners,
          });
          log("shadow-report", { runId, issue: issue.number, body });
          return "";
        })
      : quiet && state !== "needsInfo"
        ? await step.do("quiet-report", async () => {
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
            log("quiet-report", { runId, issue: issue.number, body });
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
    assign: boolean,
  ): Promise<OwnerOutcome> {
    const owners = await step.do("find-owners", GITHUB_RETRY, async (): Promise<OwnerOutcome> => {
      const { github } = await connectApp(this.#creds, this.#repo);
      if ((await this.#assignees(github, issue)).length > 0) {
        log("owners", { runId, skipped: "the issue already has an assignee" });
        return { status: "already-assigned" };
      }
      // `triage.assign_owners: false`: nobody is assigned, and the comment says a maintainer
      // decides. An issue that already has an assignee keeps its own, above.
      if (!assign) {
        log("owners", { runId, skipped: "the repository's config turns assignment off" });
        return { status: "assignment-off" };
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
   * Whether this run is quiet: a feature request from an author who can push, on a repository
   * whose config asks for a writer's own feature to get labels only
   * (`triage.comment_on_writer_features: false`), started by anything but a command. Only a
   * command's run comments on such a feature. The author's push access is read live, in a step of
   * its own, never from the issue's text; a read that still fails after its retries fails the run,
   * as the commenter's check does in `loadIssue()`.
   */
  async #quietRun(
    issue: number,
    author: string,
    investigation: Investigation,
    trigger: Trigger,
    commentOnWriterFeatures: boolean,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<boolean> {
    if (commentOnWriterFeatures) return false;
    if (investigation.kind !== "feature") return false;
    if (trigger.kind === "command") return false;
    return await step.do("read-author-writes", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const writes = await hasWriteAccess(github, this.#repo, author);
      log("writer-feature", { runId, issue, author, quiet: writes });
      return writes;
    });
  }

  /**
   * What a run decides about a confirmed bug, and why: whether it hands the bug to the plan agent,
   * and whether the hand-off approves the board it writes. Each rule that reads GitHub reads it in
   * a step of its own, caught here in the workflow body: a catch inside a step would end the read
   * on its first failure and skip the retries. A read that still fails leaves the board unapproved,
   * with the read named in the log. The cap on unfinished fast-path boards is the last rule, and
   * its count is read only once every other rule passed. A shadow run asks the same question and
   * keeps the answer for its record; it hands nothing over.
   */
  async #decideHandOff(
    issue: number,
    author: string,
    investigation: Investigation,
    rules: HandOffRules,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<HandOff> {
    // A bug the investigation does not support is not handed over at all: no read is needed, and
    // the log names the rule that stopped it, as the comment's reason does.
    if (!shouldHandOff(investigation)) {
      const reason = noHandOffReason(investigation);
      const rule = noHandOffRule(investigation);
      return step.do("no-hand-off", async (): Promise<HandOff> => {
        log("bug-not-handed-off", { runId, reason, rule });
        return { status: "not-handed-off", reason };
      });
    }
    // Rule 3, for every confirmed bug, whatever `triage.fast_path` says: a person's open pull
    // request that closes the issue means the work is under way, so nothing is handed over at all.
    let closing: ClosingPull | null = null;
    let pullsReadable = true;
    try {
      closing = await step.do("read-open-pulls", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        return await openClosingPull(github, this.#repo, issue);
      });
    } catch {
      // The retries are spent: the rules were not checked, so the board waits.
      pullsReadable = false;
    }
    // Rule 1: a writer's issue waits. This read matters only to approval, so it runs where the
    // fast path is on. A read that fails leaves `authorWrites` null, and the board waits.
    let authorWrites: boolean | null = null;
    if (rules.fastPath) {
      try {
        authorWrites = await step.do("read-author-access", GITHUB_RETRY, async () => {
          const { github } = await connectApp(this.#creds, this.#repo);
          return await hasWriteAccess(github, this.#repo, author);
        });
      } catch {
        // The retries are spent: the author's push access is unknown, so the board waits.
        authorWrites = null;
      }
    }
    // In a step, so a replay reads the decision the comment was posted with, never the issue as a
    // later read has it. A run whose step ran before the cap existed replays its `HandOff` alone,
    // so the step answers either.
    const replayed = await step.do(
      "decide-hand-off",
      GITHUB_RETRY,
      async (): Promise<HandOffDecision | HandOff> => {
        if (closing !== null) {
          log("bug-not-handed-off", {
            runId,
            reason: "an open pull request closes it",
            pull: closing.number,
          });
          return {
            handOff: { status: "not-handed-off", reason: closingPullReason(closing.number) },
            maxOpen: null,
            unreadable: [],
          };
        }
        // Read live, never from the agent or the issue's text: an assigned bug's fix is its
        // assignees', as an assigned feature request is left to them (`#assignOwners()`), and the
        // fast path reads the issue's author and labels.
        const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
        const { data: current } = await github.rest.issues.get({
          ...this.#repo,
          issue_number: issue,
        });
        const assignees = (current.assignees ?? []).map((user) => user.login);
        // A shadow run records what the rules would decide, so its repository's agent switches do
        // not stop the record: the report says them apart from the decision.
        if (!rules.plan && !rules.shadow) {
          const reason = "the repository turns the plan agent off";
          log("bug-not-handed-off", { runId, reason });
          return {
            handOff: { status: "not-handed-off", reason },
            maxOpen: null,
            unreadable: [],
          };
        }
        if (assignees.length > 0) {
          log("bug-not-handed-off", { runId, reason: "assigned", assignees });
          return {
            handOff: { status: "not-handed-off", reason: assignedReason(assignees) },
            maxOpen: null,
            unreadable: [],
          };
        }
        // Where the repository opts in, the hand-off approves the board it writes, so the factory
        // builds it with no writer in between. Never for the factory's own issue: that is its
        // report, filed for a person (`fastPathAllowed()`). The rule that stopped it, if one did,
        // goes in the log beside the answer.
        const decision = fastPathDecision({
          enabled: rules.fastPath,
          allowed: fastPathAllowed(
            { user: current.user ?? undefined, labels: current.labels },
            ownLogins,
          ),
          authorWrites,
          pullsReadable,
          paths: rules.paths,
          files: investigation.bug.files,
        });
        return {
          handOff: { status: "handed-off", approved: decision.approved, rule: decision.rule },
          // The cap is the last rule, and it is counted only when every rule before it passed:
          // nothing reads the repository's boards for a bug whose board waits anyway.
          maxOpen: decision.approved && rules.fastPath ? rules.maxOpen : null,
          // The reads whose retries are spent, whichever rule decided: the open pull requests are
          // read for every bug, so a check that was skipped shows with the fast path off too.
          unreadable: [
            ...(pullsReadable ? [] : ["open-pulls"]),
            ...(rules.fastPath && authorWrites === null ? ["author-access"] : []),
          ],
        };
      },
    );
    // A run whose `decide-hand-off` ran before the cap existed replays its `HandOff` alone: that
    // answer stands as it was, with its own `bug-approval` line, and no board is read for it.
    if (!("handOff" in replayed)) return replayed;
    const decided = replayed;
    // Rule 5: `triage.fast_path_max_open` caps the unfinished boards the fast path approved. Its
    // count is read in a step of its own, caught here like the reads above, and only once every
    // other rule passed, so a repository at the cap costs a few reads. A count that still fails
    // leaves the board unapproved, with the read named in the log.
    const maxOpen = decided.maxOpen;
    let openBoards: number | null = null;
    if (maxOpen !== null) {
      try {
        openBoards = await step.do("count-open-boards", GITHUB_RETRY, async () => {
          const { github } = await connectApp(this.#creds, this.#repo);
          return await openFastPathBoards(github, this.#repo, maxOpen);
        });
      } catch {
        // The retries are spent: the cap was not counted, so the board waits.
        openBoards = null;
      }
    }
    // In a step, so the `bug-approval` log is written once, on the answer the comment carries.
    return step.do("decide-cap", async (): Promise<HandOff> => {
      const cap = fastPathCap({ maxOpen, open: openBoards });
      const handOff: HandOff = cap.approved
        ? decided.handOff
        : { status: "handed-off", approved: false, rule: cap.rule };
      // A bug that is not handed over has its own line (`bug-not-handed-off`), as before.
      if (handOff.status === "handed-off") {
        log("bug-approval", {
          runId,
          fastPath: rules.fastPath,
          approved: handOff.approved === true,
          rule: handOff.rule ?? null,
          // The reads whose retries are spent: a check that was skipped shows here too.
          unreadable: [
            ...decided.unreadable,
            ...(maxOpen !== null && openBoards === null ? ["open-boards"] : []),
          ],
        });
      }
      return handOff;
    });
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
