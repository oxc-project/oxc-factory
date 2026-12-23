/**
 * The rebase run: one per queue entry, one pull request at a time. Re-reads the pull request
 * live (the label, the labeler's write access, the head), rebases it onto the default branch's
 * head in a sandbox when it needs one (`mergeable_state` `dirty` or `behind`), verifies the
 * rebase (the skill's command, and the t03 checks: the rebased branch may change only what the
 * pull request's own diff touches, and its conflict resolution may write nothing forbidden),
 * recreates the rebased commits through the Git Data API keeping each author and message, and
 * moves the branch only by compare-and-swap from the head it read, so a newer push ends the
 * run superseded. The head commit carries the trailer naming the run, and the run records the
 * rebase on the review agent before it hands the pull request over, so review refuses to merge
 * the head it did not read as the author's own until a person takes the merge over.
 *
 * The rebase turn's report is asked for again in the same conversation when the schema refuses it
 * or the turn sends none (`promptReportAgain()`, `../report-again.ts`), at most twice, and the run
 * fails as it did before once both asks are spent.
 */
import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { rebaseQueueAgent, reviewAgent } from "../agents.ts";
import { BUMP_DEPS_BRANCH, parseBuildBranch } from "../branches.ts";
import { moveBranch } from "../changes.ts";
import {
  appCredentials,
  connectApp,
  decodeBase64Utf8,
  fileAt,
  hasWriteAccess,
  httpStatus,
  parseRepo,
  removeLabels,
  upsertMarkedComment,
  type AppCredentials,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import type { RepositoryConfig } from "../environment.ts";
import { describeError, log } from "../log.ts";
import { readLabeled } from "../plan/direction.ts";
import { promptReportAgain, type ReportAsks } from "../report-again.ts";
import { changedPaths, toChangedFile } from "../review/merge.ts";
import { LIST_FILES_LIMIT } from "../review/report.ts";
import type { Trigger as ReviewTrigger } from "../review/webhook.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readPolicy,
  readSkillsAt,
  storeGuidesAt,
} from "../steps.ts";
import { truncateHead } from "../tools.ts";
import { hasLabel, labelNames } from "../webhook.ts";
import type { RebaseAgent } from "./agent.ts";
import { commitPlan, recreateCommits, type HistoryCommit } from "./commits.ts";
import { forbiddenResolution, resolutionChanged, subsetViolation, type DiffPaths } from "./diff.ts";
import { mergeCommandProblem } from "./command.ts";
import { isFactoryRebase } from "./marker.ts";
import { rebasePrompt, SKILL_PATH } from "./prompt.ts";
import type { EntryOutcome } from "./queue-decision.ts";
import {
  commentMarker,
  rebaseSchema,
  renderFailedComment,
  renderRebaseComment,
  renderSkippedComment,
  renderSupersededComment,
  type Rebase,
} from "./report.ts";
import { handOverId, MERGE_LABEL, REBASE_SKIP_LABEL, type Trigger } from "./webhook.ts";

/** As much of the pull request's body as the prompt shows; see `review/pr.ts`. */
const MAX_BODY_CHARS = 20_000;

/**
 * How many times load-pr waits, and how long, for GitHub to report the pull request mergeable:
 * GitHub computes it in the background, and `mergeable_state` means nothing until it has.
 */
const MERGEABLE_ATTEMPTS = 10;
const MERGEABLE_WAIT_MS = 5_000;

export type RebaseResult =
  /** The pull request no longer qualified, and the run said so and removed the merge label. */
  | { status: "skipped"; reason: string }
  /** Someone pushed to the branch; the factory moved nothing. */
  | { status: "superseded"; reason: string }
  | { status: "failed"; reason: string }
  /** The rebased head the run pushed, handed to review, and the review run it waits for. */
  | { status: "rebased"; head: string; review: string }
  /** Nothing to rebase: the pull request's own head, handed to review the same way. */
  | { status: "current"; head: string; review: string };

/** The pull request as load-pr reads it, live. */
interface PullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
  author: string;
  /** The head the run read, before any rebase. */
  headSha: string;
  headRef: string;
  baseRef: string;
  /** GitHub's `mergeable_state` once `mergeable` was no longer null. */
  state: string;
}

/** What load-pr found: a pull request to rebase or hand to review, or why the entry ends. */
type Loaded =
  | { status: "skip"; reason: string; headSha: string }
  | { status: "unreadable"; reason: string; headSha: string }
  | { status: "needs"; pr: PullRequest; paths: DiffPaths }
  | { status: "current"; pr: PullRequest };

/** How the run ended, before it reports to the queue. */
type Ended =
  | { status: "skipped" | "superseded" | "failed"; reason: string; headSha: string }
  | { status: "rebased"; head: string; baseRef: string; baseSha: string; report: Rebase }
  | { status: "current"; head: string };

/** What the push step did: moved the branch, or why it did not. */
type Pushed =
  | { status: "superseded"; reason: string }
  | { status: "failed"; reason: string }
  | { status: "pushed"; head: string; commits: number };

/**
 * One rebase run on one pull request, one entry of the repository's rebase queue at a time. The
 * agent never writes to GitHub; every write happens in a step here, from what the agent
 * returned, and the sandbox never sees a token.
 */
export class RebaseWorkflow extends ThinkWorkflow<RebaseAgent, Trigger> {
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
    event: AgentWorkflowEvent<Trigger>,
    step: ThinkWorkflowStep,
  ): Promise<RebaseResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    this.#repository = await this.agent.repository();
    let ended: Ended;
    try {
      ended = await this.#run(trigger, runId, step);
    } catch (error) {
      // The run could not finish: free the queue's entry for it. Idempotent — an entry that
      // already ended, or one now with review, ignores the report — and best effort: the queue's
      // alarm settles the entry even when this step cannot run.
      await step
        .do("queue-run-failed", GITHUB_RETRY, async () => {
          await rebaseQueueAgent(this.env, this.#repository).entryDone(trigger.pr, "failed", {
            workflow: "rebase",
            runId,
          });
        })
        .catch(() => {
          // Recorded with the run by the Workflows engine; the queue's alarm settles the entry.
        });
      await logFailure(step, "record-failure", runId, error);
      throw error;
    } finally {
      await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
    }

    // After cleanup, so the queue's next entry never waits on this run's sandbox: the entry
    // moves on to review, or ends and frees the queue for the next one.
    const result: RebaseResult =
      ended.status === "rebased" || ended.status === "current"
        ? await this.#handOver(trigger, ended, runId, step)
        : await this.#endEntry(trigger.pr, ended, runId, step);
    await step.reportComplete(result);
    return result;
  }

  /**
   * Load the pull request, rebase it when it needs one, and push, saying on the pull request
   * whatever ended the run early. The ends' own steps — freeing the queue's entry, or handing
   * the head over to review — run after cleanup.
   */
  async #run(trigger: Trigger, runId: string, step: ThinkWorkflowStep): Promise<Ended> {
    const repo = this.#repository;

    const loaded = await step.do("load-pr", GITHUB_RETRY, async (): Promise<Loaded> => {
      log("run-start", { runId, repo, trigger });
      const { github } = await connectApp(this.#creds, this.#repo);
      const loaded = await this.#loadPullRequest(github, trigger, runId);
      log("pr-loaded", {
        runId,
        status: loaded.status,
        ...(loaded.status === "needs" || loaded.status === "current"
          ? { pr: loaded.pr.url, headSha: loaded.pr.headSha }
          : {}),
        ...("paths" in loaded ? { files: loaded.paths.paths.length } : {}),
      });
      return loaded;
    });
    if (!("pr" in loaded)) {
      const ended: Ended = {
        status: loaded.status === "skip" ? "skipped" : "failed",
        reason: loaded.reason,
        headSha: loaded.headSha,
      };
      // The merge label came off however the entry ended at load-pr: the pull request enters
      // the queue again only once a writer labels it again, or comments `/merge`. A `/merge`
      // entry takes off a label added while it waited too, which was spent with it.
      if (ended.status === "skipped") await this.#removeLabel(trigger.pr, runId, step);
      await this.#comment(ended, trigger, runId, step);
      return ended;
    }
    const { pr } = loaded;
    if (loaded.status === "current") return { status: "current", head: pr.headSha };

    // Each run rebases afresh. A step, so a replay never clears a prompt already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());

    const prepared = await step.do("prepare", PREPARE_STEP, async () => {
      try {
        const prepared = await prepareSandbox(this.agent, this.#creds, repo, runId, {
          history: true,
          pullRequest: { number: pr.number, sha: pr.headSha },
        });
        return { moved: false as const, ...prepared };
      } catch (error) {
        // Someone pushed since load-pr; the push's own run reviews the new head.
        if (error instanceof Error && /is now at/.test(error.message)) {
          return { moved: true as const, reason: error.message };
        }
        throw error;
      }
    });
    if (prepared.moved) {
      const ended: Ended = { status: "superseded", reason: prepared.reason, headSha: pr.headSha };
      await this.#comment(ended, trigger, runId, step);
      return ended;
    }
    // The repository's config, stored with the environment file prepare read.
    const config = await step.do("read-config", async () => this.agent.repositoryConfig());

    // The rebaser's skills at the default branch's head, through the API: the pull request must
    // not be able to rewrite the skill its conflicts are resolved by, or the extras the rebase may
    // load, and its code has already run in the sandbox (`vp install`). The bodies go into the
    // agent's own store inside this step, so no later step carries them and the log keeps only
    // names and sizes.
    const skills = await step.do("read-skills", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const read = await readSkillsAt(
        github,
        this.#repo,
        prepared.baseSha,
        runId,
        "rebase",
        SKILL_PATH,
      );
      await this.agent.storeSkills(runId, "rebase", read.skills);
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

    // The rebase turn, asked for its report again in the same conversation when the schema
    // refuses the report or the turn sent none: at most twice, from one counter for the phase, so
    // a run fails only once both asks are spent, as it did on the first bad report before.
    const asks: ReportAsks = { asked: 0 };
    const report = await promptReportAgain(
      step,
      this.agent,
      runId,
      "rebase",
      {
        prompt: rebasePrompt({
          repo,
          headSha: pr.headSha,
          baseRef: pr.baseRef,
          baseSha: prepared.baseSha,
          state: pr.state,
          skill: skills.core,
          pr: { number: pr.number, author: pr.author, title: pr.title, body: pr.body },
        }),
        output: rebaseSchema,
        timeout: "60 minutes",
      },
      asks,
    );
    await step.do("record-report", async () => {
      log("rebase", { runId, ...report });
    });

    // The step outlasts the largest check (`MAX_CHECK_MS`, 60 minutes), so a configured check's
    // own time limit is the one that ends it.
    const verified = await step.do("verify", { timeout: "65 minutes" }, async () => {
      return await this.#verify(report, prepared.baseSha, pr, loaded.paths, runId, config.checks);
    });
    if (!verified.ok) {
      const ended: Ended = { status: "failed", reason: verified.reason, headSha: pr.headSha };
      await this.#comment(ended, trigger, runId, step);
      return ended;
    }

    const pushed = await step.do("push", GITHUB_RETRY, async (): Promise<Pushed> => {
      return await this.#push(pr, prepared.baseSha, runId);
    });
    if (pushed.status !== "pushed") {
      const ended: Ended = {
        status: pushed.status,
        reason: pushed.reason,
        headSha: pr.headSha,
      };
      await this.#comment(ended, trigger, runId, step);
      return ended;
    }
    const ended: Ended = {
      status: "rebased",
      head: pushed.head,
      baseRef: pr.baseRef,
      baseSha: prepared.baseSha,
      report,
    };
    await this.#comment(ended, trigger, runId, step);
    return ended;
  }

  /**
   * The pull request live: the merge label still on it, added by someone who can push, the head
   * still in this repository, the base still the default branch, no draft, not bump-deps' or a
   * build branch, not labeled `rebase: skip`. Waits for GitHub to report the pull request
   * mergeable, then reads its own diff's paths, refusing at the cap, for the t03 checks.
   */
  async #loadPullRequest(github: Octokit, trigger: Trigger, runId: string): Promise<Loaded> {
    const ref = this.#repo;
    let { data: pr } = await github.rest.pulls.get({ ...ref, pull_number: trigger.pr });
    const headSha = pr.head.sha;
    const skip = (reason: string): Loaded => ({ status: "skip", reason, headSha });
    if (pr.state !== "open") return skip("it was closed");
    if (pr.draft) return skip("it is a draft");
    const labels = labelNames(pr.labels);
    if (hasLabel(labels, REBASE_SKIP_LABEL)) return skip(`it is labeled ${REBASE_SKIP_LABEL}`);
    if (trigger.kind !== "merge-command" && !hasLabel(labels, MERGE_LABEL)) {
      return skip(`it is no longer labeled ${MERGE_LABEL}`);
    }
    if (pr.head.repo?.full_name.toLowerCase() !== this.#repository.toLowerCase()) {
      return skip(`its head is not in ${this.#repository}`);
    }
    if (pr.base.ref !== pr.base.repo.default_branch) {
      return skip(`it targets ${pr.base.ref}, not ${pr.base.repo.default_branch}`);
    }
    if (pr.head.ref === BUMP_DEPS_BRANCH) {
      return skip("it is bump-deps' pull request, which the factory does not rebase");
    }
    if (parseBuildBranch(pr.head.ref)) {
      return skip(
        `its branch ${pr.head.ref} is a build branch, whose conflicts stay with the scheduler's fix rounds`,
      );
    }
    if (trigger.kind === "merge-command") {
      // The queue checked the commenter live; the run reads the comment again, so a comment
      // deleted or edited since, or a commenter who can no longer push, ends the entry.
      const problem = await mergeCommandProblem(github, ref, pr.number, trigger.commentId);
      if (problem) return skip(problem);
    } else {
      // The queue checked the delivery's sender live; the run reads the pull request's own label
      // events again, so a label someone else re-added since stands or falls by that someone.
      const labeled = await readLabeled(github, ref, pr.number, MERGE_LABEL);
      const labeler = labeled && !labeled.bot && labeled.actor ? labeled.actor : null;
      if (!labeler) {
        return skip(`${MERGE_LABEL} was added by no one the pull request's events name`);
      }
      if (!(await hasWriteAccess(github, ref, labeler))) {
        return skip(`${labeler}, who added ${MERGE_LABEL}, cannot push to the repository`);
      }
    }

    // `mergeable: null` is GitHub still computing; without it, `mergeable_state` says nothing.
    for (let attempt = 1; pr.mergeable === null && attempt < MERGEABLE_ATTEMPTS; attempt++) {
      log("mergeable-unknown", { runId, attempt });
      await new Promise((resolve) => setTimeout(resolve, MERGEABLE_WAIT_MS));
      ({ data: pr } = await github.rest.pulls.get({ ...ref, pull_number: trigger.pr }));
    }
    if (pr.mergeable === null) {
      return {
        status: "unreadable",
        reason: "GitHub did not report whether the pull request can be merged",
        headSha: pr.head.sha,
      };
    }

    // The pull request's own diff, whole: the t03 checks measure the rebase against it, and a
    // list GitHub may have cut short is refused, since the paths it omitted could be exactly
    // the ones to check.
    const files = await github.paginate(github.rest.pulls.listFiles, {
      ...ref,
      pull_number: pr.number,
      per_page: 100,
    });
    if (files.length >= LIST_FILES_LIMIT || files.length !== pr.changed_files) {
      return skip(
        `GitHub listed ${files.length} of the ${pr.changed_files} files it changes, too many for the factory to check a rebase against`,
      );
    }
    const paths: DiffPaths = {
      paths: changedPaths(files.map(toChangedFile)),
      complete: true,
    };
    const loaded: PullRequest = {
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      body: truncateHead(pr.body ?? "", MAX_BODY_CHARS),
      author: pr.user.login,
      headSha: pr.head.sha,
      headRef: pr.head.ref,
      baseRef: pr.base.ref,
      state: pr.mergeable_state ?? "",
    };
    return loaded.state === "dirty" || loaded.state === "behind"
      ? { status: "needs", pr: loaded, paths }
      : { status: "current", pr: loaded };
  }

  /**
   * The factory's own checks on the rebased workspace, beside the skill's command: the head
   * descends from the default head, the branch changes only paths the pull request's own diff
   * touches, the policy at that head is valid (an invalid one fails without retries), and the
   * conflict resolution wrote nothing the factory's floors or the repository's policy forbid.
   */
  async #verify(
    report: Rebase,
    baseSha: string,
    pr: PullRequest,
    paths: DiffPaths,
    runId: string,
    checks: RepositoryConfig["checks"],
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!report.finished) {
      return { ok: false, reason: report.reason.trim() || "it reported no reason." };
    }
    // First, so a diff against another commit is reported as that, not as what it touches.
    if (!(await this.agent.headDescendsFrom(baseSha))) {
      return { ok: false, reason: "the rebase left the workspace off the default branch's head." };
    }
    const entries = await this.agent.changedPaths(baseSha);
    const subset = subsetViolation(
      paths,
      entries.map((entry) => entry.path),
    );
    if (subset) return { ok: false, reason: subset };
    // The rebased side of the resolution check, read once, before the skill's command runs.
    const files = await this.agent.changedFiles(baseSha);
    const rebased = new Map(
      files.map(
        (file) =>
          [
            file.path,
            file.contentBase64 === null ? null : decodeBase64Utf8(file.contentBase64),
          ] as const,
      ),
    );

    // The policy the rebase ran under, read from the default head through the API: the pull
    // request cannot change what its conflicts may resolve into. Invalid: no retry can fix it.
    const { github } = await connectApp(this.#creds, this.#repo);
    const policy = await readPolicy(github, this.#repo, baseSha, runId);

    const result = await this.agent.verify({ checks });
    log(
      "verify",
      { runId, ok: result.ok, command: result.command, log: result.ok ? undefined : result.log },
      result.ok ? "info" : "warn",
    );
    if (!result.ok) {
      return {
        ok: false,
        reason: `\`${result.command}\` failed on the rebased branch in the sandbox.`,
      };
    }

    // The pull request's own head, as the resolution check compares against: each path the
    // rebased branch changes, read through the API, so nothing the sandbox wrote decides it. A
    // fresh client: the check above can run for up to `MAX_CHECK_MS`, longer than the first
    // client's installation token lives, and a client never refreshes its token.
    const { github: reader } = await connectApp(this.#creds, this.#repo);
    const original = new Map<string, string | null>();
    for (const file of files) {
      original.set(file.path, await fileAt(reader, this.#repo, file.path, pr.headSha));
    }
    const forbidden = forbiddenResolution(policy, resolutionChanged(original, rebased));
    if (forbidden.length > 0) {
      log("rebase-forbidden", { runId, paths: forbidden }, "warn");
      return {
        ok: false,
        reason: `its conflict resolution wrote ${forbidden.join(", ")}, which the factory's rebase may not change.`,
      };
    }
    return { ok: true };
  }

  /**
   * Push: read the rebased history and recreate its commits through the Git Data API, the head
   * commit's message ending in the trailer naming the run, then move the branch by
   * compare-and-swap from the head load-pr read — a newer push ends the run superseded. The
   * history and the recreated commits live in this one step, so file contents never land in
   * persisted step output. Records the rebase on the review agent before the branch moves, so a
   * retried step that finds the branch already at its own head knows it by that record, and
   * review knows the head before any hand-over.
   */
  async #push(pr: PullRequest, baseSha: string, runId: string): Promise<Pushed> {
    const history: readonly HistoryCommit[] = await this.agent.commitHistory(baseSha);
    if (history.length === 0) {
      return {
        status: "failed",
        reason: "the rebase produced no commits over the default branch's head.",
      };
    }
    const plan = commitPlan(history, { base: baseSha, runId });
    const { github } = await connectApp(this.#creds, this.#repo);
    const { data: repository } = await github.rest.repos.get(this.#repo);

    // The branch as it is now: still the head load-pr read, this step's own earlier push (a
    // retry), or someone else's push.
    const tip = await branchTip(github, this.#repo, pr.headRef);
    if (tip !== pr.headSha) {
      if (tip !== null && (await this.#isOwnHead(github, pr.number, tip, runId))) {
        log("rebase-pushed", { runId, pr: pr.url, head: tip, retried: true });
        return { status: "pushed", head: tip, commits: history.length };
      }
      return {
        status: "superseded",
        reason: `its branch is at ${tip ?? "nothing"}, not the head the run read (${pr.headSha})`,
      };
    }

    const commits = await recreateCommits(github, this.#repo, plan);
    const head = commits.at(-1);
    if (head === undefined) {
      return { status: "failed", reason: "the Git Data API created no commits for the rebase." };
    }
    // Before the branch moves: a retried step then finds its own head by this record, and
    // review knows the head before any hand-over names it.
    await (await reviewAgent(this.env, this.#repository, pr.number)).recordRebase(head, runId);
    // A failure here (a push in between, or a transient one) retries the step, which reads the
    // branch again: at its own head, or at the head the run read, or at someone else's push.
    await moveBranch(github, {
      repositoryId: repository.node_id,
      branch: pr.headRef,
      from: pr.headSha,
      to: head,
    });
    log("rebase-pushed", {
      runId,
      pr: pr.url,
      from: pr.headSha,
      to: head,
      commits: commits.length,
    });
    return { status: "pushed", head, commits: commits.length };
  }

  /**
   * Whether `tip` is the head this run pushed: its commit's trailer names this run, and the
   * factory's own record on the review agent names this run for exactly that head
   * (`isFactoryRebase`). Neither half alone decides: the trailer is anyone's to write into a
   * commit of their own, and a head no record confirms is not the factory's.
   */
  async #isOwnHead(github: Octokit, pr: number, tip: string, runId: string): Promise<boolean> {
    const { data } = await github.rest.repos.getCommit({ ...this.#repo, ref: tip });
    const recorded = await (await reviewAgent(this.env, this.#repository, pr)).rebase(tip);
    return recorded === runId && isFactoryRebase(data.commit.message, tip, [{ head: tip, runId }]);
  }

  /** The run's comment on the pull request: the rebased report, or why the entry ended. */
  async #comment(
    ended: Ended,
    trigger: Trigger,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<void> {
    if (ended.status === "current") return;
    const pr = trigger.pr;
    await step.do("comment", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const input = {
        runId,
        repo: this.#repository,
        via: trigger.kind === "merge-command" ? ("command" as const) : ("label" as const),
        headSha: ended.status === "rebased" ? ended.head : ended.headSha,
      };
      const body =
        ended.status === "rebased"
          ? renderRebaseComment({
              ...input,
              baseRef: ended.baseRef,
              baseSha: ended.baseSha,
              report: ended.report,
            })
          : ended.status === "skipped"
            ? renderSkippedComment({ ...input, reason: ended.reason })
            : ended.status === "superseded"
              ? renderSupersededComment({ ...input, reason: ended.reason })
              : renderFailedComment({ ...input, reason: ended.reason });
      const url = await upsertMarkedComment(
        github,
        this.#repo,
        pr,
        botLogin,
        commentMarker(runId),
        body,
      );
      log("rebase-commented", { runId, comment: url });
    });
  }

  /** Takes the merge label off, ending the entry: the pull request enters the queue again only
   * once a writer labels it again. */
  async #removeLabel(pr: number, runId: string, step: ThinkWorkflowStep): Promise<void> {
    await step.do("remove-label", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await removeLabels(github, this.#repo, pr, [MERGE_LABEL]);
      log("merge-label-removed", { runId, pr });
    });
  }

  /**
   * Frees the queue's entry for a run that ended without handing the pull request over, then
   * logs the end: whatever the outcome, the queue starts its next entry.
   */
  async #endEntry(
    pr: number,
    ended: Extract<Ended, { status: "skipped" | "superseded" | "failed" }>,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<RebaseResult> {
    const outcome: EntryOutcome = ended.status;
    await step.do("queue-end", GITHUB_RETRY, async () => {
      await rebaseQueueAgent(this.env, this.#repository).entryDone(pr, outcome, {
        workflow: "rebase",
        runId,
      });
    });
    await step.do("finish", async () => {
      log("run-end", { runId, status: ended.status, reason: ended.reason });
    });
    return { status: ended.status, reason: ended.reason };
  }

  /**
   * Hands the head over to review: a `rebase` trigger on the pull request's review agent, then
   * the queue told the entry is with review and the run it waits for. Review reviews the head
   * like any other change and merges it under the factory's rules, and reports what GitHub did
   * with the merge to the queue.
   */
  async #handOver(
    entry: Trigger,
    ended: Extract<Ended, { status: "rebased" | "current" }>,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<RebaseResult> {
    const pr = entry.pr;
    const handed = await step.do("request-review", GITHUB_RETRY, async () => {
      // Named after the head, so a retried hand-over finds its review run instead of starting
      // another, and a new head gets a new one.
      const trigger: ReviewTrigger = {
        pr,
        kind: "rebase",
        deliveryId: handOverId(ended.head, entry.deliveryId),
      };
      // A `/merge` entry's comment is the writer's merge instruction review reads live, in
      // place of the label (`personInstructsMerge()` in `review/pr.ts`).
      if (entry.kind === "merge-command" && entry.commentId !== undefined) {
        trigger.mergeCommand = entry.commentId;
      }
      const result = await (await reviewAgent(this.env, this.#repository, pr)).enqueue(trigger);
      log("review-requested", { runId, trigger, ...result });
      // The queue waits for the review run's report of what GitHub did with the merge, never
      // for this run again.
      await rebaseQueueAgent(this.env, this.#repository).withReview(pr, result.id);
      return { id: result.id };
    });
    await step.do("finish", async () => {
      log("run-end", { runId, status: ended.status, head: ended.head, review: handed.id });
    });
    return { status: ended.status, head: ended.head, review: handed.id };
  }
}

/** The branch's tip, or null when there is no such branch. */
async function branchTip(github: Octokit, ref: RepoRef, branch: string): Promise<string | null> {
  try {
    const { data } = await github.rest.git.getRef({ ...ref, ref: `heads/${branch}` });
    return data.object.sha;
  } catch (error) {
    // 404: no such branch, which a pull request's head ref cannot be; read as no tip.
    if (httpStatus(error) === 404) return null;
    throw error;
  }
}

/** Logs the end of a run that is failing, inside a step so a replay does not repeat it. */
async function logFailure(step: ThinkWorkflowStep, name: string, runId: string, error: unknown) {
  const fields = describeError(error);
  await step.do(name, async () => {
    log("run-end", { runId, status: "error", ...fields }, "error");
  });
}
