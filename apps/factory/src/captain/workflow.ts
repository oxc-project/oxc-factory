/**
 * One captain run: one maintainer's request, answered once (`docs/design/captain-agent.md` §1, §5).
 *
 * The run re-reads the comment by its id and checks live that its author is a maintainer, reads the
 * context around it as data, runs one agent turn with the typed GitHub read tools, and posts one
 * reply. A turn that needs code asks for a sandbox, or for more of the clone's history, and the run
 * gives it that in a step of its own and continues the same conversation (`docs/design/captain-agent.md`
 * §5, decisions D and E). Every write happens here, in a step: the agent returns its answer through
 * the report tool, the token its reads run on never leaves its Durable Object, and a deepen's clone
 * token never leaves its step.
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
  Octokit,
  type RepoRef,
} from "../github.ts";
import { describeError, log } from "../log.ts";
import type { PrepareOptions, Prepared } from "../sandbox-agent.ts";
import {
  CLEANUP_STEP,
  DEEPEN_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  deepenSandbox,
  prepareSandbox,
  readSkillsAt,
} from "../steps.ts";
import type { CaptainAgent, Deepened } from "./agent.ts";
import {
  CAPTAIN_CONFIG_PATH,
  allowlistRepo,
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
import {
  CAPTAIN_STEP_BUDGET,
  CAPTAIN_STEP_MS,
  MAX_CONTINUATIONS,
  MAX_NEEDS_CONTINUATIONS,
} from "./limits.ts";
import {
  SKILL_PATH,
  answerContinuePrompt,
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

/** Why a turn ended without a report: as the factory reads its end, not as the turn tells it. */
type TurnShortfall = "no-output" | "invalid" | "out-of-time";

/** A turn's end: the report it returned, or why it returned none. */
interface TurnEnd {
  /** The report the turn returned, or null when it returned none. */
  report: AnswerReport | null;
  /** Why it returned none, when it did not. */
  shortfall?: TurnShortfall;
}

/** Whether a report can be posted, or what the turn must return instead. */
type Check =
  | { ok: true }
  | { ok: false; why: "no-report"; shortfall: TurnShortfall }
  | { ok: false; why: "problem"; problem: ReportProblem }
  | { ok: false; why: "needs"; needs: CaptainNeeds };

/** What a report the factory cannot use says, in one fixed line each. */
const PROBLEMS: Readonly<Record<ReportProblem, string>> = {
  "no-answer": "your report had neither an `answer` nor a `needs`",
  both: "your report had an `answer` and a `needs` at once: return one, not both",
  "empty-needs":
    "your report's `needs` asked for nothing: say `{ sandbox: true }` or `{ history: <commits> }`, or answer",
};

/** What a turn that returned no report says, in one fixed line each. */
const SHORTFALLS: Readonly<Record<TurnShortfall, string>> = {
  "no-output":
    "your last response did not return the answer report: it ended without the report tool",
  invalid: "the arguments your last response sent to the report tool did not match the schema",
  "out-of-time": `your last turn ran out of its ${CAPTAIN_STEP_MS} before it returned a report`,
};

/** The continuation prompt after a report the factory cannot use. */
function unusablePrompt(check: Check): string {
  const why =
    check.ok || check.why === "needs"
      ? ""
      : check.why === "no-report"
        ? SHORTFALLS[check.shortfall]
        : PROBLEMS[check.problem];
  return [
    `The factory cannot post your last report: ${why}.`,
    "",
    ...budgetSection(CAPTAIN_STEP_BUDGET),
    "Return the answer report again, with `answer` and `findings`, or with `needs`.",
  ].join("\n");
}

/**
 * The continuation prompt when a request has had all the sandbox and history steps it may
 * (`MAX_NEEDS_CONTINUATIONS`): the turn answers with what it already has.
 */
function needsRefusedPrompt(needs: CaptainNeeds): string {
  const asked = [
    needs.sandbox ? "a sandbox" : "",
    needs.history > 0 ? `git history deepened to ${needs.history} commits` : "",
  ].filter((part) => part !== "");
  return [
    `The factory cannot give this turn ${asked.join(" or ")}: this request has had all ${MAX_NEEDS_CONTINUATIONS} sandbox and history steps the factory allows.`,
    "",
    "Answer the request with what you have, and say in one line what you could not check. Do not ask for a sandbox or more history again.",
    "",
    ...budgetSection(CAPTAIN_STEP_BUDGET),
    "Return the answer report now.",
  ].join("\n");
}

/** The continuation prompt for `check`. */
function continuationPrompt(check: Check): string {
  return check.ok || check.why !== "needs"
    ? unusablePrompt(check)
    : needsRefusedPrompt(check.needs);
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
  /**
   * The repository this run answers on, `owner/repo`: the agent's own, since one agent serves
   * one repository. Read at the start of `run()`, before any step, from the agent that started
   * the run; a read, so a replay reads the same.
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
  ): Promise<CaptainResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    this.#repository = await this.agent.repository();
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
    const repo = this.#repository;

    // The comment, read live by its id: never the payload's text. A request that does not stand,
    // or one whose body changed since the delivery (the trigger carries its hash), ends the run
    // with no reply, so nobody can make the App comment on demand.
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
          bodyHash: trigger.bodyHash,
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

    // The commit the skill and the prompt are read at, the allowlist, and the repositories it
    // allows. The allowlist lives in the factory's own repository (`allowlistRepo()`), never in a
    // repository the captain answers on, so no repository's maintainer can widen what the captain
    // reads. A listed repository is read only if the App is installed on it and it is public, both
    // read live: a private repository's text would otherwise reach a public reply.
    const config = await step.do("read-config", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const { data: repository } = await github.rest.repos.get(this.#repo);
      const { data: branch } = await github.rest.repos.getBranch({
        ...this.#repo,
        branch: repository.default_branch,
      });
      const allowlist = allowlistRepo(this.env);
      const allowlistName = `${allowlist.owner}/${allowlist.repo}`;
      const sameRepo = allowlistName.toLowerCase() === repo.toLowerCase();
      // The App's installation on the allowlist's repository, unless it is the captain's own.
      const { github: reader } = sameRepo ? { github } : await connectApp(this.#creds, allowlist);
      const parsed = await readCaptainConfig(reader, allowlist);
      if (!parsed.ok) {
        log(
          "captain-config-invalid",
          { runId, repository: allowlistName, path: CAPTAIN_CONFIG_PATH, error: parsed.error },
          "warn",
        );
      }
      const app = new App({ ...this.#creds, Octokit });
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
        repository: allowlistName,
        path: CAPTAIN_CONFIG_PATH,
        headSha: branch.commit.sha,
        repositories: readable,
      });
      return { headSha: branch.commit.sha, repositories: readable };
    });

    // The captain's skills at the commit its reads are at, through the API: its core skill, which
    // the factory's default stands in for when the repository has none, and the index of the
    // extras `load_skill` answers from. The bodies go into the agent's own store inside this step,
    // so no later step carries them and the log keeps only names and sizes.
    //
    // No `prepare()` has run yet, so nothing has told the agent which run this is: the store is
    // keyed by the workflow instance's id (`runId`), and `setRunId()` names it here, before the
    // first turn. The `prepare()` a turn asks for later writes the same id, so the match holds.
    const skills = await step.do("read-skills", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await this.agent.setRunId(runId);
      const read = await readSkillsAt(
        github,
        this.#repo,
        config.headSha,
        runId,
        "captain",
        SKILL_PATH,
      );
      // The set is the agent's snapshot name, never the core skill's path: `load_skill` falls
      // back to `sets[snapshotName]` on a turn that named no set.
      await this.agent.storeSkills(runId, "captain", read.skills);
      log("skill", {
        runId,
        path: SKILL_PATH,
        at: config.headSha,
        chars: read.core.text.length,
        source: read.core.source,
        extras: read.index.length,
      });
      return { core: read.core.text, index: read.index };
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

    // The pull request the request sits on, if any: the sandbox is checked out at its head, and a
    // deepen fetches its ref, so a bisect sees what the pull request changed.
    const pullRequest =
      request.subject.kind === "pull_request" ? request.subject.number : undefined;

    let turn = await this.#turn(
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
        skill: skills.core,
        index: skills.index,
        steps: CAPTAIN_STEP_BUDGET,
      }),
    );
    // A turn that asked for a sandbox or more of the clone's history gets it, in a step of its own,
    // and continues in the same conversation (`docs/design/captain-agent.md` §5, decisions D and E);
    // a turn that returned no usable report continues too, rather than ending the run with no reply.
    // A request gets at most `MAX_NEEDS_CONTINUATIONS` sandbox and history steps, and at most
    // `MAX_CONTINUATIONS` other continuations.
    let prepared: Prepared | null = null;
    let deepened: Deepened | null = null;
    let needsRounds = 0;
    let reportRounds = 0;
    for (let round = 1; ; round++) {
      const check = await step.do(
        round === 1 ? "check-report" : `check-report-${round}`,
        async (): Promise<Check> => {
          // The turn is over: its read token is revoked here, in a step, so it never lives past
          // the turn, and the Durable Object holds none between the run's steps.
          await this.agent.endTurn();
          if (turn.report === null) {
            return { ok: false, why: "no-report", shortfall: turn.shortfall ?? "no-output" };
          }
          const problem = reportProblem(turn.report);
          if (problem !== null) return { ok: false, why: "problem", problem };
          const needs = needsOf(turn.report);
          if (needs !== null) return { ok: false, why: "needs", needs };
          return { ok: true };
        },
      );
      if (check.ok) break;
      if (check.why === "needs" && needsRounds < MAX_NEEDS_CONTINUATIONS) {
        needsRounds += 1;
        const needs = check.needs;
        // The history a turn asks for lives in the clone, so a request for history alone gets the
        // sandbox that holds it too. One sandbox per run: `prepare()` starts a fresh one, so a
        // second call would throw away the clone the earlier steps deepened.
        if (prepared === null && (needs.sandbox || needs.history > 0)) {
          prepared = await step.do(
            `prepare-${round}`,
            PREPARE_STEP,
            async (): Promise<Prepared> => {
              const options: PrepareOptions = {};
              if (pullRequest !== undefined) {
                const { github } = await connectApp(this.#creds, this.#repo);
                const { data } = await github.rest.pulls.get({
                  ...this.#repo,
                  pull_number: pullRequest,
                });
                options.pullRequest = { number: data.number, sha: data.head.sha };
              }
              const result = await prepareSandbox(this.agent, this.#creds, repo, runId, options);
              log("captain-prepared", { runId, comment: request.comment, ...result });
              return result;
            },
          );
        }
        if (needs.history > 0) {
          deepened = await step.do(`deepen-${round}`, DEEPEN_STEP, () =>
            deepenSandbox(
              this.agent,
              this.#creds,
              repo,
              runId,
              needs.history,
              pullRequest === undefined ? undefined : { pullRequest },
            ),
          );
        }
        await step.do(`continue-${round}`, async () => {
          log("captain-continue", { runId, round, why: "needs", needs, prepared, deepened });
        });
        turn = await this.#turn(
          step,
          runId,
          `answer-continue-${round}`,
          answerContinuePrompt({
            repo,
            headSha: prepared?.headSha ?? config.headSha,
            request,
            needs: { sandbox: prepared !== null, history: deepened?.commits ?? 0 },
            pullRequest: pullRequest !== undefined,
            steps: CAPTAIN_STEP_BUDGET,
          }),
        );
        continue;
      }
      // A report the factory cannot use, or a request that has had all the sandbox and history
      // steps it may: one continuation more, then the run ends with no reply.
      if (reportRounds >= MAX_CONTINUATIONS) {
        const reason = "the turn returned no answer the factory could post";
        await step.do("record-no-report", async () => {
          log("run-end", { runId, status: "no-report", reason, check }, "warn");
        });
        return { status: "no-report", reason };
      }
      reportRounds += 1;
      await step.do(`continue-${round}`, async () => {
        log("captain-continue", { runId, round, why: check.why, check });
      });
      turn = await this.#turn(step, runId, `answer-continue-${round}`, continuationPrompt(check));
    }
    const report = turn.report;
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
   * One answer turn, `step.prompt` step `name`: its report, or why it returned none — as text
   * alone (`TurnFailure` `no-output`, read in a step from the submission the error names), with
   * arguments the report schema refused, or out of its time (`docs/design/captain-agent.md` §5).
   * Any other failure is thrown. The run continues a turn that returned no report, so what it read
   * and ran is not lost with it.
   */
  async #turn(
    step: ThinkWorkflowStep,
    runId: string,
    name: string,
    prompt: string,
  ): Promise<TurnEnd> {
    try {
      const report = await step.prompt(name, {
        prompt,
        output: answerReportSchema,
        timeout: CAPTAIN_STEP_MS,
      });
      return { report };
    } catch (error) {
      const { name: errorName, submissionId } = (error ?? {}) as {
        name?: unknown;
        submissionId?: unknown;
      };
      if (errorName === "ThinkPromptValidationError") {
        await step.do(`${name}-invalid`, async () => {
          log("captain-report-invalid", { runId, step: name, ...describeError(error) }, "warn");
        });
        return { report: null, shortfall: "invalid" };
      }
      // The turn outgrew its time: the factory continues the conversation with a fresh turn
      // rather than failing the run, as it does for one that returned no report.
      if (errorName === "ThinkPromptTimeoutError") {
        await step.do(`${name}-timeout`, async () => {
          log("captain-turn-timeout", { runId, step: name, timeout: CAPTAIN_STEP_MS }, "warn");
        });
        return { report: null, shortfall: "out-of-time" };
      }
      if (errorName !== "ThinkPromptError" || typeof submissionId !== "string") throw error;
      const noOutput = await step.do(`${name}-ended`, async () => {
        const failure = await this.agent.turnFailure(submissionId).catch(() => null);
        return failure?.kind === "no-output";
      });
      if (!noOutput) throw error;
      return { report: null, shortfall: "no-output" };
    }
  }
}
