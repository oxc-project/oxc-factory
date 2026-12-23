import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import {
  appCredentials,
  connectApp,
  fileAt,
  httpStatus,
  parseRepo,
  removeLabels,
  upsertMarkedComment,
  type AppCredentials,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import { factoryPullRequest } from "../changes.ts";
import { planAgent, rebaseQueueAgent } from "../agents.ts";
import { parseBuildBranch } from "../branches.ts";
import { websiteUrl } from "../build/progress.ts";
import { readRepositoryConfig } from "../environment.ts";
import { incompleteReviewReport } from "../filing/report.ts";
import { fileReport } from "../filing/step.ts";
import {
  fixCommandProblem,
  fixRefusalBody,
  fixRefusalReason,
  type FixRefusal,
} from "../fix-command.ts";
import { describeError, log } from "../log.ts";
import { WAITING_FOR_CHECKS, type StatusEvent } from "../status/events.ts";
import { githubStatusComments, StatusOwner } from "../status/owner.ts";
import { agentServes } from "../served.ts";
import { fanOutMerged } from "../plan/merged.ts";
import type { PlanTrigger } from "../plan/webhook.ts";
import type { RepoPolicy } from "../policy.ts";
import { mergeCommandProblem } from "../rebase/command.ts";
import { MERGE_LABEL } from "../rebase/webhook.ts";
import { promptReportAgain, type ReportAsks } from "../report-again.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readPolicyFile,
  readSkillsAt,
  storeGuidesAt,
} from "../steps.ts";
import { hasLabel, labelNames } from "../webhook.ts";
import type { ReviewAgent } from "./agent.ts";
import {
  answered,
  answerMarker,
  renderAnswer,
  threadOf,
  threadsOf,
  type ReviewThread,
  type ReviewThreadNode,
} from "./answer.ts";
import { bumpCheckedFiles, bumpRefusal, type BumpEvidence, type BumpFile } from "./bump.ts";
import {
  importCheckedFiles,
  importsDenied,
  type CheckedFile,
  type ImportEvidence,
} from "./imports.ts";
import {
  changedPaths,
  comparedFiles,
  mergeReadiness,
  needsCheckGate,
  graphqlRefusal,
  QUEUE_REMOVED_REASON,
  queueEnd,
  queueProgress,
  queueTimeoutReason,
  refusedForMergeQueue,
  stopReason,
  toChangedFile,
  waitedReason,
  type ChangedFile,
  type MergeOrder,
  type MergeState,
  type MergeStop,
  type QueueEndKind,
  type QueueState,
  type WaitedCheck,
} from "./merge.ts";
import {
  isRateLimited,
  isTransient,
  rateLimitWaitMs,
  loadCheckGate,
  loadMergeQueue,
  loadPullRequest,
  type PullRequestContext,
} from "./pr.ts";
import {
  findingCounts,
  fixFindings,
  judgedFindings,
  readPlannedTask,
  readReviewTask,
  reReviewed,
  type JudgedFinding,
  type ReviewTask,
} from "./planned.ts";
import { SKILL_PATH, reviewPrompt } from "./prompt.ts";
import {
  assessmentChars,
  credibleAssessment,
  diffLines,
  effectiveVerdict,
  fixMarker,
  incompleteMarker,
  incompleteReason,
  mergeDecision,
  mergeKind,
  mergeMarker,
  placeFindings,
  policyRefusal,
  renderIncomplete,
  renderNotMergedComment,
  renderReviewBody,
  reviewEvent,
  reviewMarker,
  reviewSchema,
  plannedTaskRefusal,
  type IncompleteReviewWhy,
  type MergeDecision,
  type PlannedTask,
  type PreviousReview,
  type ReReview,
  type Review,
  type Verdict,
} from "./report.ts";
import { SKIP_LABEL, type Trigger } from "./webhook.ts";

/**
 * How many times the compare step asks GitHub when it answers with a server error or a rate
 * limit, and the delay before the first retry, which grows with each one.
 */
const COMPARE_ATTEMPTS = 3;
const COMPARE_RETRY_DELAY_MS = 5_000;
/** The longest the compare step waits out rate limits in all, within its 5-minute timeout. */
const COMPARE_RATE_LIMIT_BUDGET_MS = 3 * 60_000;

/** How long a run waits for the checks before it gives up on merging. */
const MERGE_WAIT_MINUTES = 30;

/** How long a run waits for the merge queue to merge what it enqueued before it takes it out. */
const QUEUE_WAIT_MINUTES = 60;

export type MergeOutcome =
  | { status: "merged"; sha: string }
  /** Something stopped the merge; the run says why on the pull request. */
  /** `final` when another `/review` cannot merge it either (`MergeDecision`'s `final`). */
  | { status: "not-merged"; reason: string; final?: true }
  /**
   * Someone closed it, made it a draft or labeled it `review: skip`: no comment. A retarget
   * starts no run, so it ends as `not-merged`.
   */
  | { status: "stopped"; reason: string }
  /** Someone pushed, which starts its own run: no comment. */
  | { status: "superseded"; reason: string };

/** What the merge step did: a `MergeOutcome`, or enqueued the reviewed commit (`nodeId`'s). */
type Squashed = MergeOutcome | { status: "queued"; nodeId: string };

/**
 * How long a write of the pull request's status comment may take: a request that hangs must never
 * hold up, or fail, the review and its merge.
 */
const STATUS_WRITE = {
  retries: { limit: 1, delay: "5 seconds" },
  timeout: "1 minute",
} as const;

/**
 * What the merge step did, in one short line for the pull request's Rebase and merge section: the
 * factory's own words, never GitHub's or the model's. Null for a review that made no merge step.
 */
function mergeText(
  merge: MergeOutcome | { status: "not-eligible"; reason: string },
): string | null {
  switch (merge.status) {
    case "merged":
      return "merged";
    case "not-eligible":
      return null;
    case "not-merged":
      return "not merged";
    case "stopped":
      return "not merged: the run stopped";
    case "superseded":
      return "not merged: the head moved";
  }
}

export type ReviewResult =
  | { status: "skipped"; reason: string }
  | { status: "superseded"; reason: string }
  /**
   * A writer's `/fix` comment on a build pull request, which starts no sandbox and prompts no
   * model: `routed` hands it to the issue's plan agent as a `fix-request` advance, whose
   * scheduler decides whether a fix round starts; `answered` is a request that no longer stands,
   * answered on the pull request in a fixed phrase.
   */
  | { status: "fix"; outcome: "routed" | "answered"; reason: string }
  /**
   * No review turn gave a usable report — its sandbox stopped, or its report's assessment said
   * nothing — in the review turn and in its retry (`REVIEW_TURN_RETRIES`): no review was posted,
   * only a fixed note (`renderIncomplete()`).
   */
  | { status: "incomplete"; reason: string; comment: string }
  | {
      status: "reviewed";
      verdict: Verdict;
      review: string;
      merge: MergeOutcome | { status: "not-eligible"; reason: string };
    };

/** The files the reviewed commit changes, or why GitHub could not compare it (`error`). */
type Compared = ReturnType<typeof comparedFiles> & { error: string | null };

type Decided =
  | { status: "superseded"; reason: string }
  | { status: "decided"; verdict: Verdict; decision: MergeDecision };

type Posted =
  | { status: "superseded"; reason: string }
  | {
      status: "posted";
      url: string;
      verdict: Verdict;
      decision: MergeDecision;
      /**
       * The review comment each finding of the review was posted as, by its index in its
       * findings, or null where it went in the review body (`RecordedFinding.comment`).
       */
      comments: readonly (number | null)[];
    };

/** What `#reviewTurn()` returns for a turn whose sandbox an agent tool found gone. */
const SANDBOX_LOST = "sandbox-lost" as const;

/**
 * How many times a review turn that gave no usable report — its sandbox stopped, or its report's
 * assessment said nothing (`credibleAssessment()`) — runs again in a fresh sandbox and
 * conversation before the run posts the incomplete note instead.
 */
export const REVIEW_TURN_RETRIES = 1;

/** A run's end, as the rebase queue's report of the entry it was handed needs it. */
type QueueEnded = { status: QueueEndKind; reason?: string; final?: true };

/** A run that ended before the merge, or the review it posted. */
type Reviewed =
  | { done: Extract<ReviewResult, { status: "skipped" | "superseded" | "fix" | "incomplete" }> }
  | { pr: PullRequestContext; posted: Extract<Posted, { status: "posted" }> };

/** A run that ended without a review: skipped, superseded, or a `/fix` request routed or answered. */
type Done = Extract<ReviewResult, { status: "skipped" | "superseded" | "fix" }>;

/** A `fix-command` run's read of the pull request and the comment, or why it leaves them alone. */
type FixLoaded =
  | { skip: string }
  | {
      issue: number;
      task: string;
      pr: number;
      comment: number;
      /** Why the comment no longer stands for a writer's `/fix`, or null when it does. */
      refusal: FixRefusal | null;
    };

/**
 * One review run on one pull request: review the checked-out head in the sandbox, post the
 * review, and merge when `mergeDecision()` allows it and its checks pass (the ones the base
 * branch requires, or every check if it requires none). The agent never writes to GitHub; every
 * write happens in a step here, from what the agent returned.
 */
export class ReviewWorkflow extends ThinkWorkflow<ReviewAgent, Trigger> {
  /**
   * The repository this run works on, `owner/repo`: the agent's own, since one agent serves one
   * repository. Read at the start of `run()`, before any step, from the agent that started the
   * run; a read, so a replay reads the same.
   */
  #repository = "";

  /**
   * Whether the plan agent works on this repository: the factory serves it and its config leaves
   * the plan agent on. Read once, in the run's read-plan-switch step, so a replay reads the same.
   */
  #plansHere = false;

  /**
   * The factory pull request this run reviews, while it reviews one: the pull request's own status
   * comment is written for it (t06). Null for a person's pull request, which gets none (Q9 a), and
   * until `#review()` has loaded one.
   */
  #statusPull: number | null = null;

  get #repo(): RepoRef {
    return parseRepo(this.#repository);
  }

  get #creds(): AppCredentials {
    return appCredentials(this.env);
  }

  override async run(
    event: AgentWorkflowEvent<Trigger>,
    step: ThinkWorkflowStep,
  ): Promise<ReviewResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    this.#repository = await this.agent.repository();
    this.#statusPull = null;
    // A `rebase` trigger is the rebase queue's merge of a pull request a writer labeled or
    // commented `/merge` on: the run merges under that instruction (`MergeOrder`), and reports
    // its end to the queue.
    const queued = trigger.kind === "rebase";
    const order: MergeOrder = {
      queued,
      byLabel: queued && trigger.mergeCommand === undefined,
      ...(queued && trigger.mergeCommand !== undefined ? { command: trigger.mergeCommand } : {}),
    };
    let reviewed: Reviewed;
    try {
      // Whether a build pull request's board is this repository's plan agent's to advance: read
      // once, before anything that asks (`#planned()`), from the repository's config.
      this.#plansHere = await step.do("read-plan-switch", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        const on = await agentServes(github, this.env, this.#repository, "plan", runId);
        log("plan-switch", { runId, repo: this.#repository, plan: on });
        return on;
      });
      // A writer's `/fix` starts no sandbox and prompts nothing: the run reads the pull request
      // and the comment live, answers a request that no longer stands, and hands the rest to the
      // issue's plan agent. A short run of its own, so the pull request's queue holds it like any
      // other, and its commenter's write access is checked live before it takes a slot.
      reviewed =
        trigger.kind === "fix-command"
          ? { done: await this.#fixCommand(trigger, runId, step) }
          : await this.#review(trigger, runId, step);
    } catch (error) {
      // The comment stops saying the review is going: its line says the run did not finish, and
      // the run's own error follows. Best effort, as every status write of this run.
      await this.#status(step, "status-failed", (at) => ({
        runId,
        agent: "review",
        kind: "ended",
        result: "the review did not finish",
        at,
      })).catch(() => {});
      await this.#endWait(step, trigger, runId).catch(() => {});
      // Reached once, when a step has run out of retries and the run is failing. The queue's entry
      // ends, so its next one starts now rather than on the queue's alarm. Best effort: the alarm
      // settles the entry anyway.
      if (order.queued) {
        await this.#handBackQueue(step, trigger.pr, null, runId, { status: "failed" }, order).catch(
          () => {
            // Recorded with the run by the Workflows engine; the queue's alarm settles the entry.
          },
        );
      }
      await logFailure(step, "record-failure", runId, error);
      throw error;
    } finally {
      await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
    }
    // After cleanup, so no sandbox waits on the checks, and the next queued run on this pull
    // request never meets this run's sandbox.
    if ("done" in reviewed) {
      // A review that ended without a verdict still ends its line: the comment must not say a
      // review is going when none is. A `/fix` run set no pull request, so it writes nothing.
      await this.#status(step, "status-end", (at) => ({
        runId,
        agent: "review",
        kind: "ended",
        at,
      }));
      await this.#endWait(step, trigger, runId);
      // The queue's entry ends however its review run did, so the next entry starts. A `/fix`
      // request is never the queue's: `order.queued` is a `rebase` trigger's.
      if (order.queued && reviewed.done.status !== "fix") {
        const end: QueueEnded =
          reviewed.done.status === "incomplete"
            ? { status: "failed", reason: reviewed.done.reason }
            : reviewed.done;
        await this.#handBackQueue(step, trigger.pr, null, runId, end, order);
      }
      await step.reportComplete(reviewed.done);
      return reviewed.done;
    }

    const { pr, posted } = reviewed;
    // The scheduler reads the verdict recorded in post-review; the relay skips the App's events,
    // so nothing else tells it a review ended.
    await this.#handBack(step, "hand-back-review", pr, runId);
    let merge: Extract<ReviewResult, { status: "reviewed" }>["merge"];
    if (posted.decision.merge) {
      // The review is posted and its checks are next: the Now line says what it waits on.
      await this.#status(step, "status-merge-wait", (at) => ({
        runId,
        agent: "review",
        kind: "phase",
        phase: WAITING_FOR_CHECKS,
        verdict: posted.verdict,
        review: posted.url,
        at,
      }));
      try {
        merge = await this.#merge(pr, runId, step, order);
      } catch (error) {
        // The run is failing: the comment must not say for good that it waits for the checks.
        await this.#status(step, "status-merge-failed", (at) => ({
          runId,
          agent: "review",
          kind: "ended",
          merge: "not merged: the run failed",
          at,
        })).catch(() => {});
        // The queue's entry ends, so its next one starts now rather than on the queue's alarm,
        // and the merge label comes off with it. Best effort, as the review catch above: the
        // alarm settles the entry anyway.
        if (order.queued) {
          await this.#handBackQueue(
            step,
            pr.number,
            null,
            runId,
            { status: "failed" },
            order,
          ).catch(() => {
            // Recorded with the run by the Workflows engine; the queue's alarm settles the entry.
          });
        }
        await logFailure(step, "record-merge-failure", runId, error);
        throw error;
      }
    } else {
      merge = { status: "not-eligible", reason: posted.decision.reason };
    }
    // The run's end, with the verdict it posted, the review's page and what the merge did: the
    // pull request's comment reads "Merged" here, and a merged pull request is written once more.
    // Before the hand-backs, whose failure must not leave the line open.
    await this.#status(step, "status-end", (at) => ({
      runId,
      agent: "review",
      kind: "ended",
      verdict: posted.verdict,
      review: posted.url,
      merge: mergeText(merge),
      at,
    }));
    // A merge by the App sends no webhook the relay forwards (`routeBuildClosed()` never sees it).
    if (merge.status === "merged") {
      await this.#handBack(step, "hand-back-merge", pr, runId);
      await this.#wakeBoards(step, pr, runId);
    }
    // What GitHub reported of the merge, never what the merge call returned: the queue's head
    // moves on to its next entry on it.
    if (order.queued) await this.#handBackQueue(step, pr.number, pr.headSha, runId, merge, order);
    await step.do("finish", async () => {
      log("run-end", { runId, status: "reviewed", verdict: posted.verdict, merge });
    });
    const result: ReviewResult = {
      status: "reviewed",
      verdict: posted.verdict,
      review: posted.url,
      merge,
    };
    await step.reportComplete(result);
    return result;
  }

  /**
   * One review turn, `step.prompt` step `name`: its report, or `SANDBOX_LOST` when an agent tool
   * found the sandbox gone during the turn (`sandboxLost()`, read in `<name>-sandbox` as the build
   * reads it), whatever the model reported or the turn threw. Whether the report's assessment says
   * anything is the caller's to judge (`credibleAssessment()`).
   *
   * The turn goes through `promptReportAgain()`, so a report `reviewSchema` refuses, or a turn that
   * sent none, is asked for again in the same conversation, at most `REPORT_ASKS` times for the
   * review phase: the review turn and its retry share the phase's `asks`, and `name` is the turn the
   * caller passed, so an ask is `<name>-ask-<n>` (`report-again.ts`). A lost sandbox makes no ask
   * worth its turn: the hook reads it in a step of its own, `<name>-sandbox-ask-<n>`, one per ask,
   * and the turn's error goes to the existing retry as it came.
   *
   * `<name>-sandbox` still runs once, after the helper returned or threw, and still outranks both:
   * a turn whose sandbox is gone is `SANDBOX_LOST` whatever it reported or threw. Any other failure
   * is thrown as it came, once the phase's asks are spent.
   */
  async #reviewTurn(
    step: ThinkWorkflowStep,
    runId: string,
    name: string,
    prompt: string,
    asks: ReportAsks,
  ): Promise<Review | typeof SANDBOX_LOST> {
    const lost = (stepName: string) =>
      step.do(stepName, async () => {
        const gone = await this.agent.sandboxLost();
        if (gone) log("turn-sandbox-lost", { runId, step: name }, "error");
        return gone;
      });
    let report: Review;
    try {
      report = await promptReportAgain(
        step,
        this.agent,
        runId,
        name,
        { prompt, output: reviewSchema, timeout: "60 minutes" },
        asks,
        // The step the hook reads is named for the ask it would stop, so a replay reads the same.
        () => lost(`${name}-sandbox-ask-${asks.asked + 1}`),
      );
    } catch (error) {
      if (await lost(`${name}-sandbox`)) return SANDBOX_LOST;
      throw error;
    }
    return (await lost(`${name}-sandbox`)) ? SANDBOX_LOST : report;
  }

  async #review(trigger: Trigger, runId: string, step: ThinkWorkflowStep): Promise<Reviewed> {
    const repo = this.#repository;

    const loaded = await step.do("load-pr", GITHUB_RETRY, async () => {
      log("run-start", { runId, repo, trigger });
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const loaded = await loadPullRequest(github, this.#repo, trigger, ownLogins, (headSha) =>
        this.agent.rebase(headSha),
      );
      if ("skip" in loaded) {
        log("run-end", { runId, status: "skipped", reason: loaded.skip });
        return loaded;
      }
      log("pr-loaded", {
        runId,
        pr: loaded.pr.url,
        author: loaded.pr.author,
        headSha: loaded.pr.headSha,
        files: loaded.pr.files.length,
        eligibility: loaded.pr.eligibility,
      });
      return loaded;
    });
    if ("skip" in loaded) return { done: { status: "skipped", reason: loaded.skip } };
    const { pr } = loaded;

    // The pull request's status comment (t06): this run's boundaries are what it shows, and its
    // start replaces the queue's `Review queued` line. Only a pull request the App opened itself
    // has one; a person's gets none (Q9 a).
    if (pr.ownPullRequest) {
      this.#statusPull = pr.number;
      await this.#status(step, "status-started", (at) => ({
        runId,
        agent: "review",
        kind: "started",
        at,
      }));
    }

    // Each run reviews afresh. A step, so a replay never clears a prompt already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());

    const prepare = (name: string) =>
      step.do(name, PREPARE_STEP, async () => {
        try {
          const prepared = await prepareSandbox(this.agent, this.#creds, repo, runId, {
            history: true,
            pullRequest: { number: pr.number, sha: pr.headSha },
          });
          return { moved: false as const, ...prepared };
        } catch (error) {
          // Someone pushed since load-pr; the push's own run reviews the new head.
          if (error instanceof Error && /is now at/.test(error.message)) {
            log("run-end", { runId, status: "superseded", reason: error.message });
            return { moved: true as const, reason: error.message };
          }
          throw error;
        }
      });
    const prepared = await prepare("prepare");
    if (prepared.moved) return { done: { status: "superseded", reason: prepared.reason } };

    // The reviewer's skills at the base commit, through the API: the pull request must not be able
    // to rewrite the skill it is reviewed by, or the extras the review may load, and its code has
    // already run in the sandbox (`vp install`). The bodies go into the agent's own store inside
    // this step, so no later step carries them and the log keeps only names and sizes.
    const skills = await step.do("read-skills", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const read = await readSkillsAt(
        github,
        this.#repo,
        prepared.baseSha,
        runId,
        "review",
        SKILL_PATH,
      );
      await this.agent.storeSkills(runId, "review", read.skills);
      await storeGuidesAt(this.agent, github, this.#repo, prepared.baseSha, runId);
      log("skill", {
        runId,
        path: SKILL_PATH,
        at: prepared.baseSha,
        chars: read.core.text.length,
        source: read.core.source,
        extras: read.names.length,
      });
      return { core: read.core.text };
    });

    // The verdict recorded on the head the round started from, from the review agent's own
    // Durable Object, never from comment text: a review's or writer's fix round commits its change
    // on top of the head the scheduler recorded (`fix.head`), so it is the reviewed commit's
    // parent. Never the newest recorded verdict, so a push between the round and its review does
    // not mix two reviews. A verdict with no findings gives the re-review nothing to judge.
    const previous = await step.do(
      "read-previous-verdict",
      GITHUB_RETRY,
      async (): Promise<PreviousReview | null> => {
        if (!this.#planned(pr)) return null;
        const { github } = await connectApp(this.#creds, this.#repo);
        const { data } = await github.rest.repos.getCommit({ ...this.#repo, ref: pr.headSha });
        const head = data.parents[0]?.sha;
        if (!head) return null;
        const recorded = await this.agent.verdict(head);
        const findings = recorded?.fix?.findings ?? [];
        if (!recorded || findings.length === 0) {
          log("re-review-none", { runId, head, verdict: recorded?.verdict ?? null });
          return null;
        }
        log("re-review", { runId, head, reviewRun: recorded.runId, findings: findings.length });
        return { head, runId: recorded.runId, findings };
      },
    );

    // A build pull request's approved task, from its plan board through the API: the spec the
    // review checks the change against, since the pull request's body no longer restates it. It
    // decides nothing (the merge reads the board again), so a board it cannot read reviews without.
    const task = await step
      .do("read-task", GITHUB_RETRY, async (): Promise<ReviewTask | null> => {
        const planned = this.#planned(pr);
        if (!planned) return null;
        const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
        const task = await readReviewTask(github, this.#repo, planned, ownLogins);
        log("review-task", { runId, ...planned, found: task !== null });
        return task;
      })
      .catch(async (error: unknown) => {
        await step
          .do("read-task-failed", async () => {
            log("review-task-failed", { runId, ...describeError(error) }, "warn");
          })
          .catch(() => {});
        return null;
      });

    // A turn whose sandbox stopped mid-way read a workspace that was gone, and a turn whose report
    // has no usable assessment (`credibleAssessment()`) has judged nothing: neither report is ever
    // posted. A report the schema refused, or a turn that sent none, was already asked for again in
    // its own conversation (`#reviewTurn()`), and what comes back is judged here like any report.
    // The turn runs again, from a fresh conversation, in a fresh sandbox at the same head, up to
    // `REVIEW_TURN_RETRIES` times; then the run posts a fixed note instead.
    const prompt = reviewPrompt({
      repo,
      baseSha: prepared.baseSha,
      skill: skills.core,
      pr,
      previous,
      task,
    });
    let reported: Review | undefined;
    let why: IncompleteReviewWhy = "sandbox";
    // The phase's asks for a report again: the review turn and its retry share these two
    // (`REPORT_ASKS`, `report-again.ts`), so a retry after a turn that spent both has none.
    const asks: ReportAsks = { asked: 0 };
    for (let retry = 0; reported === undefined; retry++) {
      const name = retry === 0 ? "review" : `review-retry-${retry}`;
      const turn = await this.#reviewTurn(step, runId, name, prompt, asks);
      if (turn !== SANDBOX_LOST && credibleAssessment(turn.summary)) {
        reported = turn;
        break;
      }
      // The run ends with the last turn's reason, and a turn whose sandbox was gone counts as that
      // whatever its report said (`#reviewTurn()`). A dropped report is logged in a step of its
      // own: the run, the turn, its verdict and how many characters its assessment had.
      if (turn === SANDBOX_LOST) {
        why = "sandbox";
      } else {
        why = "assessment";
        const chars = assessmentChars(turn.summary);
        await step.do(`${name}-assessment`, async () => {
          log(
            "turn-assessment-unusable",
            { runId, step: name, verdict: turn.verdict, chars },
            "error",
          );
        });
      }
      if (retry >= REVIEW_TURN_RETRIES) {
        const comment = await step.do("post-incomplete", GITHUB_RETRY, async () => {
          const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
          const url = await upsertMarkedComment(
            github,
            this.#repo,
            pr.number,
            botLogin,
            incompleteMarker(runId),
            renderIncomplete(runId, pr.headSha, trigger.kind === "rebase", why),
          );
          log(
            "review-incomplete",
            { runId, pr: pr.number, headSha: pr.headSha, why, url },
            "error",
          );
          // Reported once, through the one filing helper, after the note: a review that posted
          // nothing is the factory's own failure, so it files in the factory's own repository
          // whatever `agents.self_filing` says. Best effort (§12): an error is logged, and the
          // note stands.
          try {
            const config = await readRepositoryConfig(github, repo, runId);
            const filed = await fileReport({
              env: this.env,
              github,
              botLogin,
              ownLogins,
              report: incompleteReviewReport({
                repo,
                pr: pr.number,
                rev: pr.headSha,
                run: runId,
                why,
              }),
              config,
              caller: { run: runId, step: "post-incomplete" },
              website: websiteUrl(this.env.WEBSITE_URL),
            });
            if (filed.decision !== null) {
              log("review-incomplete-filed", { runId, pr: pr.number, issue: filed.issue });
            }
          } catch (error) {
            log(
              "filing-failed",
              { runId, step: "post-incomplete", ...describeError(error) },
              "warn",
            );
          }
          log("run-end", { runId, status: "incomplete", reason: incompleteReason(why) });
          return url;
        });
        return { done: { status: "incomplete", reason: incompleteReason(why), comment } };
      }
      await step.do(`reset-conversation-${retry + 1}`, () => this.agent.resetConversation());
      // At the same head. The run keeps the first clone's base commit for the skill, the prompt,
      // the comparison and the merge decision, all read through the API: a newer default branch
      // in this clone changes none of them.
      const again = await prepare(`prepare-${retry + 1}`);
      if (again.moved) return { done: { status: "superseded", reason: again.reason } };
    }
    // What the re-review judged, and the review the factory acts on: each previous finding it
    // leaves open is a finding of its own again (`reReviewed()`). Both are pure, so a replay
    // reads the same prompt output and decides the same.
    const judgements = reported.previous ?? [];
    const reReview: ReReview | null = previous ? { ...previous, judgements } : null;
    const review = reReview ? reReviewed(reported, reReview) : reported;
    await step.do("record-review", async () => {
      log("review", { runId, ...reported });
      if (reReview) {
        log("re-review-judged", {
          runId,
          head: reReview.head,
          resolved: judgements.filter((one) => one.state === "resolved").length,
          stillOpen: judgements.filter((one) => one.state === "still-open").length,
          findings: review.findings.length,
        });
      }
    });

    // Its own step, so a comparison GitHub cannot make (a huge diff that errors or times out)
    // ends in "not merged" instead of failing the run before the review is posted. Only the
    // compare API's own HTTP errors do: a token or code failure still fails the run. A server
    // error is retried here, a few times, before it counts: the step's own retries would fail
    // the run instead, and a huge diff keeps failing with a 5xx. A rate limit is waited out for
    // as long as `retry-after` or `x-ratelimit-reset` asks, or thrown to the step's retries.
    const compared = await step.do("compare", GITHUB_RETRY, async (): Promise<Compared> => {
      const { github } = await connectApp(this.#creds, this.#repo);
      let waited = 0;
      // Server errors only: a rate-limit wait is bounded by its budget, not by these attempts.
      let serverErrors = 0;
      for (let attempt = 1; ; attempt++) {
        try {
          const { data: comparison } = await github.rest.repos.compareCommits({
            ...this.#repo,
            // base...head: the changes since their merge base, as the pull request's diff shows.
            base: prepared.baseSha,
            head: pr.headSha,
            per_page: 1,
          });
          return { ...comparedFiles(comparison.files), error: null };
        } catch (error) {
          if (httpStatus(error) === undefined) throw error;
          if (isRateLimited(error)) {
            // Waited out here while the wait fits in the step's timeout; a longer one is thrown
            // to the step's retries, whose backoff runs outside it. Posting the review needs the
            // API too, so reporting "not merged" would not get past the limit either.
            const wait = rateLimitWaitMs(error, Date.now());
            waited += wait;
            if (waited > COMPARE_RATE_LIMIT_BUDGET_MS) throw error;
            log("compare-rate-limited", { runId, attempt, waitMs: wait }, "warn");
            await new Promise((resolve) => setTimeout(resolve, wait));
            continue;
          }
          if (serverErrors + 1 < COMPARE_ATTEMPTS && isTransient(error)) {
            serverErrors++;
            log("compare-retry", { runId, attempt, ...describeError(error) }, "warn");
            await new Promise((resolve) =>
              setTimeout(resolve, COMPARE_RETRY_DELAY_MS * serverErrors),
            );
            continue;
          }
          return { files: [], complete: false, error: describeError(error).message };
        }
      }
    });

    // Its own step, so a retried post-review posts and acts on the decision recorded here.
    const decided = await step.do("merge-decision", GITHUB_RETRY, async (): Promise<Decided> => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return this.#decide(github, pr, prepared.baseSha, compared, review, runId);
    });
    if (decided.status === "superseded") {
      return { done: { status: "superseded", reason: decided.reason } };
    }

    const posted = await step.do("post-review", GITHUB_RETRY, async (): Promise<Posted> => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      return this.#post(github, botLogin, pr, review, decided, runId, reReview);
    });
    if (posted.status === "superseded") {
      return { done: { status: "superseded", reason: posted.reason } };
    }
    if (this.#planned(pr)) {
      // For the scheduler (`Builder.review()`), by the commit reviewed: a later push has no
      // verdict until its own review records one.
      await step.do("record-verdict", async () => {
        await this.agent.recordVerdict(pr.headSha, {
          verdict: posted.verdict,
          runId,
          // From the review run's own output, never from comment text on GitHub, with the
          // review comment each finding was posted as, so the next round can answer it.
          fix: fixFindings(review, posted.comments),
          // Also from the run's own output: what the scheduler counts by severity.
          counts: findingCounts(review),
          // How it judged the verdict on the head its round started from, for the next round.
          ...(reReview
            ? {
                previous: {
                  head: reReview.head,
                  runId: reReview.runId,
                  judgements: [...reReview.judgements],
                },
              }
            : {}),
        });
        log("verdict-recorded", {
          runId,
          headSha: pr.headSha,
          verdict: posted.verdict,
          previous: reReview?.head ?? null,
        });
      });
    }
    // After the verdict, so the record the next round reads is never held up by it: a re-review
    // answers the previous round's comments, best effort, in a step of its own that never fails
    // the run (`#answerPrevious()`).
    if (reReview) {
      await step.do("answer-previous", async () => {
        try {
          const { github } = await connectApp(this.#creds, this.#repo);
          await this.#answerPrevious(github, pr, reReview, runId);
        } catch (error) {
          // Never the run: the verdict, the merge decision and the hand-back stand as they are.
          log("answer-previous-skipped", { runId, ...describeError(error) }, "warn");
        }
      });
    }
    return { pr, posted };
  }

  /**
   * A writer's `/fix` comment on a build pull request (`src/fix-command.ts`). The comment names
   * no head ref, so this run finds the direction issue by the pull request's build branch
   * (`#planned()`), reads the pull request and the comment live, and hands the request to the
   * issue's plan agent as a `fix-request` advance: the scheduler reads the comment again and
   * decides whether a round starts, within the task's rounds and its area. This run starts
   * nothing, starts no sandbox and prompts no model. A request that no longer stands is answered
   * on the pull request in a fixed phrase; a pull request that is not the factory's build pull
   * request is left alone, since a person may write `/fix` anywhere.
   */
  async #fixCommand(trigger: Trigger, runId: string, step: ThinkWorkflowStep): Promise<Done> {
    const loaded = await step.do("load-fix-request", GITHUB_RETRY, async (): Promise<FixLoaded> => {
      log("run-start", { runId, repo: this.#repository, trigger });
      const comment = trigger.comment;
      if (comment === undefined) {
        log("run-end", { runId, status: "skipped", reason: "the run names no /fix comment" });
        return { skip: "the run names no /fix comment" };
      }
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const { data: pr } = await github.rest.pulls.get({ ...this.#repo, pull_number: trigger.pr });
      // The App's own pull request (the current App's or a former one's), from a build branch in
      // this repository: a person's or a fork's pull request builds no planned task, and the
      // scheduler would refuse it anyway.
      const planned = parseBuildBranch(pr.head.ref);
      const own = isOwnLogin(ownLogins, pr.user.login);
      const sameRepo = pr.head.repo?.full_name.toLowerCase() === this.#repository.toLowerCase();
      // As `#planned()`: an advance only reaches a plan agent that works on this repository.
      const plansHere = this.#plansHere;
      if (!plansHere || pr.state !== "open" || !planned || !own || !sameRepo) {
        const skip = !plansHere
          ? "the plan agent does not work on this repository"
          : pr.state !== "open"
            ? "the pull request is closed"
            : "not the factory's build pull request";
        log("run-end", { runId, status: "skipped", reason: skip });
        return { skip };
      }
      // Live, by id: the payload's copy may have been deleted or edited since it was delivered.
      const refusal = await fixCommandProblem(github, this.#repo, pr.number, comment);
      log("fix-request-loaded", {
        runId,
        pr: pr.number,
        issue: planned.issue,
        task: planned.task,
        refusal,
      });
      return { issue: planned.issue, task: planned.task, pr: pr.number, comment, refusal };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };

    // A request that no longer stands starts nothing and is answered here, in a fixed phrase:
    // never the writer's words, and never a login. The marker makes a retried step update its
    // own answer instead of posting another.
    const refusal = loaded.refusal;
    if (refusal !== null) {
      const url = await step.do("answer-fix-refusal", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        const marker = fixMarker(runId);
        const answer = await upsertMarkedComment(
          github,
          this.#repo,
          loaded.pr,
          botLogin,
          marker,
          [marker, fixRefusalBody(refusal)].join("\n\n"),
        );
        log("fix-request-answered", { runId, pr: loaded.pr, refusal, comment: answer });
        return answer;
      });
      return {
        status: "fix",
        outcome: "answered",
        reason: `answered (${url}): ${fixRefusalReason(refusal)}`,
      };
    }

    // Named after this run, so a retried step hands the same advance over instead of starting
    // another: the plan agent's queue drops a repeat as a duplicate.
    const advance: PlanTrigger = {
      issue: loaded.issue,
      kind: "advance",
      reason: "fix-request",
      sender: trigger.commenter,
      comment: loaded.comment,
      pr: loaded.pr,
      deliveryId: `${runId}-fix`,
    };
    await step.do("hand-fix-request", GITHUB_RETRY, async () => {
      const result = await (
        await planAgent(this.env, this.#repository, loaded.issue)
      ).enqueue(advance);
      log("advance-requested", { runId, trigger: advance, ...result });
      // Inside the step, as every log is: code outside steps reruns on every replay, so a log
      // there would be recorded again.
      log("fix-request-routed", {
        runId,
        pr: loaded.pr,
        issue: loaded.issue,
        task: loaded.task,
      });
    });
    return {
      status: "fix",
      outcome: "routed",
      reason: `handed to #${loaded.issue} ${loaded.task}`,
    };
  }

  /**
   * The plan board issue and task of a build pull request (`factory/build-<n>-<task id>`), or null.
   * Only when the plan agent works on this repository; whose pull request it is does not matter,
   * since an advance only makes the scheduler read GitHub again.
   */
  #planned(pr: PullRequestContext): { issue: number; task: string } | null {
    if (!this.#plansHere) return null;
    return parseBuildBranch(pr.headRef);
  }

  /**
   * The pull request's status owner (`StatusOwner`): `this.agent` is the reader of the state the
   * owner keeps (`statusState()`), and the step's own client makes the GitHub calls. The client and
   * the credentials stay in the step; the agent never writes to GitHub.
   */
  #statusOwner(
    github: Octokit,
    ownLogins: OwnLogins,
    botLogin: string,
    pr: number,
    open: boolean,
  ): StatusOwner {
    return new StatusOwner(
      this.agent,
      { kind: "pull-request", repo: this.#repository, number: pr },
      githubStatusComments(github, this.#repo, pr),
      ownLogins,
      botLogin,
      open,
    );
  }

  /**
   * Records one boundary of this run in the pull request's owner, in the step `name`, and writes its
   * status comment: the comment and the advance both write it, so everything it shows is kept in
   * the owner's state, never passed by one writer. Only a pull request the App opened itself has
   * one, so a person's writes nothing (Q9 a). Best effort: the record and the write are logged and
   * never fail the review, whose own work stands.
   */
  async #status(
    step: ThinkWorkflowStep,
    name: string,
    event: (at: string) => StatusEvent,
  ): Promise<void> {
    const pr = this.#statusPull;
    if (pr === null) return;
    await step
      .do(name, STATUS_WRITE, async () => {
        const boundary = event(new Date().toISOString());
        try {
          await this.agent.recordStatusEvent(boundary);
        } catch (error) {
          log(
            "pr-status-record-failed",
            { runId: boundary.runId, ...describeError(error) },
            "warn",
          );
          return;
        }
        try {
          const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
          // Read live, so a merged pull request's last write minimizes nothing.
          const { data: current } = await github.rest.pulls.get({ ...this.#repo, pull_number: pr });
          const owner = this.#statusOwner(
            github,
            ownLogins,
            botLogin,
            pr,
            current.state === "open",
          );
          const written = await owner.writeStatusComment({
            status: null,
            website: websiteUrl(this.env.WEBSITE_URL),
          });
          log("pr-status-written", { pr, id: written.id, writes: written.writes });
        } catch (error) {
          log("pr-status-skipped", { pr, ...describeError(error) }, "warn");
        }
      })
      .catch((error: unknown) => {
        log("pr-status-timeout", { ...describeError(error) }, "warn");
      });
  }

  /**
   * Ends the queue's `Review queued` line of a run that ended before it recorded a start: the pull
   * request was closed, drafted or labeled `review: skip` while the review waited, or could not be
   * loaded. Only a line the queue recorded, so a run that never waited (anyone's `/review` on an
   * idle queue) records and writes nothing, and only an open pull request the App opened itself is
   * written. A `/fix` starts no review and has no such line.
   */
  async #endWait(step: ThinkWorkflowStep, trigger: Trigger, runId: string): Promise<void> {
    if (this.#statusPull !== null || trigger.kind === "fix-command") return;
    await step
      .do("status-end-wait", STATUS_WRITE, async () => {
        try {
          const { runs } = await this.agent.statusState();
          if (!runs.some((run) => run.runId === runId && !run.ended)) return;
          const at = new Date().toISOString();
          await this.agent.recordStatusEvent({ runId, agent: "review", kind: "ended", at });
          const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
          const pr = trigger.pr;
          const { data: current } = await github.rest.pulls.get({ ...this.#repo, pull_number: pr });
          if (current.state !== "open" || !factoryPullRequest(current, ownLogins)) return;
          const owner = this.#statusOwner(github, ownLogins, botLogin, pr, true);
          const website = websiteUrl(this.env.WEBSITE_URL);
          const written = await owner.writeStatusComment({ status: null, website });
          log("pr-status-written", { pr, id: written.id, writes: written.writes });
        } catch (error) {
          log("pr-status-skipped", { pr: trigger.pr, ...describeError(error) }, "warn");
        }
      })
      .catch((error: unknown) => {
        log("pr-status-timeout", { ...describeError(error) }, "warn");
      });
  }

  /**
   * Hands a build pull request's board back to the scheduler: an `advance` on its issue's plan
   * agent, named after this run and step, so a retried step finds its advance instead of starting
   * another. Best effort: the next advance reads the same.
   */
  async #handBack(
    step: ThinkWorkflowStep,
    name: "hand-back-review" | "hand-back-merge",
    pr: PullRequestContext,
    runId: string,
  ): Promise<void> {
    const planned = this.#planned(pr);
    if (!planned) return;
    await step
      .do(name, GITHUB_RETRY, async () => {
        const advance: PlanTrigger =
          name === "hand-back-merge"
            ? {
                issue: planned.issue,
                kind: "advance",
                reason: "pr-closed",
                pr: pr.number,
                deliveryId: `${runId}-merged`,
              }
            : { issue: planned.issue, kind: "advance", reason: "review", deliveryId: runId };
        const result = await (
          await planAgent(this.env, this.#repository, planned.issue)
        ).enqueue(advance);
        log("advance-requested", { runId, trigger: advance, ...result });
      })
      .catch(() => {
        // The step's own error is recorded with the run; the next advance reads the same.
      });
  }

  /**
   * Wakes every open approved board after a merge the relay never forwards: the fan-out
   * `src/index.ts` runs for a delivery (`fanOutMerged()`), for a pull request merged into the plan
   * repository's default branch, named after this run so a replay starts no second advance. Best
   * effort, as `#handBack()` is: a failed wake never fails the run, and the boards' next advance
   * reads the same.
   */
  async #wakeBoards(step: ThinkWorkflowStep, pr: PullRequestContext, runId: string): Promise<void> {
    if (!this.#plansHere) return;
    await step
      // No retries: a wake that fails is logged with the run, and every board's own next advance
      // reads the default branch again.
      .do("wake-boards", async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        // The default branch as it is now, never the payload's or the review's read of it.
        const { data } = await github.rest.repos.get({ ...this.#repo });
        if (pr.baseRef !== data.default_branch) return;
        const result = await fanOutMerged({
          github,
          repo: this.#repository,
          merged: { number: pr.number, headRef: pr.headRef, body: pr.body },
          deliveryId: `${runId}-merged`,
          wake: async (trigger) =>
            (await planAgent(this.env, this.#repository, trigger.issue)).enqueueIfIdle(trigger),
        });
        log("plan-fan-out", { runId, pr: pr.number, ...result });
      })
      .catch(() => {
        // The step's own error is recorded with the run; the boards' next advance reads the same.
      });
  }

  /**
   * Hands a `rebase`-triggered run's end back to the rebase queue: what GitHub reported of the
   * merge — `merged`, or out of its queue unmerged — never what the enqueue call returned, so
   * the queue's head moves on to its next entry. An end without a merge takes the merge label
   * off, the writer's instruction being spent (for a `/merge` entry, a label added while it
   * ran), and says why when the run has something to say (`queueEnd()`): the run's own comment, by the marker `#merge` would use. Both are idempotent:
   * a retried removal finds no label, and a retried comment updates its own. The report names the
   * run the queue waits for, which the queue ignores once the entry has ended.
   */
  async #handBackQueue(
    step: ThinkWorkflowStep,
    pr: number,
    headSha: string | null,
    runId: string,
    end: QueueEnded,
    order: MergeOrder,
  ): Promise<void> {
    const { outcome, comment } = queueEnd(end.status);
    // Every entry's: a label added while a `/merge` entry ran was spent with it too.
    if (outcome !== "merged") {
      await step.do("remove-merge-label", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        await removeLabels(github, this.#repo, pr, [MERGE_LABEL]);
        log("merge-label-removed", { runId, pr });
      });
    }
    if (comment && headSha) {
      await step.do("say-not-merged", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        const url = await upsertMarkedComment(
          github,
          this.#repo,
          pr,
          botLogin,
          mergeMarker(runId),
          renderNotMergedComment(
            runId,
            headSha,
            end.reason ?? "",
            end.final ? null : order.byLabel ? "merge-label" : "merge-command",
          ),
        );
        log("queue-not-merged", { runId, pr, reason: end.reason, comment: url });
      });
    }
    await step.do("queue-end", GITHUB_RETRY, async () => {
      await rebaseQueueAgent(this.env, this.#repository).entryDone(pr, outcome, {
        workflow: "review",
        runId,
      });
      log("rebase-queue-end", { runId, pr, outcome });
    });
  }

  /**
   * Decides whether to merge, from the paths the reviewed commit changes against the base
   * commit the review read. A list GitHub may have cut short, or could not make, never merges.
   */
  async #decide(
    github: Octokit,
    pr: PullRequestContext,
    baseSha: string,
    compared: Compared,
    review: Review,
    runId: string,
  ): Promise<Decided> {
    const ref = this.#repo;
    const { files, complete, error } = compared;

    // After listing, so the head, base, draft and label state are no older than the list.
    const { data: current } = await github.rest.pulls.get({ ...ref, pull_number: pr.number });
    const moved = movedReason(current, pr.headSha);
    if (moved) {
      log("run-end", { runId, status: "superseded", reason: moved });
      return { status: "superseded", reason: moved };
    }

    const verdict = effectiveVerdict(review);
    // A planned task must also obey the repository's policy, read from the base
    // commit like the skill, so the pull request cannot change the rules it is merged under; a
    // planned task also its approved board, read against that policy, which names the kind it
    // merges under (`mergeKind()`): the weekly upgrade's board gives its pull request the bump
    // checks.
    const paths = changedPaths(files);
    const own = mergeKind(pr.eligibility);
    const policy = own ? await readPolicyFile(github, ref, baseSha, runId) : null;
    const plannedTask =
      pr.eligibility.eligible && pr.eligibility.as === "planned-task" && policy
        ? await this.#readTask(github, { ...pr.eligibility, pr: pr.number }, policy)
        : null;
    const kind = mergeKind(pr.eligibility, plannedTask?.ok === true ? plannedTask : null);
    const links = own ? await nonFilePaths(github, ref, [pr.headSha, baseSha], paths) : null;
    // The import check's evidence, read at the reviewed head and at the base commit the review
    // compared against, so the diff is the one the review read.
    const imports =
      policy?.ok === true
        ? await this.#importEvidence(github, policy.policy, files, pr.headSha, baseSha, runId)
        : null;
    // The weekly upgrade's own checks read each checked file at the same two commits.
    const bump =
      kind === "bump-deps" && policy?.ok === true
        ? await this.#bumpEvidence(github, paths, pr.headSha, baseSha, runId)
        : null;
    const decision = mergeDecision({
      verdict,
      eligibility: pr.eligibility,
      paths,
      complete,
      compareError: error,
      draft: current.draft ?? false,
      skipped: hasLabel(labelNames(current.labels), SKIP_LABEL),
      policy,
      links,
      fileCount: { listed: files.length, changed: current.changed_files },
      // No run starts for a retarget, so the decision posted with this review says it.
      retargetedTo: current.base.ref === pr.baseRef ? null : current.base.ref,
      plannedTask,
      imports,
      bump,
    });
    log("merge-decision", { runId, files: files.length, complete, compareError: error, decision });
    return { status: "decided", verdict, decision };
  }

  /** The planned task's entry on its approved board, read live against `policy`. */
  async #readTask(
    github: Octokit,
    planned: Parameters<typeof readPlannedTask>[3],
    policy: Parameters<typeof readPlannedTask>[4],
  ): Promise<PlannedTask> {
    const { ownLogins } = await connectApp(this.#creds, this.#repo);
    return readPlannedTask(github, this.#repo, this.#repository, planned, policy, ownLogins);
  }

  /** Why the reviewed commit is no longer the pull request's head, or null. */
  async #moved(github: Octokit, number: number, headSha: string): Promise<string | null> {
    const { data: current } = await github.rest.pulls.get({ ...this.#repo, pull_number: number });
    return movedReason(current, headSha);
  }

  /**
   * Posts the review on the commit that was reviewed, with the decision `#decide` recorded in
   * its body, and the review comment each finding was posted as. A retry that finds the review
   * already posted reads those comments back and returns that same decision.
   */
  async #post(
    github: Octokit,
    botLogin: string,
    pr: PullRequestContext,
    review: Review,
    decided: Extract<Decided, { status: "decided" }>,
    runId: string,
    /** The verdict the re-review read and how it judged it; null for a first review. */
    previous: ReReview | null = null,
  ): Promise<Posted> {
    const ref = this.#repo;
    const { verdict, decision } = decided;
    const counts = findingCounts(review);
    const marker = reviewMarker(runId);
    const existing = (
      await github.paginate(github.rest.pulls.listReviews, {
        ...ref,
        pull_number: pr.number,
        per_page: 100,
      })
    ).find((r) => r.user?.login === botLogin && r.body?.includes(marker));
    if (existing) {
      const placed = placeFindings(
        review.findings,
        await this.#commentable(github, pr.number),
        this.#repository,
        pr.headSha,
      );
      const comments = await this.#commentIds(
        github,
        pr.number,
        existing.id,
        placed.placed,
        review.findings.length,
      );
      log("review-posted", {
        runId,
        url: existing.html_url,
        retried: true,
        decision,
        ...counts,
      });
      return { status: "posted", url: existing.html_url, verdict, decision, comments };
    }

    const moved = await this.#moved(github, pr.number, pr.headSha);
    if (moved) {
      log("run-end", { runId, status: "superseded", reason: moved });
      return { status: "superseded", reason: moved };
    }

    const placed = placeFindings(
      review.findings,
      await this.#commentable(github, pr.number),
      this.#repository,
      pr.headSha,
    );
    const event = reviewEvent(verdict, pr.ownPullRequest);
    const create = async (inline: boolean) => {
      const comments = inline ? placed.inline : [];
      const general = inline ? placed.general : review.findings;
      const body = renderReviewBody({
        runId,
        repo: this.#repository,
        headSha: pr.headSha,
        verdict,
        review,
        general,
        decision,
        previous,
      });
      const { data } = await github.rest.pulls.createReview({
        ...ref,
        pull_number: pr.number,
        commit_id: pr.headSha,
        event,
        body,
        comments,
      });
      return { id: data.id, url: data.html_url, inline: comments.length };
    };
    let created: { id: number; url: string; inline: number };
    try {
      created = await create(true);
    } catch (error) {
      // GitHub rejects the whole review if one inline comment does not fit the diff. The retry
      // puts every finding in the body, so the review has no comments of its own to answer.
      if (httpStatus(error) !== 422) throw error;
      log("review-inline-rejected", { runId, ...describeError(error) }, "warn");
      created = await create(false);
    }
    const comments = await this.#commentIds(
      github,
      pr.number,
      created.id,
      created.inline === 0 ? [] : placed.placed,
      review.findings.length,
    );
    log("review-posted", {
      runId,
      url: created.url,
      event,
      inline: created.inline,
      decision,
      ...counts,
    });
    return { status: "posted", url: created.url, verdict, decision, comments };
  }

  /** The lines of each changed file the diff shows, for placing findings inline. */
  async #commentable(github: Octokit, number: number): Promise<Map<string, Set<number>>> {
    // Only for placing comments: the merge decision does not depend on this list.
    const files = await github.paginate(github.rest.pulls.listFiles, {
      ...this.#repo,
      pull_number: number,
      per_page: 100,
    });
    return new Map(files.map((file) => [file.filename, diffLines(file.patch ?? "")] as const));
  }

  /**
   * The review comment each finding of `review` was posted as, by its index in its findings:
   * `placed` names the findings the review placed inline, in the order GitHub posted their
   * comments, and `pulls.listCommentsForReview` lists them in that same order, so the ids are
   * matched by posting order alone, never by path and line, which two findings may share. A
   * finding the review kept in its body has none.
   */
  async #commentIds(
    github: Octokit,
    number: number,
    reviewId: number,
    placed: readonly number[],
    findings: number,
  ): Promise<(number | null)[]> {
    const ids: (number | null)[] = Array.from<number | null>({ length: findings }).fill(null);
    if (placed.length === 0) return ids;
    const comments = await github.paginate(github.rest.pulls.listCommentsForReview, {
      ...this.#repo,
      pull_number: number,
      review_id: reviewId,
      per_page: 100,
    });
    // By id, the order GitHub created them in, so a list that came back in another order still
    // lines up with the findings that were placed inline.
    const sorted = comments.map((comment) => comment.id).sort((a, b) => a - b);
    placed.forEach((finding, index) => {
      ids[finding] = sorted[index] ?? null;
    });
    if (sorted.length !== placed.length) {
      log(
        "review-comments-unmatched",
        { reviewId, placed: placed.length, comments: sorted.length },
        "warn",
      );
    }
    return ids;
  }

  /**
   * Answers the previous round's inline comments (`answer.ts`), on a re-review: the thread of
   * each judged previous finding that has a `comment` id gets a reply with the re-review's reason
   * — `Resolved in <head>` for one the round fixed, `Still open` for one it left open (judged, or
   * unjudged and blocking) — and a resolved finding's thread is resolved too. A thread already
   * resolved is left as it is, and a still-open one is never reopened, so a person's resolution
   * stands. The comment ids come from the review agent's own record, never from comment text, and
   * only the answer's own marker is read back from a thread, so a retried step posts no reply
   * twice. Best effort: a deleted comment or thread, a refusal and a rate limit each skip that
   * finding and are logged, and the verdict, the merge decision and the hand-back never change.
   */
  async #answerPrevious(
    github: Octokit,
    pr: PullRequestContext,
    previous: ReReview,
    runId: string,
  ): Promise<void> {
    // Only a finding whose review comment the factory recorded can be answered.
    const judged: { comment: number; state: JudgedFinding["state"]; reason: string }[] = [];
    for (const one of judgedFindings(previous)) {
      if (one.recorded.comment === undefined) continue;
      judged.push({ comment: one.recorded.comment, state: one.state, reason: one.reason });
    }
    if (judged.length === 0) return;
    const threads = await this.#reviewThreads(github, pr.number);
    for (const one of judged) {
      const { comment } = one;
      try {
        const thread = threadOf(threads, comment);
        if (!thread) {
          log(
            "answer-previous-skipped",
            { runId, comment, reason: "no review thread holds the comment" },
            "warn",
          );
          continue;
        }
        const marker = answerMarker(runId, comment);
        const replied = !answered(thread, marker);
        if (replied) {
          await github.rest.pulls.createReplyForReviewComment({
            ...this.#repo,
            pull_number: pr.number,
            comment_id: comment,
            body: renderAnswer({
              runId,
              repo: this.#repository,
              headSha: pr.headSha,
              comment,
              state: one.state,
              reason: one.reason,
            }),
          });
        }
        const resolved = one.state === "resolved" && !thread.isResolved;
        if (resolved) {
          await github.graphql(
            `mutation ($id: ID!) {
              resolveReviewThread(input: { threadId: $id }) {
                thread { id isResolved }
              }
            }`,
            { id: thread.id },
          );
        }
        log("answer-previous", { runId, comment, state: one.state, replied, resolved });
      } catch (error) {
        log("answer-previous-skipped", { runId, comment, reason: answerSkipReason(error) }, "warn");
      }
    }
  }

  /** The pull request's review threads, as the answer step reads them (`answer.ts`). */
  async #reviewThreads(github: Octokit, number: number): Promise<ReviewThread[]> {
    const { data: current } = await github.rest.pulls.get({ ...this.#repo, pull_number: number });
    const { node } = await github.graphql<{
      node: { reviewThreads: { nodes: ReviewThreadNode[] } } | null;
    }>(
      `query ($id: ID!) {
        node(id: $id) {
          ... on PullRequest {
            reviewThreads(first: 100) {
              nodes {
                id
                isResolved
                comments(first: 100) { nodes { databaseId body } }
              }
            }
          }
        }
      }`,
      { id: current.node_id },
    );
    return threadsOf(node?.reviewThreads.nodes ?? []);
  }

  /**
   * Waits for the required checks on the reviewed commit (every check, when the base branch
   * requires none), then squash-merges exactly that commit. Stops when anyone pushes, closes
   * the pull request, retargets it, makes it a draft or labels it `review: skip` first, or, for
   * the merge a writer's merge label ordered, takes that label off (`stopReason()`).
   */
  async #merge(
    pr: PullRequestContext,
    runId: string,
    step: ThinkWorkflowStep,
    order: MergeOrder,
  ): Promise<MergeOutcome> {
    const ref = this.#repo;
    let outcome: MergeOutcome | null = null;
    let lastState: string | null = null;
    let lastCheck: WaitedCheck | undefined;
    let noChecks = 0;
    for (let minute = 1; minute <= MERGE_WAIT_MINUTES && !outcome; minute++) {
      const check = await step.do(`merge-check-${minute}`, GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, ref);
        // A rate-limited read is not retried: this merge check waits, and the next one reads
        // again.
        const rateLimited = (error: unknown) => {
          if (!isRateLimited(error)) throw error;
          log("merge-rate-limited", { runId, minute, ...describeError(error) }, "warn");
          return undefined;
        };
        const current = await github.rest.pulls
          .get({ ...ref, pull_number: pr.number })
          .then(({ data }) => data, rateLimited);
        if (!current) return { state: "wait" as const, mergeableState: null };
        if (current.merged) {
          return { state: "done" as const, outcome: mergedOutcome(current.merge_commit_sha) };
        }
        const end = (status: "not-merged" | "stopped" | "superseded", reason: string) => ({
          state: "done" as const,
          outcome: { status, reason } satisfies MergeOutcome,
        });
        const stop = stopReason(mergeState(current), pr, order);
        if (stop) return end(stop.status, stop.reason);
        const command = await commandStop(github, ref, pr.number, order, runId);
        if (command === "wait") return { state: "wait" as const, mergeableState: null };
        if (command) return end(command.status, command.reason);
        // `unstable` means the required checks passed only if the base branch has some;
        // without them, the merge waits for every check on the reviewed commit.
        const gate = needsCheckGate(current.mergeable_state)
          ? await loadCheckGate(github, ref, current.base.ref, pr.headSha).catch(rateLimited)
          : undefined;
        if (needsCheckGate(current.mergeable_state) && !gate) {
          return { state: "wait" as const, mergeableState: null };
        }
        const readiness = mergeReadiness(current.mergeable_state, gate, noChecks);
        if (readiness.state === "refused") return end("not-merged", readiness.reason);
        if (readiness.state === "ready") return { state: "ready" as const };
        return {
          state: "wait" as const,
          mergeableState: current.mergeable_state,
          check: readiness.check,
          noChecks: readiness.noChecks,
        };
      });
      if (check.state === "done") outcome = check.outcome;
      else if (check.state === "ready") {
        const squashed = await this.#squash(pr, runId, step, order);
        outcome =
          squashed.status === "queued"
            ? await this.#awaitQueue(pr, squashed.nodeId, runId, step, order)
            : squashed;
      } else {
        // A rate-limited read leaves the last state and check as they were.
        if (check.mergeableState !== null) {
          lastState = check.mergeableState;
          lastCheck = check.check;
        }
        if (check.noChecks) noChecks++;
        if (minute < MERGE_WAIT_MINUTES) await step.sleep(`merge-wait-${minute}`, "1 minute");
      }
    }
    outcome ??= {
      status: "not-merged",
      reason: waitedReason(lastState, MERGE_WAIT_MINUTES, lastCheck),
    };

    // A queue run says why in its hand-back, with a label entry's merge label removal
    // (`#handBackQueue()`).
    if (outcome.status === "not-merged" && !order.queued) {
      const { reason, final = false } = outcome;
      await step.do("report-not-merged", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, ref);
        const url = await upsertMarkedComment(
          github,
          ref,
          pr.number,
          botLogin,
          mergeMarker(runId),
          renderNotMergedComment(runId, pr.headSha, reason, final ? null : "review"),
        );
        log("merge-skipped", { runId, reason, comment: url });
      });
    }
    return outcome;
  }

  /**
   * Waits, at most `QUEUE_WAIT_MINUTES`, for the merge queue to merge the commit the merge step
   * enqueued, so the run reports a merge (and hands a build pull request's board back) only once
   * GitHub has merged it. Each queue check stops as a merge check does (`stopReason()`), and
   * checks the policy again for the App's pull requests; on a stop, a refusal, a timeout or a
   * failure, it takes the pull request out of the queue. The queue's merge is attributed to the
   * App, whose events the relay skips, so nothing else tells the plan agent.
   */
  async #awaitQueue(
    pr: PullRequestContext,
    nodeId: string,
    runId: string,
    step: ThinkWorkflowStep,
    order: MergeOrder,
  ): Promise<MergeOutcome> {
    const ref = this.#repo;
    try {
      let removed = 0;
      for (let minute = 1; minute <= QUEUE_WAIT_MINUTES; minute++) {
        const check = await step.do(
          `queue-check-${minute}`,
          GITHUB_RETRY,
          async (): Promise<MergeOutcome | "removed" | null> => {
            const { github } = await connectApp(this.#creds, ref);
            const current = await github.rest.pulls.get({ ...ref, pull_number: pr.number }).then(
              ({ data }) => data,
              (error: unknown) => {
                if (!isRateLimited(error)) throw error;
                log("merge-rate-limited", { runId, minute, ...describeError(error) }, "warn");
                return undefined;
              },
            );
            if (!current) return null;
            if (current.merged) {
              log("merged", {
                runId,
                pr: pr.url,
                reviewed: pr.headSha,
                commit: current.merge_commit_sha,
              });
              return mergedOutcome(current.merge_commit_sha);
            }
            const command = await commandStop(github, ref, pr.number, order, runId);
            if (command === "wait") return null;
            const stop = stopReason(mergeState(current), pr, order) ?? command;
            if (stop) {
              log("merge-stopped", { runId, queue: true, ...stop });
              return leaveQueue(github, nodeId, runId, stop);
            }
            const refused = mergeKind(pr.eligibility)
              ? await this.#policyAtMerge(
                  github,
                  pr,
                  current.base.ref,
                  current.changed_files,
                  runId,
                )
              : null;
            if (refused) return leaveQueue(github, nodeId, runId, refused);
            const progress = queueProgress(await queueState(github, nodeId));
            if (progress.state === "merged") {
              log("merged", { runId, pr: pr.url, reviewed: pr.headSha, commit: progress.sha });
              return mergedOutcome(progress.sha);
            }
            if (progress.state === "removed") {
              log("dequeued-by-github", { runId, confirmed: removed > 0 });
              return "removed";
            }
            return null;
          },
        );
        if (check === "removed" && ++removed >= 2) {
          return { status: "not-merged", reason: QUEUE_REMOVED_REASON };
        }
        if (check !== "removed") removed = 0;
        if (check && check !== "removed") return check;
        await step.sleep(`queue-wait-${minute}`, "1 minute");
      }
      return await step.do("queue-timeout", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, ref);
        return leaveQueue(github, nodeId, runId, {
          status: "not-merged",
          reason: queueTimeoutReason(QUEUE_WAIT_MINUTES),
        });
      });
    } catch (error) {
      // Nothing may merge after the run ends without reporting it: leave the queue, and say why
      // on the pull request. If that fails too, the run fails with the wait's error.
      const fields = describeError(error);
      return await step
        .do("leave-queue", GITHUB_RETRY, async () => {
          log("merge-queue-wait-failed", { runId, ...fields }, "error");
          const { github } = await connectApp(this.#creds, ref);
          return leaveQueue(github, nodeId, runId, {
            status: "not-merged",
            reason:
              "the run failed while it waited for the merge queue, so I removed it from the queue",
          });
        })
        .catch(() => {
          throw error;
        });
    }
  }

  /**
   * What the import check reads for a planned task: every changed file, and the text of each file
   * `importCheckedFiles()` names, through the contents API at the reviewed head `headSha` and at
   * the base commit it merges into. Null when the policy denies no path, so nothing is read, or
   * when a read fails, which the check refuses the merge on.
   */
  async #importEvidence(
    github: Octokit,
    policy: RepoPolicy,
    files: readonly ChangedFile[],
    headSha: string,
    baseSha: string,
    runId: string,
  ): Promise<ImportEvidence | null> {
    if (policy.auto_merge_except["planned-task"].length === 0) return null;
    const ref = this.#repo;
    const checked = new Set(importCheckedFiles(policy, files).map((file) => file.path));
    try {
      const changed: CheckedFile[] = [];
      for (const file of files) {
        changed.push(
          checked.has(file.path)
            ? {
                ...file,
                head: await fileAt(github, ref, file.path, headSha),
                base: await fileAt(github, ref, file.path, baseSha),
              }
            : { ...file, head: null, base: null },
        );
      }
      log("import-check", { runId, head: headSha, base: baseSha, checked: checked.size });
      return { changed };
    } catch (error) {
      // The check fails closed: the decision reads this as evidence it was not given.
      log("import-check-unread", { runId, ...describeError(error) }, "warn");
      return null;
    }
  }

  /**
   * What the bump checks read for the weekly upgrade's pull request: every changed path, and the
   * content of each checked one (`bumpCheckedFiles()`) at the reviewed head `headSha` and at the
   * base commit it merges into, as `BumpFile` holds what the contents API sends. Null when a read
   * fails, which the checks refuse the merge on, without `final`, so another review can read it.
   */
  async #bumpEvidence(
    github: Octokit,
    paths: readonly string[],
    headSha: string,
    baseSha: string,
    runId: string,
  ): Promise<BumpEvidence | null> {
    const ref = this.#repo;
    try {
      const files: BumpFile[] = [];
      for (const path of bumpCheckedFiles(paths)) {
        files.push({
          path,
          head: encodeContent(await fileAt(github, ref, path, headSha)),
          base: encodeContent(await fileAt(github, ref, path, baseSha)),
        });
      }
      log("bump-check", { runId, head: headSha, base: baseSha, checked: files.length });
      return { paths, files };
    } catch (error) {
      // The checks fail closed: the decision reads this as evidence it was not given.
      log("bump-check-unread", { runId, ...describeError(error) }, "warn");
      return null;
    }
  }

  /**
   * `policyRefusal()` for a pull request of the kind it merges under against the policy at the tip
   * of `baseRef` now, `importsDenied()` against the files' imports at the reviewed head, for the
   * weekly upgrade's pull request `bumpRefusal()` against its checked files at the reviewed head
   * and at that newest base, and for a planned task `plannedTaskRefusal()` against its approved
   * board read now under that policy, or null if they allow it.
   */
  async #policyAtMerge(
    github: Octokit,
    pr: PullRequestContext,
    baseRef: string,
    changedFiles: number,
    runId: string,
  ): Promise<MergeOutcome | null> {
    const ref = this.#repo;
    const { data: base } = await github.rest.git.getRef({ ...ref, ref: `heads/${baseRef}` });
    const baseSha = base.object.sha;
    const files = await github.paginate(github.rest.pulls.listFiles, {
      ...ref,
      pull_number: pr.number,
      per_page: 100,
    });
    const changed = files.map(toChangedFile);
    const paths = changedPaths(changed);
    const policy = await readPolicyFile(github, ref, baseSha, runId);
    // The board names the kind the pull request merges under (`mergeKind()`), read before the
    // policy's lists, which name it.
    const plannedTask =
      pr.eligibility.eligible && pr.eligibility.as === "planned-task"
        ? await this.#readTask(github, { ...pr.eligibility, pr: pr.number }, policy)
        : null;
    const kind = mergeKind(pr.eligibility, plannedTask?.ok === true ? plannedTask : null);
    const links = await nonFilePaths(github, ref, [pr.headSha, baseSha], paths);
    const fileCount = { listed: files.length, changed: changedFiles };
    let refused = kind ? policyRefusal({ paths, policy, links, fileCount }, kind) : null;
    if (!refused && policy.ok) {
      // The head is pinned to the one the review read (`pr.headSha`), so the diff is of what it
      // reviewed, against the base branch it is about to merge into.
      const imports = await this.#importEvidence(
        github,
        policy.policy,
        changed,
        pr.headSha,
        baseSha,
        runId,
      );
      refused =
        kind === "bump-deps"
          ? (bumpRefusal(
              policy.policy,
              await this.#bumpEvidence(github, paths, pr.headSha, baseSha, runId),
            ) ?? importsDenied(policy.policy, imports))
          : importsDenied(policy.policy, imports);
    }
    // A bump board's task merges under the bump checks, which replace its area's
    // (`mergeDecision()`); a planned task's area decides, as its board has it.
    if (!refused && kind === "planned-task" && plannedTask) {
      refused = plannedTaskRefusal({ paths, plannedTask });
    }
    if (!refused || refused.merge) return null;
    log("merge-policy-refused", { runId, base: baseSha, reason: refused.reason }, "warn");
    return { status: "not-merged", reason: refused.reason, ...(refused.final && { final: true }) };
  }

  /**
   * Squash-merges the reviewed commit, or, when the base branch requires a merge queue
   * (`loadMergeQueue()`, or a direct merge refused by its rule), adds exactly that commit to the
   * queue, after the same stop and policy checks.
   */
  async #squash(pr: PullRequestContext, runId: string, step: ThinkWorkflowStep, order: MergeOrder) {
    const ref = this.#repo;
    return step.do("merge", GITHUB_RETRY, async (): Promise<Squashed> => {
      const { github } = await connectApp(this.#creds, ref);
      // A retry after a merge that went through, but whose answer was lost.
      const { data: current } = await github.rest.pulls.get({ ...ref, pull_number: pr.number });
      if (current.merged) return mergedOutcome(current.merge_commit_sha);
      // Anything may have changed since the last check; `sha` below only covers a push.
      const command = await commandStop(github, ref, pr.number, order, runId);
      // Read again on the step's retry, as a rate-limited `pulls.get` here is.
      if (command === "wait") throw new Error(`GitHub rate-limited reading the /merge comment`);
      const stop = stopReason(mergeState(current), pr, order) ?? command;
      if (stop) {
        log("merge-stopped", { runId, ...stop });
        return stop;
      }
      if (mergeKind(pr.eligibility)) {
        // The policy (and a planned task's board) may have changed on the default branch while
        // the checks ran: check the pull request against the policy it is about to be merged
        // under.
        const refused = await this.#policyAtMerge(
          github,
          pr,
          current.base.ref,
          current.changed_files,
          runId,
        );
        if (refused) return refused;
      }
      if (await loadMergeQueue(github, ref, current.base.ref)) {
        return enqueue(github, pr, current.node_id, runId);
      }
      try {
        // `sha` makes GitHub refuse if the head is no longer the commit that was reviewed.
        const { data } = await github.rest.pulls.merge({
          ...ref,
          pull_number: pr.number,
          sha: pr.headSha,
          merge_method: "squash",
        });
        log("merged", { runId, pr: pr.url, reviewed: pr.headSha, commit: data.sha });
        return mergedOutcome(data.sha);
      } catch (error) {
        const code = httpStatus(error);
        const message = error instanceof Error ? error.message : String(error);
        // A merge queue the rules did not show: enqueue instead, once.
        if (refusedForMergeQueue(code, message)) {
          log("merge-queue-required", { runId, ...describeError(error) }, "warn");
          return enqueue(github, pr, current.node_id, runId);
        }
        // 405: not mergeable (a rule or check), 409: the head moved, 422: invalid.
        if (code !== 405 && code !== 409 && code !== 422) throw error;
        log("merge-refused", { runId, status: code, ...describeError(error) }, "warn");
        return {
          status: "not-merged",
          reason: `GitHub refused the merge (HTTP ${code}: ${message})`,
        };
      }
    });
  }
}

/** The merge queue state of the pull request with node id `nodeId`. */
async function queueState(github: Octokit, nodeId: string): Promise<QueueState> {
  const { node } = await github.graphql<{
    node: { merged: boolean; mergeCommit: { oid: string } | null; isInMergeQueue: boolean } | null;
  }>(
    `query ($id: ID!) {
      node(id: $id) {
        ... on PullRequest { merged mergeCommit { oid } isInMergeQueue }
      }
    }`,
    { id: nodeId },
  );
  if (!node) throw new Error(`pull request ${nodeId} not found`);
  return {
    merged: node.merged,
    mergeCommit: node.mergeCommit?.oid ?? null,
    isInMergeQueue: node.isInMergeQueue,
  };
}

/**
 * Adds the reviewed commit to the base branch's merge queue. `expectedHeadOid` makes GitHub
 * refuse if the head is no longer that commit, as `sha` does for a direct merge, and a push
 * after it takes the pull request out of the queue. A retry that finds it merged or queued
 * already returns that.
 */
async function enqueue(
  github: Octokit,
  pr: PullRequestContext,
  nodeId: string,
  runId: string,
): Promise<Squashed> {
  const state = await queueState(github, nodeId);
  if (state.merged) return mergedOutcome(state.mergeCommit);
  if (state.isInMergeQueue) {
    log("enqueued", { runId, pr: pr.url, reviewed: pr.headSha, retried: true });
    return { status: "queued", nodeId };
  }
  try {
    await github.graphql(
      `mutation ($id: ID!, $head: GitObjectID!) {
        enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
          mergeQueueEntry { position }
        }
      }`,
      { id: nodeId, head: pr.headSha },
    );
  } catch (error) {
    const refusal = graphqlRefusal(error);
    if (refusal === null) throw error;
    log("merge-refused", { runId, queue: true, ...describeError(error) }, "warn");
    return {
      status: "not-merged",
      reason: `GitHub refused to add it to the merge queue (${refusal})`,
    };
  }
  log("enqueued", { runId, pr: pr.url, reviewed: pr.headSha });
  return { status: "queued", nodeId };
}

/**
 * Takes the pull request out of the merge queue, and returns `outcome`, or the merge if the
 * queue merged it first. Throws while it is still queued, so the step retries.
 */
async function leaveQueue(
  github: Octokit,
  nodeId: string,
  runId: string,
  outcome: MergeOutcome,
): Promise<MergeOutcome> {
  let state = await queueState(github, nodeId);
  if (state.isInMergeQueue) {
    try {
      await github.graphql(
        `mutation ($id: ID!) {
          dequeuePullRequest(input: { id: $id }) { clientMutationId }
        }`,
        { id: nodeId },
      );
      log("dequeued", { runId, reason: outcome.status === "merged" ? null : outcome.reason });
    } catch (error) {
      if (graphqlRefusal(error) === null) throw error;
      log("dequeue-refused", { runId, ...describeError(error) }, "warn");
    }
    state = await queueState(github, nodeId);
    if (state.isInMergeQueue && !state.merged) {
      throw new Error("the pull request is still in the merge queue");
    }
  }
  return state.merged ? mergedOutcome(state.mergeCommit) : outcome;
}

/**
 * The `paths` that are, or were, symbolic links or not files at all, at any of `commits`; null if
 * a tree is too large for GitHub to list, so that every path counts as one. The list-files API
 * gives no modes.
 */
async function nonFilePaths(
  github: Octokit,
  ref: RepoRef,
  commits: readonly string[],
  paths: readonly string[],
): Promise<Set<string> | null> {
  const wanted = new Set(paths);
  const links = new Set<string>();
  for (const commit of commits) {
    const { data } = await github.rest.git.getTree({ ...ref, tree_sha: commit, recursive: "1" });
    if (data.truncated) return null;
    for (const entry of data.tree) {
      if (
        entry.path &&
        wanted.has(entry.path) &&
        entry.mode !== "100644" &&
        entry.mode !== "100755"
      ) {
        links.add(entry.path);
      }
    }
  }
  return links;
}

function mergedOutcome(sha: string | null): MergeOutcome {
  return { status: "merged", sha: sha ?? "" };
}

/** A pull request from the pulls API, as `stopReason()` reads it. */
function mergeState(current: {
  state: string;
  draft?: boolean;
  head: { sha: string };
  base: { ref: string };
  labels: Parameters<typeof labelNames>[0];
}): MergeState {
  return {
    open: current.state === "open",
    headSha: current.head.sha,
    baseRef: current.base.ref,
    draft: current.draft ?? false,
    labels: labelNames(current.labels),
  };
}

/**
 * Why the answer step left a previous finding's comment alone: the comment or its thread is gone
 * (a 404), a GraphQL refusal, a rate limit, or whatever else went wrong. Best effort either way.
 */
function answerSkipReason(error: unknown): string {
  if (httpStatus(error) === 404) return "the comment or its thread is deleted";
  return (
    graphqlRefusal(error) ??
    (isRateLimited(error) ? "GitHub rate-limited it" : describeError(error).message)
  );
}

/**
 * `text` as base64, the way the contents API sends a file and `BumpFile` holds it, so the bump
 * checks decode it with `decodeManifest()` exactly as they do what the API sends. `fileAt()`
 * decodes the text, so a byte order mark is already gone here; the build's own bump check refuses
 * one before it opens the pull request (`bumpChangeRefusal()` in `src/build/bump.ts`).
 */
function encodeContent(text: string | null): string | null {
  if (text === null) return null;
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Why the reviewed commit no longer stands for the pull request: closed, or pushed to. */
function movedReason(current: { state: string; head: { sha: string } }, headSha: string) {
  if (current.state !== "open") return "it was closed";
  if (current.head.sha !== headSha) return "someone pushed to it";
  return null;
}

/**
 * For a merge a writer's `/merge` comment ordered (`order.command`): a stop when the comment no
 * longer stands — deleted, edited, or its author can no longer push — read live, as the label's
 * withdrawal is read from the pull request in `stopReason()`. `wait` when GitHub rate-limited
 * the read, which the merge checks wait out rather than retry.
 */
async function commandStop(
  github: Octokit,
  ref: RepoRef,
  pr: number,
  order: MergeOrder,
  runId: string,
): Promise<MergeStop | "wait" | null> {
  if (order.command === undefined) return null;
  let problem: string | null;
  try {
    problem = await mergeCommandProblem(github, ref, pr, order.command);
  } catch (error) {
    if (!isRateLimited(error)) throw error;
    log("merge-rate-limited", { runId, read: "merge-command", ...describeError(error) }, "warn");
    return "wait";
  }
  return problem ? { status: "stopped", reason: problem } : null;
}

/** Logs the end of a run that is failing, inside a step so a replay does not repeat it. */
async function logFailure(step: ThinkWorkflowStep, name: string, runId: string, error: unknown) {
  const fields = describeError(error);
  await step.do(name, async () => {
    log("run-end", { runId, status: "error", ...fields }, "error");
  });
}
