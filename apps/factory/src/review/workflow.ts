import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import {
  GITHUB_RETRY,
  connectApp,
  createReadToken,
  httpStatus,
  parseRepo,
  upsertMarkedComment,
  type AppCredentials,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import { neutralize } from "../markdown.ts";
import { hasLabel, labelNames } from "../webhook.ts";
import type { ReviewAgent } from "./agent.ts";
import { changedPaths, loadPullRequest, type PullRequestContext } from "./pr.ts";
import { SKILL_PATH, reviewPrompt } from "./prompt.ts";
import {
  diffLines,
  effectiveVerdict,
  mergeDecision,
  placeFindings,
  renderReviewBody,
  reviewEvent,
  reviewMarker,
  reviewSchema,
  type MergeDecision,
  type Review,
  type Verdict,
} from "./report.ts";
import { SKIP_LABEL, type Trigger } from "./webhook.ts";

/** How long a run waits for the required checks before it gives up on merging. */
const MERGE_WAIT_MINUTES = 30;

export type MergeOutcome =
  | { status: "merged"; sha: string }
  /** Something stopped the merge; the run says why on the pull request. */
  | { status: "not-merged"; reason: string }
  /** Someone pushed, closed it, made it a draft or labeled it `review: skip`: no comment. */
  | { status: "stopped"; reason: string };

export type ReviewResult =
  | { status: "skipped"; reason: string }
  | { status: "superseded"; reason: string }
  | {
      status: "reviewed";
      verdict: Verdict;
      review: string;
      merge: MergeOutcome | { status: "not-eligible"; reason: string };
    };

type Posted =
  | { status: "superseded"; reason: string }
  | { status: "posted"; url: string; verdict: Verdict; decision: MergeDecision };

/** A run that ended before the merge, or the review it posted. */
type Reviewed =
  | { done: ReviewResult }
  | { pr: PullRequestContext; posted: Extract<Posted, { status: "posted" }> };

/** The workflow's comment when it promised to merge and then did not. */
function mergeMarker(runId: string): string {
  return `<!-- oxc-factory:review-merge run=${runId} -->`;
}

/**
 * One review run on one pull request: review the checked-out head in the sandbox, post the
 * review, and merge when `mergeDecision()` allows it and the required checks pass. The agent
 * never writes to GitHub; every write happens in a step here, from what the agent returned.
 */
export class ReviewWorkflow extends ThinkWorkflow<ReviewAgent, Trigger> {
  get #repo(): RepoRef {
    return parseRepo(this.env.REVIEW_REPO);
  }

  get #creds(): AppCredentials {
    return { appId: this.env.FACTORY_APP_ID, privateKey: this.env.FACTORY_APP_PRIVATE_KEY };
  }

  override async run(
    event: AgentWorkflowEvent<Trigger>,
    step: ThinkWorkflowStep,
  ): Promise<ReviewResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    let reviewed: Reviewed;
    try {
      reviewed = await this.#review(trigger, runId, step);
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
    // After cleanup, so no sandbox waits on the checks, and the next queued run on this pull
    // request never meets this run's sandbox.
    if ("done" in reviewed) {
      await step.reportComplete(reviewed.done);
      return reviewed.done;
    }

    const { pr, posted } = reviewed;
    let merge: Extract<ReviewResult, { status: "reviewed" }>["merge"];
    if (posted.decision.merge) {
      try {
        merge = await this.#merge(pr, runId, step);
      } catch (error) {
        log("run-end", { runId, status: "error", ...describeError(error) }, "error");
        throw error;
      }
    } else {
      merge = { status: "not-eligible", reason: posted.decision.reason };
    }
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

  async #review(trigger: Trigger, runId: string, step: ThinkWorkflowStep): Promise<Reviewed> {
    const repo = this.env.REVIEW_REPO;

    const loaded = await step.do("load-pr", GITHUB_RETRY, async () => {
      log("run-start", { runId, repo, trigger });
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const loaded = await loadPullRequest(github, this.#repo, trigger, botLogin);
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

    // Each run reviews afresh. A step, so a replay never clears a prompt already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());

    const prepared = await step.do(
      "prepare",
      { retries: { limit: 2, delay: "1 minute", backoff: "constant" }, timeout: "20 minutes" },
      // The read-only clone token is created and revoked inside this step and never returned,
      // so it is not stored in workflow state and is dead before the agent runs.
      async () => {
        const read = await createReadToken(this.#creds, this.#repo);
        log("github-app", { runId, app: read.appSlug });
        try {
          const prepared = await this.agent.prepare(repo, runId, read.token, {
            history: true,
            pullRequest: { number: pr.number, sha: pr.headSha },
          });
          log("prepared", { runId, ...prepared });
          return { moved: false as const, ...prepared };
        } catch (error) {
          // Someone pushed since load-pr; the push's own run reviews the new head.
          if (error instanceof Error && /is now at/.test(error.message)) {
            log("run-end", { runId, status: "superseded", reason: error.message });
            return { moved: true as const, reason: error.message };
          }
          throw error;
        } finally {
          await read.revoke().catch((error: unknown) => {
            log("clone-token-revoke-failed", { runId, ...describeError(error) }, "warn");
          });
        }
      },
    );
    if (prepared.moved) return { done: { status: "superseded", reason: prepared.reason } };

    // From the base commit: the pull request must not be able to rewrite its reviewer's skill.
    const skill = await step.do("read-skill", { timeout: "2 minutes" }, async () => {
      const content = await this.agent.readSkill(SKILL_PATH, prepared.baseSha);
      log("skill", { runId, path: SKILL_PATH, at: prepared.baseSha, content });
      return content;
    });

    const review = await step.prompt("review", {
      prompt: reviewPrompt({ repo, baseSha: prepared.baseSha, skill, pr }),
      output: reviewSchema,
      timeout: "60 minutes",
    });
    await step.do("record-review", async () => {
      log("review", { runId, ...review });
    });

    const posted = await step.do("post-review", GITHUB_RETRY, async (): Promise<Posted> => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      return this.#post(github, botLogin, pr, review, runId);
    });
    if (posted.status === "superseded") {
      return { done: { status: "superseded", reason: posted.reason } };
    }
    return { pr, posted };
  }

  /** Posts the review on the commit that was reviewed, with the merge decision in its body. */
  async #post(
    github: Octokit,
    botLogin: string,
    pr: PullRequestContext,
    review: Review,
    runId: string,
  ): Promise<Posted> {
    const ref = this.#repo;
    const { data: current } = await github.rest.pulls.get({ ...ref, pull_number: pr.number });
    if (current.state !== "open" || current.head.sha !== pr.headSha) {
      const reason = current.state !== "open" ? "it was closed" : "someone pushed to it";
      log("run-end", { runId, status: "superseded", reason });
      return { status: "superseded", reason };
    }

    // The diff as GitHub has it now, for the merge decision and for placing comments.
    const files = await github.paginate(github.rest.pulls.listFiles, {
      ...ref,
      pull_number: pr.number,
      per_page: 100,
    });
    const verdict = effectiveVerdict(review);
    const decision = mergeDecision({
      verdict,
      eligibility: pr.eligibility,
      paths: changedPaths(
        files.map((file) => ({
          path: file.filename,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
        })),
      ),
      draft: current.draft ?? false,
      skipped: hasLabel(labelNames(current.labels), SKIP_LABEL),
    });

    const marker = reviewMarker(runId);
    const existing = (
      await github.paginate(github.rest.pulls.listReviews, {
        ...ref,
        pull_number: pr.number,
        per_page: 100,
      })
    ).find((r) => r.user?.login === botLogin && r.body?.includes(marker));
    if (existing) {
      log("review-posted", { runId, url: existing.html_url, retried: true, decision });
      return { status: "posted", url: existing.html_url, verdict, decision };
    }

    const commentable = new Map(
      files.map((file) => [file.filename, diffLines(file.patch ?? "")] as const),
    );
    const event = reviewEvent(verdict, pr.ownPullRequest);
    const create = async (inline: boolean) => {
      const { inline: comments, general } = inline
        ? placeFindings(review.findings, commentable, this.env.REVIEW_REPO, pr.headSha)
        : { inline: [], general: review.findings };
      const body = renderReviewBody({
        runId,
        repo: this.env.REVIEW_REPO,
        headSha: pr.headSha,
        verdict,
        review,
        general,
        decision,
      });
      const { data } = await github.rest.pulls.createReview({
        ...ref,
        pull_number: pr.number,
        commit_id: pr.headSha,
        event,
        body,
        comments,
      });
      return { url: data.html_url, inline: comments.length };
    };
    let created: { url: string; inline: number };
    try {
      created = await create(true);
    } catch (error) {
      // GitHub rejects the whole review if one inline comment does not fit the diff.
      if (httpStatus(error) !== 422) throw error;
      log("review-inline-rejected", { runId, ...describeError(error) }, "warn");
      created = await create(false);
    }
    log("review-posted", { runId, url: created.url, event, inline: created.inline, decision });
    return { status: "posted", url: created.url, verdict, decision };
  }

  /**
   * Waits for the required checks on the reviewed commit, then squash-merges exactly that
   * commit. Stops when anyone pushes, closes the pull request, makes it a draft or labels it
   * `review: skip` first.
   */
  async #merge(
    pr: PullRequestContext,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<MergeOutcome> {
    const ref = this.#repo;
    let outcome: MergeOutcome | null = null;
    for (let minute = 1; minute <= MERGE_WAIT_MINUTES && !outcome; minute++) {
      const check = await step.do(`merge-check-${minute}`, GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, ref);
        const { data: current } = await github.rest.pulls.get({ ...ref, pull_number: pr.number });
        if (current.merged) {
          return { state: "done" as const, outcome: mergedOutcome(current.merge_commit_sha) };
        }
        const end = (status: "not-merged" | "stopped", reason: string) => ({
          state: "done" as const,
          outcome: { status, reason } satisfies MergeOutcome,
        });
        if (current.state !== "open") return end("stopped", "it was closed");
        // The push's own run reviews the new head.
        if (current.head.sha !== pr.headSha) return end("stopped", "someone pushed to it");
        if (current.draft) return end("stopped", "it became a draft");
        if (hasLabel(labelNames(current.labels), SKIP_LABEL)) {
          return end("stopped", `it was labeled ${SKIP_LABEL}`);
        }
        if (current.mergeable_state === "dirty") return end("not-merged", "it has merge conflicts");
        // clean: mergeable, and every required check passed.
        if (current.mergeable_state === "clean") return { state: "ready" as const };
        return { state: "wait" as const, mergeableState: current.mergeable_state };
      });
      if (check.state === "done") outcome = check.outcome;
      else if (check.state === "ready") outcome = await this.#squash(pr, runId, step);
      else if (minute < MERGE_WAIT_MINUTES) await step.sleep(`merge-wait-${minute}`, "1 minute");
    }
    outcome ??= {
      status: "not-merged",
      reason: `the required checks had not passed after ${MERGE_WAIT_MINUTES} minutes`,
    };

    if (outcome.status === "not-merged") {
      const reason = outcome.reason;
      await step.do("report-not-merged", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, ref);
        const url = await upsertMarkedComment(
          github,
          ref,
          pr.number,
          botLogin,
          mergeMarker(runId),
          `${mergeMarker(runId)}\nI approved this at ${pr.headSha.slice(0, 7)} but did not merge it: ${neutralize(reason)}. Comment \`/review\` to try again.`,
        );
        log("merge-skipped", { runId, reason, comment: url });
      });
    }
    return outcome;
  }

  async #squash(pr: PullRequestContext, runId: string, step: ThinkWorkflowStep) {
    const ref = this.#repo;
    return step.do("merge", GITHUB_RETRY, async (): Promise<MergeOutcome> => {
      const { github } = await connectApp(this.#creds, ref);
      // A retry after a merge that went through, but whose answer was lost.
      const { data: current } = await github.rest.pulls.get({ ...ref, pull_number: pr.number });
      if (current.merged) return mergedOutcome(current.merge_commit_sha);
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
        // 405: not mergeable (a rule or check), 409: the head moved, 422: invalid.
        if (code !== 405 && code !== 409 && code !== 422) throw error;
        log("merge-refused", { runId, status: code, ...describeError(error) }, "warn");
        const message = error instanceof Error ? error.message : String(error);
        return {
          status: "not-merged",
          reason: `GitHub refused the merge (HTTP ${code}: ${message})`,
        };
      }
    });
  }
}

function mergedOutcome(sha: string | null): MergeOutcome {
  return { status: "merged", sha: sha ?? "" };
}
