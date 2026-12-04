import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { branchTip } from "../changes.ts";
import {
  appCredentials,
  connectApp,
  hasWriteAccess,
  parseRepo,
  removeLabels,
  upsertMarkedComment,
  type AppCredentials,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import { POLICY_PATH } from "../policy.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readPolicyFile,
  readSkillAt,
} from "../steps.ts";
import type { PlanAgent } from "./agent.ts";
import {
  APPROVAL_FILE,
  BOARD_FILE,
  checkBoard,
  planOutputSchema,
  validatePlan,
  type ApprovalRecord,
  type Board,
  type PlanOutput,
  type ValidPlan,
} from "./board.ts";
import {
  hasQuoteAnswer,
  carryAnswers,
  pendingAnswers,
  previousAnswers,
  resolveAnswers,
  type AnswerComment,
} from "./answers.ts";
import {
  blobText,
  isOwnRevision,
  planBranch,
  readBoardBranch,
  treeFiles,
  writeRevision,
} from "./branch.ts";
import {
  MAX_AUTHORS,
  checkLabeler,
  directionHash,
  loadDirection,
  readDirection,
  type Direction,
} from "./direction.ts";
import { SKILL_PATH, fixPlanPrompt, planPrompt } from "./prompt.ts";
import {
  renderAnswerNotes,
  renderApproved,
  renderPlanInvalid,
  renderPlanReady,
  renderRefused,
  renderStatus,
  renderStatusFailed,
  runMarker,
  statusMarker,
} from "./report.ts";
import { committedBefore } from "./planning.ts";
import { PLAN_LABELS, triggerLabel, type LabelTrigger, type PlanTrigger } from "./webhook.ts";
import { isBot, labelNames } from "../webhook.ts";

export type PlanResult =
  | { status: "skipped"; reason: string }
  | { status: "answers-ignored"; notes: string[]; comment: string | null }
  | { status: "published"; sha: string; tasks: number; comment: string }
  | { status: "plan-invalid"; errors: string[]; comment: string }
  | { status: "refused"; reason: string; comment: string }
  | { status: "label-refused"; reason: string; comment: string }
  | { status: "approved"; sha: string; by: string; commit: string; comment: string };

type Comments = Awaited<
  ReturnType<Awaited<ReturnType<typeof connectApp>>["github"]["rest"]["issues"]["listComments"]>
>["data"];

/**
 * The quote-replies (`hasQuoteAnswer()`) after comment `after` whose author can push, checked
 * live for at most `MAX_AUTHORS` authors. `readThrough` is the last comment read in full: it
 * stops before the first quote-reply whose author was left unchecked, so a later run reads it
 * again, and `unchecked` says one was.
 */
async function readQuoteReplies(
  github: Awaited<ReturnType<typeof connectApp>>["github"],
  ref: RepoRef,
  comments: Comments,
  after: number,
): Promise<{ quotes: AnswerComment[]; readThrough: number; unchecked: boolean }> {
  const canPush = new Map<string, boolean>();
  const quotes: AnswerComment[] = [];
  let readThrough = after;
  let unchecked = false;
  for (const comment of [...comments].sort((a, b) => a.id - b.id)) {
    if (comment.id <= after) continue;
    const login = comment.user?.login;
    const quoting =
      login !== undefined &&
      !isBot(comment.user ?? undefined) &&
      hasQuoteAnswer(comment.body ?? "");
    if (quoting) {
      let ok = canPush.get(login);
      if (ok === undefined && canPush.size >= MAX_AUTHORS) unchecked = true;
      if (unchecked) break;
      if (ok === undefined) {
        ok = await hasWriteAccess(github, ref, login);
        canPush.set(login, ok);
      }
      if (ok) {
        quotes.push({
          id: comment.id,
          author: login,
          createdAt: comment.created_at,
          body: comment.body ?? "",
        });
      }
    }
    readThrough = comment.id;
  }
  return { quotes, readThrough, unchecked };
}

/** The status comment's URL on `issue`, or null if there is none yet. */
async function findStatus(
  github: Awaited<ReturnType<typeof connectApp>>["github"],
  ref: RepoRef,
  issue: number,
  botLogin: string,
): Promise<string | null> {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  const marker = statusMarker(issue);
  return (
    comments.find((comment) => comment.user?.login === botLogin && comment.body?.includes(marker))
      ?.html_url ?? null
  );
}

/**
 * One run of a direction issue's plan agent. A `plan` run (`plan: run` added) reads the
 * direction and the code, has the planner write a plan, checks it (`validatePlan()`), commits it
 * to the board branch and labels the issue `plan: ready`; an `approve` run (`plan: approved`
 * added) checks the board at the branch's tip and records the approval on it. The agent never writes to GitHub; every write happens in a step here.
 */
export class PlanWorkflow extends ThinkWorkflow<PlanAgent, PlanTrigger> {
  get #repo(): RepoRef {
    return parseRepo(this.env.PLAN_REPO);
  }

  get #creds(): AppCredentials {
    return appCredentials(this.env);
  }

  override async run(
    event: AgentWorkflowEvent<PlanTrigger>,
    step: ThinkWorkflowStep,
  ): Promise<PlanResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    let result: PlanResult;
    try {
      result =
        trigger.kind === "answer"
          ? await this.#answer(trigger, runId, step)
          : trigger.kind === "approve"
            ? await this.#approve(trigger as LabelTrigger, runId, step)
            : await this.#plan(trigger as LabelTrigger, runId, step);
    } catch (error) {
      // Code outside steps reruns on every replay, and the steps below replay the run.
      await step
        .do("record-failure", async () => {
          log("run-end", { runId, status: "error", ...describeError(error) }, "error");
        })
        .catch(() => {
          // Best effort; the run's own error is the one to report.
        });
      if (trigger.kind !== "approve") {
        try {
          await step.do("mark-failed", GITHUB_RETRY, async () => {
            const { github, botLogin } = await connectApp(this.#creds, this.#repo);
            await upsertMarkedComment(
              github,
              this.#repo,
              trigger.issue,
              botLogin,
              statusMarker(trigger.issue),
              renderStatusFailed(trigger.issue, runId),
            );
          });
        } catch {
          // Best effort; the run's own error is the one to report.
        }
      }
      throw error;
    } finally {
      // An approval never starts the sandbox; only a plan run cleans it up.
      if (trigger.kind !== "approve") {
        await step.do("plan-ended", () => this.agent.planEnded(runId));
        await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
      }
    }
    // After cleanup, so the issue's next queued run never meets this run's sandbox.
    await step.reportComplete(result);
    return result;
  }

  /** Posts (or, on a retried step, updates) this run's own short comment. */
  async #comment(step: ThinkWorkflowStep, runId: string, issue: number, body: string) {
    return step.do("comment", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const url = await upsertMarkedComment(
        github,
        this.#repo,
        issue,
        botLogin,
        runMarker(runId),
        body,
      );
      log("comment", { runId, url });
      return url;
    });
  }

  /**
   * Ends a run whose trigger label may not be acted on: says why on the issue and removes the
   * label, so it can be added again.
   */
  async #refuseLabel(
    step: ThinkWorkflowStep,
    runId: string,
    trigger: LabelTrigger,
    reason: string,
    details: string[] = [],
  ): Promise<PlanResult> {
    const label = triggerLabel(trigger.kind);
    const status = await step.do("find-status", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      return findStatus(github, this.#repo, trigger.issue, botLogin);
    });
    const comment = await this.#comment(
      step,
      runId,
      trigger.issue,
      renderRefused({
        runId,
        what: trigger.kind === "approve" ? "Approval" : "Planning",
        reason: `${reason}; the factory removed \`${label}\``,
        details,
        statusUrl: status,
      }),
    );
    await step.do("remove-label", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await removeLabels(github, this.#repo, trigger.issue, [label]);
    });
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "label-refused", label, reason, details });
    });
    return { status: "label-refused", reason, comment };
  }

  async #plan(trigger: LabelTrigger, runId: string, step: ThinkWorkflowStep): Promise<PlanResult> {
    const loaded = await step.do("load-direction", GITHUB_RETRY, async () => {
      log("plan-start", { runId, repo: this.env.PLAN_REPO, trigger });
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const loadedDirection = await loadDirection(github, this.#repo, trigger);
      if ("skip" in loadedDirection) {
        log("run-end", { runId, status: "skipped", reason: loadedDirection.skip });
        return loadedDirection;
      }
      if ("refuse" in loadedDirection) return loadedDirection;
      const { direction, labeled } = loadedDirection;
      const current = await readBoardBranch(github, this.#repo, trigger.issue, botLogin);
      const problem = current.tip !== null && current.problem !== null ? current.problem : null;
      const previousBoard = current.tip !== null && current.problem === null ? current.board : null;
      log("direction-loaded", {
        runId,
        issue: direction.url,
        by: labeled.actor,
        comments: direction.comments.length,
        sha256: direction.pin.sha256,
        boardTip: current.tip,
        boardProblem: problem ?? undefined,
      });
      return { direction, previousBoard, problem, boardTip: current.tip };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    if ("refuse" in loaded) return this.#refuseLabel(step, runId, trigger, loaded.refuse);
    // Removed once the labeler is checked, so adding it again plans again.
    await step.do("remove-run-label", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await removeLabels(github, this.#repo, trigger.issue, [PLAN_LABELS.run.name]);
    });
    await step.do("plan-started", () => this.agent.planStarted(runId));
    if (loaded.problem !== null)
      return this.#refusePlan(step, runId, trigger.issue, loaded.problem);
    return this.#planFrom(step, runId, trigger.issue, {
      direction: loaded.direction,
      previousBoard: loaded.previousBoard,
      boardTip: loaded.boardTip,
    });
  }

  /**
   * Plans the direction in a fresh conversation and sandbox, checks the plan, and publishes it
   * as a new revision on top of `boardTip` (the tip read before), with the previous board's
   * answers carried to the questions it asks again in the same words (`carryAnswers()`).
   */
  async #planFrom(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    loaded: { direction: Direction; previousBoard: string | null; boardTip: string | null },
  ): Promise<PlanResult> {
    const repo = this.env.PLAN_REPO;
    const branch = planBranch(issue);
    const trigger = { issue };
    const { direction, previousBoard } = loaded;
    // Earlier runs are on the issue as comments and on the board branch; this run starts a fresh
    // conversation. A step, so a replay never clears a prompt this run already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());

    const { headSha } = await step.do("prepare", PREPARE_STEP, () =>
      prepareSandbox(this.agent, this.#creds, repo, runId),
    );

    const policy = await step.do("read-policy", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return readPolicyFile(github, this.#repo, headSha, runId);
    });
    if (!policy.ok) {
      return this.#refusePlan(
        step,
        runId,
        trigger.issue,
        `\`${POLICY_PATH}\` on the default branch is invalid, and the board's checks depend on it; fix it, then add \`${PLAN_LABELS.run.name}\` again`,
      );
    }

    const skill = await step.do("read-skill", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const content = await readSkillAt(github, this.#repo, headSha, SKILL_PATH);
      log("skill", { runId, path: SKILL_PATH, at: headSha, content });
      return content;
    });

    const output = await step.prompt("plan", {
      prompt: planPrompt({ repo, headSha, skill, direction, previousBoard }),
      output: planOutputSchema,
      timeout: "60 minutes",
    });
    const first = await step.do("validate-plan", async () => {
      const checked = validatePlan(output, policy.policy);
      log("plan", { runId, ...output, valid: checked.ok });
      if (!checked.ok) log("plan-invalid", { runId, attempt: 1, errors: checked.errors }, "warn");
      return checked;
    });
    let plan: ValidPlan;
    if (first.ok) {
      plan = first.plan;
    } else {
      const fixed: PlanOutput = await step.prompt("fix-plan", {
        prompt: fixPlanPrompt(first.errors),
        output: planOutputSchema,
        timeout: "20 minutes",
      });
      const second = await step.do("validate-fixed-plan", async () => {
        const checked = validatePlan(fixed, policy.policy);
        log("plan", { runId, ...fixed, valid: checked.ok, attempt: 2 });
        if (!checked.ok) log("plan-invalid", { runId, attempt: 2, errors: checked.errors }, "warn");
        return checked;
      });
      if (!second.ok) {
        const comment = await this.#comment(
          step,
          runId,
          trigger.issue,
          renderPlanInvalid(runId, second.errors),
        );
        await step.do("record-end", async () => {
          log("run-end", { runId, status: "plan-invalid", errors: second.errors });
        });
        return { status: "plan-invalid", errors: second.errors, comment };
      }
      plan = second.plan;
    }

    // Its own step, so a retried publish-board writes the very board it wrote before.
    const plannedAt = await step.do("planned-at", async () => new Date().toISOString());
    const published = await step.do("publish-board", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      // Read again: the branch may have changed since load-direction.
      const current = await readBoardBranch(github, this.#repo, trigger.issue, botLogin);
      if (current.tip !== null && current.problem !== null) {
        return { ok: false as const, refused: current.problem as string };
      }
      const previous = previousAnswers(previousBoard);
      const board: Board = {
        version: 1,
        repo,
        issue: trigger.issue,
        direction: direction.pin,
        base_sha: headSha,
        plan_run: runId,
        planned_at: plannedAt,
        ...plan,
        answers: carryAnswers(previous, plan.questions, plannedAt),
        replan: false,
        answers_read_through: previous?.readThrough ?? 0,
      };
      const { data: repository } = await github.rest.repos.get(this.#repo);
      const sha = await writeRevision(github, this.#repo, {
        repositoryId: repository.node_id,
        issue: trigger.issue,
        from: current.tip,
        // A retry after the move finds this revision at the tip, on top of the tip read in
        // load-direction, and keeps it.
        parent: loaded.boardTip,
        files: { [BOARD_FILE]: `${JSON.stringify(board, null, 2)}\n` },
        message: `Plan #${trigger.issue}\n\nRun ${runId}, from ${headSha}.`,
      });
      log("board-published", { runId, branch, sha, from: current.tip, tasks: plan.tasks.length });
      return { ok: true as const, sha, board };
    });
    if (!published.ok) {
      return this.#refusePlan(step, runId, trigger.issue, published.refused);
    }

    const status = await step.do("status", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      return upsertMarkedComment(
        github,
        this.#repo,
        trigger.issue,
        botLogin,
        statusMarker(trigger.issue),
        renderStatus({ repo, board: published.board, sha: published.sha, branch, approval: null }),
      );
    });
    // A new board is not approved: `plan: approved` goes, and `plan: ready` says it waits.
    await step.do("labels", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await removeLabels(github, this.#repo, trigger.issue, [PLAN_LABELS.approved.name]);
      await github.rest.issues.addLabels({
        ...this.#repo,
        issue_number: trigger.issue,
        labels: [PLAN_LABELS.ready.name],
      });
    });
    const comment = await this.#comment(
      step,
      runId,
      trigger.issue,
      renderPlanReady(runId, repo, published.sha, status),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "published", sha: published.sha, comment });
    });
    return { status: "published", sha: published.sha, tasks: plan.tasks.length, comment };
  }

  /** Ends a plan run that may not write the board, saying why on the issue. */
  async #refusePlan(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    reason: string,
  ): Promise<PlanResult> {
    const comment = await this.#comment(
      step,
      runId,
      issue,
      renderRefused({
        runId,
        what: "Planning",
        reason: `\`${planBranch(issue)}\` cannot be written (${reason})`,
      }),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "refused", reason });
    });
    return { status: "refused", reason, comment };
  }

  async #approve(
    trigger: LabelTrigger,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<PlanResult> {
    const repo = this.env.PLAN_REPO;
    const branch = planBranch(trigger.issue);

    const loaded = await step.do("load-approval", GITHUB_RETRY, async () => {
      log("approve-start", { runId, repo, trigger });
      const { github } = await connectApp(this.#creds, this.#repo);
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      if (issue.pull_request || issue.state !== "open") {
        log("run-end", { runId, status: "skipped", reason: "the issue is not an open issue" });
        return { skip: "the issue is not an open issue" };
      }
      const checked = await checkLabeler(github, this.#repo, trigger, labelNames(issue.labels));
      if ("skip" in checked) {
        log("run-end", { runId, status: "skipped", reason: checked.skip });
        return checked;
      }
      if ("refuse" in checked) return checked;
      return { by: checked.labeled.actor, labeled: checked.labeled };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    if ("refuse" in loaded) return this.#refuseLabel(step, runId, trigger, loaded.refuse);
    const label = PLAN_LABELS.approved.name;

    const checked = await step.do("check-board", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const refuse = (reason: string, details: string[] = []) => {
        log("approval-refused", { runId, reason, details });
        return { kind: "refused" as const, refused: reason, details };
      };
      const planning = await this.agent.planningAt(loaded.labeled.at);
      if (planning !== null) {
        return refuse(
          `a plan run (\`${planning}\`) was in progress when \`${label}\` was added; add it again once the run has posted its result`,
        );
      }
      const current = await readBoardBranch(github, this.#repo, trigger.issue, botLogin);
      if (current.tip === null) return refuse(`\`${branch}\` does not exist`);
      if (current.problem !== null) return refuse(`\`${branch}\` is not the factory's own`);
      const sha = current.tip;
      // Approved already, by an earlier run: the label stays, and there is nothing to record.
      if (current.approved) {
        log("run-end", { runId, status: "skipped", reason: "already approved", tip: sha });
        return {
          kind: "skip" as const,
          skip: `${sha}, the tip of \`${branch}\`, is already approved`,
        };
      }
      // The latest revision committed before the label was added must be the tip: a newer one
      // is a board the approver may not have seen.
      const { data: tipCommit } = await github.rest.git.getCommit({
        ...this.#repo,
        commit_sha: sha,
      });
      if (!committedBefore(tipCommit.committer.date, loaded.labeled.at)) {
        return refuse(
          `a newer revision, ${sha}, was committed at ${tipCommit.committer.date}, after \`${label}\` was added at ${loaded.labeled.at}; review it, then add \`${label}\` again`,
        );
      }
      const files = await treeFiles(github, this.#repo, sha);
      if (files.size !== 1 || !files.has(BOARD_FILE) || current.board === null) {
        return refuse(`${sha} is not a board revision`);
      }
      const defaultBranch = (await github.rest.repos.get(this.#repo)).data.default_branch;
      const head = await branchTip(github, this.#repo, defaultBranch);
      if (head === null) throw new Error(`The default branch ${defaultBranch} is missing`);
      const policy = await readPolicyFile(github, this.#repo, head, runId);
      if (!policy.ok) return refuse(`\`${POLICY_PATH}\` on the default branch is invalid`);
      const board = checkBoard(current.board, { repo, issue: trigger.issue }, policy.policy);
      if (!board.ok)
        return refuse("the board does not pass the factory's checks now", board.errors);
      if (board.board.replan) {
        return refuse(
          `answers were recorded on ${sha} after its tasks were planned, and the re-plan has not published; add \`${PLAN_LABELS.run.name}\` to plan again`,
        );
      }
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      const hash = await directionHash(issue.title, issue.body ?? "");
      if (hash !== board.board.direction.sha256) {
        return refuse(
          `the issue's title or body changed since it was planned; add \`${PLAN_LABELS.run.name}\` to plan again`,
        );
      }
      // Every answer given before the label must be on the board it approves: the status
      // comment ticks only what the board records, and no writer's quote-reply is unread.
      const comments = await github.paginate(github.rest.issues.listComments, {
        ...this.#repo,
        issue_number: trigger.issue,
        per_page: 100,
      });
      const live = comments.find(
        (comment) =>
          comment.user?.login === botLogin && comment.body?.includes(statusMarker(trigger.issue)),
      );
      const replies = await readQuoteReplies(
        github,
        this.#repo,
        comments,
        board.board.answers_read_through,
      );
      const pending = pendingAnswers({
        tip: sha,
        questions: board.board.questions,
        answers: board.board.answers,
        expected: renderStatus({ repo, board: board.board, sha, branch, approval: null }),
        live: live?.body ?? null,
        quotes: replies.quotes,
        unchecked: replies.unchecked,
      });
      if (pending.length > 0) {
        return refuse(
          `answers given on the issue are not all recorded on ${sha}; wait for the factory's answer run to post; if none comes (a tick by someone who cannot push, or one whose run was dropped), set the boxes back to the board's answers, or untick and tick a box again to answer it; then add \`${label}\` again`,
          pending,
        );
      }
      return { kind: "ok" as const, sha, board: board.board, boardBlob: files.get(BOARD_FILE)! };
    });
    if (checked.kind === "skip") return { status: "skipped", reason: checked.skip };
    if (checked.kind === "refused") {
      return this.#refuseLabel(step, runId, trigger, checked.refused, checked.details);
    }
    const { sha } = checked;

    const record: ApprovalRecord = {
      approved_sha: sha,
      by: loaded.by,
      event_id: loaded.labeled.eventId,
      // The label's time, not the step's, so a retried step writes the same tree.
      at: loaded.labeled.at,
    };
    const commit = await step.do("record", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const current = await readBoardBranch(github, this.#repo, trigger.issue, botLogin);
      if (current.tip === null || current.problem !== null) {
        throw new Error(`${branch} changed while the approval was recorded`);
      }
      const approvalText = `${JSON.stringify(record, null, 2)}\n`;
      const files = { [BOARD_FILE]: { sha: checked.boardBlob }, [APPROVAL_FILE]: approvalText };
      let tip: string;
      if (current.tip === sha) {
        tip = await writeRevision(github, this.#repo, {
          repositoryId: (await github.rest.repos.get(this.#repo)).data.node_id,
          issue: trigger.issue,
          from: sha,
          parent: sha,
          files,
          message: `Approve the plan for #${trigger.issue}\n\nApproved by ${loaded.by} at ${sha}.`,
        });
      } else {
        // A retry after the move: only this very approval commit may be there.
        const { data: tipCommit } = await github.rest.git.getCommit({
          ...this.#repo,
          commit_sha: current.tip,
        });
        const { data: tree } = await github.rest.git.createTree({
          ...this.#repo,
          tree: [
            { path: BOARD_FILE, mode: "100644", type: "blob", sha: checked.boardBlob },
            { path: APPROVAL_FILE, mode: "100644", type: "blob", content: approvalText },
          ],
        });
        const mine = isOwnRevision(
          { parents: tipCommit.parents.map((commit) => commit.sha), tree: tipCommit.tree.sha },
          { parent: sha, tree: tree.sha },
        );
        if (!mine) throw new Error(`${branch} moved from ${sha} before the approval was recorded`);
        tip = current.tip;
      }
      log("approval-recorded", { runId, branch, sha, by: loaded.by, commit: tip });
      return tip;
    });

    const status = await step.do("status", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      return upsertMarkedComment(
        github,
        this.#repo,
        trigger.issue,
        botLogin,
        statusMarker(trigger.issue),
        renderStatus({
          repo,
          board: checked.board,
          sha,
          branch,
          approval: { by: loaded.by, sha, commit, at: loaded.labeled.at },
        }),
      );
    });
    // Approved: no longer waiting for an approval.
    await step.do("labels", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await removeLabels(github, this.#repo, trigger.issue, [PLAN_LABELS.ready.name]);
    });
    const comment = await this.#comment(
      step,
      runId,
      trigger.issue,
      renderApproved(runId, repo, loaded.by, sha, status),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "approved", sha, by: loaded.by, commit });
    });
    return { status: "approved", sha, by: loaded.by, commit, comment };
  }

  /**
   * An answer run: records the answers writers gave since the board's last revision, the boxes
   * the trigger's edit ticked in the status comment and the comments that quote-reply a question
   * (`resolveAnswers()`), in a revision of its own (`replan: true`), then plans again with them
   * (`#planFrom`). Answers that change nothing, or that may not be recorded, end the run with a
   * note, and the status comment is rendered from the board again, which undoes stray ticks.
   */
  async #answer(trigger: PlanTrigger, runId: string, step: ThinkWorkflowStep): Promise<PlanResult> {
    const repo = this.env.PLAN_REPO;
    const branch = planBranch(trigger.issue);

    const loaded = await step.do("load-answers", GITHUB_RETRY, async () => {
      log("answer-start", { runId, repo, trigger });
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const skip = (reason: string) => {
        log("run-end", { runId, status: "skipped", reason });
        return { kind: "skip" as const, skip: reason };
      };
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      if (issue.pull_request || issue.state !== "open") return skip("the issue is not open");
      const current = await readBoardBranch(github, this.#repo, trigger.issue, botLogin);
      if (current.tip === null || current.problem !== null || current.board === null) {
        return skip(`\`${branch}\` holds no board of the factory's`);
      }
      const tip = current.tip;
      const edit = trigger.edit ?? null;
      if (edit) {
        // The edited comment must be the App's own status comment, as GitHub has it now.
        const { data: comment } = await github.rest.issues.getComment({
          ...this.#repo,
          comment_id: edit.comment,
        });
        if (
          comment.user?.login !== botLogin ||
          !comment.body?.includes(statusMarker(trigger.issue)) ||
          !comment.issue_url.endsWith(`/issues/${trigger.issue}`)
        ) {
          return skip(`comment ${edit.comment} is not the plan's status comment`);
        }
      }
      const defaultBranch = (await github.rest.repos.get(this.#repo)).data.default_branch;
      const head = await branchTip(github, this.#repo, defaultBranch);
      if (head === null) throw new Error(`The default branch ${defaultBranch} is missing`);
      const policy = await readPolicyFile(github, this.#repo, head, runId);
      if (!policy.ok) return skip(`\`${POLICY_PATH}\` on the default branch is invalid`);
      const checked = checkBoard(current.board, { repo, issue: trigger.issue }, policy.policy);
      if (!checked.ok) return skip(`the board at ${tip} does not pass the factory's checks`);
      const board = checked.board;
      let approval = null;
      if (current.approved) {
        const files = await treeFiles(github, this.#repo, tip);
        const record = JSON.parse(
          await blobText(github, this.#repo, files.get(APPROVAL_FILE)!),
        ) as ApprovalRecord;
        approval = { by: record.by, sha: record.approved_sha, commit: tip, at: record.at };
      }
      const notes: string[] = [];

      // Ticks count only from someone who can push, checked live; anyone else's are undone.
      const sender = trigger.sender ?? "";
      const writer = sender !== "" && (await hasWriteAccess(github, this.#repo, sender));
      if (edit && !writer) {
        log("answer-ignored", { runId, reason: "the sender cannot push", sender });
      }

      // Quote-replies since the last read, by people who can push.
      const comments = await github.paginate(github.rest.issues.listComments, {
        ...this.#repo,
        issue_number: trigger.issue,
        per_page: 100,
      });
      const { quotes, readThrough, unchecked } = await readQuoteReplies(
        github,
        this.#repo,
        comments,
        board.answers_read_through,
      );
      if (unchecked) {
        notes.push(
          `More than ${MAX_AUTHORS} people quote-replied a question since the answers were last recorded, so later quote-replies are not read yet; delete the ones that are not answers`,
        );
      }
      if (approval) {
        if ((edit && writer) || quotes.length > 0) {
          notes.push(
            `The plan is approved at ${approval.sha}; these answers are not recorded on the approved board`,
          );
        }
        log("answers-resolved", { runId, tip, approved: true, notes });
        return { kind: "unchanged" as const, tip, board, approval, notes, rerender: edit !== null };
      }
      const resolved = resolveAnswers({
        tip,
        questions: board.questions,
        answers: board.answers,
        edit: edit && writer ? { ...edit, sender } : null,
        comments: quotes,
      });
      // A tick's notes, and those of the trigger's own comment; older comments were noted by
      // the run their own trigger started.
      notes.push(
        ...resolved.notes
          .filter((note) => note.comment === null || note.comment === trigger.comment)
          .map((note) => note.text),
      );
      log("answers-resolved", {
        runId,
        tip,
        changed: resolved.changed,
        quotes: quotes.map((quote) => quote.id),
        notes: resolved.notes,
      });
      if (!resolved.changed) {
        return { kind: "unchanged" as const, tip, board, approval, notes, rerender: edit !== null };
      }
      return {
        kind: "record" as const,
        tip,
        board: {
          ...board,
          answers: resolved.answers,
          replan: true,
          answers_read_through: readThrough,
        },
        notes,
        direction: await readDirection(github, this.#repo, issue),
      };
    });
    if (loaded.kind === "skip") return { status: "skipped", reason: loaded.skip };

    const notesComment =
      loaded.notes.length > 0
        ? await step.do("answer-notes", GITHUB_RETRY, async () => {
            const { github, botLogin } = await connectApp(this.#creds, this.#repo);
            const marker = runMarker(`${runId}-answers`);
            return upsertMarkedComment(
              github,
              this.#repo,
              trigger.issue,
              botLogin,
              marker,
              renderAnswerNotes(marker, loaded.notes),
            );
          })
        : null;

    if (loaded.kind === "unchanged") {
      if (loaded.rerender) {
        // Undoes ticks the board does not record.
        await step.do("status", GITHUB_RETRY, async () => {
          const { github, botLogin } = await connectApp(this.#creds, this.#repo);
          await upsertMarkedComment(
            github,
            this.#repo,
            trigger.issue,
            botLogin,
            statusMarker(trigger.issue),
            renderStatus({
              repo,
              board: loaded.board,
              sha: loaded.approval?.sha ?? loaded.tip,
              branch,
              approval: loaded.approval,
            }),
          );
        });
      }
      await step.do("record-end", async () => {
        log("run-end", { runId, status: "answers-ignored", notes: loaded.notes });
      });
      return { status: "answers-ignored", notes: loaded.notes, comment: notesComment };
    }

    // From here on an approval waits for this run's board.
    await step.do("plan-started", () => this.agent.planStarted(runId));
    const boardText = `${JSON.stringify(loaded.board, null, 2)}\n`;
    const recorded = await step.do("record-answers", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const current = await readBoardBranch(github, this.#repo, trigger.issue, botLogin);
      if (current.tip === null || current.problem !== null) {
        throw new Error(`${branch} changed while the answers were recorded`);
      }
      if (current.tip !== loaded.tip) {
        // Only this step's own revision, from an earlier attempt, may be on top of the board
        // the answers were resolved against (`writeRevision` keeps it).
        const { data: tipCommit } = await github.rest.git.getCommit({
          ...this.#repo,
          commit_sha: current.tip,
        });
        const parents = tipCommit.parents.map((commit) => commit.sha);
        if (parents.length !== 1 || parents[0] !== loaded.tip) {
          throw new Error(`${branch} moved from ${loaded.tip} before the answers were recorded`);
        }
      }
      const { data: repository } = await github.rest.repos.get(this.#repo);
      const sha = await writeRevision(github, this.#repo, {
        repositoryId: repository.node_id,
        issue: trigger.issue,
        from: current.tip,
        parent: loaded.tip,
        files: { [BOARD_FILE]: boardText },
        message: `Record answers for #${trigger.issue}\n\nRun ${runId}.`,
      });
      log("answers-recorded", { runId, branch, sha, answers: loaded.board.answers });
      return sha;
    });
    await step.do("status-answers", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      await upsertMarkedComment(
        github,
        this.#repo,
        trigger.issue,
        botLogin,
        statusMarker(trigger.issue),
        renderStatus({ repo, board: loaded.board, sha: recorded, branch, approval: null }),
      );
    });
    return this.#planFrom(step, runId, trigger.issue, {
      direction: loaded.direction,
      previousBoard: boardText,
      boardTip: recorded,
    });
  }
}
