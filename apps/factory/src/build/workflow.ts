import { NonRetryableError } from "cloudflare:workflows";
import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { buildAgent, planAgent, reviewAgent } from "../agents.ts";
import { buildBranch } from "../branches.ts";
import {
  alreadyOnBranch,
  branchState,
  branchTip,
  commitChanges,
  describeChanges,
  forceBranch,
  isAppCommit,
  isLinkFileChange,
  isUnsupportedModeError,
  openOrUpdatePullRequest,
  restoreBranch,
  unsupportedPaths,
  type HeadMove,
} from "../changes.ts";
import { fixCommandRequest, fixRefusalReason } from "../fix-command.ts";
import {
  appCredentials,
  connectApp,
  fileAt,
  httpStatus,
  parseRepo,
  resolveTagCommit,
  type AppCredentials,
  type FileChange,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import type { RepositoryConfig } from "../environment.ts";
import { describeError, log } from "../log.ts";
import {
  SCHEMA_ISSUES_NAMED,
  readSchemaIssues,
  renderSchemaIssues,
  type SchemaIssues,
} from "../schema-issues.ts";
import { agentServes } from "../served.ts";
import { TRANSIENT_BACKOFF_MS, TRANSIENT_RETRIES, isTransient } from "../turn-error.ts";
import { checkApprovedBoard, type BoardTask } from "../plan/board.ts";
import { readApprovedBoard } from "../plan/branch.ts";
import { openClosingPull } from "../pulls.ts";
import { BUG_HAND_OFF } from "../plan/implement.ts";
import { rejectedStep, trackSteps } from "../plan/track-steps.ts";
import { STATUS_CAPS, closingPull } from "../plan/schedule.ts";
import type { PlanTrigger } from "../plan/webhook.ts";
import { SKILL_PATH as REVIEW_SKILL_PATH } from "../review/prompt.ts";
import { handOverId, type Trigger as ReviewTrigger } from "../review/webhook.ts";
import type { ReadSkills } from "../skills-read.ts";
import type { SkillSource } from "../skills.ts";
import {
  bumpDepsForbidden,
  draftForbidden,
  isLinkChange,
  isSensitivePath,
  plannedForbidden,
  triageForbidden,
  type PathChange,
} from "../protected.ts";
import { withinPattern, type RepoPolicy } from "../policy.ts";
import {
  checkBuildManifestChange,
  decodeManifest,
  isBuildManifestPath,
  patchedDependencyPaths,
} from "../manifests.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readChanges,
  readPolicyFile,
  readCoreSkillAt,
  readSkillsAt,
  storeGuidesAt,
} from "../steps.ts";
import { promptTurn } from "../turn-prompt.ts";
import type { BuildAgent } from "./agent.ts";
import { areaViolations, implementForbidden } from "./area.ts";
import {
  checkAlreadyDone,
  coveringCommits,
  readsBaseDiff,
  shapeCompare,
  siblingPull,
  taskBaseDiff,
  type BaseCompare,
  type SiblingPull,
  type TaskBaseDiff,
} from "./base-diff.ts";
import {
  GATE_STEP_BUDGET,
  MAX_CONTINUATIONS,
  SELF_REVIEW_STEP_BUDGET,
  afterImplementTurn,
  continueOnFallback,
  credibleRefusal,
  implementStepBudget,
  implementStepMs,
  ranOutOfSteps,
  resumePlan,
  selfReviewPlan,
  type TurnDecision,
  type TurnEnd,
  type TurnShortfall,
} from "./budget.ts";
import { coveredComment, renderCovered } from "./covered.ts";
import { draftComments, hasFactoryMarker, renderDraft } from "./draft.ts";
import {
  handoverOf,
  retryAfterError,
  sandboxMs,
  type BuildResult,
  type ReviewHandover,
} from "./outcome.ts";
import {
  implementerReason,
  noReportPhrase,
  pathList,
  progressEvents,
  promptCause,
  tooBigPhrase,
  runBase,
  websiteUrl,
  type FailureWhy,
  type ProgressEnd,
  type ProgressUpdate,
  type TaskProgress,
} from "./progress.ts";
import {
  BUMP_SKILL_PATH,
  SKILL_PATH,
  answersForTask,
  buildPrompt,
  continuePrompt,
  gatePrompt,
  resumePrompt,
  reviewFix,
  selfReviewPrompt,
  type FixRequest,
  type TaskAnswer,
} from "./prompt.ts";
import {
  PATCHED_SOURCE_MANIFESTS,
  bumpChangeRefusal,
  bumpCheckedPaths,
  bumpHeadText,
  bumpReadsContent,
  type BumpFile,
} from "./bump.ts";
import {
  buildPrTitle,
  buildSchema,
  renderBuildPrBody,
  withUpgradeReport,
  type BuildReport,
} from "./report.ts";
import { selfReviewOutcome } from "./self-review.ts";
import {
  fixPullProblem,
  fixTipProblem,
  type TipCommit,
  incompleteFileList,
  namesRun,
  supersededReason,
  buildRunId,
  type LegacyBuildTrigger,
} from "./trigger.ts";

/** How a run ended, before its sandbox time is added (`BuildResult`). */
type Ended =
  | { status: "pr-opened"; pr: number; url: string }
  /** A draft task's diff, posted as the issue's comment `comment`. */
  | { status: "drafted"; comment: number; url: string }
  /**
   * `why`: the reason for the progress comment, in the factory's fixed phrases; absent in a
   * result a run cached before it existed.
   */
  | { status: "failed"; retry: boolean; reason: string; why?: FailureWhy }
  | { status: "superseded"; reason: string }
  /**
   * The default branch already holds the task's change, so the run opens no pull request: `by` is
   * `exact` when the change itself leaves the default branch's tree as it is, `reported` when the
   * implementer said so and the factory's check passed (`#alreadyDone()`).
   */
  | { status: "already-on-main"; by: "exact" | "reported"; paths: string[]; commits: string[] };

/** The task a trigger names, read from the approved board, or why it is not built. */
type LoadedTask =
  | {
      kind: "ok";
      task: BoardTask;
      summary: string;
      /**
       * The recorded answers of the detail questions whose `tasks` name this task
       * (`answersForTask()`), which the prompt shows beside the brief, a fix round's too.
       */
      answers: TaskAnswer[];
      /**
       * Which shortcut wrote the board (`Board["source"]`), or null for a planned board. An
       * `implement: run` or bug board's one task has every path as its area, so no planner
       * narrowed it: the build keeps the triage floor and refuses the files that run in CI or at
       * deploy (`implementForbidden()`). A bump board's task keeps bump-deps' own floor and
       * manifest and pin rules (`bumpDepsForbidden()`, `bumpChange()`), and its prompt pastes the
       * bump-deps skill and asks for the upgrade report.
       */
      source: "implement" | "bug" | "bump" | null;
      approvedSha: string;
      /** The approved board's task ids, in board order; absent in a result recorded before. */
      tasks?: string[];
      /**
       * The board's `base_sha`, the default branch's head the planner read: what the run compares
       * the cloned head with (`base-diff.ts`). Optional, so a task loads without it.
       */
      baseSha?: string;
      /**
       * The pull requests of the board's other tasks, from `status.tasks[].pr`: their file lists
       * mark the paths a sibling task already changed. Optional, so a task loads without it.
       */
      siblingPrs?: number[];
      /**
       * Whether the board is a fast-path one: the bug hand-off approved it
       * (`approval.by === BUG_HAND_OFF`), with no writer in between. The pull-request step then
       * keeps the change to `triage.fast_path_paths` and looks once more at the issue before it
       * opens a new pull request. A board a writer approved builds as it always did. Optional, so
       * a task loads from a result recorded before the mark was kept.
       */
      fastPath?: boolean;
      /** For a `fix` trigger, what the round fixes; set by `#loadFix()` in load-task. */
      fix: FixRequest | null;
      /**
       * A writer's `/fix` comment's author, as load-task read them live: the round's Rebuilds line
       * links the comment and its author. Absent on every other round, and on one that read none.
       */
      fixBy?: string | null;
      /**
       * Whether the task is the board's last (`closingPull()`): its pull request's body then ends
       * with `Closes #<issue>`, a fix round's rewrite included.
       */
      closes: boolean;
    }
  | { kind: "superseded"; reason: string }
  | { kind: "refused"; reason: string };

type Verified =
  /** `command`: the gate that passed; absent from a result recorded before it was kept, or a draft's. */
  | { ok: true; command?: string }
  | { ok: false; ended: Ended }
  /** Only the gate failed: the agent gets one chance to fix it. */
  | {
      ok: false;
      gate: true;
      log: string;
      exitCode?: number;
      /** The gate that failed; absent from a result recorded before it was kept. */
      command?: string;
    };

const failed = (reason: string, retry: boolean, why: FailureWhy): Ended => ({
  status: "failed",
  retry,
  reason,
  why,
});

/** What `#turn()` returns for a turn whose sandbox an agent tool found gone (`sandboxLost()`). */
const SANDBOX_LOST = Symbol("sandbox-lost");
/**
 * The key of a report that does not match `buildSchema`. A symbol, so a report the schema parsed
 * can never carry it, whatever keys the model invented.
 */
const INVALID_REPORT = Symbol("invalid-report");

/** A report `buildSchema` refused, with the failing fields its Zod `cause` named. */
interface InvalidReport {
  [INVALID_REPORT]: SchemaIssues;
}

/** How an implementer turn ended, as `#turn()` returns it. */
type TurnOutcome = BuildReport | null | InvalidReport | typeof SANDBOX_LOST;

/** Whether `outcome` is a report `buildSchema` refused. */
function isInvalidReport(outcome: TurnOutcome): outcome is InvalidReport {
  return typeof outcome === "object" && outcome !== null && INVALID_REPORT in outcome;
}

/** How an implementer turn ended, as `afterImplementTurn()` reads it. */
function turnEndOf(outcome: BuildReport | InvalidReport | null): TurnEnd {
  if (outcome === null) return { kind: "no-output" };
  if (isInvalidReport(outcome)) return { kind: "invalid" };
  return {
    kind: "report",
    implemented: outcome.implemented,
    reason: outcome.reason,
    alreadyDone: outcome.already_done !== undefined,
  };
}

/**
 * The end of an attempt whose sandbox was lost during a turn. It gets a retry, which prepares a
 * new sandbox: usually the container died under the turn, though the implementer's own command
 * may have taken it down, which `MAX_RETRIES` then bounds.
 */
const sandboxLostEnd = (): Ended =>
  failed("its sandbox stopped during the implementer's turn", true, { kind: "sandbox-lost" });

/**
 * Progress writes: a few quick tries, then the build goes on without them. A step, so a replay
 * never writes again what it wrote.
 */
const PROGRESS_STEP = {
  retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
  timeout: "1 minute",
} as const;

/** What the run's progress writes need: the run, its start, and the task's title once read. */
interface Progress {
  trigger: LegacyBuildTrigger;
  runId: string;
  /** The Workflow event's time, the same on every replay. */
  startedAt: number;
  approvedSha: string | null;
  title: string | null;
  /**
   * The commit the run is based on, once prepare read it (`RunProgress.baseSha`): the default
   * branch's head for a new build or a conflict round, the pull request's merge base for a
   * review's or a writer's round. Null until then, and for a run that never reached prepare.
   */
  baseSha: string | null;
  /** The approved board's task ids, once load-task read it. */
  tasks: string[];
  /**
   * The author of the `/fix` comment a writer's round answers, as load-task read them live
   * (`LoadedTask.fixBy`): the round's Rebuilds line links the comment and its author.
   */
  fixBy: string | null;
}

/**
 * The id a `LegacyBuildTrigger`'s run also records its result under: its run id on the board
 * revision load-task read, which the build agent's `outcome()` asks for. Null for any other run,
 * or one that never passed load-task.
 */
function aliasId(trigger: LegacyBuildTrigger, progress: Progress): string | null {
  if ("board" in trigger || progress.approvedSha === null) return null;
  return buildRunId({ ...trigger, board: progress.approvedSha });
}

/** The progress comment's line for how a run ended. */
function progressEnd(ended: Ended): ProgressEnd {
  if (ended.status === "pr-opened") return { kind: "pr-opened", pr: ended.pr };
  if (ended.status === "drafted") return { kind: "drafted", comment: ended.comment };
  if (ended.status === "superseded") return { kind: "superseded" };
  if (ended.status === "already-on-main") {
    return { kind: "already-on-main", by: ended.by, commits: ended.commits };
  }
  return { kind: "failed", retry: ended.retry, why: ended.why ?? { kind: "unknown" } };
}

/**
 * Whether an error is a timeout: by its name (`ThinkPromptTimeoutError` for a prompt step), or,
 * for any other step, its message, since a prompt's error carries the agent's own text.
 */
function timedOut(error: unknown, step: string | null): boolean {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  if (/timeout/i.test(String(name))) return true;
  return !isPromptStep(step) && /\btimed out\b/i.test(String(message));
}

/** The fix-gate turn's time limit. */
const GATE_TURN_MS = 60 * 60 * 1000;

/** A verify step's limit: the largest check (`MAX_CHECK_MS`, 60 minutes) and room to record it. */
const VERIFY_STEP_TIMEOUT = "65 minutes";

/** `VERIFY_STEP_TIMEOUT` in milliseconds, which a verify round's line names as its limit. */
const VERIFY_ROUND_MS = 65 * 60 * 1000;

/** Whether `step` is one of the build's `step.prompt` steps, whose errors carry the agent's text. */
function isPromptStep(step: string | null): boolean {
  return /^(implement|implement-continue-\d+|fix-gate|self-review)(-resume-\d+)?$/.test(step ?? "");
}

/** The sandbox's start, set by the prepare-start step just before prepare (or its replay). */
interface Clock {
  startedAt: number | null;
}

/**
 * One build attempt of one planned task (`docs/design/self-development-m2.md` §2): check the
 * approved board still names this attempt, have the implementer build the task in the sandbox,
 * check the change in code (its area, the floor and policy, the gate), and open the task's pull
 * request from `factory/build-<n>-<task id>`. The implementer never writes to GitHub; every write
 * happens in a step here. Every run records how it ended in its agent (`BuildAgent.outcome()`),
 * then hands the board back to the scheduler with an `advance`.
 */
export class BuildWorkflow extends ThinkWorkflow<BuildAgent, LegacyBuildTrigger> {
  /**
   * The repository this run works on, `owner/repo`: the agent's own, since one agent serves one
   * repository. Read at the start of `run()`, before any step, from the agent that started the
   * run; a read, so a replay reads the same.
   */
  #repository = "";

  get #repo(): RepoRef {
    return parseRepo(this.#repository);
  }

  get #creds(): AppCredentials {
    return appCredentials(this.env);
  }

  override async run(
    event: AgentWorkflowEvent<LegacyBuildTrigger>,
    workflowStep: ThinkWorkflowStep,
  ): Promise<BuildResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    this.#repository = await this.agent.repository();
    const clock: Clock = { startedAt: null };
    // Which step a thrown error came from, for the progress comment (`rejectedStep()`).
    const rejections = new Map<unknown, string>();
    const step = trackSteps(
      workflowStep,
      (name, error) => rejections.set(error, name),
      () => {},
    );
    const progress: Progress = {
      trigger,
      runId,
      startedAt: event.timestamp.getTime(),
      approvedSha: null,
      title: null,
      baseSha: null,
      tasks: [],
      fixBy: null,
    };
    let result: BuildResult | null = null;
    let failure: { error: unknown } | null = null;
    try {
      const ended = await this.#build(trigger, runId, step, clock, progress);
      // What the review agent answered, recorded with the run so a later task re-asks a review
      // that never started (t07). An answer the build cannot read counts as handed over.
      const reviewRequest =
        ended.status === "pr-opened" ? await this.#requestReview(ended.pr, runId, step) : null;
      result = await this.#record(
        step,
        "record",
        runId,
        clock,
        ended,
        aliasId(trigger, progress),
        reviewRequest,
      );
      // A conflict round whose task the default branch already covers has nothing left to merge:
      // the factory closes its pull request, naming the commits that cover the task. A run that
      // could not check the claim leaves the pull request alone: it is a person's to close.
      if (
        ended.status === "already-on-main" &&
        trigger.kind === "fix" &&
        trigger.cause === "conflict"
      ) {
        await this.#closeCovered(
          step,
          trigger,
          { id: trigger.task, title: progress.title ?? trigger.task },
          ended,
          runId,
        );
      }
      await this.#progress(step, "progress-end", progress, { end: progressEnd(ended) });
    } catch (error) {
      failure = { error };
      // Code outside steps reruns on every replay, and the steps below replay the run.
      await step
        .do("record-failure", async () => {
          log("run-end", { runId, status: "error", ...describeError(error) }, "error");
        })
        .catch(() => {
          // Best effort; the run's own error is the one to report.
        });
      // Best effort: without a record, the scheduler reads the run's failure from the Workflows
      // API, and counts its time from the agent's tracking.
      await this.#record(
        step,
        "record-failed-run",
        runId,
        clock,
        failed("the run failed", retryAfterError(error), { kind: "unknown" }),
        aliasId(trigger, progress),
      ).catch(() => null);
      const failedStep = rejectedStep(rejections, error);
      // Why a prompt step failed, from the error's class and the agent's record of the turn,
      // read in a step so a replay shows the same; never the error's text.
      const cause = isPromptStep(failedStep)
        ? await step
            .do("failure-cause", async () => {
              const { name, submissionId } = (error ?? {}) as {
                name?: unknown;
                submissionId?: unknown;
              };
              const turn =
                name === "ThinkPromptError" && typeof submissionId === "string"
                  ? await this.agent.turnFailure(submissionId).catch(() => null)
                  : null;
              return promptCause(name, turn);
            })
            .catch(() => null)
        : null;
      await this.#progress(step, "progress-end-error", progress, {
        end: {
          kind: "failed",
          retry: retryAfterError(error),
          why: {
            kind: "error",
            step: failedStep,
            timeout: timedOut(error, failedStep),
            ...(cause ? { cause } : {}),
          },
        },
      });
    } finally {
      try {
        await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
      } finally {
        // After the record, so the advance reads it; after cleanup, so the task's next queued
        // run never meets this run's sandbox. Even when cleanup fails: the result is recorded,
        // and nothing else advances the board for a build that opened no pull request. The next
        // run's prepare destroys a sandbox cleanup left behind.
        await this.#handBack(step, trigger, runId);
      }
    }
    if (failure !== null || result === null) throw failure?.error;
    await step.reportComplete(result);
    return result;
  }

  async #build(
    trigger: LegacyBuildTrigger,
    runId: string,
    step: ThinkWorkflowStep,
    clock: Clock,
    progress: Progress,
  ): Promise<Ended> {
    const repo = this.#repository;

    const loaded = await step.do("load-task", GITHUB_RETRY, async (): Promise<LoadedTask> => {
      log("build-start", { runId, repo, trigger });
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const current = await this.#loadTask(github, ownLogins, trigger, runId);
      if (current.kind !== "ok" || trigger.kind !== "fix") return current;
      return this.#loadFix(github, ownLogins, trigger, current, runId);
    });
    if (loaded.kind !== "ok") {
      await step.do("load-task-refused", async () => {
        log("build-refused", { runId, kind: loaded.kind, reason: loaded.reason }, "warn");
      });
      return loaded.kind === "superseded"
        ? { status: "superseded", reason: loaded.reason }
        : failed(loaded.reason, false, { kind: "board" });
    }
    const { task, summary, answers, source, fastPath, approvedSha, fix, closes } = loaded;
    // Which boards' one task has every path as its area, so no planner narrowed it: an
    // `implement: run` board's, whose prompt says so, or a bug hand-off's, whose task is the bug.
    // A bump board's task is checked against its own floor instead (`refusedChange()`), but its
    // prompt still needs the source to say how to build it.
    const wide = source === "implement" || source === "bug";
    progress.approvedSha = approvedSha;
    progress.title = task.title;
    // A load-task result recorded before the ids were kept shows this task alone.
    progress.tasks = loaded.tasks ?? [];
    // A writer's `/fix` comment's author, read live in load-task: its Rebuilds line links it.
    progress.fixBy = loaded.fixBy ?? null;

    // A fresh conversation: earlier attempts are on GitHub, not in the agent's memory. A step,
    // so a replay never clears a prompt this run already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());
    await this.#progress(step, "progress-preparing", progress, { stage: "preparing" });

    // Its own step, before prepare, so a prepare that fails every retry still counts its sandbox
    // time against the board's budget.
    clock.startedAt = await step.do("prepare-start", async () => Date.now());
    // A fix round also fetches the pull request's head, the one load-task read; prepare fails if
    // it moved since.
    const prepared = await step.do("prepare", PREPARE_STEP, () =>
      prepareSandbox(
        this.agent,
        this.#creds,
        repo,
        runId,
        fix ? { pullRequest: { number: fix.pr, sha: fix.head } } : undefined,
      ),
    );
    // The default branch's head when it was cloned: the policy and the skill are read there.
    const headSha = prepared.baseSha;
    // The repository's config: its checks, its pull request rules and the bots its branches
    // tolerate, which prepare stored with the environment file it read.
    const config = await step.do("read-config", async () => this.agent.repositoryConfig());
    // The commit the change is made on, listed against and committed onto: the pull request's
    // head for a review's or a writer's fix round, else the default branch's head. A conflict
    // rebuilds the task there, with the pull request's head kept in the clone for reference.
    const onPullRequest = fix?.cause === "review" || fix?.cause === "writer";
    const base = onPullRequest ? prepared.headSha : headSha;
    // The commit the run is based on, which the scheduler judges a gate failure by
    // (`RunProgress.baseSha`, `runBase()`): the default branch's head for a new build or a
    // conflict round, and the pull request's merge base for a review's or a writer's round,
    // read with the compare API, never main's head, since the round works on the pull request. A
    // compare GitHub refuses records none, and the scheduler then reads the failure as it always
    // did.
    const mergeBase = onPullRequest
      ? await step.do("run-base", GITHUB_RETRY, async (): Promise<string | null> => {
          const { github } = await connectApp(this.#creds, this.#repo);
          try {
            const { data } = await github.rest.repos.compareCommitsWithBasehead({
              ...this.#repo,
              basehead: `${prepared.baseSha}...${prepared.headSha}`,
              per_page: 1,
            });
            log("run-base", { runId, base: data.merge_base_commit.sha, head: prepared.headSha });
            return data.merge_base_commit.sha;
          } catch (error) {
            const status = httpStatus(error);
            if (status !== 404 && status !== 422) throw error;
            log("run-base-refused", { runId, head: prepared.headSha, status }, "warn");
            return null;
          }
        })
      : null;
    progress.baseSha = runBase({ onPullRequest, head: headSha, mergeBase });
    if (fix?.cause === "conflict") {
      // The prompt names the merge base GitHub reported: `git merge-base` finds nothing in the
      // shallow clone. Fail closed unless the clone holds it as an ancestor of the fetched head,
      // where the workspace still is, so the diff the implementer reads is the change alone.
      const inClone = await step.do("check-merge-base", PREPARE_STEP, async () => {
        const ok = await this.agent.headDescendsFrom(fix.mergeBase);
        log("fix-merge-base", { runId, mergeBase: fix.mergeBase, head: fix.head, ok });
        return ok;
      });
      if (!inClone) {
        return failed(`the merge base ${fix.mergeBase} is not an ancestor of ${fix.head}`, false, {
          kind: "merge-base",
        });
      }
      await step.do("reset-workspace", PREPARE_STEP, () => this.agent.resetWorkspace(headSha));
    }

    // From GitHub at the cloned commit, before the agent writes anything; see readPolicyFile().
    const policyRead = await step.do("read-policy", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return readPolicyFile(github, this.#repo, headSha, runId);
    });
    // The error itself stays in the `policy-invalid` log, since it can quote the file.
    if (!policyRead.ok) {
      return failed("the repository's policy file is invalid", false, { kind: "policy" });
    }
    const policy = policyRead.policy;

    // From the default branch through the API, never from the sandbox: the agent's skills at the
    // commit it already trusts, the core skill pasted whole into the prompts and the index of the
    // extras `activate_skill` answers from. The bodies go into the agent's own store inside this step,
    // so no later step carries them and the log keeps only names and sizes. A repository with no
    // build skill gets the factory's default (`readSkills()`), logged as `core-skill-default`; a
    // core file that is there but invalid fails the task. A bump task reads the bump-deps skill
    // beside the build skill, at the same commit through the same core read (`readCoreSkillAt()`),
    // with no default standing in for it: the week's upgrade is that skill's to say.
    const skills = await step.do("read-skills", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const invalid = (path: string, error: unknown): { ok: false; path: string } => {
        // A missing, empty or oversized skill: the same on every attempt until someone commits
        // one, so it fails without spending the task's retry.
        if (!(error instanceof NonRetryableError)) throw error;
        log("skill-invalid", { runId, path, error: error.message }, "error");
        return { ok: false, path };
      };
      let read: ReadSkills;
      try {
        read = await readSkillsAt(github, this.#repo, headSha, runId, "build", SKILL_PATH);
      } catch (error) {
        return invalid(SKILL_PATH, error);
      }
      await this.agent.storeSkills(runId, "build", read.skills);
      await storeGuidesAt(this.agent, github, this.#repo, headSha, runId);
      log("skill", {
        runId,
        path: SKILL_PATH,
        at: headSha,
        chars: read.core.text.length,
        source: read.core.source,
        extras: read.names.length,
      });
      let bump: string | null = null;
      if (source === "bump") {
        let bumpRead: { text: string; source: SkillSource };
        try {
          bumpRead = await readCoreSkillAt(
            github,
            this.#repo,
            headSha,
            runId,
            "build",
            BUMP_SKILL_PATH,
          );
        } catch (error) {
          return invalid(BUMP_SKILL_PATH, error);
        }
        bump = bumpRead.text;
        log("skill", {
          runId,
          path: BUMP_SKILL_PATH,
          at: headSha,
          chars: bump.length,
          source: bumpRead.source,
        });
      }
      return { ok: true as const, core: read.core.text, bump };
    });
    if (!skills.ok) {
      return failed(`${skills.path} is missing or invalid`, false, {
        kind: "skill",
        path: skills.path,
      });
    }
    const skill = skills.core;
    const bumpSkill = skills.bump;

    // What reached the default branch since the board's base, in the task's area (`base-diff.ts`):
    // a task built long after its board was planned must not redo a merged sibling's work. A first
    // attempt and a conflict rebuild build on the default branch's head, so they read it; a
    // review's or a writer's round works on the pull request, whose prompt is unchanged.
    const boardBase = loaded.baseSha;
    const baseDiff: TaskBaseDiff | null =
      boardBase === undefined || !readsBaseDiff(fix?.cause ?? null)
        ? null
        : await step.do("build-base-diff", GITHUB_RETRY, async (): Promise<TaskBaseDiff> => {
            const { github } = await connectApp(this.#creds, this.#repo);
            let compare: BaseCompare;
            try {
              const { data } = await github.rest.repos.compareCommitsWithBasehead({
                ...this.#repo,
                basehead: `${boardBase}...${base}`,
                per_page: 100,
              });
              compare = shapeCompare({
                status: data.status,
                commits: data.commits,
                files: data.files,
              });
            } catch (error) {
              // A base that is gone, or a head with no history in common with it: no retry helps.
              const status = httpStatus(error);
              if (status !== 404 && status !== 422) throw error;
              log(
                "build-base-diff-refused",
                { runId, task: task.id, base: boardBase, head: base, status },
                "warn",
              );
              compare = shapeCompare(null);
            }
            // The board's other tasks' pull requests: the paths they already changed are marked in
            // the prompt, and a list GitHub cut at its cap leaves the whole diff incomplete.
            const siblings: SiblingPull[] = [];
            for (const pr of loaded.siblingPrs ?? []) {
              const listed = await github.paginate(github.rest.pulls.listFiles, {
                ...this.#repo,
                pull_number: pr,
                per_page: 100,
              });
              siblings.push(siblingPull(pr, listed));
            }
            const diff = taskBaseDiff({
              base: boardBase,
              head: base,
              compare,
              files: task.files,
              siblings,
            });
            log("build-base-diff", {
              runId,
              task: task.id,
              base: boardBase,
              head: base,
              commits: diff.commits,
              paths: diff.paths,
              complete: diff.complete,
            });
            return diff;
          });

    const steps = implementStepBudget(task, wide, fix?.cause ?? null, source === "bump");
    // The phase's start, for its continuations' share of the limit.
    const implementAt = await step.do("step-budget", async () => {
      await this.agent.setStepBudget(steps);
      return Date.now();
    });
    const limitMs = implementStepMs(fix?.cause ?? null, source === "bump");
    // The phase's first turn, with the phase's limit: the line says both, so a long phase never
    // reads as stuck.
    await this.#progress(step, "progress-implementing", progress, {
      stage: "implementing",
      turn: { turn: 1, turns: MAX_CONTINUATIONS + 1, limitAt: implementAt + limitMs },
    });
    let report: TurnOutcome = await this.#turn(
      step,
      runId,
      "implement",
      buildPrompt({
        repo,
        headSha: base,
        skill,
        issue: trigger.issue,
        summary,
        task,
        answers,
        ...(source ? { source } : {}),
        ...(bumpSkill === null ? {} : { bumpSkill }),
        ...(baseDiff ? { baseDiff } : {}),
        steps,
        ...(fix ? { fix } : {}),
      }),
      limitMs,
      implementAt + limitMs,
    );
    // A turn that ran out of steps, refused the task without credibility, or ended without a
    // report, continues in the same conversation and sandbox, read from the factory's own
    // records, within the phase's limit; a retry would only start over.
    let built: BuildReport | null = null;
    const shortfalls: TurnShortfall[] = [];
    // The model calls the phase's earlier turns made before their reports, so a refusal after work
    // in them counts.
    let earlierWork = 0;
    for (let turns = 1; ; turns++) {
      if (report === SANDBOX_LOST) return sandboxLostEnd();
      // What the report's schema refused, kept until the decision below says whether this phase
      // continues: only a continuation's prompt names them.
      const invalid = isInvalidReport(report) ? report[INVALID_REPORT] : null;
      const end = turnEndOf(report);
      const next = await step.do(`implement-turn-${turns}`, async (): Promise<TurnDecision> => {
        const used = await this.agent.turnSteps();
        const decision = afterImplementTurn({
          end,
          earlier: shortfalls,
          earlierWork,
          steps: used,
          turns,
          startedAt: implementAt,
          limitMs,
          now: Date.now(),
        });
        log("implement-turn", { runId, turns, steps: used, next: decision });
        return decision;
      });
      if (next.kind === "done") {
        // `done` comes only after a report.
        built = report !== null && !isInvalidReport(report) ? report : null;
        break;
      }
      if (next.kind === "stopped") {
        const { turns: ran, outOfSteps, refused, outOfTime } = next;
        // Out of steps every time, a retry would run out again; a model that gave no report may not.
        return next.why === "steps"
          ? failed(tooBigPhrase(ran, outOfTime), false, { kind: "too-big", turns: ran, outOfTime })
          : failed(noReportPhrase(ran, outOfTime, outOfSteps, refused), true, {
              kind: "no-report",
              turns: ran,
              outOfSteps,
              refused,
              outOfTime,
            });
      }
      shortfalls.push(next.why);
      earlierWork = next.work ?? earlierWork;
      // Its own step, after the decision, so a retried decision still reads the turn's count.
      await step.do(`implement-budget-${turns}`, () =>
        this.agent.setStepBudget(steps, continueOnFallback(shortfalls)),
      );
      // The continuation is the phase's next turn: its line says so, and its `since` time stays
      // the phase's, so neither the line nor the stuck-run limit restarts.
      await this.#progress(step, `progress-implementing-turn-${turns + 1}`, progress, {
        stage: "implementing",
        turn: {
          turn: turns + 1,
          turns: MAX_CONTINUATIONS + 1,
          limitAt: implementAt + limitMs,
        },
      });
      report = await this.#turn(
        step,
        runId,
        `implement-continue-${turns}`,
        continuePrompt(turns, MAX_CONTINUATIONS, steps, next.why, invalid ?? undefined),
        next.timeoutMs,
        implementAt + limitMs,
      );
    }
    // `done` comes only after a report.
    if (!built) throw new Error("the implement phase ended without a report");
    report = built;
    await this.#progress(step, "progress-verifying", progress, {
      stage: "verifying",
      turn: { turn: 1, turns: 2, limitAt: Date.now() + VERIFY_ROUND_MS },
    });
    // Do not take the agent's word for it.
    let verified: Verified = await step.do("verify", { timeout: VERIFY_STEP_TIMEOUT }, async () => {
      log("build-report", { runId, ...built });
      return this.#verify(
        built,
        false,
        task,
        wide,
        policy,
        base,
        runId,
        fix !== undefined,
        config.checks,
        baseDiff,
        source,
      );
    });
    if (!verified.ok && "gate" in verified) {
      const failedGate = verified;
      await this.#progress(step, "progress-fixing-gate", progress, { stage: "fixing-gate" });
      // The turn's start, for its resumes' share of the hour; none from a run that set the budget
      // before this step returned it, which then resumes nothing.
      const gateAt: unknown = await step.do("gate-step-budget", async () => {
        await this.agent.setStepBudget(GATE_STEP_BUDGET, continueOnFallback(shortfalls));
        return Date.now();
      });
      const gateTurn = await this.#turn(
        step,
        runId,
        "fix-gate",
        gatePrompt(failedGate.log, GATE_STEP_BUDGET, failedGate.command),
        GATE_TURN_MS,
        typeof gateAt === "number" ? gateAt + GATE_TURN_MS : null,
      );
      // The change was in the lost sandbox: nothing is left to check.
      if (gateTurn === SANDBOX_LOST) return sandboxLostEnd();
      // A report that does not match its schema is no report.
      const gateReport = gateTurn === null || isInvalidReport(gateTurn) ? null : gateTurn;
      const gateRanOut = await step.do("fix-gate-turn", async () => {
        const turn = await this.agent.turnSteps();
        log("build-report", { runId, round: "fix-gate", ...gateReport, turn });
        return (
          gateReport === null ||
          ranOutOfSteps(turn) ||
          (!gateReport.implemented && !credibleRefusal(gateReport.reason, turn))
        );
      });
      // A report forced at the last step, a refusal that is not credible, or none, says nothing:
      // the change is checked as it stands, and the pull request keeps the implement turn's report.
      if (!gateRanOut && gateReport) report = gateReport;
      await this.#progress(step, "progress-verifying-again", progress, {
        stage: "verifying-again",
        turn: { turn: 2, turns: 2, limitAt: Date.now() + VERIFY_ROUND_MS },
      });
      const checked = report;
      verified = await step.do("verify-again", { timeout: VERIFY_STEP_TIMEOUT }, async () =>
        this.#verify(
          checked,
          gateRanOut,
          task,
          wide,
          policy,
          base,
          runId,
          fix !== undefined,
          config.checks,
          baseDiff,
          source,
        ),
      );
    }
    if (!verified.ok) {
      return "gate" in verified
        ? failed(`\`${verified.command ?? "vp run ready"}\` failed on it twice`, true, {
            kind: "gate",
            exitCode: verified.exitCode ?? null,
          })
        : verified.ended;
    }
    await step.do("build-verified", async () => {
      log("build-verified", { runId, task: task.id, headSha: base });
    });

    // One self-review turn, after verify passed (and after fix-gate and verify-again, when they
    // ran) and before the pull request: a fresh conversation in this sandbox, on the build's own
    // models (`BUILD_MODELS`, the agent's `codeModels`, since nothing changes them), which reads
    // the change as the repository's review agent would — its skill, through the API at the
    // default branch's head — and fixes what a reviewer would block on. A draft skips it, and so
    // does a phase whose time limit leaves no room for it and the verify after it. It records no
    // verdict: only the review agent's verdict on a head readies a task (`scheduleVerdict()`).
    const selfReview =
      task.build === "draft"
        ? null
        : await step.do("self-review-plan", async (): Promise<{ timeoutMs: number } | null> => {
            const planned = selfReviewPlan({
              startedAt: typeof implementAt === "number" ? implementAt : null,
              limitMs,
              now: Date.now(),
            });
            log("self-review-plan", { runId, planned }, planned ? "info" : "warn");
            return planned;
          });
    // The report the pull request shows, and, when the self-review's fix fails verification, the
    // change the factory verified before it (`self-review-kept`).
    let shown = report;
    let kept: FileChange[] | null = null;
    if (selfReview) {
      // The review agent's skills at the same commit, read as its own read does: the core skill
      // pasted into this turn's prompt and the index of the extras it may load, the bodies in the
      // agent's store under the `review` set. A repository with no review skill gets the factory's
      // default, so the self-review still runs; one that is there but invalid is the same on every
      // attempt, so the self-review is skipped, logged, and the verified change goes on to the
      // pull request.
      const reviewSkills = await step.do("read-review-skills", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        try {
          const read = await readSkillsAt(
            github,
            this.#repo,
            headSha,
            runId,
            "review",
            REVIEW_SKILL_PATH,
          );
          await this.agent.storeSkills(runId, "review", read.skills);
          log("review-skill", {
            runId,
            path: REVIEW_SKILL_PATH,
            at: headSha,
            chars: read.core.text.length,
            source: read.core.source,
            extras: read.names.length,
          });
          return { ok: true as const, core: read.core.text };
        } catch (error) {
          if (!(error instanceof NonRetryableError)) throw error;
          log(
            "review-skill-invalid",
            { runId, path: REVIEW_SKILL_PATH, error: error.message },
            "warn",
          );
          return { ok: false as const };
        }
      });
      if (!reviewSkills.ok) {
        log("self-review-skipped", { runId, reason: "review-skill" }, "warn");
      } else {
        // The verified change, kept so the pull request commits it rather than a self-review fix
        // that fails verification. Its contents are persisted with this step's result, which is
        // what keeping it costs.
        kept = await step.do("self-review-kept", { timeout: "10 minutes" }, () =>
          readChanges(this.agent, base),
        );
        // A fresh conversation, never the implementer's: the turn reviews the change, it does not
        // carry the build on.
        await step.do("self-review-conversation", () => this.agent.resetConversation());
        // Which set the turn's `activate_skill` answers from comes from the turn, never the model: the
        // review set, named here, in its own step before the turn. The record lives in its own
        // storage key (`setTurnSkills()`), so the transient resume's `setStepBudget()` cannot
        // replace it, and the reset above leaves it.
        await step.do("self-review-skills", () =>
          this.agent.setTurnSkills(runId, "review", "self-review"),
        );
        await this.#progress(step, "progress-self-reviewing", progress, {
          stage: "self-reviewing",
          turn: { turn: 1, turns: 1, limitAt: Date.now() + selfReview.timeoutMs },
        });
        const selfAt: unknown = await step.do("self-review-step-budget", async () => {
          await this.agent.setStepBudget(SELF_REVIEW_STEP_BUDGET);
          return Date.now();
        });
        const turn = await this.#turn(
          step,
          runId,
          "self-review",
          selfReviewPrompt({
            repo,
            headSha,
            baseSha: base,
            skill: reviewSkills.core,
            steps: SELF_REVIEW_STEP_BUDGET,
          }),
          selfReview.timeoutMs,
          typeof selfAt === "number" ? selfAt + selfReview.timeoutMs : null,
        );
        if (turn === SANDBOX_LOST) return sandboxLostEnd();
        // A report that does not match its schema is no report: what the turn left is checked as
        // it stands, as for the fix-gate turn.
        const selfReport = turn === null || isInvalidReport(turn) ? null : turn;
        const checked = await step.do(
          "self-review-verify",
          { timeout: VERIFY_STEP_TIMEOUT },
          async () => {
            log("build-report", { runId, round: "self-review", ...selfReport });
            return this.#verify(
              selfReport ?? report,
              true,
              task,
              wide,
              policy,
              base,
              runId,
              fix !== undefined,
              config.checks,
              baseDiff,
              source,
            );
          },
        );
        const outcome = await step.do("self-review-outcome", async () => {
          const used = await this.agent.turnSteps();
          const decided = selfReviewOutcome({
            verified: report,
            report: selfReport,
            ranOut: ranOutOfSteps(used),
            ok: checked.ok,
          });
          log(
            "self-review",
            { runId, ok: checked.ok, kept: decided.keepVerified, turn: used, report: selfReport },
            decided.keepVerified ? "warn" : "info",
          );
          return decided;
        });
        shown = outcome.report;
        // Only a fix that failed verification keeps the verified change: one that passed is the
        // change the pull request commits.
        if (!outcome.keepVerified) kept = null;
      }
    }

    if (task.build === "draft") {
      await this.#progress(step, "progress-drafting", progress, { stage: "drafting" });
      const draftReport = shown;
      return step.do("draft", GITHUB_RETRY, () =>
        this.#draft({
          trigger,
          task,
          report: draftReport,
          wide,
          policy,
          base,
          approvedSha,
          runId,
        }),
      );
    }

    await this.#progress(step, "progress-opening-pr", progress, { stage: "opening-pr" });
    // A bump task's pull request shows the upgrade report the implement turn wrote, even when a
    // later turn of the run (a gate fix, the self-review, a fix round) rewrote only the summary.
    const finalReport =
      source === "bump" ? withUpgradeReport(shown, built, fix?.report ?? null) : shown;
    // The change the pull request commits: the verified one a self-review fix that failed
    // verification kept, else what the sandbox holds.
    const keptChange = kept;
    return step.do("pull-request", GITHUB_RETRY, async (): Promise<Ended> => {
      // Checked again here because verification itself can move HEAD or change files.
      if (!(await this.agent.headDescendsFrom(base))) {
        log("build-moved-head", { runId, headSha: base }, "error");
        return failed("it moved the workspace off the cloned commit", true, { kind: "moved-head" });
      }
      // Read and commit in one step so file contents never land in persisted step output — but for
      // the change a self-review kept, which was read before it for exactly this.
      let files: FileChange[];
      if (keptChange) {
        files = keptChange;
        log("self-review-kept-change", { runId, files: describeChanges(files) }, "warn");
      } else {
        try {
          files = await readChanges(this.agent, base);
        } catch (error) {
          if (!isUnsupportedModeError(error)) throw error;
          log("unsupported-change-rejected", { runId, error: (error as Error).message }, "error");
          return failed("it changed something that is not a file or a symbolic link", false, {
            kind: "unsupported",
          });
        }
      }
      log("changed-files", { runId, files: describeChanges(files) });
      const changes = files.map((file) => ({ path: file.path, link: isLinkFileChange(file) }));
      const refused = refusedChange(changes, task, wide, policy, runId, source);
      if (refused) return refused;
      if (files.length === 0) return failed("it changed no files", true, { kind: "no-changes" });

      const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
      // The fast path's own rules, read live here, before the approval is read again: a board the
      // bug hand-off approved builds only what lies in `triage.fast_path_paths`, and only while
      // nobody else is on the issue. A board a writer approved builds as it always did.
      if (fastPath === true) {
        const patterns = config.triage.fast_path_paths;
        if (patterns !== null) {
          const changed = files.map((file) => file.path);
          const outside = changed.filter(
            (path) => !patterns.some((pattern) => withinPattern(path, pattern)),
          );
          log("build-fast-path-paths", {
            runId,
            check: outside.length === 0 ? "passed" : "failed",
            paths: pathList(outside.length === 0 ? changed : outside),
          });
          if (outside.length > 0) {
            return failed("it changed paths outside the fast path's area", false, {
              kind: "fast-path-paths",
              paths: pathList(outside),
            });
          }
        }
        // A fix round's pull request is already open, so an assignee added during its review does
        // not fail the round: only a run that would open a new pull request looks again.
        if (fix === null) {
          const { data: issue } = await github.rest.issues.get({
            ...this.#repo,
            issue_number: trigger.issue,
          });
          if (issue.state !== "open") {
            log(
              "build-refused",
              { runId, at: "pull-request", reason: "issue-closed", issue: trigger.issue },
              "warn",
            );
            return { status: "superseded", reason: `issue #${trigger.issue} is closed` };
          }
          const assignees = (issue.assignees ?? []).map((user) => user.login);
          if (assignees.length > 0) {
            log(
              "build-refused",
              { runId, at: "pull-request", reason: "assigned", assignees },
              "warn",
            );
            return failed("someone assigned the issue during the build", false, {
              kind: "assigned",
              assignees: pathList(assignees),
            });
          }
          const closing = await openClosingPull(github, this.#repo, trigger.issue);
          if (closing !== null) {
            log(
              "build-refused",
              { runId, at: "pull-request", reason: "closing-pr", pr: closing.number },
              "warn",
            );
            return failed(`pull request #${closing.number} closes the issue`, false, {
              kind: "closing-pr",
              pr: closing.number,
            });
          }
        }
      }
      if (source === "bump") {
        const bump = await bumpChange(github, this.#repo, {
          paths: changes.map((change) => change.path),
          files,
          base,
          policy,
          runId,
        });
        if (bump) return bump;
      } else {
        const settings = await settingsChange(github, this.#repo, files, base, runId);
        if (settings) return settings;
      }
      // The approval is checked again at the push, never cached. A run that passed load-task
      // under a `LegacyBuildTrigger` (before the change was deployed) is checked on the revision
      // load-task read, which the check below requires anyway.
      const current = await this.#loadTask(
        github,
        ownLogins,
        "board" in trigger ? trigger : { ...trigger, board: approvedSha },
        runId,
      );
      if (current.kind !== "ok" || current.approvedSha !== approvedSha) {
        const reason =
          current.kind === "ok" ? "the board was approved again since load-task" : current.reason;
        log("build-refused", { runId, at: "pull-request", reason }, "warn");
        return current.kind === "refused"
          ? failed(reason, false, { kind: "board" })
          : { status: "superseded", reason };
      }

      const ref = this.#repo;
      const branch = buildBranch(trigger.issue, task.id);
      const { data: repository } = await github.rest.repos.get(ref);
      const defaultBranch = repository.default_branch;
      // A person's open pull request from the branch is theirs, whatever commits it holds.
      const { data: open } = await github.rest.pulls.list({
        ...ref,
        state: "open",
        head: `${ref.owner}:${branch}`,
      });
      if (
        fix &&
        !open.some((pull) => pull.number === fix.pr && isOwnLogin(ownLogins, pull.user?.login))
      ) {
        // Merged or closed since load-task: never open a second pull request for the round.
        log("build-refused", { runId, at: "pull-request", reason: "pr-not-open", pr: fix.pr });
        return { status: "superseded", reason: `pull request #${fix.pr} is no longer open` };
      }
      const theirs = open.find((pull) => !isOwnLogin(ownLogins, pull.user?.login));
      if (theirs) {
        log("build-branch-has-other-pr", { runId, branch, url: theirs.html_url });
        return failed("someone else has a pull request open from its branch", false, {
          kind: "other-pr",
        });
      }
      // The branch is force-updated below; never drop someone's commits on it.
      const { tip, foreign } = await branchState(github, ref, {
        branch,
        base: defaultBranch,
        ownLogins,
        formatterBots: config.formatter_bots,
      });
      if (foreign.length > 0) {
        log("build-branch-has-other-commits", { runId, branch, commits: foreign });
        return failed("someone else committed to its branch", false, { kind: "other-commits" });
      }
      let tipCommit: TipCommit | null = null;
      if (fix) {
        // The round's change is on top of (or replaces) the head load-task read; moving from any
        // other tip would drop it, such as an "Update branch" merge pushed during the round.
        // A retried step finds its own earlier push there; read it to tell it apart.
        tipCommit =
          tip && tip !== fix.head ? await readTipCommit(github, ref, tip, botLogin) : null;
        const moved = fixTipProblem(fix, tip, { commit: tipCommit, base, runId });
        if (moved) {
          log("build-refused", { runId, at: "pull-request", reason: moved, pr: fix.pr }, "warn");
          return { status: "superseded", reason: moved };
        }
      }

      let paths = files.map((file) => file.path);
      if (onPullRequest) {
        // The pull request's earlier commits, checked again with the round's own paths against
        // the policy now: the body lists them all, and nothing outside the area goes with the fix.
        const listed = await github.paginate(github.rest.pulls.listFiles, {
          ...ref,
          pull_number: fix.pr,
          per_page: 100,
        });
        // listFiles stops at 3000 files: a list that may be incomplete is not checked, it fails.
        const { data: pull } = await github.rest.pulls.get({ ...ref, pull_number: fix.pr });
        const incomplete = incompleteFileList(listed.length, pull.changed_files);
        if (incomplete) {
          log("build-refused", { runId, at: "pull-request", reason: incomplete }, "warn");
          return failed(incomplete, false, { kind: "incomplete-files" });
        }
        const earlier = listed.flatMap((file) =>
          file.previous_filename ? [file.filename, file.previous_filename] : [file.filename],
        );
        paths = [...new Set([...earlier, ...paths])];
        const all = refusedChange(
          paths.map((path) => ({ path, link: false })),
          task,
          wide,
          policy,
          runId,
          source,
        );
        if (all) return all;
      }

      const title = buildPrTitle(task, trigger.issue, config.pull_request.title_pattern);
      // Built on the cloned commit, so the default branch's newer commits are merged, never
      // reverted; a review's fix round goes on top of the pull request's head.
      const commit = await commitChanges(github, ref, {
        base,
        files,
        message: `${title}\n\nAutomated by the oxc-factory build agent (${runId}) for ${task.id} of #${trigger.issue}.`,
      });
      if (!commit) return failed("GitHub saw no changes in it", true, { kind: "no-changes" });
      if (fix && tip !== fix.head) {
        // The earlier push is replaced only by the same change.
        const { data } = await github.rest.git.getCommit({ ...ref, commit_sha: commit.sha });
        const moved = fixTipProblem(fix, tip, {
          commit: tipCommit,
          base,
          runId,
          tree: data.tree.sha,
        });
        if (moved) {
          log("build-refused", { runId, at: "pull-request", reason: moved, pr: fix.pr }, "warn");
          return { status: "superseded", reason: moved };
        }
      }
      // A fix round on the pull request commits only its own change, which says nothing about
      // the default branch.
      if (!onPullRequest && (await alreadyOnBranch(github, ref, defaultBranch, commit.entries))) {
        const entries = commit.entries.map((entry) => entry.path);
        if (baseDiff === null) {
          // No list since the board's base to filter the covering commits by, so the run cannot
          // name the commits that cover the task: it fails as it did before the check existed.
          log("already-on-default-branch", { runId, branch: defaultBranch });
          return failed("the default branch already has the same change", false, {
            kind: "already-on-default",
          });
        }
        // The change's own paths cover the task: the commits that touched them since the base.
        const commits = await coveringCommitsAt(github, ref, {
          paths: entries,
          head: base,
          listed: baseDiff.shas,
        });
        log("build-already-on-main", {
          runId,
          task: task.id,
          by: "exact",
          check: "passed",
          paths: pathList(entries),
        });
        return { status: "already-on-main", by: "exact", paths: entries, commits };
      }
      const branchRef = { repositoryId: repository.node_id, branch };
      const restoreHead = async (move: HeadMove) => {
        try {
          const restore = await restoreBranch(github, ref, { ...branchRef, move });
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
      };
      // The move openOrUpdatePullRequest made, if any, so a replaced pull request can undo it.
      const moves: HeadMove[] = [];
      // Moves the branch only from the tip read above, so a push since then fails the step and
      // its retry finds that push; and only if no one else has a pull request open from it.
      const outcome = await openOrUpdatePullRequest(github, ref, {
        head: branch,
        base: defaultBranch,
        title,
        body: renderBuildPrBody({
          runId,
          repo,
          issue: trigger.issue,
          approvedSha,
          headSha: base,
          task,
          report: finalReport,
          sensitive: paths.filter(isSensitivePath),
          closes,
          bodyLines: config.pull_request.body_lines,
          ...(verified.ok && verified.command ? { gate: verified.command } : {}),
          website: websiteUrl(this.env.WEBSITE_URL),
        }),
        ownLogins,
        moveHead: async () => {
          const move = await forceBranch(github, { ...branchRef, from: tip, sha: commit.sha });
          moves.push(move);
          return move;
        },
        restoreHead,
      });
      if (outcome.status === "human-pr") {
        const { url, restore } = outcome;
        log(
          "build-branch-has-other-pr",
          { runId, branch, url, restore },
          restore ? "warn" : "info",
        );
        return failed("someone else has a pull request open from its branch", false, {
          kind: "other-pr",
        });
      }
      if (fix && outcome.number !== fix.pr) {
        // The round's pull request closed or merged after the check above, so none was open and
        // a new one was created. A round never opens a second pull request: close it and undo the
        // move, best effort, as the restore always is.
        await github.rest.pulls
          .update({ ...ref, pull_number: outcome.number, state: "closed" })
          .catch((error: unknown) => {
            log(
              "build-pr-close-failed",
              { runId, number: outcome.number, ...describeError(error) },
              "error",
            );
          });
        const move = moves.at(-1);
        const restore = move
          ? await restoreHead(move).catch(
              (error: unknown) => `failed: ${describeError(error).message}`,
            )
          : "unchanged";
        log("build-pr-replaced", { runId, was: fix.pr, number: outcome.number, restore }, "warn");
        return { status: "superseded", reason: `pull request #${fix.pr} is no longer open` };
      }
      log("build-pr", { runId, number: outcome.number, url: outcome.html_url, commit: commit.sha });
      // The implementer's own report for the head this step produced, so a later fix round's prompt
      // shows what it built and why: the pull request's body is a writer's to edit, this record is
      // the factory's. In this step, after the branch moved, so it names the head the review of this
      // pull request reads.
      await this.agent.recordReport(commit.sha, finalReport);
      return { status: "pr-opened", pr: outcome.number, url: outcome.html_url };
    });
  }

  /**
   * The task `trigger` names, from the issue's approved board as the scheduler reads it, never
   * cached: the App's own history with the approval on top (`readApprovedBoard()`), checked
   * against the default branch's policy now (`checkApprovedBoard()`). Refused when the approval is
   * gone, the board fails those checks, or the task is a person's; superseded when `status.json`
   * does not name this attempt as the task's running build.
   */
  async #loadTask(
    github: Octokit,
    ownLogins: OwnLogins,
    trigger: LegacyBuildTrigger,
    runId: string,
  ): Promise<LoadedTask> {
    const repo = this.#repository;
    const read = await readApprovedBoard(github, this.#repo, trigger.issue, ownLogins);
    if (read.kind === "missing" || read.kind === "unapproved") {
      return { kind: "refused", reason: "the issue has no approved board" };
    }
    if (read.kind === "problem") return { kind: "refused", reason: read.problem };
    const { data: repository } = await github.rest.repos.get(this.#repo);
    const head = await branchTip(github, this.#repo, repository.default_branch);
    if (head === null)
      throw new Error(`The default branch ${repository.default_branch} is missing`);
    const policy = await readPolicyFile(github, this.#repo, head, runId);
    if (!policy.ok) {
      return { kind: "refused", reason: "the default branch's policy file is invalid" };
    }
    const checked = checkApprovedBoard(
      { board: read.board, approval: read.approval, status: read.status },
      { repo, issue: trigger.issue, approvedSha: read.approvedSha },
      policy.policy,
      STATUS_CAPS,
    );
    if (!checked.ok) {
      return {
        kind: "refused",
        reason: `the approved board fails the factory's checks: ${checked.errors.join("; ")}`,
      };
    }
    const task = checked.board.tasks.find((candidate) => candidate.id === trigger.task);
    if (!task) return { kind: "refused", reason: `the approved board has no task ${trigger.task}` };
    if (task.build === "person") {
      return { kind: "refused", reason: `${task.id} is a person's to build` };
    }
    if (task.build === "draft" && trigger.kind === "fix") {
      return { kind: "refused", reason: `${task.id} is a draft, with no pull request to fix` };
    }
    const status = checked.status;
    const current = status?.tasks.find((candidate) => candidate.id === trigger.task);
    if (!status || !current || !namesRun(current, status.board_sha, trigger)) {
      return {
        kind: "superseded",
        reason:
          status && current
            ? supersededReason(current, status.board_sha, trigger)
            : "the board has no status yet",
      };
    }
    const closing = closingPull(status);
    return {
      kind: "ok",
      task,
      summary: checked.board.summary,
      answers: answersForTask(checked.board, task.id),
      source: checked.board.source ?? null,
      // The bug hand-off approved it, so the pull-request step holds it to the fast path's rules.
      fastPath: checked.approval.by === BUG_HAND_OFF,
      approvedSha: read.approvedSha,
      tasks: checked.board.tasks.map((one) => one.id),
      baseSha: checked.board.base_sha,
      // The board's other tasks' pull requests: their files mark what they already changed.
      siblingPrs: status.tasks.flatMap((one) =>
        one.id !== task.id && one.pr !== null ? [one.pr] : [],
      ),
      fix: null,
      closes: closing !== null && closing.task === task.id && closing.pr === current.pr,
    };
  }

  /**
   * What fix round `trigger` fixes, read live in load-task: the task's pull request must still
   * be open from its build branch at the head the scheduler read; for a review's round, the
   * review agent must have recorded a `request-changes` verdict on that head, whose findings
   * (from the review run's own output, never comment text) the prompt shows, with the
   * implementer's own report for that head and, from the second round on, the earlier round's
   * findings and how the review judged them (`reviewFix()`); and for a writer's round, the
   * writer's `/fix` comment must still be on that pull request, still ask for a fix, and still be
   * written by someone who can push, read live by its id again. A pull request that moved, closed
   * or no longer asks for changes, or a comment deleted or edited away, supersedes the round.
   */
  async #loadFix(
    github: Octokit,
    ownLogins: OwnLogins,
    trigger: Extract<LegacyBuildTrigger, { kind: "fix" }>,
    loaded: Extract<LoadedTask, { kind: "ok" }>,
    runId: string,
  ): Promise<LoadedTask> {
    const { pr, head, cause } = trigger;
    const { data: pull } = await github.rest.pulls.get({ ...this.#repo, pull_number: pr });
    const problem = fixPullProblem(pull, trigger, {
      branch: buildBranch(trigger.issue, trigger.task),
      repo: this.#repository,
      ownLogins,
    });
    if (problem) return problem;
    // The implementer's own report for the head this round starts from, from this agent's record,
    // never the pull request's body, which a writer can edit. A bump task's round keeps the upgrade
    // report the pull request shows when its own report leaves it out.
    const report = await this.agent.report(head);
    if (cause === "writer") {
      // The request itself, read live again: the scheduler read it, and its author, before it
      // granted the round. A comment deleted or edited away is no request any more.
      const found = await fixCommandRequest(github, this.#repo, pr, trigger.comment);
      if ("refusal" in found) {
        log("fix-request-refused", { runId, pr, refusal: found.refusal }, "warn");
        const reason = fixRefusalReason(found.refusal);
        // The request itself is gone, or no longer on this pull request: nothing asks for the
        // round any more. Anything else refuses it, and hands the task to a person.
        const gone =
          found.refusal === "deleted" || found.refusal === "edited" || found.refusal === "other-pr";
        return gone ? { kind: "superseded", reason } : { kind: "refused", reason };
      }
      // The comment's author, for the round's Rebuilds line: read live, like the request itself.
      // A round without a comment is no request (`fixCommandRequest()` refused it above).
      const commentId = trigger.comment;
      if (commentId === undefined) return { kind: "refused", reason: fixRefusalReason("unnamed") };
      const { data: comment } = await github.rest.issues.getComment({
        ...this.#repo,
        comment_id: commentId,
      });
      return {
        ...loaded,
        fix: { cause, pr, head, request: found.request, report },
        fixBy: comment.user?.login ?? null,
      };
    }
    if (cause === "conflict") {
      // Where the pull request's change starts, from GitHub: the sandbox's shallow clone cannot
      // compute it. prepare checks that the clone holds it as an ancestor of `head`.
      const { data: compare } = await github.rest.repos.compareCommits({
        ...this.#repo,
        base: pull.base.ref,
        head,
      });
      const mergeBase = compare.merge_base_commit.sha;
      if (!/^[0-9a-f]{40}$/.test(mergeBase)) {
        return { kind: "refused", reason: `GitHub reported no merge base for ${head}` };
      }
      return { ...loaded, fix: { cause, pr, head, mergeBase, report } };
    }
    // The review agent records verdicts only where the repository leaves it on.
    if (!(await agentServes(github, this.env, this.#repository, "review", runId))) {
      return { kind: "refused", reason: "the review agent does not review this repository" };
    }
    const review = await reviewAgent(this.env, this.#repository, pr);
    const recorded = await review.verdict(head);
    if (recorded?.verdict !== "request-changes") {
      return { kind: "superseded", reason: `the review of ${head} does not ask for changes` };
    }
    // The verdict recorded on the head the review's round started from, by the head its own record
    // names: the earlier round's findings, and how that review judged them, for the second round on.
    const earlier =
      recorded.previous === undefined ? null : await review.verdict(recorded.previous.head);
    const fix = reviewFix({ pr, head, recorded, report, earlier });
    if (!fix) {
      return { kind: "refused", reason: `the review of ${head} recorded no findings to fix` };
    }
    log("fix-findings", {
      runId,
      reviewRun: recorded.runId,
      findings: fix.review.findings.length,
      suggestions: fix.review.suggestions?.length ?? 0,
      report: fix.report !== null,
      earlier: fix.earlier?.head ?? null,
    });
    return { ...loaded, fix: { cause, ...fix } };
  }

  /**
   * One implementer turn, `step.prompt` step `name`: its report; null when the model ended the
   * turn without calling the report tool, as the agent recorded it (`TurnFailure` `no-output`,
   * read in a step from the submission the error names, never from the error's text);
   * a report under `INVALID_REPORT` when it called the tool with a report that does not match
   * `buildSchema` (`ThinkPromptValidationError`: Think's report tool takes any arguments, and the
   * Workflow checks them), with the failing fields its Zod `cause` names, which the
   * `<name>-invalid` log names too; `SANDBOX_LOST` when an agent tool found the sandbox gone
   * during the turn (`sandboxLost()`, read in `<name>-sandbox`), whatever the model reported or
   * the turn threw: the
   * workspace is lost, which no later turn, resume or report can change. A turn that
   * failed on a transient model error (`isTransient()`) is resumed in the same conversation after
   * a wait, as `<name>-resume-<n>`, up to `TRANSIENT_RETRIES` times and within the phase's
   * `deadline` (`resumePlan()`), with the steps its budget has left, so a rate limit or a blip
   * does not spend the attempt. Any other failure, or the last resume's, is thrown.
   */
  async #turn(
    step: ThinkWorkflowStep,
    runId: string,
    name: string,
    prompt: string,
    timeout: WorkflowSleepDuration,
    deadline: number | null,
  ): Promise<TurnOutcome> {
    let current = { name, prompt, timeout };
    // Whether an agent tool found the sandbox gone during the turn, read in its own step once the
    // turn ended, however it ended: a lost workspace outranks the report and the turn's error.
    const lost = (turnName: string): Promise<boolean> =>
      step.do(`${turnName}-sandbox`, async () => {
        const gone = await this.agent.sandboxLost();
        if (gone) log("turn-sandbox-lost", { runId, step: turnName }, "error");
        return gone;
      });
    for (let resume = 1; ; resume++) {
      try {
        const report = await promptTurn(step, this.agent, current.name, {
          prompt: current.prompt,
          output: buildSchema,
          timeout: current.timeout,
        });
        return (await lost(current.name)) ? SANDBOX_LOST : report;
      } catch (error) {
        const {
          name: errorName,
          submissionId,
          cause,
        } = (error ?? {}) as {
          name?: unknown;
          submissionId?: unknown;
          cause?: unknown;
        };
        // The model called the report tool with arguments `buildSchema` refuses: a turn without a
        // usable report, which continues instead of failing the attempt (`afterImplementTurn()`).
        if (errorName === "ThinkPromptValidationError") {
          // The failing fields, from the Zod error Think carries as the error's `cause`: the
          // schema's own paths, codes, values and limits, never the report's.
          const issues = readSchemaIssues(cause, buildSchema, SCHEMA_ISSUES_NAMED);
          await step.do(`${current.name}-invalid`, async () => {
            log(
              "build-report-invalid",
              { runId, step: current.name, fields: renderSchemaIssues(issues) },
              "warn",
            );
          });
          return (await lost(current.name)) ? SANDBOX_LOST : { [INVALID_REPORT]: issues };
        }
        // Before the error is thrown or the turn resumed: neither helps a lost sandbox.
        if (await lost(current.name)) return SANDBOX_LOST;
        if (errorName !== "ThinkPromptError" || typeof submissionId !== "string") throw error;
        // A record that cannot be read is not `no-output`: the prompt's own error is thrown.
        const noOutput = await step.do(`${current.name}-ended`, async () => {
          const failure = await this.agent.turnFailure(submissionId).catch(() => null);
          return failure?.kind === "no-output";
        });
        if (noOutput) return null;
        const backoffMs = TRANSIENT_BACKOFF_MS[resume - 1];
        if (resume > TRANSIENT_RETRIES || backoffMs === undefined) throw error;
        // Its own step after `-ended`, so a run that read `-ended` before this step existed replays
        // as it ran; and none once the run recorded its end, which a replay of its failure has.
        const plan = await step.do(`${current.name}-transient`, async () => {
          const failure = await this.agent.turnFailure(submissionId).catch(() => null);
          if (!isTransient(failure) || (await this.agent.hasResult(runId))) return null;
          const turn = await this.agent.turnSteps();
          const planned = resumePlan({ turn, deadline, backoffMs, now: Date.now() });
          log(
            "turn-resume",
            { runId, step: current.name, resume, failure, backoffMs, turn, planned },
            planned ? "warn" : "error",
          );
          if (planned) await this.agent.setStepBudget(planned.steps, turn?.fallbackFirst === true);
          return planned;
        });
        if (!plan) throw error;
        await step.sleep(`${current.name}-backoff`, backoffMs);
        current = {
          name: `${name}-resume-${resume}`,
          prompt: resumePrompt(plan.steps),
          timeout: plan.timeoutMs,
        };
      }
    }
  }

  /** The factory's own check of the agent's change: area, floor and policy, then the gate. */
  async #verify(
    report: BuildReport,
    /**
     * The turn's report says nothing (forced at its last step, a refusal that is not credible, or
     * none): check what it left as it is.
     */
    ranOut: boolean,
    task: BoardTask,
    /** The board is a shortcut's: its task's area names every path (`refusedChange()`). */
    wide: boolean,
    policy: RepoPolicy,
    headSha: string,
    runId: string,
    /**
     * A fix round: the gate may be the repository's fix check for the round's change since
     * `headSha` (`SandboxAgent.verify()`). CI's full check still gates the merge.
     */
    fixRound: boolean,
    /** The repository's checks, from its config (`.agents/environment.json`). */
    checks: RepositoryConfig["checks"],
    /**
     * The diff since the board's base, for an `already_done` claim's check (`checkAlreadyDone()`):
     * null when the run read none, or when the round works on the pull request.
     */
    baseDiff: TaskBaseDiff | null,
    /** Which shortcut wrote the board, or null for a planned one: a shortcut names no `changes`. */
    source: "implement" | "bug" | "bump" | null,
  ): Promise<Verified> {
    // Out of steps, Think lets the model only report, so a forced report's `implemented: false`
    // says nothing about the task: the fix-gate turn's change is checked as it stands.
    if (!report.implemented && !ranOut) {
      // The implementer says the task's done conditions already hold on the default branch: the
      // factory's own check decides, whatever work the turn did (`afterImplementTurn()`), since a
      // claim it cannot verify fails the run at once.
      if (report.already_done) {
        return {
          ok: false,
          ended: await this.#alreadyDone({ report, task, baseDiff, source, head: headSha, runId }),
        };
      }
      // The implementer says the task cannot be built as approved: a person decides. Only a
      // credible refusal gets here (`afterImplementTurn()`, the fix-gate-turn step).
      return {
        ok: false,
        ended: failed("the implementer did not build it", false, {
          kind: "not-implemented",
          reason: implementerReason(report.reason),
        }),
      };
    }
    // First, so a diff from another commit is reported as that, not as what it touches.
    if (!(await this.agent.headDescendsFrom(headSha))) {
      log("build-moved-head", { runId, headSha }, "error");
      return {
        ok: false,
        ended: failed("it moved the workspace off the cloned commit", true, { kind: "moved-head" }),
      };
    }
    const entries = await this.agent.changedPaths(headSha);
    const changes = entries.map((entry) => ({
      path: entry.path,
      link: isLinkChange(entry.oldMode, entry.newMode),
    }));
    if (changes.length === 0) {
      return { ok: false, ended: failed("it changed no files", true, { kind: "no-changes" }) };
    }
    const unsupported = unsupportedPaths(entries);
    if (unsupported.length > 0) {
      log("unsupported-change-rejected", { runId, paths: unsupported }, "error");
      return {
        ok: false,
        ended: failed("it changed something that is not a file or a symbolic link", false, {
          kind: "unsupported",
        }),
      };
    }
    const refused = refusedChange(changes, task, wide, policy, runId, source);
    if (refused) return { ok: false, ended: refused };
    const paths = changes.map((change) => change.path);
    if (source === "bump") {
      // A bump task's change keeps bump-deps' rules (build/bump.ts), never a planned task's: its
      // manifests move versions, and its `.github/` files re-pin actions.
      const { github } = await connectApp(this.#creds, this.#repo);
      const bump = await bumpChange(github, this.#repo, {
        paths,
        files: await readChanges(this.agent, headSha, bumpCheckedPaths(paths)),
        base: headSha,
        policy,
        runId,
      });
      if (bump) return { ok: false, ended: bump };
    } else {
      const manifests = paths.filter(isBuildManifestPath);
      if (manifests.length > 0) {
        const { github } = await connectApp(this.#creds, this.#repo);
        const settings = await settingsChange(
          github,
          this.#repo,
          await readChanges(this.agent, headSha, manifests),
          headSha,
          runId,
        );
        if (settings) return { ok: false, ended: settings };
      }
    }
    // A draft's change is only under `.github/`, which the repository's check does not run, and
    // nothing of it is committed: a person checks it when they apply it.
    if (task.build === "draft") return { ok: true };
    const result = await this.agent.verify(
      fixRound ? { changedSince: headSha, checks } : { checks },
    );
    log(
      "verify",
      { runId, ok: result.ok, command: result.command, log: result.ok ? undefined : result.log },
      result.ok ? "info" : "warn",
    );
    return result.ok
      ? { ok: true, command: result.command }
      : {
          ok: false,
          gate: true,
          log: result.log,
          exitCode: result.exitCode,
          command: result.command,
        };
  }

  /**
   * The factory's check of an implementer's `already_done` claim (`checkAlreadyDone()`), after an
   * implement turn that reported it: `already-on-main` when every check passes, with the commits
   * since the board's base that touched the cited paths (`coveringCommits()`), else a failure no
   * retry can change (`already-done-unchecked`), which shows a person the claim and its paths.
   * The claim needs none of the work a refusal needs (`credibleRefusal()`): the check is the gate.
   */
  async #alreadyDone(input: {
    report: BuildReport;
    task: BoardTask;
    baseDiff: TaskBaseDiff | null;
    source: "implement" | "bug" | "bump" | null;
    /** The commit the run cloned: where `listCommits` reads the cited paths' history from. */
    head: string;
    runId: string;
  }): Promise<Ended> {
    const { report, task, baseDiff, source, head, runId } = input;
    const claim = report.already_done;
    const check = checkAlreadyDone({
      diff: baseDiff,
      cited: claim?.paths ?? [],
      changes: task.changes ?? [],
      source,
    });
    log("build-already-on-main", {
      runId,
      task: task.id,
      by: "reported",
      check: check.ok ? "passed" : check.problem,
      paths: pathList(check.paths),
    });
    if (!check.ok) {
      return failed("its already_done claim did not hold", false, {
        kind: "already-done-unchecked",
        problem: check.problem,
        reason: implementerReason(claim?.why ?? ""),
        paths: pathList(check.paths),
      });
    }
    const { github } = await connectApp(this.#creds, this.#repo);
    const commits = await coveringCommitsAt(github, this.#repo, {
      paths: check.paths,
      head,
      listed: baseDiff?.shas ?? [],
    });
    return { status: "already-on-main", by: "reported", paths: check.paths, commits };
  }

  /**
   * The draft step of a `build: "draft"` task: the change, read as one staged tree
   * (`SandboxAgent.draftDiff()`) and checked again as the pull-request step checks a build's (the
   * cloned commit, the area, `draftForbidden()`), only text files, and no factory marker, is
   * posted as a diff in the task's draft comment on the issue (`renderDraft()`), never committed
   * or pushed. The approval is checked again first, never cached. A retried step finds the comment
   * it wrote by its marker among the App's comments and edits it, as a later attempt does.
   */
  async #draft(input: {
    trigger: LegacyBuildTrigger;
    task: BoardTask;
    report: BuildReport;
    /** The board is a shortcut's: its task's area names every path (`refusedChange()`). */
    wide: boolean;
    policy: RepoPolicy;
    base: string;
    approvedSha: string;
    runId: string;
  }): Promise<Ended> {
    const { trigger, task, report, wide, policy, base, approvedSha, runId } = input;
    if (!(await this.agent.headDescendsFrom(base))) {
      log("build-moved-head", { runId, headSha: base }, "error");
      return failed("it moved the workspace off the cloned commit", true, { kind: "moved-head" });
    }
    // The paths, the binary check and the patch all come from one staged tree, so the diff shown
    // is exactly the change checked here.
    const drafted = await this.agent.draftDiff(base);
    const { entries, patch } = drafted;
    const changes = entries.map((entry) => ({
      path: entry.path,
      link: isLinkChange(entry.oldMode, entry.newMode),
    }));
    log("changed-files", { runId, paths: pathList(changes.map((change) => change.path)) });
    if (changes.length === 0) return failed("it changed no files", true, { kind: "no-changes" });
    const unsupported = unsupportedPaths(entries);
    if (unsupported.length > 0) {
      log("unsupported-change-rejected", { runId, paths: unsupported }, "error");
      return failed("it changed something that is not a file or a symbolic link", false, {
        kind: "unsupported",
      });
    }
    const refused = refusedChange(changes, task, wide, policy, runId);
    if (refused) return refused;
    // A decoded patch with U+FFFD held bytes that are not UTF-8, which would not apply as shown.
    const binary = patch.includes("\uFFFD") ? changes.map((change) => change.path) : drafted.binary;
    if (binary.length > 0) {
      log("draft-binary-rejected", { runId, paths: binary }, "error");
      return failed("it changed files that are not text, which a draft cannot carry", false, {
        kind: "draft-binary",
        paths: pathList(binary),
      });
    }
    // Shown verbatim, so it must not pass for one of the factory's own comments.
    if (hasFactoryMarker(patch)) {
      log("draft-marker-rejected", { runId }, "error");
      return failed("its diff holds the factory's comment markers", false, {
        kind: "draft-markers",
      });
    }

    const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
    // The approval is checked again before the draft is posted, as before a push.
    const current = await this.#loadTask(
      github,
      ownLogins,
      "board" in trigger ? trigger : { ...trigger, board: approvedSha },
      runId,
    );
    if (current.kind !== "ok" || current.approvedSha !== approvedSha) {
      const reason =
        current.kind === "ok" ? "the board was approved again since load-task" : current.reason;
      log("build-refused", { runId, at: "draft", reason }, "warn");
      return current.kind === "refused"
        ? failed(reason, false, { kind: "board" })
        : { status: "superseded", reason };
    }
    const body = renderDraft({
      repo: this.#repository,
      issue: trigger.issue,
      task,
      summary: report.summary,
      diff: patch,
      approvedSha,
      baseSha: base,
      runId,
    });
    if (body === null) {
      log("draft-too-big", { runId, task: task.id, diffChars: patch.length }, "warn");
      return failed("its diff is too long for a comment", false, { kind: "draft-too-big" });
    }
    const ref = this.#repo;
    const comments = await github.paginate(github.rest.issues.listComments, {
      ...ref,
      issue_number: trigger.issue,
      per_page: 100,
    });
    // Only the current App's draft is edited: one a former App wrote is left, and a new one posted.
    const existing = draftComments(comments, [botLogin], trigger.issue).get(task.id);
    const { data: comment } =
      existing === undefined
        ? await github.rest.issues.createComment({ ...ref, issue_number: trigger.issue, body })
        : await github.rest.issues.updateComment({ ...ref, comment_id: existing, body });
    log("draft-posted", { runId, task: task.id, comment: comment.id, chars: body.length });
    return { status: "drafted", comment: comment.id, url: comment.html_url };
  }

  /** Records how the run ended in its agent, with its sandbox time, for `BuildAgent.outcome()`. */
  async #record(
    step: ThinkWorkflowStep,
    name: string,
    runId: string,
    clock: Clock,
    ended: Ended,
    alias: string | null,
    /** What the request-review step did, for a run that opened a pull request. */
    reviewRequest: ReviewHandover | null = null,
  ): Promise<BuildResult> {
    return step.do(name, GITHUB_RETRY, async () => {
      const ms = sandboxMs(clock.startedAt, Date.now());
      // `why` is for the progress comment only, but for an `already_done` claim the factory could
      // not check it is also why no retry can change the run (`runOutcome()`).
      const result: BuildResult =
        ended.status === "failed"
          ? {
              status: "failed",
              retry: ended.retry,
              reason: ended.reason,
              ms,
              ...(ended.why?.kind === "already-done-unchecked"
                ? { unchecked_done: true as const }
                : {}),
            }
          : {
              ...ended,
              ms,
              ...(ended.status === "pr-opened" && reviewRequest !== null ? { reviewRequest } : {}),
            };
      await this.agent.recordResult(runId, result);
      if (alias !== null) await this.agent.recordResult(alias, result);
      log("run-end", { runId, ...result, ...(alias !== null ? { alias } : {}) });
      return result;
    });
  }

  /**
   * Records `update` in the task's progress record, tells the run's owners, and asks the issue's
   * plan agent for the advance that writes the line. The issue's owner shows the run's Building row
   * and, for a fix round, its Rebuilds line; a fix round's events go to the pull request's owner
   * too, and a first build's start and end once its pull request is open, so its comment shows
   * Built from and Fix round N running. Only a stage or a turn asks for an advance — the hand-back
   * writes the end — and `enqueueIfIdle()` never takes a writer's waiting trigger, such as a
   * `/fix`: when the queue is busy the line shows at the next write. Best effort: a failed write
   * never fails or retries the build. A step, so a replay never sends what it sent.
   */
  async #progress(
    step: ThinkWorkflowStep,
    name: string,
    progress: Progress,
    update: ProgressUpdate,
  ): Promise<void> {
    const { trigger, runId } = progress;
    await step
      .do(name, PROGRESS_STEP, async () => {
        const recorded = await this.agent.updateProgress({
          trigger,
          runId,
          approvedSha: progress.approvedSha,
          title: progress.title,
          baseSha: progress.baseSha,
          startedAt: progress.startedAt,
          update,
        });
        // A run that never reached a stage has no line: its end or a turn changes nothing.
        if (!recorded) return;
        const at = new Date().toISOString();
        const events = progressEvents({
          trigger,
          runId,
          update,
          at,
          fixBy: progress.fixBy,
        });
        // The issue's owner: every build run's Building row, and a fix round's Rebuilds line.
        const plan = await planAgent(this.env, this.#repository, trigger.issue);
        for (const event of events) await plan.recordStatusEvent(event);
        const pr = pullOf(trigger, update);
        if (pr !== null) {
          // The pull request's owner: a fix round's whole run, and a first build's start and end
          // once its pull request is open (`Built from`).
          const review = await reviewAgent(this.env, this.#repository, pr);
          if (trigger.kind === "build") {
            await review.recordStatusEvent({
              ...events[0]!,
              kind: "started",
              at: new Date(progress.startedAt).toISOString(),
            });
          }
          for (const event of events) await review.recordStatusEvent(event);
        }
        // The advance writes the line; an end's line is the hand-back's own advance.
        if ("end" in update) return;
        const advance: PlanTrigger = {
          issue: trigger.issue,
          kind: "advance",
          deliveryId: progressDeliveryId(runId, update),
          reason: "build",
        };
        const result = await plan.enqueueIfIdle(advance);
        log("advance-requested", { runId, trigger: advance, disposition: result });
      })
      .catch(async (error: unknown) => {
        // Best effort: the build goes on without its line. Logged in a step, so a replay does not
        // log it again.
        await step
          .do(`${name}-failed`, async () => {
            log("progress-write-failed", { runId, step: name, ...describeError(error) }, "warn");
          })
          .catch(() => {});
      });
  }

  /**
   * Hands the pull request to the review agent with a `build` trigger named after its head commit,
   * so a retried step finds its run instead of starting another. The review agent records its
   * verdict for the scheduler and advances the board when it ends (and again when it merges), since
   * the relay skips the App's own events. Best effort: a `/review` from a writer reviews it too.
   */
  async #requestReview(
    pr: number,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<ReviewHandover> {
    return await step
      .do("request-review", GITHUB_RETRY, async (): Promise<ReviewHandover> => {
        const { github } = await connectApp(this.#creds, this.#repo);
        // Only where the repository leaves the review agent on, read live in this step.
        if (!(await agentServes(github, this.env, this.#repository, "review", runId))) {
          log("review-not-requested", { runId, pr, reason: "the repository turns review off" });
          return "off";
        }
        const { data } = await github.rest.pulls.get({ ...this.#repo, pull_number: pr });
        const trigger: ReviewTrigger = {
          pr,
          kind: "build",
          deliveryId: handOverId("build", data.head.sha),
        };
        const result = await (await reviewAgent(this.env, this.#repository, pr)).enqueue(trigger);
        log("review-requested", { runId, trigger, ...result });
        return handoverOf(result);
      })
      .catch((): ReviewHandover => {
        // The step's own error is recorded with the run; the build still records its pull request.
        return "failed";
      });
  }

  /**
   * Closes the pull request a conflict round's task no longer needs, because the default branch
   * already covers the task (`already-on-main`): one comment naming the covering commits, then the
   * close. The pull request is read again first, so one merged or closed since is left alone, and
   * the comment is found by its marker (`coveredComment()`), so a retried step writes it once.
   * Best effort: the task is done either way, and a person can close the pull request.
   */
  async #closeCovered(
    step: ThinkWorkflowStep,
    trigger: Extract<LegacyBuildTrigger, { kind: "fix" }>,
    /** The task's id and the title load-task read, as the board has it. */
    task: { id: string; title: string },
    ended: Extract<Ended, { status: "already-on-main" }>,
    runId: string,
  ): Promise<void> {
    await step.do("close-covered", GITHUB_RETRY, async () => {
      try {
        const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
        const { data: pull } = await github.rest.pulls.get({
          ...this.#repo,
          pull_number: trigger.pr,
        });
        if (pull.state !== "open") {
          log("build-close-covered", { runId, pr: trigger.pr, state: pull.state });
          return;
        }
        const comments = await github.paginate(github.rest.issues.listComments, {
          ...this.#repo,
          issue_number: trigger.pr,
          per_page: 100,
        });
        if (coveredComment(comments, ownLogins, trigger.pr) === null) {
          const body = renderCovered({
            issue: trigger.issue,
            task,
            pr: trigger.pr,
            by: ended.by,
            commits: ended.commits,
            runId,
          });
          await github.rest.issues.createComment({
            ...this.#repo,
            issue_number: trigger.pr,
            body,
          });
        }
        await github.rest.pulls.update({
          ...this.#repo,
          pull_number: trigger.pr,
          state: "closed",
        });
        log("build-close-covered", {
          runId,
          pr: trigger.pr,
          by: ended.by,
          commits: ended.commits.length,
        });
      } catch (error) {
        log(
          "build-close-covered-failed",
          { runId, pr: trigger.pr, ...describeError(error) },
          "warn",
        );
      }
    });
  }

  /**
   * Hands the board back to the scheduler: an `advance` on the issue's plan agent, which reads
   * this run's recorded result and GitHub again. Named after the run, so a retried step finds its
   * advance instead of starting another. Best effort: the next advance reads the same.
   */
  async #handBack(
    step: ThinkWorkflowStep,
    trigger: LegacyBuildTrigger,
    runId: string,
  ): Promise<void> {
    await step
      .do("hand-back", GITHUB_RETRY, async () => {
        const advance: PlanTrigger = {
          issue: trigger.issue,
          kind: "advance",
          deliveryId: runId,
          reason: "build",
        };
        const result = await (
          await planAgent(this.env, this.#repository, trigger.issue)
        ).enqueue(advance);
        log("advance-requested", { runId, trigger: advance, ...result });
      })
      .catch(() => {
        // The step's own error is recorded with the run; the next advance reads the same.
      });
  }
}

/**
 * The pull request a run's status events go to, when it has one: a fix round's own, or a first
 * build's once its pull request is open. Null for a first build before that.
 */
function pullOf(trigger: LegacyBuildTrigger, update: ProgressUpdate): number | null {
  if (trigger.kind === "fix") return trigger.pr;
  return "end" in update && update.end.kind === "pr-opened" ? update.end.pr : null;
}

/**
 * The delivery id of the advance a stage or a turn asks for: the run, the stage and the turn, so a
 * retried step finds its advance and a later turn's is its own.
 */
function progressDeliveryId(runId: string, update: ProgressUpdate): string {
  if (!("stage" in update)) return `${runId}-end`;
  const turn = update.turn;
  return turn === undefined ? `${runId}-${update.stage}` : `${runId}-${update.stage}-t${turn.turn}`;
}

/**
 * The run's end for a change that leaves the task's area, carries a symbolic link, or touches a
 * path the factory never commits from the task (the floor and the repository's policy:
 * `plannedForbidden()`, which allows the skills, or, for a shortcut board's task — an
 * `implement: run` board's or a bug hand-off's — `triageForbidden()`, or, for a bump task,
 * `bumpDepsForbidden()`), and, for that task, a file that runs in CI or at deploy time, or null. A
 * hard rule, independent of the prompt and the skill; no retry changes it.
 */
function refusedChange(
  changes: readonly PathChange[],
  task: BoardTask,
  /** The board is a shortcut's: its task's area names every path, so no planner narrowed it. */
  wide: boolean,
  policy: RepoPolicy,
  runId: string,
  /** Which shortcut wrote the board, or null for a planned one: a bump task keeps its own floor. */
  source: "implement" | "bug" | "bump" | null = null,
): Ended | null {
  const area = areaViolations(changes, task.files);
  if (area) {
    log("area-violation", { runId, task: task.id, ...area }, "error");
    return failed("it changed paths outside the task's area, or a symbolic link", false, {
      kind: "area",
      outside: pathList(area.outside),
      links: pathList(area.links),
    });
  }
  // A planned task may write the skills (`plannedForbidden()`); a shortcut board — an
  // `implement: run` board's or a bug hand-off's — keeps the triage floor, since no planner
  // narrowed its area; a draft changes only `.github/`, which it never commits
  // (`draftForbidden()`).
  const bar =
    task.build === "draft"
      ? draftForbidden(policy)
      : source === "bump"
        ? bumpDepsForbidden(policy)
        : wide
          ? triageForbidden(policy)
          : plannedForbidden(policy);
  const forbidden = changes.filter(bar).map((change) => change.path);
  if (forbidden.length > 0 && task.build === "draft") {
    log("protected-change-rejected", { runId, paths: forbidden }, "error");
    return failed("it changed paths a draft may not change", false, {
      kind: "draft-outside",
      paths: pathList(forbidden),
    });
  }
  if (forbidden.length > 0) {
    log("protected-change-rejected", { runId, paths: forbidden }, "error");
    return failed("it changed paths the factory never commits", false, {
      kind: "forbidden",
      paths: pathList(forbidden),
    });
  }
  // A bump task's change is the files that run in CI or at deploy, by design: its own rules
  // check them (bumpChange()).
  const sensitive = wide && source !== "bump" ? implementForbidden(changes) : [];
  if (sensitive.length > 0) {
    log("sensitive-change-rejected", { runId, paths: sensitive }, "error");
    return failed(
      "it changed files that run in CI or at deploy time, which a board without a planner's area never commits",
      false,
      { kind: "sensitive", paths: pathList(sensitive) },
    );
  }
  return null;
}

/**
 * The run's end for a bump task's change that breaks bump-deps' rules (`build/bump.ts`): a path
 * the floor bars, a patch file the manifests' `patchedDependencies` name, a package manager file
 * that changes more than a version to a registry version, or an action pin that is not the commit
 * its tag names. The base content is read from GitHub at `base`, never from the sandbox, and each
 * re-pinned tag is resolved in the action's own repository. A hard rule, independent of the prompt
 * and the skill; no retry changes it.
 */
async function bumpChange(
  github: Octokit,
  ref: RepoRef,
  input: {
    /** Every changed path, in the change's order. */
    paths: readonly string[];
    /** The changed files whose content was read, each of `bumpCheckedPaths(paths)`. */
    files: readonly FileChange[];
    base: string;
    policy: RepoPolicy;
    runId: string;
  },
): Promise<Ended | null> {
  const { paths, files, base, policy, runId } = input;
  const patched: string[] = [];
  for (const path of PATCHED_SOURCE_MANIFESTS) {
    patched.push(...patchedDependencyPaths(path, await fileAt(github, ref, path, base)));
  }
  const read: BumpFile[] = [];
  for (const file of files) {
    if (!bumpReadsContent(file.path)) continue;
    read.push({
      path: file.path,
      mode: file.mode,
      base: await fileAt(github, ref, file.path, base),
      head: file.contentBase64 === null ? null : bumpHeadText(file.path, file.contentBase64),
    });
  }
  const refusal = await bumpChangeRefusal({
    policy,
    paths,
    files: read,
    patched,
    resolveTag: (action, tag) => resolveTagCommit(github, action, tag),
  });
  if (!refusal) return null;
  log(
    "bump-change-rejected",
    { runId, rule: refusal.rule, paths: pathList(refusal.paths), problems: refusal.problems },
    "error",
  );
  return failed("it changed what a bump task may not change", false, {
    kind: "bump",
    rule: refusal.rule,
    paths: pathList(refusal.paths),
  });
}

/**
 * The run's end for a change to the package manager's settings in package.json or
 * pnpm-workspace.yaml (`checkBuildManifestChange()`), or null: a build never changes how
 * dependencies are installed. The old content is read from GitHub at `base`, never from the
 * sandbox. A hard rule, independent of the prompt and the skill; no retry changes it.
 */
async function settingsChange(
  github: Octokit,
  ref: RepoRef,
  files: readonly FileChange[],
  base: string,
  runId: string,
): Promise<Ended | null> {
  const problems: string[] = [];
  const paths: string[] = [];
  for (const file of files.filter((f) => isBuildManifestPath(f.path))) {
    const before = await fileAt(github, ref, file.path, base);
    const after =
      file.contentBase64 === null ? null : decodeManifest(file.path, file.contentBase64);
    const found = checkBuildManifestChange(file.path, before, after);
    if (found.length > 0) paths.push(file.path);
    problems.push(...found);
  }
  if (problems.length === 0) return null;
  log("package-manager-change-rejected", { runId, problems }, "error");
  return failed("it changed the package manager's settings", false, {
    kind: "package-manager",
    paths: pathList(paths),
  });
}

/** The commit at `tip`, for `fixTipProblem()` to tell the round's own earlier push apart. */
async function readTipCommit(
  github: Octokit,
  ref: RepoRef,
  tip: string,
  botLogin: string,
): Promise<TipCommit> {
  const { data } = await github.rest.repos.getCommit({ ...ref, ref: tip });
  return {
    sha: data.sha,
    app: isAppCommit(data, botLogin),
    parents: data.parents.map((parent) => parent.sha),
    message: data.commit.message,
    tree: data.commit.tree.sha,
  };
}

/** The commits one `repos.listCommits` call asks for: the newest that touched one path. */
const COVERING_COMMIT_PAGE = 100;

/**
 * The commits since the board's base that touched `paths` at `head` (`coveringCommits()`): one
 * `repos.listCommits` call per path, its newest `COVERING_COMMIT_PAGE` commits, which hold every
 * commit since the base unless one path saw more than that many, filtered to the compare's own shas
 * (`TaskBaseDiff.shas`) since `listCommits` also returns the history from before the base.
 */
async function coveringCommitsAt(
  github: Octokit,
  ref: RepoRef,
  input: { paths: readonly string[]; head: string; listed: readonly string[] },
): Promise<string[]> {
  const perPath: string[][] = [];
  for (const path of input.paths) {
    const { data } = await github.rest.repos.listCommits({
      ...ref,
      path,
      sha: input.head,
      per_page: COVERING_COMMIT_PAGE,
    });
    perPath.push(data.map((commit) => commit.sha));
  }
  return coveringCommits(perPath, input.listed);
}
