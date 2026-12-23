/**
 * Which webhook deliveries start a plan run or an approval. Pure, so it is unit-tested;
 * `src/index.ts` verifies the signature, tries this route before triage's for issue events, and
 * hands the trigger to the issue's plan agent.
 */
import { findOwn, type OwnLogins } from "../app-logins.ts";
import { parseBuildBranch } from "../branches.ts";
import type { CaptainProof } from "../captain/command.ts";
import { CAPTAIN_COMMAND, isCaptainCommand } from "../captain/webhook.ts";
import type { Authority } from "../run-queue-decision.ts";
import { isBot, labelNames, type WebhookPayload } from "../webhook.ts";
import { PLAN_COMMAND, isPlanCommand, planCommandSha256 } from "./amend-command.ts";
import { hasQuoteAnswer, shownRevision, tickChanges, type Tick } from "./answers.ts";
import { hasHoldLine, heldBy } from "./hold.ts";

/**
 * A writer's `/plan add|edit|drop|confirm` on a direction's issue (`plan/amend-command.ts`),
 * re-exported here as review's route re-exports `/fix`, so `relay.test.ts` and the command
 * reference's guard collect it with the plan agent's other texts.
 */
export { PLAN_COMMAND };

/**
 * The plan labels. Writers add `plan: run` (plan, or plan again) and `plan: approved` (approve
 * the board); the factory removes `plan: run` when the run starts, and sets `plan: ready` when
 * it publishes a board. Triage skips every issue with a `plan:` label.
 */
export const PLAN_LABELS = {
  run: {
    name: "plan: run",
    color: "5319e7",
    description: "A writer adds this to have the factory plan this direction (again)",
  },
  ready: {
    name: "plan: ready",
    color: "c5def5",
    description: "The factory published a plan; a writer adds plan: approved to approve it",
  },
  approved: {
    name: "plan: approved",
    color: "0e8a16",
    description:
      "A writer adds this to approve the plan the factory published, or again to resume its build",
  },
  stop: {
    name: "plan: stop",
    color: "b60205",
    description: "A writer adds this to stop the build of an approved plan; the factory removes it",
  },
  building: {
    name: "plan: building",
    color: "fbca04",
    description: "The factory is building the approved plan",
  },
  planning: {
    name: "plan: planning",
    color: "d4c5f9",
    description: "The factory is planning this direction; it removes this when the run ends",
  },
} as const;

/**
 * The plan-free shortcut's label (`src/plan/implement.ts`): a writer adds `implement: run` to a
 * scoped issue, and the factory writes a one-task board from it, records the label as the board's
 * approval, and removes it. Triage skips every issue with an `implement:` label.
 */
export const IMPLEMENT_LABEL = {
  name: "implement: run",
  color: "1d76db",
  description:
    "A writer adds this to have the factory build this issue as it stands, as one task without a plan",
} as const;

/** Whether `name` is the shortcut's label, or any other `implement:` label. */
export function isImplementLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith("implement:");
}

/** Marks the one status comment of a direction, which every run updates. */
export function statusMarker(issue: number): string {
  return `<!-- oxc-factory:direction issue=${issue} -->`;
}

/**
 * The issue's live status comment among `comments`: the current App's, else a former App's, which
 * stays the live one until the current App posts its own (`upsertMarkedComment()` edits only the
 * current App's comment, and posts a new one beside a former App's).
 */
export function liveStatus<C extends { user?: { login: string } | null; body?: string | null }>(
  comments: readonly C[],
  own: OwnLogins,
  issue: number,
): C | null {
  const marker = statusMarker(issue);
  return findOwn(
    comments,
    own,
    (comment) => comment.user?.login,
    (comment) => comment.body?.includes(marker) ?? false,
  );
}

/** The marker of the board branch tip whose `status.json` a status comment shows. */
export function statusRevisionMarker(tip: string): string {
  return `<!-- oxc-factory:status sha=${tip} -->`;
}

/** The board branch tip whose status a status comment's text shows, or null. */
export function shownStatus(body: string): string | null {
  const matches = [...body.matchAll(/<!-- oxc-factory:status sha=([0-9a-f]{40}) -->/g)];
  return matches.length === 1 ? matches[0]![1]! : null;
}

/**
 * The bold label of a person's task's close-out box in the status comment: a writer ticks
 * `- [ ] **t01 done.** ...` once they merged their own pull request for it.
 */
export function doneLabel(task: string): string {
  return `**${task} done.**`;
}

const DONE_BOX = /^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+\*\*(t\d{2}) done\.\*\*/;

/** Each close-out box in a status comment's text, by task id: whether it is ticked. */
export function doneBoxes(body: string): Map<string, boolean> {
  const found = new Map<string, boolean>();
  for (const line of body.split(/\r?\n/)) {
    const match = DONE_BOX.exec(line);
    if (!match) continue;
    // A box listed twice is not one the factory rendered: it counts as unticked.
    found.set(match[2]!, !found.has(match[2]!) && match[1] !== " ");
  }
  return found;
}

/** The close-out boxes an edit ticked: unticked (or absent) in `from`, ticked in `to`. */
export function doneTicks(from: string, to: string): string[] {
  const before = doneBoxes(from);
  return [...doneBoxes(to)]
    .filter(([task, ticked]) => ticked && before.get(task) !== true)
    .map(([task]) => task);
}

/** Moved to `branches.ts`, beside the other branches the factory pushes to. */
export { buildBranch, parseBuildBranch } from "../branches.ts";

/** Whether `name` is one of the plan agent's labels, or any other `plan:` label. */
export function isPlanLabel(name: string): boolean {
  return name.trim().toLowerCase().startsWith("plan:");
}

/**
 * What started a plan agent's run:
 * - `plan`: `plan: run` was added; the run plans (or plans again);
 * - `approve`: `plan: approved` was added; the run records the approval of the board;
 * - `implement`: `implement: run` was added; the run writes a one-task board from the issue and
 *   records the label as its approval (`implementBoard()`), refusing an issue that has a board;
 * - `bug`: the triage agent confirmed and reproduced a bug and handed it over (`BugHandOff`); the
 *   run writes a one-task board from the investigation the trigger carries (`bugBoard()`), and
 *   approves it itself when the hand-off says so, refusing an issue that has a board (#78);
 * - `answer`: someone ticked a box in the status comment, or commented a quote-reply of a
 *   question or a task; the run records the answers and task feedback of writers and plans again,
 *   or, on a questions revision, only records them and starts the `tasks` run;
 * - `tasks`: an answer run found every design question of a questions revision answered, and
 *   starts this run itself to plan the tasks on them; it has no label and no labeler to check,
 *   and it refuses unless the branch's tip is still that questions revision, fully answered;
 * - `advance`: something an approved board's build waits for may have happened (`plan: stop`
 *   added, a build pull request closed, a person's task ticked done, a build run ended, a writer
 *   commented `/fix` on a build pull request, a person's pull request merged naming its task, a
 *   pull request merged into the default branch); the run recomputes the board's status from
 *   GitHub (`nextActions()`) and acts on it;
 * - `amend`: a writer commented a `/plan` command (`plan/amend-command.ts`) to change one task of
 *   the approved board; the trigger names only the comment and the sha256 of its delivered body,
 *   and the run re-reads the comment, checks that hash and parses it again. It drains every
 *   `/plan` comment the board's mark has not passed, its own first (`#drainAmends()` in
 *   `plan/workflow.ts`), and ends, as every run does, by advancing the board;
 * - `bump`: the weekly dependency upgrade (`BumpTrigger`). The `weekly` run the cron or
 *   `POST /run` starts filed or found the week's upgrade issue in a step, and enqueues this
 *   trigger on its plan agent; the run writes the
 *   one-task board `bumpBoard()` makes, always approves it as the factory's own hand-off (#208,
 *   q1), and its reconcile starts the build. It has no label and no labeler to check.
 * Every run ends by advancing the board too (the reconcile step), so an advance trigger the
 * queue drops behind a pending run loses nothing.
 */
export type PlanTriggerKind =
  | "plan"
  | "approve"
  | "implement"
  | "bug"
  | "answer"
  | "tasks"
  | "advance"
  | "amend"
  | "bump";

/**
 * What an `advance` trigger is about; the run recomputes everything whatever it is. A
 * `fix-request` is a writer's `/fix` on a build pull request (`src/fix-command.ts`), which the
 * review agent routed: the run reads the comment live again and the scheduler decides. A
 * `person-pr` is a person's own pull request that closed merged, its body naming the task it
 * closes out (`personBuildLine()`): the run re-reads the pull request and its merger live. A
 * `default-branch-merged` is a pull request merged into the plan repository's default branch,
 * which may have done a task's work already: the fan-out starts one for every open approved
 * board that is not finished and not the merged pull request's own (`plan/merged.ts`), and the
 * run reads the board again, as it does on any advance. A `hold` is a writer's comment that
 * holds tasks, or the deletion of one that may have held them (`plan/hold.ts`): the run reads
 * the issue's comments live, never the trigger, and records the holds in `status.json`.
 */
export type AdvanceReason =
  | "stop"
  | "pr-closed"
  | "close-out"
  | "build"
  | "review"
  | "fix-request"
  | "person-pr"
  | "hold"
  | "default-branch-merged";

/** A request to the issue's plan agent; also the PlanWorkflow's params. */
export interface PlanTrigger {
  issue: number;
  kind: PlanTriggerKind;
  /** GitHub's `X-GitHub-Delivery`. Part of the run id, so redeliveries dedupe. */
  deliveryId: string;
  /**
   * Who added the trigger's label, as the webhook's sender. Never trusted as is: the queue
   * checks their write access live, and the run refuses unless the issue's events name them as
   * the label's last adder and they can push (`checkLabeler()`). Under a `captain` proof it is
   * the maintainer whose request the captain handed on, from the request read live.
   */
  labeler?: string;
  /**
   * A `plan` or `implement` trigger the captain handed on in place of a writer's label event
   * (`docs/design/captain-agent.md` §4): the maintainer's request, the captain run that added the
   * label and the repository it did it on. The run accepts it only when every piece still holds
   * live — the request re-read by id, its author a maintainer now, the captain's own record naming
   * the label's event, that event the label's last adder, and the label still on the issue
   * (`checkLabeler()`). A proof never stands for `plan: approved`.
   */
  captain?: CaptainProof;
  /**
   * An `answer` or `amend` trigger's webhook sender: who edited the status comment or wrote the
   * comment. Checked live like `labeler`; an `amend` run also re-reads the comment's own author.
   * A `fix-request` advance's webhook sender, likewise checked live: the run also re-reads the
   * comment's own author (`fixCommandProblem()`).
   */
  sender?: string;
  /**
   * An `answer` trigger from an edit of the status comment: the boxes the edit ticked and the
   * board revision the comment showed before it, from the event's `changes`, and when.
   */
  edit?: { comment: number; revision: string | null; ticks: Tick[]; at: string };
  /**
   * An `answer` trigger from a new comment: its id. The run reads every unread quote-reply, but
   * notes only this comment's ignored answers, so an older one is not noted again on every run.
   * A `fix-request` advance: the `/fix` comment's id, which the run and the round read live.
   * An `amend` trigger: the `/plan` comment's id, which the run reads live.
   */
  comment?: number;
  /**
   * An `amend` trigger: the sha256 of the `/plan` comment's body as it was delivered
   * (`planCommandSha256()`), never the body or the parsed command. The run re-reads the comment
   * and refuses one whose body no longer has this hash: it was edited after the delivery.
   */
  sha256?: string;
  /** An `advance` trigger's cause. */
  reason?: AdvanceReason;
  /**
   * A `pr-closed` advance: the build pull request that closed. A `fix-request` advance: the build
   * pull request the `/fix` comment is on. A `person-pr` advance: the merged pull request whose
   * body named the task, which the run re-reads live. A `default-branch-merged` advance: the pull
   * request that merged, which may have done the board's work already.
   */
  pr?: number;
  /**
   * A `close-out` advance: the close-out boxes the edit of the status comment ticked, the board
   * branch tip whose status the comment showed before it (`shownStatus()`), and when. The run
   * counts them only from a writer (`sender`, checked live), and only when that tip is still the
   * one whose status it passes to `nextActions()`.
   */
  closeOut?: { comment: number; status: string | null; tasks: string[]; at: string };
  /**
   * A `tasks` trigger: the board branch tip of the fully answered questions revision the run was
   * started for. The run refuses unless the branch's tip is still that revision, fully answered,
   * so a later answer's own run plans the tasks it answered.
   */
  tip?: string;
  /**
   * A `bug` trigger's hand-over: the triage agent's capped investigation of the bug it confirmed
   * and reproduced, and whether the hand-off approves the board the run writes, which it does
   * only where the repository's config opts in (`BugHandOff.approved`). Never a webhook's: the
   * triage run enqueues the trigger on the plan agent, and its `deliveryId` is the triage
   * run's id.
   */
  bug?: BugHandOff;
  /**
   * A `bump` trigger's week: the date the week's issue is for, `YYYY-MM-DD`, which the board's
   * task names. The cron or `POST /run` reads it from the clock it files the issue by, never from
   * the issue's text, so an edited title changes no week.
   */
  week?: string;
}

/**
 * What a bug hand-off carries (`docs/design/factory-improvement-plan.md` §4, #78): the triage
 * agent's investigation of a bug it confirmed and reproduced, and whether the hand-off approves
 * the board it makes. The sender caps every piece of its text; `bugBoard()` caps it again, and
 * the brief reaches GitHub through `src/markdown.ts`.
 */
export interface BugHandOff {
  /** The investigation's summary: what is reported and what the agent found. */
  summary: string;
  /** What the agent ran to reproduce the bug, or empty. */
  steps: string;
  /** The output that shows the reported behaviour, or empty. */
  evidence: string;
  /** The cause in the code, or empty if it is unknown. */
  rootCause: string;
  /** The files the investigation names, relative to the repository root. */
  files: string[];
  /**
   * Whether the hand-off approves the board it writes; otherwise the board waits for a writer's
   * `plan: approved`. Nothing in the plan run checks why it was set: the sender decides. Triage
   * sends true only where the repository's config opts in (`triage.fast_path`) and the bug is
   * unassigned, reproduced and confidently diagnosed, and never for the factory's own issue
   * (`bugHandOff()` in `src/triage/report.ts`, `fastPathAllowed()`). Elsewhere the brief is the
   * investigation, which text from people who cannot push can steer, so the board waits for a
   * writer. Do not set it from a new sender without a rule as narrow as that one.
   */
  approved: boolean;
}

/** The trigger kinds a label's addition starts and checks the labeler of. */
export type LabelKind = Exclude<
  PlanTriggerKind,
  "answer" | "tasks" | "advance" | "bug" | "amend" | "bump"
>;

/** A trigger started by a label's addition. */
export type LabelTrigger = PlanTrigger & { kind: LabelKind };

/** A trigger a bug hand-off enqueues, which has no label of its own (`BugHandOff`). */
export type BugTrigger = PlanTrigger & { kind: "bug"; bug: BugHandOff };

/**
 * A trigger the weekly dependency upgrade enqueues, which has no label of its own: the `weekly`
 * run the cron or `POST /run` starts (`src/filing/weekly-workflow.ts`) filed or found the week's
 * issue in a step and enqueues this on its plan agent, which is the factory's own hand-off (#208).
 */
export type BumpTrigger = PlanTrigger & { kind: "bump"; week: string };

/**
 * The trigger the weekly dependency upgrade enqueues on the week's issue's plan agent. `week` is
 * the week the issue is for, `YYYY-MM-DD`, which the board's task names; `deliveryId` is the
 * cron's date or the manual run's id, so a re-delivered cron finds the run it started.
 */
export function bumpTrigger(input: {
  issue: number;
  week: string;
  deliveryId: string;
}): BumpTrigger {
  return { issue: input.issue, kind: "bump", deliveryId: input.deliveryId, week: input.week };
}

/** The label whose addition is `kind`'s trigger (`answer` has none). */
export function triggerLabel(kind: LabelKind): string {
  return kind === "plan"
    ? PLAN_LABELS.run.name
    : kind === "implement"
      ? IMPLEMENT_LABEL.name
      : PLAN_LABELS.approved.name;
}

export type PlanRoute = { trigger: PlanTrigger } | { ignore: string };

/** The Workflow instance id for a trigger: `[A-Za-z0-9_-]`, at most 100 characters. */
export function planRunId(trigger: Pick<PlanTrigger, "issue" | "kind" | "deliveryId">): string {
  return `${trigger.kind}-${trigger.issue}-${trigger.deliveryId}`;
}

/**
 * How far the issue's queue may trust a trigger (see `decide()`): the webhook's sender must be
 * able to push, checked live. A trigger with no sender is never trusted. An `advance` is never
 * trusted, a close-out tick included: it takes the pending slot only while it is empty, and never
 * displaces a pending run (a writer's `plan: run`, say), which ends by advancing the board
 * anyway. The stop label and the pull request are read from GitHub, not from the trigger; a
 * close-out's ticks are not, so one dropped behind a pending run counts for nothing, and the
 * next render of the status comment undoes them. The run checks a close-out's sender live
 * (`closedOutFact()`). A `tasks` trigger is the answer run's own, started in a step of that run
 * once the writers' answers were recorded, so it is unverified too: it never displaces a pending
 * run. A `bug` trigger is the factory's own hand-over, enqueued by the triage run once it
 * confirmed and reproduced the bug: the event is its authority, and its run reads the issue live.
 * A `bump` trigger is the factory's own hand-off too, enqueued by the cron or `POST /run` on the
 * week's issue it filed: the event is its authority, and its run reads the issue live.
 * An `answer` or `amend` trigger names its sender, checked live like a labeler: a writer's
 * comment may take or displace the pending slot.
 *
 * A `plan` or `implement` trigger the captain handed on names the maintainer as its `labeler`
 * (`captainProof()`), so the queue checks their write access live as it checks any labeler's. That
 * is the queue's check only: the run re-reads the request, the maintainer's own permission and the
 * captain's record before it acts, and refuses unless all of them hold (`checkLabeler()`).
 */
export function planAuthority(trigger: PlanTrigger): Authority {
  if (trigger.kind === "bug" || trigger.kind === "bump") return { kind: "event" };
  if (trigger.kind === "advance" || trigger.kind === "tasks") return { kind: "unverified" };
  const login =
    trigger.kind === "answer" || trigger.kind === "amend" ? trigger.sender : trigger.labeler;
  return login ? { kind: "writer", login } : { kind: "unverified" };
}

/**
 * Decides whether a webhook delivery starts a plan, approval or implement run: an
 * `issues.labeled` adding `plan: run`, `plan: approved` or `implement: run` to an open issue (not
 * a pull request) in `repo`, by someone who is not a bot; or an advance, when `plan: stop` is
 * added the same way. Everything else is ignored here, and goes on to triage's route. Who added
 * the label is read from the issue's events by the queue and again by the run, never taken from
 * the payload.
 */
export function route(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
): PlanRoute {
  if (event === "issue_comment") return routeAnswer(payload, repo, deliveryId);
  if (event !== "issues") return { ignore: `event ${event}` };
  if (payload.action !== "labeled") return { ignore: `issues.${payload.action}` };
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const issue = payload.issue;
  if (!issue) return { ignore: `${event} has no issue` };
  if (issue.pull_request !== undefined) return { ignore: "pull request" };
  const label = payload.label?.name?.trim().toLowerCase();
  const kind: PlanTriggerKind | null =
    label === PLAN_LABELS.run.name
      ? "plan"
      : label === PLAN_LABELS.approved.name
        ? "approve"
        : label === IMPLEMENT_LABEL.name
          ? "implement"
          : label === PLAN_LABELS.stop.name
            ? "advance"
            : null;
  if (!kind) return { ignore: `labeled ${payload.label?.name ?? "(none)"}` };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  if (issue.state !== "open") return { ignore: "issue is closed" };
  const labeler = payload.sender?.login;
  const trigger: PlanTrigger = { issue: issue.number, kind, deliveryId };
  if (kind === "advance") trigger.reason = "stop";
  if (labeler) trigger.labeler = labeler;
  return { trigger };
}

/**
 * Decides whether an `issue_comment` delivery may answer a plan's questions, on an open issue
 * (not a pull request) in `repo` with a `plan:` label, by someone who is not a bot:
 * - `edited`, of a bot's comment carrying the issue's status marker, where the edit ticked at
 *   least one box (`tickChanges()` of the event's `changes.body.from` and the new body); an
 *   edit that ticked only close-out boxes (`doneTicks()`), or ticked one on a comment that
 *   showed a build status (`shownStatus()`), is a `close-out` advance instead;
 * - `created`, a `/plan` command (`isPlanCommand()`): an `amend` trigger carrying the comment's
 *   id and the sha256 of the body it was delivered with, never the body or the parsed command;
 *   it comes before the quote check, so a command that also quotes a line is a command;
 * - `created`, a comment that quote-replies a question or task line (`hasQuoteAnswer()`);
 * - `created`, a comment with a line that is exactly `Hold: tNN tNN …` (`heldBy()` in
 *   `plan/hold.ts`), and `deleted`, a comment that held a task that way or by a quote-reply: a
 *   `hold` advance, which reads the issue's comments live, records the holds and lifts the ones
 *   a deleted comment held. The body only says that the comment may hold something; which tasks
 *   it holds, and whose comment it is, is the run's to read.
 * A bot's comment and the captain's mention never route, whatever they hold. Everything else is
 * ignored here, and goes on to triage's route, which skips issues with a `plan:` label. The run
 * checks the sender's write access, and that the comment is the App's status comment, live.
 */
export function routeAnswer(payload: WebhookPayload, repo: string, deliveryId: string): PlanRoute {
  const action = payload.action;
  if (action !== "edited" && action !== "created" && action !== "deleted") {
    return { ignore: `issue_comment.${action}` };
  }
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const issue = payload.issue;
  const comment = payload.comment;
  if (!issue || !comment) return { ignore: "issue_comment has no issue or comment" };
  if (issue.pull_request !== undefined) return { ignore: "pull request" };
  if (!labelNames(issue.labels ?? []).some(isPlanLabel)) return { ignore: "no plan label" };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  // The mention is the captain's alone: a request on a `plan:` issue is never an answer.
  if (isCaptainCommand(comment.body)) {
    return { ignore: `comment starts with ${CAPTAIN_COMMAND}` };
  }
  if (issue.state !== "open") return { ignore: "issue is closed" };
  const sender = payload.sender?.login;
  const base = { issue: issue.number, kind: "answer" as const, deliveryId, sender };
  if (action === "created") {
    if (isPlanCommand(comment.body)) {
      // The run re-reads the comment by its id, so a command without one names nothing to read.
      if (comment.id === undefined || isBot(comment.user)) {
        return { ignore: "a command with no comment id or no person as its author" };
      }
      return {
        trigger: {
          ...base,
          kind: "amend",
          comment: comment.id,
          sha256: planCommandSha256(comment.body ?? ""),
        },
      };
    }
    // A line that is exactly `Hold: tNN …` holds the tasks it names: nothing else reads it.
    if (hasHoldLine(comment.body ?? "")) {
      if (comment.id === undefined) return { ignore: "a hold with no comment id" };
      return {
        trigger: { ...base, kind: "advance", reason: "hold", comment: comment.id },
      };
    }
    if (!hasQuoteAnswer(comment.body ?? ""))
      return { ignore: "comment quotes no question or task" };
    return { trigger: comment.id === undefined ? base : { ...base, comment: comment.id } };
  }
  if (action === "deleted") {
    // The comment is gone, so only the run can tell what it held: it reads the board's holds
    // live and lifts the ones this comment held. A body that could have held nothing, and a
    // bot's comment, which never holds, start no run.
    if (comment.id === undefined) return { ignore: "a deleted comment with no id" };
    if (isBot(comment.user)) return { ignore: "a deleted comment of a bot's" };
    // A delivery that names no body may have held a task: the run reads the holds live and finds
    // nothing to lift when it held none.
    if (comment.body !== undefined && heldBy(comment.body).length === 0) {
      return { ignore: "deleted comment held no task" };
    }
    return { trigger: { ...base, kind: "advance", reason: "hold", comment: comment.id } };
  }
  if (!isBot(comment.user) || comment.id === undefined) {
    return { ignore: "edit of a comment that is not the factory's" };
  }
  if (!(comment.body ?? "").includes(statusMarker(issue.number))) {
    return { ignore: "edit of a comment that is not the plan's status" };
  }
  const from = payload.changes?.body?.from;
  if (from === undefined) return { ignore: "edit that did not change the body" };
  const ticks = tickChanges(from, comment.body ?? "");
  const done = doneTicks(from, comment.body ?? "");
  if (ticks.length === 0 && done.length === 0) return { ignore: "edit ticked no box" };
  // When the box was ticked: without it, the answer has no time to record.
  if (!comment.updated_at) return { ignore: "edit with no time" };
  // Close-out boxes show only under an approved board's build status, where answers are no
  // longer recorded: an edit that ticked one there is a close-out, whatever else it ticked.
  const status = shownStatus(from);
  if (ticks.length === 0 || (done.length > 0 && status !== null)) {
    return {
      trigger: {
        ...base,
        kind: "advance",
        reason: "close-out",
        closeOut: {
          comment: comment.id,
          status,
          tasks: done,
          at: comment.updated_at,
        },
      },
    };
  }
  return {
    trigger: {
      ...base,
      edit: {
        comment: comment.id,
        revision: shownRevision(from),
        ticks,
        at: comment.updated_at,
      },
    },
  };
}

/** A line of a pull request's body that names a task: `Builds #<n> t<NN>`, the whole line. */
const PERSON_BUILD_LINE = /^Builds #([1-9]\d{0,9}) (t\d{2})$/;

/**
 * The line `personBuildLine()` reads back, as a person writes it: `Builds #<issue> <task>`, the
 * whole line of their pull request's body. The issue and task are the text a person writes, so
 * the reference (`src/commands.ts`) shows the shape with placeholders.
 */
export function personBuildLineText(issue: string, task: string): string {
  return `Builds #${issue} ${task}`;
}

/**
 * The issue and task a person's pull request body names, or null: the first line that is exactly
 * `Builds #<n> t<NN>`, with nothing else on it. A body is untrusted text, so this only says
 * which task the pull request is about; the run reads the pull request, the merge and the task
 * live (`routeBuildClosed()` starts the advance, and its run decides).
 */
export function personBuildLine(body: string): { issue: number; task: string } | null {
  for (const line of body.split(/\r?\n/)) {
    const match = PERSON_BUILD_LINE.exec(line);
    if (match) return { issue: Number(match[1]), task: match[2]! };
  }
  return null;
}

/**
 * Decides whether a pull request delivery reaches a plan's scheduler, on a `closed` pull request
 * in `repo`:
 * - from a build branch in `repo` (`parseBuildBranch()`), merged or not, it starts an advance of
 *   the board of the issue the branch names;
 * - from any other branch, it starts an advance only when GitHub reports it merged and its body
 *   names a task (`personBuildLine()`): a person's pull request closing out their own task.
 *   That advance's issue comes from the body, which only names the task; the run reads the pull
 *   request, its merge and the merger live, never from the payload.
 * `src/index.ts` tries this before review's route, which ignores closed pull requests. Whoever
 * closed it, the run reads the pull request from GitHub, never from the payload.
 */
export function routeBuildClosed(
  event: string,
  payload: WebhookPayload,
  repo: string,
  deliveryId: string,
): PlanRoute {
  if (event !== "pull_request" && event !== "pull_request_target") {
    return { ignore: `event ${event}` };
  }
  if (payload.action !== "closed") return { ignore: `${event}.${payload.action}` };
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const pr = payload.pull_request;
  if (!pr) return { ignore: `${event} has no pull request` };
  const head = pr.head as { ref?: string; repo?: { full_name?: string } | null } | undefined;
  if (head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: "head is not in the repository" };
  }
  const build = parseBuildBranch(head.ref ?? "");
  if (build) {
    return {
      trigger: {
        issue: build.issue,
        kind: "advance",
        reason: "pr-closed",
        pr: pr.number,
        deliveryId,
      },
    };
  }
  // The build branch's route stays first: a build pull request's body never names another task.
  const person = pr.merged === true ? personBuildLine(pr.body ?? "") : null;
  if (!person) return { ignore: "not a build branch, and no merged task line" };
  return {
    trigger: {
      issue: person.issue,
      kind: "advance",
      reason: "person-pr",
      pr: pr.number,
      deliveryId,
    },
  };
}

/**
 * The merged pull request a fan-out wakes the open approved boards for, as the delivery describes
 * it: its number, its head ref and its body. `routeDefaultBranchMerged()` reads no more, and the
 * fan-out (`plan/merged.ts`) reads the boards.
 */
export interface MergedPull {
  number: number;
  /** The head branch the pull request merged from, which its own board's build branch names. */
  headRef: string;
  /** The body its author wrote: untrusted text, which only names the task it may close out. */
  body: string;
}

export type MergedRoute = { merged: MergedPull } | { ignore: string };

/**
 * Decides whether a closed pull request delivery is a merge into `repo`'s default branch, which
 * wakes every open approved board (`plan/merged.ts`): a `pull_request` or `pull_request_target`
 * `closed` event GitHub reports merged, whose base is that repository's default branch, as the
 * relay forwards it (a head in the same repository, a sender who is not a bot). A fork's pull
 * request and a merge queue's never arrive here: the relay forwards neither.
 *
 * It never takes the place of `routeBuildClosed()`: a build branch's own `pr-closed` advance
 * still starts, and both routes answer for one delivery. It reads nothing: it returns the merged
 * pull request's number, head ref and body, and the trigger the fan-out makes names those alone.
 */
export function routeDefaultBranchMerged(
  event: string,
  payload: WebhookPayload,
  repo: string,
): MergedRoute {
  if (event !== "pull_request" && event !== "pull_request_target") {
    return { ignore: `event ${event}` };
  }
  if (payload.action !== "closed") return { ignore: `${event}.${payload.action}` };
  if (payload.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: `repository ${payload.repository?.full_name ?? "(none)"}` };
  }
  const pr = payload.pull_request;
  if (!pr) return { ignore: `${event} has no pull request` };
  if (pr.merged !== true) return { ignore: "the pull request closed unmerged" };
  if (isBot(payload.sender)) return { ignore: `sender ${payload.sender?.login} is a bot` };
  const head = pr.head;
  if (head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    return { ignore: "head is not in the repository" };
  }
  // The base repository's own `default_branch` names the default branch, so a delivery that
  // merges into any other branch (a release branch, say) wakes no board.
  const base = pr.base;
  const defaultBranch = base?.repo?.default_branch;
  if (!defaultBranch || base?.ref !== defaultBranch) {
    return { ignore: `base ${base?.ref ?? "(none)"} is not the default branch` };
  }
  return {
    merged: { number: pr.number, headRef: head.ref ?? "", body: pr.body ?? "" },
  };
}
