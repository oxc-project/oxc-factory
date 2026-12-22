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
import { agentEnabled, planAgent, triageAgent } from "../agents.ts";
import { branchTip } from "../changes.ts";
import {
  appCredentials,
  connectApp,
  hasMaintainAccess,
  httpStatus,
  parseRepo,
  upsertMarkedComment,
  type AppCredentials,
  Octokit,
  type RepoRef,
} from "../github.ts";
import type { OwnLogins } from "../app-logins.ts";
import { readRepositoryConfig } from "../environment.ts";
import { describeError, log } from "../log.ts";
import { planBranch } from "../plan/branch.ts";
import { readEditTimes } from "../plan/direction.ts";
import { editedSinceLabel } from "../plan/implement.ts";
import {
  IMPLEMENT_LABEL,
  PLAN_LABELS,
  isImplementLabel,
  isPlanLabel,
  type PlanTrigger,
} from "../plan/webhook.ts";
import type { PrepareOptions, Prepared } from "../sandbox-agent.ts";
import {
  CLEANUP_STEP,
  DEEPEN_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  deepenSandbox,
  prepareSandbox,
  readSkillsAt,
  storeGuidesAt,
} from "../steps.ts";
import { promptTurn } from "../turn-prompt.ts";
import type { CaptainAgent, Deepened } from "./agent.ts";
import {
  captainLabel,
  captainVerbAction,
  type CaptainAction,
  type CaptainApprovingAction,
} from "./actions.ts";
import {
  CAPTAIN_CONFIG_PATH,
  allowlistRepo,
  appInstalled,
  readCaptainConfig,
  repositoryPublic,
} from "./config.ts";
import {
  appLabelEvent,
  captainDeliveryId,
  captainProof,
  captainRefusalReason,
  captainRequestText,
  readCaptainRequest,
  type CaptainRefusal,
  type CaptainRequest as CaptainProofRequest,
  type ListedLabelEvent,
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
import { attemptWrite, recordEntryOf, writtenWrite, writtenWrites } from "./record.ts";
import {
  answerReportSchema,
  captainLabelRefusalNote,
  findingsOf,
  handOffMarker,
  needsOf,
  crossReferenceMarker,
  failureMarker,
  openIssueMarker,
  openIssueTitle,
  renderAnswer,
  renderCrossReference,
  renderFailedRun,
  renderHandOffDropped,
  renderLabelStopped,
  renderNotTaken,
  renderOpenIssue,
  replyMarker,
  reportProblem,
  requestLink,
  safeWrites,
  type AnswerReport,
  type CaptainLabelRefusal,
  type CaptainNeeds,
  type CaptainSafeAction,
  type ReportProblem,
} from "./report.ts";
import { selectClassificationLabels } from "../triage/labels.ts";
import { labelNames } from "../webhook.ts";
import { TRIAGE_COMMAND, type Trigger as TriageTrigger } from "../triage/webhook.ts";
import type { Trigger } from "./webhook.ts";

/** What one captain run did. */
export type CaptainResult =
  | { status: "refused"; reason: string }
  | {
      status: "stopped";
      comment: number;
      /** The run's one reply: fixed words, because the label it added was taken off. */
      reply: string;
      reason: string;
    }
  | {
      status: "answered";
      comment: number;
      reply: string;
      findings: number;
      notes: number;
      /** How many writes the run's steps recorded, which its reply lists. */
      writes: number;
    }
  | { status: "no-report"; reason: string };

/** What one answer run leaves for the run itself: its result, and the hand-on it owes. */
interface Answer {
  result: CaptainResult;
  /** The approving write to hand the plan agent after cleanup, or null when there is none. */
  handOn: HandOn | null;
}

/**
 * The approving write the run owes the plan agent, once its label is on the issue
 * (`docs/design/captain-agent.md` §4): the label it added, the issue, and the maintainer whose
 * request stands as the approval.
 */
interface HandOn {
  /** The action's index in the report, which fixes the trigger's delivery id. */
  index: number;
  action: CaptainApprovingAction;
  issue: number;
  /** The label the run added, as GitHub spells it. */
  label: string;
  /** The request's author, read live in the label step: the plan trigger's `labeler`. */
  author: string;
}

/** What `check-label-<n>` decided: the label to add, or why the run adds none. */
type LabelDecision =
  | { ok: true; issue: number; label: string; author: string }
  | { ok: false; refusal: CaptainLabelRefusal; issue: number };

/** What the label step did: the App's own event the proof rests on, or the stop a removed label makes. */
type Labelled =
  | { outcome: "added"; issue: number; label: string; eventId: number }
  | { outcome: "stopped"; issue: number; label: string };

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

/** What one safe write step wrote: the number it wrote on, and where. */
interface Written {
  number: number;
  url: string;
}

/**
 * What `check-actions` decides before any write runs (`docs/design/captain-agent.md` §3, §10 q1):
 * whether the request's author is a maintainer now, read live, and which of the report's safe
 * writes the run may do. A member's request keeps its answer and gets none of them.
 */
interface CheckedActions {
  /** Whether the request's author is a `maintain` or an `admin` of the repository now. */
  maintainer: boolean;
  /** The safe writes to do, in the report's order, with each action's index in the report. */
  writes: { index: number; action: CaptainSafeAction }[];
  /** The one approving action the report may hold, which the label step then checks live. */
  approving: { index: number; action: CaptainApprovingAction; issue: number } | null;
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

/** The write entry the label step records before it calls `addLabels`, so a retry adds no second label. */
const LABEL_REQUEST = "label requested";

/** How often the label step reads the issue's events for the App's own `labeled` event. */
const LABEL_EVENT_READS = 6;
/** How long it waits between those reads: GitHub's events can lag the App's write. */
const LABEL_EVENT_WAIT_MS = 1_000;

/**
 * The one approving action `actions` holds, with its index in the report, or null: the caps allow
 * at most one `implement_run` or `plan_run` (`captain/actions.ts`), and the label step reads the
 * request's verb again before it adds any label.
 */
function approvingOf(actions: readonly CaptainAction[]): CheckedActions["approving"] {
  for (const [index, action] of actions.entries()) {
    if (action.action === "implement_run" || action.action === "plan_run") {
      return { index, action: action.action, issue: action.issue };
    }
  }
  return null;
}

/**
 * Whether the `plan:` label `name` says a board is building or a plan run is going on: the two
 * states a `plan_run` may not start over (`plan: building`, and `plan: planning`, which a plan run
 * holds while it works).
 */
function busyPlanLabel(name: string): boolean {
  const one = name.trim().toLowerCase();
  return one === PLAN_LABELS.building.name || one === PLAN_LABELS.planning.name;
}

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

/** The repository's label names now, as `selectClassificationLabels()` takes them. */
async function repositoryLabels(github: Octokit, ref: RepoRef): Promise<string[]> {
  const labels = await github.paginate(github.rest.issues.listLabelsForRepo, {
    ...ref,
    per_page: 100,
  });
  return labels.map((label) => label.name);
}

/**
 * The numbers among `numbers` that are issues or pull requests in `ref` now, read live, in the
 * order they were named and once each: a number that is not there is left out, so an issue a run
 * opens never links something the repository no longer has.
 */
async function liveNumbers(
  github: Octokit,
  ref: RepoRef,
  numbers: readonly number[],
): Promise<number[]> {
  const live: number[] = [];
  for (const number of numbers) {
    if (live.includes(number)) continue;
    const there = await github.rest.issues.get({ ...ref, issue_number: number }).then(
      () => true,
      (error: unknown) => {
        if (httpStatus(error) === 404) return false;
        throw error;
      },
    );
    if (there) live.push(number);
  }
  return live;
}

/**
 * The App's own issue whose body holds `marker`, or null: the repository's issues, the App's own
 * by `creator` (the current App's, then each former App's, `own`), newest first, paginated
 * (`issues.listForRepo`, as `filing/step.ts`'s `adoptedIssue()` finds the factory's own). Never a
 * search, which lags behind a new issue, so a retried `open_issue` step always finds the issue an
 * earlier attempt opened, even one a former App opened before a switch of Apps.
 */
async function markedIssue(
  github: Octokit,
  ref: RepoRef,
  own: OwnLogins,
  marker: string,
): Promise<{ number: number; html_url: string } | null> {
  for (const login of own) {
    const issues = await github.paginate(github.rest.issues.listForRepo, {
      ...ref,
      state: "all",
      creator: login,
      sort: "created",
      direction: "desc",
      per_page: 100,
    });
    const found = issues.find(
      (issue) => issue.user?.login === login && issue.body?.includes(marker),
    );
    if (found !== undefined) return { number: found.number, html_url: found.html_url };
  }
  return null;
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
    let answer: Answer;
    try {
      answer = await this.#answer(trigger, runId, step);
    } catch (error) {
      // Code outside steps reruns on every replay, and the steps below replay the run. A run that
      // wrote something before it failed says so in fixed words, listing the writes its own record
      // holds: its reply step never ran, so the writes would otherwise land silently. Best effort:
      // the run's own error is the one to report.
      await step
        .do("reply-failure", GITHUB_RETRY, async () => {
          const writes = writtenWrites(await this.agent.writes(runId));
          if (writes.length === 0) return { writes: 0 };
          const { github, botLogin } = await connectApp(this.#creds, this.#repo);
          const url = await upsertMarkedComment(
            github,
            this.#repo,
            trigger.issue,
            botLogin,
            failureMarker(runId),
            renderFailedRun({ runId, writes }),
          );
          log(
            "captain-failed-after-write",
            { runId, comment: trigger.comment, url, writes: writes.length },
            "warn",
          );
          return { url, writes: writes.length };
        })
        .catch((note: unknown) => {
          log("captain-failure-note-failed", { runId, ...describeError(note) }, "warn");
        });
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
    // The hand-on, last: after the reply, so the one change a proof allows after the label is
    // already up, and after cleanup, so the plan run it starts never meets this run's sandbox.
    if (answer.handOn !== null) {
      const handOn = answer.handOn;
      await step.do(`hand-on-${handOn.index}`, GITHUB_RETRY, () =>
        this.#handOn({
          runId,
          ...handOn,
          request: {
            issue: trigger.issue,
            kind: trigger.kind,
            comment: trigger.comment,
            bodyHash: trigger.bodyHash,
          },
        }),
      );
    }
    // After cleanup, so the next queued run on this thread never meets this run's sandbox.
    const result = answer.result;
    await step.reportComplete(result);
    return result;
  }

  async #answer(trigger: Trigger, runId: string, step: ThinkWorkflowStep): Promise<Answer> {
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
      return { result: { status: "refused", reason }, handOn: null };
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
    // extras `activate_skill` answers from. The bodies go into the agent's own store inside this step,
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
      // The set is the agent's snapshot name, never the core skill's path: `activate_skill` falls
      // back to `sets[snapshotName]` on a turn that named no set.
      await this.agent.storeSkills(runId, "captain", read.skills);
      await storeGuidesAt(this.agent, github, this.#repo, config.headSha, runId);
      log("skill", {
        runId,
        path: SKILL_PATH,
        at: config.headSha,
        chars: read.core.text.length,
        source: read.core.source,
        extras: read.names.length,
      });
      return { core: read.core.text };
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
        return { result: { status: "no-report", reason }, handOn: null };
      }
      reportRounds += 1;
      await step.do(`continue-${round}`, async () => {
        log("captain-continue", { runId, round, why: check.why, check });
      });
      turn = await this.#turn(step, runId, `answer-continue-${round}`, continuationPrompt(check));
    }
    const report = turn.report;
    if (report === null) throw new Error("the answer loop ended without a report");

    // The writes the report proposes, checked live before any of them runs: the request's author
    // must be a maintainer now, each safe write is one of the three, and the one approving action a
    // report may hold is kept for the label step, which reads the request's own verb again. A
    // member's request keeps its answer and gets no write (`docs/design/captain-agent.md` §10 q1,
    // §10 G).
    const checked = await step.do(
      "check-actions",
      GITHUB_RETRY,
      async (): Promise<CheckedActions> => {
        const { github } = await connectApp(this.#creds, this.#repo);
        // The request is read live again: the write stands on the comment as it is now, and on
        // its author's permission as it is now, never on what the earlier step saw.
        const read = await readCaptainRequest(github, this.#repo, {
          issue: trigger.issue,
          kind: trigger.kind,
          comment: trigger.comment,
          bodyHash: trigger.bodyHash,
        });
        if ("problem" in read) {
          log(
            "captain-actions-refused",
            { runId, comment: trigger.comment, why: read.problem },
            "warn",
          );
          return { maintainer: false, writes: [], approving: null };
        }
        const maintainer = await hasMaintainAccess(github, this.#repo, read.author);
        const proposed = report.actions ?? [];
        const writes = maintainer ? safeWrites(proposed) : [];
        const approving = maintainer ? approvingOf(proposed) : null;
        log("captain-actions", {
          runId,
          comment: request.comment,
          author: read.author,
          maintainer,
          proposed: proposed.length,
          writes: writes.map((write) => write.action.action),
          approving: approving?.action,
        });
        return { maintainer, writes, approving };
      },
    );

    // Each safe write in a step of its own, before the reply, standing on `check-actions`' live
    // check: the reply and the thread's record list what the factory wrote, and a retried step
    // finds its own earlier write by the run's marker, so it writes nothing twice. The approving
    // action's label step goes after these and before the reply: a run's own comment on the target
    // issue lands before its label, which the receiving run's proof allows only after the label.
    const opened: number[] = [];
    for (const { index, action } of checked.writes) {
      switch (action.action) {
        case "open_issue": {
          const written = await step.do(`write-open-issue-${index}`, GITHUB_RETRY, () =>
            this.#openIssue({ runId, index, write: action, headSha: config.headSha }),
          );
          // The issue this run opened: an approving action may name it as its target.
          if (written !== null) opened.push(written.number);
          break;
        }
        case "triage":
          await step.do(`write-triage-${index}`, GITHUB_RETRY, () =>
            this.#triage({ runId, index, write: action, author: request.author }),
          );
          break;
        case "cross_reference":
          await step.do(`write-cross-reference-${index}`, GITHUB_RETRY, () =>
            this.#crossReference({
              runId,
              index,
              write: action,
              headSha: config.headSha,
              request,
              anchor: trigger.kind === "review" ? "review-comment" : "comment",
            }),
          );
          break;
      }
    }

    // The approving action: the label a maintainer would add, checked live in a step of its own and
    // added in the next, both before the reply. A request whose first word is no listed verb, or an
    // issue the captain may not approve, gets no label, and the reply says so in a fixed line.
    let handOn: HandOn | null = null;
    let refusal: string | null = null;
    if (checked.approving !== null) {
      const approving = checked.approving;
      const label = captainLabel(approving.action);
      const decision = await step.do(`check-label-${approving.index}`, GITHUB_RETRY, () =>
        this.#checkLabel({
          runId,
          index: approving.index,
          action: approving.action,
          issue: approving.issue,
          opened,
          trigger,
        }),
      );
      if (!decision.ok) {
        refusal = captainLabelRefusalNote(decision.refusal, { label, issue: decision.issue });
      } else {
        const labelled = await step.do(`label-${approving.index}`, GITHUB_RETRY, () =>
          this.#label({
            runId,
            index: approving.index,
            action: approving.action,
            issue: decision.issue,
            label: decision.label,
          }),
        );
        if (labelled.outcome === "stopped") {
          // A label a person took off is not added again, and nothing is handed on: the run's one
          // reply says so in fixed words, and no answer is posted over it.
          const url = await step.do("reply-stopped", GITHUB_RETRY, async () => {
            const { github, botLogin } = await connectApp(this.#creds, this.#repo);
            const posted = await upsertMarkedComment(
              github,
              this.#repo,
              trigger.issue,
              botLogin,
              replyMarker(runId),
              renderLabelStopped({ runId, label: labelled.label, issue: labelled.issue }),
            );
            log(
              "captain-label-stopped",
              {
                runId,
                index: approving.index,
                issue: labelled.issue,
                label: labelled.label,
                url: posted,
              },
              "warn",
            );
            return posted;
          });
          await step.do("record-stopped", async () => {
            log("run-end", {
              runId,
              status: "stopped",
              comment: request.comment,
              reason: "the label was removed",
            });
          });
          return {
            result: {
              status: "stopped",
              comment: request.comment,
              reply: url,
              reason: "the label was removed",
            },
            handOn: null,
          };
        }
        handOn = {
          index: approving.index,
          action: approving.action,
          issue: labelled.issue,
          label: labelled.label,
          author: decision.author,
        };
      }
    }

    // The run's one reply, under its marker, so a retried step updates it. It lists every write
    // the run's steps recorded, so a maintainer sees what the factory did. The fixed notes for the
    // requests the queue could not take go out with it: the webhook never posts anything itself.
    const reply = await step.do("reply", GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const writes = writtenWrites(await this.agent.writes(runId));
      const body = renderAnswer({
        runId,
        repo,
        headSha: config.headSha,
        comment: request.comment,
        anchor: trigger.kind === "review" ? "review-comment" : "comment",
        subject: request.subject,
        request: request.text,
        answer: report.answer,
        writes,
        notes: refusal === null ? [] : [refusal],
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
      log("captain-reply", {
        runId,
        comment: request.comment,
        url,
        notes: notes.length,
        writes: writes.length,
      });
      return { url, notes: notes.length, writes: writes.length };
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
          writes: await this.agent.writes(runId),
        }),
      );
      log("captain-record", { runId, comment: request.comment, entries });
      return entries;
    });
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "answered", comment: request.comment });
    });

    return {
      result: {
        status: "answered",
        comment: request.comment,
        reply: reply.url,
        findings: findings.length,
        notes: reply.notes,
        writes: reply.writes,
      },
      handOn,
    };
  }

  /**
   * The `open_issue` write: one issue in this repository, whose title and body go through
   * `markdown.ts`, whose related numbers are read live, and whose labels are only the repository's
   * own classification labels. The attempt is recorded in the run's writes before the create, and
   * a retry finds the issue an earlier attempt opened by the run's marker in the repository's
   * issues — the App's own, newest first, never a search, which lags behind a new issue.
   */
  async #openIssue(input: {
    runId: string;
    index: number;
    write: Extract<CaptainSafeAction, { action: "open_issue" }>;
    headSha: string;
  }): Promise<Written | null> {
    const { runId, index, write, headSha } = input;
    const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
    const marker = openIssueMarker(runId, index);
    const writes = await this.agent.writes(runId);
    const attempted = writes.some((one) => one.action === index && one.state === "attempted");
    if (attempted) {
      const found = await markedIssue(github, this.#repo, ownLogins, marker);
      if (found !== null) {
        await this.agent.appendWrite(
          runId,
          writtenWrite("open_issue", index, `opened #${found.number}`),
        );
        log("captain-open-issue-found", { runId, index, issue: found.number });
        return { number: found.number, url: found.html_url };
      }
    }
    const title = openIssueTitle(write.title);
    if (title === "") {
      log("captain-write-skipped", { runId, index, name: "open_issue", why: "no-title" }, "warn");
      return null;
    }
    const labels = selectClassificationLabels(
      write.labels ?? [],
      await repositoryLabels(github, this.#repo),
    );
    const related = await liveNumbers(github, this.#repo, write.related ?? []);
    // Recorded before the call: a step that dies after the create leaves the attempt behind, and
    // its retry finds the issue by its marker instead of opening a second one.
    if (!attempted) await this.agent.appendWrite(runId, attemptWrite("open_issue", index));
    const { data } = await github.rest.issues.create({
      ...this.#repo,
      title,
      body: renderOpenIssue({
        runId,
        action: index,
        repo: this.#repository,
        headSha,
        body: write.body,
        related,
      }),
      labels,
    });
    await this.agent.appendWrite(
      runId,
      writtenWrite("open_issue", index, `opened #${data.number}`),
    );
    log("captain-write", {
      runId,
      index,
      name: "open_issue",
      issue: data.number,
      related: related.length,
      labels: labels.length,
    });
    return { number: data.number, url: data.html_url };
  }

  /**
   * The `triage` write: a `command` trigger on the issue's triage agent, the trigger a writer's
   * `/triage` makes, with the maintainer who asked as its commenter. Its delivery id is the run
   * and the action's index (`captainDeliveryId()`), so a retried step starts the same run and
   * never a second one, and `loadIssue()`'s write-access check accepts the maintainer.
   */
  async #triage(input: {
    runId: string;
    index: number;
    write: Extract<CaptainSafeAction, { action: "triage" }>;
    author: string;
  }): Promise<string | null> {
    const { runId, index, write, author } = input;
    const { github } = await connectApp(this.#creds, this.#repo);
    const { data: issue } = await github.rest.issues.get({
      ...this.#repo,
      issue_number: write.issue,
    });
    if (issue.pull_request !== undefined || issue.state !== "open") {
      log(
        "captain-write-skipped",
        { runId, index, name: "triage", issue: write.issue, why: "not an open issue" },
        "warn",
      );
      return null;
    }
    const trigger: TriageTrigger = {
      issue: issue.number,
      kind: "command",
      deliveryId: captainDeliveryId(runId, index),
      commenter: author,
      command: TRIAGE_COMMAND.toLowerCase(),
    };
    const result = await (
      await triageAgent(this.env, this.#repository, issue.number)
    ).enqueue(trigger);
    if (result.disposition === "dropped") {
      log(
        "captain-write-skipped",
        { runId, index, name: "triage", issue: issue.number, why: "the queue dropped it" },
        "warn",
      );
      return null;
    }
    await this.agent.appendWrite(
      runId,
      writtenWrite("triage", index, `started a triage of #${issue.number}`),
    );
    log("captain-write", { runId, index, name: "triage", issue: issue.number, ...result });
    return result.id;
  }

  /**
   * The `cross_reference` write: one comment on an issue or pull request in this repository, under
   * the run's marker, so a retried step edits its own comment and posts no second one. The note
   * goes through `markdown.ts`, and the fixed line below it links the request's thread, where the
   * run's reply is: the reply is posted after every write, so its own permalink does not exist yet.
   */
  async #crossReference(input: {
    runId: string;
    index: number;
    write: Extract<CaptainSafeAction, { action: "cross_reference" }>;
    headSha: string;
    request: CaptainRequest;
    anchor: "comment" | "review-comment";
  }): Promise<Written | null> {
    const { runId, index, write, headSha, request, anchor } = input;
    const { github, botLogin } = await connectApp(this.#creds, this.#repo);
    const target = await github.rest.issues
      .get({ ...this.#repo, issue_number: write.number })
      .catch((error: unknown) => {
        if (httpStatus(error) === 404) return null;
        throw error;
      });
    if (target === null) {
      log(
        "captain-write-skipped",
        { runId, index, name: "cross_reference", number: write.number, why: "not there" },
        "warn",
      );
      return null;
    }
    const body = renderCrossReference({
      runId,
      action: index,
      repo: this.#repository,
      headSha,
      note: write.note,
      reply: requestLink({
        repo: this.#repository,
        subject: request.subject,
        comment: request.comment,
        anchor,
      }),
    });
    const url = await upsertMarkedComment(
      github,
      this.#repo,
      write.number,
      botLogin,
      crossReferenceMarker(runId, index),
      body,
    );
    await this.agent.appendWrite(
      runId,
      writtenWrite("cross_reference", index, `commented on #${write.number}`),
    );
    log("captain-write", { runId, index, name: "cross_reference", number: write.number });
    return { number: write.number, url };
  }

  /**
   * The checks an approving action stands on, read live (`docs/design/captain-agent.md` §4, §10 G,
   * §10 q1): the request as GitHub has it now, its author a maintainer now, the request's own verb
   * as its first word, the target issue — the one the request is on, or one this run opened — an
   * open issue with no board and no `plan:` or `implement:` label, its title and body unedited
   * since the request, and a plan agent that serves this repository. A failure adds no label, and
   * the reply carries the fixed phrase for it.
   */
  async #checkLabel(input: {
    runId: string;
    index: number;
    action: CaptainApprovingAction;
    issue: number;
    opened: readonly number[];
    trigger: Trigger;
  }): Promise<LabelDecision> {
    const { runId, index, action, issue, opened, trigger } = input;
    const label = captainLabel(action);
    const { github } = await connectApp(this.#creds, this.#repo);
    const refuse = (refusal: CaptainLabelRefusal, why: string): LabelDecision => {
      log("captain-label-refused", { runId, index, action, issue, label, why }, "warn");
      return { ok: false, refusal, issue };
    };
    // The request, read live again: an edit refuses the label, as it refuses every write.
    const read = await readCaptainRequest(github, this.#repo, {
      issue: trigger.issue,
      kind: trigger.kind,
      comment: trigger.comment,
      bodyHash: trigger.bodyHash,
    });
    if ("problem" in read) return refuse("request-changed", read.problem);
    const author = read.author;
    if (!(await hasMaintainAccess(github, this.#repo, author))) {
      return refuse("no-maintain", "not a maintainer now");
    }
    // The verb gate: only a request whose first word, with an optional "please", is a listed verb
    // asks for a build or a plan. The report's action never decides it, and an issue's body that
    // asks for a label is data, never a request.
    if (captainVerbAction(captainRequestText(read.comment.body)) !== action) {
      return refuse("no-verb", "the request's first word asks for no build and no plan");
    }
    // The target rule: the issue the request is on, or one this run opened. Any other issue is
    // refused, so a report never approves work the request did not ask about.
    if (issue !== trigger.issue && !opened.includes(issue)) {
      return refuse("other-issue", "not the request's issue and not one the run opened");
    }
    // The repository must leave the plan agent on before any label (`agents` in
    // `.agents/environment.json`, read live from its default branch, as the webhook's own switch
    // does).
    if (!agentEnabled(await readRepositoryConfig(github, this.#repository, runId), "plan")) {
      return refuse("agent-off", "the repository turns the plan agent off");
    }
    const { data: current } = await github.rest.issues
      .get({ ...this.#repo, issue_number: issue })
      .catch((error: unknown) => {
        if (httpStatus(error) === 404) return { data: null };
        throw error;
      });
    if (current === null) return refuse("not-open", "not there");
    if (current.pull_request !== undefined || current.state !== "open") {
      return refuse("not-open", "not an open issue");
    }
    const names = labelNames(current.labels);
    if (action === "implement_run") {
      // A one-task build from the issue as it stands: no board, and no plan or implement label.
      const labelled = names.filter((name) => isPlanLabel(name) || isImplementLabel(name));
      if (labelled.length > 0) return refuse("labeled", labelled.join(", "));
      if ((await branchTip(github, this.#repo, planBranch(issue))) !== null) {
        return refuse("board", planBranch(issue));
      }
      // The title and body, unedited since the request: the board is the issue the maintainer read.
      const at = read.comment.created_at ?? null;
      if (at === null) return refuse("edited", "the request carries no time");
      const edits = await readEditTimes(github, this.#repo, issue);
      if (editedSinceLabel([edits.body, edits.title], at)) {
        return refuse("edited", "edited after the request");
      }
    } else if (names.some(busyPlanLabel)) {
      // A plan may be replanned, but not while its board builds or a plan run is going on.
      return refuse("building", names.filter(busyPlanLabel).join(", "));
    }
    return { ok: true, issue, label, author };
  }

  /**
   * The label an approving action adds, and the App's own event it stands on: the request is
   * recorded in the run's writes before the call, as every write step records its attempt, so a
   * retried step never adds the label twice. A retry reads the issue's events for the App's event
   * instead, and the step stores that event's id in the run's proof record, which the plan run the
   * captain hands on reads back (`checkCaptainProof()`). A label a person took off after the App's
   * event is not added again: the step stops the run's hand-on, and the run answers in fixed words.
   */
  async #label(input: {
    runId: string;
    index: number;
    action: CaptainApprovingAction;
    issue: number;
    label: string;
  }): Promise<Labelled> {
    const { runId, index, action, issue, label } = input;
    const { github, botLogin } = await connectApp(this.#creds, this.#repo);
    const writes = await this.agent.writes(runId);
    const requested = writes.some(
      (write) =>
        write.name === LABEL_REQUEST && write.action === index && write.state === "attempted",
    );
    if (!requested) {
      // Recorded before the call: a step that dies after it leaves the request behind, and its
      // retry reads the events instead of adding the label a second time.
      await this.agent.appendWrite(runId, attemptWrite(LABEL_REQUEST, index));
      await github.rest.issues.addLabels({ ...this.#repo, issue_number: issue, labels: [label] });
      log("captain-label-added", { runId, index, action, issue, label });
    }
    const found = await this.#appLabelEvent({ runId, index, issue, label, github, botLogin });
    if (found === null) {
      // The attempt recorded the request but no event of the App's shows: the step fails as any
      // other write that cannot be read back does, and the run's failure note lists what its
      // record holds. It never adds the label again.
      throw new Error(`The App's own \`${label}\` event on #${issue} never showed`);
    }
    if (found.removed) {
      log("captain-label-removed", { runId, index, issue, label, eventId: found.eventId }, "warn");
      return { outcome: "stopped", issue, label };
    }
    await this.agent.recordProof(runId, { issue, label, eventId: found.eventId });
    await this.agent.appendWrite(
      runId,
      writtenWrite("label", index, `added \`${label}\` to #${issue}`),
    );
    log("captain-label", { runId, index, action, issue, label, eventId: found.eventId });
    return { outcome: "added", issue, label, eventId: found.eventId };
  }

  /**
   * The App's own `labeled` event for `label` on the issue, read from the issue's events until it
   * shows: `addLabels` returns no event, and GitHub's events can lag the App's write. Null when the
   * bounded reads never showed it, which fails the step rather than adding a second label.
   */
  async #appLabelEvent(input: {
    runId: string;
    index: number;
    issue: number;
    label: string;
    github: Octokit;
    botLogin: string;
  }): Promise<{ eventId: number; removed: boolean } | null> {
    const { runId, index, issue, label, github, botLogin } = input;
    for (let attempt = 1; attempt <= LABEL_EVENT_READS; attempt++) {
      const events = await github.paginate(github.rest.issues.listEvents, {
        ...this.#repo,
        issue_number: issue,
        per_page: 100,
      });
      const found = appLabelEvent(events as ListedLabelEvent[], label, botLogin);
      if (found !== null) return found;
      if (attempt < LABEL_EVENT_READS) {
        log("captain-label-wait", { runId, index, issue, label, attempt });
        await new Promise((resolve) => setTimeout(resolve, LABEL_EVENT_WAIT_MS));
      }
    }
    return null;
  }

  /**
   * The hand-on, last: the plan agent's trigger, with the proof the label step recorded
   * (`captainProof()`), the maintainer as its `labeler`, and the delivery id the run and the
   * action's index fix, so a retried step starts the same run and never a second one. A queue that
   * dropped it, or an enqueue that failed, takes the label off again and posts one fixed note: the
   * issue is not left labeled with no run.
   */
  async #handOn(input: {
    /** The captain run that wrote the label. */
    runId: string;
    /** The action's index in the report, which fixes the trigger's delivery id. */
    index: number;
    action: CaptainApprovingAction;
    issue: number;
    label: string;
    /** The request's author, read live in the label step: the trigger's `labeler`. */
    author: string;
    /** The request the proof stands on, as the run's trigger carries it. */
    request: CaptainProofRequest;
  }): Promise<string> {
    const { runId, index, action, issue, label, author, request } = input;
    const handOff = captainProof({
      repo: this.#repository,
      request,
      author,
      run: runId,
      action: index,
    });
    const trigger: PlanTrigger = {
      issue,
      kind: action === "implement_run" ? "implement" : "plan",
      deliveryId: handOff.deliveryId,
      labeler: handOff.labeler,
      captain: handOff.captain,
    };
    let result: { disposition: string; id: string } | null = null;
    try {
      result = await (await planAgent(this.env, this.#repository, issue)).enqueue(trigger);
    } catch (error) {
      log(
        "captain-hand-on-failed",
        { runId, index, issue, label, ...describeError(error) },
        "warn",
      );
    }
    if (result !== null && result.disposition !== "dropped") {
      log("captain-hand-on", { runId, index, issue, label, kind: trigger.kind, ...result });
      return result.disposition;
    }
    log(
      "captain-hand-on-dropped",
      { runId, index, issue, label, disposition: result?.disposition },
      "warn",
    );
    await this.#withdrawLabel({ runId, index, issue, label });
    return "withdrawn";
  }

  /**
   * Takes back the label a hand-on never started the run for: the label off, and one fixed note
   * under its own marker, so a retried step posts no second one. Best effort: the reply is already
   * up, so a failure here is logged and never ends an answered run with an error.
   */
  async #withdrawLabel(input: {
    runId: string;
    index: number;
    issue: number;
    label: string;
  }): Promise<void> {
    const { runId, index, issue, label } = input;
    try {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      await github.rest.issues
        .removeLabel({ ...this.#repo, issue_number: issue, name: label })
        .catch((error: unknown) => {
          // Already off, which is the state this step wants.
          if (httpStatus(error) !== 404) throw error;
        });
      const url = await upsertMarkedComment(
        github,
        this.#repo,
        issue,
        botLogin,
        handOffMarker(runId, index),
        renderHandOffDropped({ runId, action: index, label, issue }),
      );
      log("captain-hand-on-withdrawn", { runId, index, issue, label, url }, "warn");
    } catch (error) {
      log(
        "captain-hand-on-withdraw-failed",
        { runId, index, issue, label, ...describeError(error) },
        "error",
      );
    }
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
      const report = await promptTurn(step, this.agent, name, {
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
