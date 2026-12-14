/**
 * One captain run: one maintainer's request, answered once (`docs/design/captain-agent.md` §1, §5).
 *
 * The run re-reads the comment by its id and checks live that its author is a maintainer, reads the
 * context around it as data, runs one agent turn with the typed GitHub read tools, and posts one
 * reply. Every write happens here, in a step: the agent returns its answer through the report tool,
 * and the token its reads run on never leaves its Durable Object.
 */
import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { App } from "octokit";
import {
  appCredentials,
  connectApp,
  parseRepo,
  upsertMarkedComment,
  type AppCredentials,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import { CLEANUP_STEP, GITHUB_RETRY, readSkillAt } from "../steps.ts";
import type { CaptainAgent } from "./agent.ts";
import {
  CAPTAIN_CONFIG_PATH,
  appInstalled,
  readCaptainConfig,
  repositoryPublic,
} from "./config.ts";
import {
  captainRefusalReason,
  captainRequestText,
  readCaptainRequest,
  type CaptainRefusal,
} from "./command.ts";
import { readLinked, readThread } from "./context.ts";
import { CAPTAIN_STEP_BUDGET, CAPTAIN_STEP_MS, MAX_CONTINUATIONS } from "./limits.ts";
import {
  SKILL_PATH,
  answerPrompt,
  budgetSection,
  type CaptainRequest,
  type CaptainThread,
  type LinkedItem,
  type RecordEntry,
} from "./prompt.ts";
import { recordEntryOf } from "./record.ts";
import {
  answerReportSchema,
  findingsOf,
  needsOf,
  renderAnswer,
  renderNotTaken,
  reportProblem,
  replyMarker,
  type AnswerReport,
  type CaptainNeeds,
  type ReportProblem,
} from "./report.ts";
import type { Trigger } from "./webhook.ts";

/** What one captain run did. */
export type CaptainResult =
  | { status: "refused"; reason: string }
  | { status: "answered"; comment: number; reply: string; findings: number; notes: number }
  | { status: "no-report"; reason: string };

/** The request as the run read it: the comment live, its author, and what it asks. */
interface LoadedRequest {
  comment: number;
  author: string;
  text: string;
}

/** Whether a report can be posted, or what the turn must return instead. */
type Check =
  | { ok: true }
  | { ok: false; why: "no-report" }
  | { ok: false; why: "problem"; problem: ReportProblem }
  | { ok: false; why: "needs"; needs: CaptainNeeds };

/** What a report the factory cannot use says, in one fixed line each. */
const PROBLEMS: Readonly<Record<ReportProblem, string>> = {
  "no-answer": "your report had neither an `answer` nor a `needs`",
  both: "your report had an `answer` and a `needs` at once: return one, not both",
  "empty-needs":
    "your report's `needs` asked for nothing: say `{ sandbox: true }` or `{ history: <commits> }`, or answer",
};

/** The continuation prompt after a report the factory cannot use. */
function unusablePrompt(check: Check): string {
  const why =
    check.ok || check.why === "needs"
      ? ""
      : check.why === "no-report"
        ? "your last response did not return the answer report: it ended without the report tool, or the arguments it sent did not match the schema"
        : PROBLEMS[check.problem];
  return [
    `The factory cannot post your last report: ${why}.`,
    "",
    ...budgetSection(CAPTAIN_STEP_BUDGET),
    "Return the answer report again, with `answer` and `findings`, or with `needs`.",
  ].join("\n");
}

/**
 * The continuation prompt after a report that asks for a sandbox or more history. This version of
 * the captain answers from GitHub reads alone: the step that prepares a sandbox for a turn that
 * asked for one comes later (`docs/design/captain-agent.md` §5).
 */
function needsPrompt(needs: CaptainNeeds): string {
  const asked = [
    needs.sandbox ? "a sandbox" : "",
    needs.history > 0 ? `git history deepened to ${needs.history} commits` : "",
  ].filter((part) => part !== "");
  return [
    `The factory cannot give this turn ${asked.join(" or ")}: this version of the captain answers from GitHub reads alone.`,
    "",
    "Answer the request with what the read tools show, and say in one line what you could not check. Do not ask for a sandbox or more history again.",
    "",
    ...budgetSection(CAPTAIN_STEP_BUDGET),
    "Return the answer report now.",
  ].join("\n");
}

/** The continuation prompt for `check`. */
function continuationPrompt(check: Check): string {
  return check.ok || check.why !== "needs" ? unusablePrompt(check) : needsPrompt(check.needs);
}

/**
 * Posts `body` in the review thread of `comment` on pull request `pull`, once: a retry finds the
 * reply its marker already names and updates it instead of posting a second one.
 */
async function replyInThread(
  github: Octokit,
  ref: RepoRef,
  pull: number,
  comment: number,
  botLogin: string,
  marker: string,
  body: string,
): Promise<string> {
  const comments = await github.paginate(github.rest.pulls.listReviewComments, {
    ...ref,
    pull_number: pull,
    per_page: 100,
  });
  const mine = comments.find((one) => one.user?.login === botLogin && one.body?.includes(marker));
  if (mine !== undefined) {
    const { data } = await github.rest.pulls.updateReviewComment({
      ...ref,
      comment_id: mine.id,
      body,
    });
    return data.html_url;
  }
  const { data } = await github.rest.pulls.createReplyForReviewComment({
    ...ref,
    pull_number: pull,
    comment_id: comment,
    body,
  });
  return data.html_url;
}

/**
 * One captain run: a request the run re-reads and checks live, one answer turn, one reply, and the
 * record of what it answered. A request that does not stand, or a turn that never returns a usable
 * report, ends the run with no reply at all.
 */
export class CaptainWorkflow extends ThinkWorkflow<CaptainAgent, Trigger> {
  get #repo(): RepoRef {
    return parseRepo(this.env.CAPTAIN_REPO);
  }

  get #creds(): AppCredentials {
    return appCredentials(this.env);
  }

  override async run(
    event: AgentWorkflowEvent<Trigger>,
    step: ThinkWorkflowStep,
  ): Promise<CaptainResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    let result: CaptainResult;
    try {
      result = await this.#answer(trigger, runId, step);
    } catch (error) {
      // Code outside steps reruns on every replay, and the steps below replay the run.
      await step
        .do("record-failure", async () => {
          log("run-end", { runId, status: "error", ...describeError(error) }, "error");
        })
        .catch(() => {
          // Best effort; the run's own error is the one to report.
        });
      throw error;
    } finally {
      // The turn's read token is revoked here too, in a step, so a run that failed after its turn
      // never leaves one live; then the sandbox, which a later step may have started.
      await step.do("cleanup", CLEANUP_STEP, async () => {
        await this.agent.endTurn();
        await this.agent.destroySandbox();
      });
    }
    // After cleanup, so the next queued run on this thread never meets this run's sandbox.
    await step.reportComplete(result);
    return result;
  }

  async #answer(trigger: Trigger, runId: string, step: ThinkWorkflowStep): Promise<CaptainResult> {
    const repo = this.env.CAPTAIN_REPO;

    // The comment, read live by its id: never the payload's text. A request that does not stand
    // ends the run with no reply, so nobody can make the App comment on demand.
    const loaded = await step.do(
      "load-request",
      GITHUB_RETRY,
      async (): Promise<{ refused: CaptainRefusal } | { request: LoadedRequest }> => {
        log("run-start", { runId, repo, trigger });
        const { github } = await connectApp(this.#creds, this.#repo);
        const read = await readCaptainRequest(github, this.#repo, {
          issue: trigger.issue,
          kind: trigger.kind,
          comment: trigger.comment,
        });
        if ("problem" in read) return { refused: read.problem };
        log("request-loaded", {
          runId,
          comment: trigger.comment,
          author: read.author,
          chars: read.comment.body?.length ?? 0,
        });
        return {
          request: {
            comment: trigger.comment,
            author: read.author,
            text: captainRequestText(read.comment.body),
          },
        };
      },
    );
    if ("refused" in loaded) {
      const reason = captainRefusalReason(loaded.refused);
      await step.do("record-refusal", async () => {
        log("run-end", { runId, status: "refused", reason });
      });
      return { status: "refused", reason };
    }
    const loadedRequest = loaded.request;

    // Earlier runs are on the thread as comments; this run starts a fresh conversation. A step, so
    // a replay never clears a prompt this run already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());

    // The allowlist and the commit the reads are at. A listed repository is read only if the App is
    // installed on it and it is public, both read live: a private repository's text would otherwise
    // reach a public reply.
    const config = await step.do("read-config", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const { data: repository } = await github.rest.repos.get(this.#repo);
      const { data: branch } = await github.rest.repos.getBranch({
        ...this.#repo,
        branch: repository.default_branch,
      });
      const parsed = await readCaptainConfig(github, this.#repo);
      if (!parsed.ok) {
        log(
          "captain-config-invalid",
          { runId, path: CAPTAIN_CONFIG_PATH, error: parsed.error },
          "warn",
        );
      }
      const app = new App(this.#creds);
      const readable: string[] = [];
      for (const fullName of parsed.ok ? parsed.repositories : []) {
        if (fullName.toLowerCase() === repo.toLowerCase()) continue;
        if (!(await appInstalled(app.octokit, fullName))) {
          log("captain-config-skipped", { runId, repository: fullName, reason: "no installation" });
          continue;
        }
        if (!(await repositoryPublic(github, fullName))) {
          log("captain-config-skipped", { runId, repository: fullName, reason: "not public" });
          continue;
        }
        readable.push(fullName);
      }
      await this.agent.setRepositories(readable);
      log("captain-config", {
        runId,
        path: CAPTAIN_CONFIG_PATH,
        headSha: branch.commit.sha,
        repositories: readable,
      });
      return { headSha: branch.commit.sha, repositories: readable };
    });

    const skill = await step.do("read-skill", { timeout: "2 minutes" }, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const content = await readSkillAt(github, this.#repo, config.headSha, SKILL_PATH);
      log("skill", { runId, path: SKILL_PATH, chars: content.length });
      return content;
    });

    // Everything else is data: the thread, what it links, and the factory's own record.
    const context = await step.do(
      "read-context",
      GITHUB_RETRY,
      async (): Promise<{
        thread: CaptainThread;
        linked: LinkedItem[];
        record: RecordEntry[];
      }> => {
        const { github } = await connectApp(this.#creds, this.#repo);
        const [thread, linked, record] = await Promise.all([
          readThread(github, this.#repo, trigger.issue),
          readLinked(github, this.#repo, trigger.issue),
          this.agent.record(),
        ]);
        log("context-read", {
          runId,
          kind: thread.kind,
          comments: thread.comments.length,
          linked: linked.length,
          record: record.length,
        });
        return { thread, linked, record };
      },
    );
    const request: CaptainRequest = {
      ...loadedRequest,
      subject: { kind: context.thread.kind, number: trigger.issue },
    };

    let report = await this.#turn(
      step,
      runId,
      "answer",
      answerPrompt({
        repo,
        headSha: config.headSha,
        request,
        thread: context.thread,
        linked: context.linked,
        record: context.record,
        skill,
        steps: CAPTAIN_STEP_BUDGET,
      }),
    );
    // A report the factory cannot use gets one continuation, and a turn that asked for a sandbox
    // one that tells it to answer without it; a request gets at most `MAX_CONTINUATIONS`.
    for (let round = 1; ; round++) {
      const check = await step.do(
        round === 1 ? "check-report" : `check-report-${round}`,
        async (): Promise<Check> => {
          // The turn is over: its read token is revoked here, in a step, so it never lives past
          // the turn, and the Durable Object holds none between the run's steps.
          await this.agent.endTurn();
          if (report === null) return { ok: false, why: "no-report" };
          const problem = reportProblem(report);
          if (problem !== null) return { ok: false, why: "problem", problem };
          const needs = needsOf(report);
          if (needs !== null) return { ok: false, why: "needs", needs };
          return { ok: true };
        },
      );
      if (check.ok) break;
      if (round > MAX_CONTINUATIONS) {
        const reason = "the turn returned no answer the factory could post";
        await step.do("record-no-report", async () => {
          log("run-end", { runId, status: "no-report", reason, check }, "warn");
        });
        return { status: "no-report", reason };
      }
      await step.do(`continue-${round}`, async () => {
        log("captain-continue", { runId, round, check });
      });
      report = await this.#turn(step, runId, `answer-continue-${round}`, continuationPrompt(check));
    }
    if (report === null) throw new Error("the answer loop ended without a report");

    // The run's one reply, under its marker, so a retried step updates it. The fixed notes for the
    // requests the queue could not take go out with it: the webhook never posts anything itself.
    const reply = await step.do("reply", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const body = renderAnswer({
        runId,
        repo,
        headSha: config.headSha,
        comment: request.comment,
        anchor: trigger.kind === "review" ? "review-comment" : "comment",
        subject: request.subject,
        request: request.text,
        answer: report.answer,
      });
      const url =
        trigger.kind === "review"
          ? await replyInThread(
              github,
              this.#repo,
              trigger.issue,
              request.comment,
              botLogin,
              replyMarker(runId),
              body,
            )
          : await upsertMarkedComment(
              github,
              this.#repo,
              trigger.issue,
              botLogin,
              replyMarker(runId),
              body,
            );
      const notes = await this.agent.notTaken();
      for (const id of notes) {
        await upsertMarkedComment(
          github,
          this.#repo,
          trigger.issue,
          botLogin,
          replyMarker(id),
          renderNotTaken(id),
        );
      }
      if (notes.length > 0) await this.agent.clearNotTaken();
      log("captain-reply", { runId, comment: request.comment, url, notes: notes.length });
      return { url, notes: notes.length };
    });

    const findings = findingsOf(report);
    await step.do("record", async () => {
      const entries = await this.agent.appendRecordEntry(
        recordEntryOf({
          comment: request.comment,
          at: new Date().toISOString(),
          author: request.author,
          text: request.text,
          report,
          reply: reply.url,
        }),
      );
      log("captain-record", { runId, comment: request.comment, entries });
      return entries;
    });
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "answered", comment: request.comment });
    });

    return {
      status: "answered",
      comment: request.comment,
      reply: reply.url,
      findings: findings.length,
      notes: reply.notes,
    };
  }

  /**
   * One answer turn, `step.prompt` step `name`: its report; null when the turn ended without one,
   * either as text alone (`TurnFailure` `no-output`, read in a step from the submission the error
   * names) or with arguments the report schema refused, which the run continues once
   * (`docs/design/captain-agent.md` §5). Any other failure is thrown.
   */
  async #turn(
    step: ThinkWorkflowStep,
    runId: string,
    name: string,
    prompt: string,
  ): Promise<AnswerReport | null> {
    try {
      return await step.prompt(name, {
        prompt,
        output: answerReportSchema,
        timeout: CAPTAIN_STEP_MS,
      });
    } catch (error) {
      const { name: errorName, submissionId } = (error ?? {}) as {
        name?: unknown;
        submissionId?: unknown;
      };
      if (errorName === "ThinkPromptValidationError") {
        await step.do(`${name}-invalid`, async () => {
          log("captain-report-invalid", { runId, step: name, ...describeError(error) }, "warn");
        });
        return null;
      }
      if (errorName !== "ThinkPromptError" || typeof submissionId !== "string") throw error;
      const noOutput = await step.do(`${name}-ended`, async () => {
        const failure = await this.agent.turnFailure(submissionId).catch(() => null);
        return failure?.kind === "no-output";
      });
      if (!noOutput) throw error;
      return null;
    }
  }
}
