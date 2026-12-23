import type { Disposition } from "../run-queue.ts";
import { ThinkWorkflow, type ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent } from "agents/workflows";
import { captainAgent, filingAgent, planAgent, reviewAgent } from "../agents.ts";
import { sha256Hex } from "../captain/webhook.ts";
import { buildBranch } from "../branches.ts";
import {
  shapeCompare,
  siblingPull,
  type BaseCompare,
  type SiblingPull,
} from "../build/base-diff.ts";
import { createBuilder } from "../build/builder.ts";
import { draftComments } from "../build/draft.ts";
import { websiteUrl } from "../build/progress.ts";
import { withClosingLine } from "../build/report.ts";
import { branchState, branchTip, factoryPullRequest } from "../changes.ts";
import { readRepositoryConfig } from "../environment.ts";
import { readBaseChecks } from "../filing/checks.ts";
import { filingEnabled } from "../filing/decide.ts";
import {
  mainRedReport,
  planFailureReport,
  type CheckState,
  type Report,
} from "../filing/report.ts";
import { fileReport } from "../filing/step.ts";
import { fixCommandProblem, fixRefusalBody } from "../fix-command.ts";
import {
  appCredentials,
  connectApp,
  ensureLabels,
  hasWriteAccess,
  httpStatus,
  parseRepo,
  type Octokit,
  removeLabels,
  upsertMarkedComment,
  type AppConnection,
  type AppCredentials,
  type IssueComment,
  type RepoRef,
} from "../github.ts";
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import { describeError, log } from "../log.ts";
import { NO_POLICY, POLICY_PATH, type RepoPolicy } from "../policy.ts";
import { promptReportAgain, type ReportAsks } from "../report-again.ts";
import { isRateLimited } from "../review/pr.ts";
import {
  CLEANUP_STEP,
  GITHUB_RETRY,
  PREPARE_STEP,
  prepareSandbox,
  readPolicyFile,
  readSkillsAt,
  storeGuidesAt,
} from "../steps.ts";
import { promptTurn } from "../turn-prompt.ts";
import type { PlanAgent } from "./agent.ts";
import {
  advanceMainRead,
  baseFacts,
  buildPull,
  closedOutFact,
  carriedStatus,
  commentHolds,
  failureReports,
  fixRequestFact,
  gateFailures,
  holdFact,
  mayRemoveStop,
  mergedPaths,
  personMergeFact,
  previousBoard,
  pullFacts,
  registryChange,
  replanCheck,
  resumeFact,
  stopFact,
  type BuildAction,
  type Builder,
  type ListedComment,
  type ListedPull,
} from "./advance.ts";
import {
  APPROVAL_FILE,
  BOARD_FILE,
  MAX_COMMENT_REASON_CHARS,
  MAX_TASK_FILES,
  checkApprovedBoard,
  checkBoard,
  parseApproval,
  planOutputSchema,
  questionsOutputSchema,
  carriedQuestionsRound,
  clip,
  commentReadMark,
  commentRecords,
  mergeComments,
  planFields,
  readCommentOutcomes,
  rootError,
  thousands,
  questionsRoundOf,
  type ApprovalRecord,
  type Board,
  type BoardChanges,
  type BoardComment,
  type BoardFeedback,
  type BoardQuestion,
  type BoardTask,
  type CommentOutcomeOutput,
  type PickAnswer,
  type PlanOutput,
  type PlanPick,
  type QuestionsOutput,
  type QuestionsRevision,
  type ReadComment,
  type ValidPlan,
} from "./board.ts";
import {
  MAX_QUOTE_CHECKS,
  MAX_QUOTE_WRITERS,
  allAnswered,
  answerEffect,
  carryAnswers,
  carryQuestionKinds,
  pendingAnswers,
  previousAnswers,
  carriesOnlyFeedback,
  quoteReplies,
  resolveAnswers,
  shownRevision,
  type AnswerComment,
  type CarryRun,
  type Resolved,
} from "./answers.ts";
import {
  amendCarry,
  carryOutputSchema,
  carryRecord,
  carrySettled,
  checkCarry,
  followOnReach,
  mergeAmend,
  mergeCarry,
  type CarryOutput,
  type CommentRead,
  type CarryPlan,
  type CarryTask,
} from "./carry.ts";
import {
  EDIT_STATES,
  PLAN_COMMAND,
  amendCommentProblem,
  amendRefusalReason,
  commandRefusal,
  isPlanCommand,
  parsePlanCommand,
  planCommandSha256,
  type AmendRefusal,
} from "./amend-command.ts";
import {
  blobText,
  isOwnRevision,
  planBranch,
  readApprovedBoard,
  readBoardBranch,
  readHistory,
  treeFiles,
  writeAmend,
  writeRevision,
  writeStatus,
  type ApprovedBranch,
} from "./branch.ts";
import {
  changedUnderProof,
  checkLabeler,
  directionHash,
  loadDirection,
  readDirection,
  readClosingPull,
  readEditTimes,
  readLabeled,
  writersComments,
  type Direction,
  type DirectionRefusal,
  type Labeled,
  type ListedEvent,
  type ProofReader,
} from "./direction.ts";
import {
  SKILL_PATH,
  amendPrompt,
  carryPrompt,
  fixAmendPrompt,
  fixCarryPrompt,
  fixPlanPrompt,
  fixQuestionsPrompt,
  planPrompt,
  questionsPrompt,
} from "./prompt.ts";
import {
  amendMarker,
  boardChanges,
  closingMarker,
  notedAmends,
  answerNotesAsk,
  changeReasons,
  onHoldAsk,
  renderAmendRefused,
  renderAsk,
  renderBumpBuilding,
  renderCarryRefused,
  renderBugBuilding,
  renderBugReady,
  renderClosing,
  renderImplementing,
  noticesNow,
  renderNotices,
  renderPlanInvalid,
  renderPlanReady,
  renderRefused,
  renderStatus,
  tasksNotStartedAsk,
  failureDetail,
  failureNotice,
  plannerStepOf,
  type FailureCause,
  replanRefusalReason,
  runMarker,
  statusMarker,
  unreadComments,
  type RecordedApproval,
  type StatusInput,
  type StatusLinks,
  type UnreadComment,
} from "./report.ts";
import { committedBefore } from "./planning.ts";
import {
  STATUS_CAPS,
  closingPull,
  nextActions,
  type Action,
  type BaseFacts,
  type ClosingPull,
  type MergedWork,
  type Notice,
  type RunOutcome,
  type TaskFacts,
} from "./schedule.ts";
import { askKind, commentIdOf, minimizeSupersededAsks, openAsks, type AskKind } from "./asks.ts";
import { githubStatusComments, StatusOwner } from "../status/owner.ts";
import { nowRun, runIdsByTask, type StatusEvent } from "../status/events.ts";
import type { StatusNow } from "../status/render.ts";
import {
  RUNNING_STATES,
  STATUS_FILE,
  amendStatus,
  confirmStatus,
  parseStatus,
  type BuildStatus,
  type TaskState,
} from "./status.ts";
import { holdRecords, withHolds } from "./hold.ts";
import { rejectedStep, trackSteps } from "./track-steps.ts";
import { areaCounts, changesOutsideArea, treePaths, type TreeRead } from "./count.ts";
import { checkPlan, checkQuestions, type CommentHistory, type PreviousQuestions } from "./fit.ts";
import {
  BUG_HAND_OFF,
  BUMP_HAND_OFF,
  bugBoard,
  bumpBoard,
  changedAfterLabel,
  editedSinceLabel,
  implementBoard,
} from "./implement.ts";
import {
  IMPLEMENT_LABEL,
  PLAN_LABELS,
  liveStatus,
  triggerLabel,
  type AdvanceReason,
  type BugTrigger,
  type BumpTrigger,
  type LabelTrigger,
  type PlanTrigger,
} from "./webhook.ts";
import { isBot, labelNames } from "../webhook.ts";

/**
 * The board a `board.json` blob holds, or null when it does not parse: the bump run reads the
 * week's board it joins this way, and refuses a branch whose board it cannot read.
 */
function readShortcutBoard(text: string): Board | null {
  try {
    return JSON.parse(text) as Board;
  } catch {
    return null;
  }
}

export type PlanResult =
  | { status: "skipped"; reason: string }
  | { status: "answers-ignored"; notes: string[]; comment: string | null }
  | {
      status: "answers-recorded";
      sha: string;
      tasks: string | null;
      comment: string | null;
      /** Set on a patch: a detail question's answer recorded with no re-plan (`answerEffect()`). */
      patch?: boolean;
    }
  | { status: "published"; sha: string; tasks: number; comment: string }
  | { status: "plan-invalid"; errors: string[]; comment: string }
  | { status: "refused"; reason: string; comment: string }
  | { status: "label-refused"; reason: string; comment: string }
  | { status: "approved"; sha: string; by: string; commit: string }
  | { status: "implementing"; sha: string; by: string; commit: string; comment: string }
  /** A bug hand-off published its board, which waits for a writer's `plan: approved`. */
  | { status: "bug-ready"; sha: string; comment: string }
  /** A bug hand-off approved its own board, as its repository's config opts in, and the factory builds it. */
  | { status: "bug-building"; sha: string; by: string; commit: string; comment: string }
  /** The weekly upgrade's board, which the factory approved as its own hand-off, builds. */
  | { status: "bump-building"; sha: string; by: string; commit: string; comment: string }
  | { status: "advanced"; tip: string; actions: number }
  | { status: "on-hold"; reason: string; comment: string }
  /** An amend run changed the approved board for its `/plan` comment: `tip` is the new revision. */
  | { status: "amended"; tip: string; task: string; comment: number }
  /**
   * An amend run confirmed a task's brief for its `/plan confirm tNN` comment, so the task may
   * start: `tip` is the revision whose `status.json` says so.
   */
  | { status: "confirmed"; tip: string; task: string; comment: number };

/**
 * Most `/plan` comments one drain handles (`#drainAmends()`). Each is read by its id and its
 * author checked live, so a flood of comments costs one run a bounded number of calls; the rest
 * stay above the board's mark and not answered, and the issue's next run drains them.
 */
const MAX_DRAINED = 20;

/** The reason a `/plan drop` records on the board: the factory's own words, never the comment's. */
const DROP_REASON = "dropped by a writer's /plan drop";

/** What the drain did with one `/plan` comment. */
type AmendOutcome =
  /** The task left the board, in the revision `tip`. */
  | { kind: "dropped"; comment: number; task: string; tip: string }
  /** The task may start, in the revision `tip`. */
  | { kind: "confirmed"; comment: number; task: string; tip: string }
  /** The planner's change is on the board, in the revision `tip`: the task it edited or added. */
  | { kind: "amended"; comment: number; task: string; tip: string }
  /** The factory answered with a note (`url`) and changed nothing but the mark. */
  | { kind: "refused"; comment: number; reason: string; url: string }
  /** A bot's comment, or one by someone who cannot push: no reply at all. */
  | { kind: "silent"; comment: number }
  /** An `add` or `edit` the drain stops at: its planner turn is the run's, never the step's. */
  | { kind: "pending"; comment: number; pending: AmendPending };

/**
 * A `/plan add` or `/plan edit` comment the drain stopped at: everything the run's planner turn
 * reads, and nothing the drain alone decides. The drain has already checked the comment, its
 * author and the board; the turn re-reads what it must write on.
 */
interface AmendPending {
  comment: number;
  /** The comment's author, as the drain checked them live. */
  by: string;
  /** When the comment was written, for the synthetic feedback entry (`amendFeedback()`). */
  at: string;
  command: "add" | "edit";
  /** The task an `edit` names; null for an `add`, which names none. */
  task: string | null;
  /** The writer's instruction, untrusted: the comment's words after the command's own. */
  instruction: string;
  /** The approved board as the drain read it: what the planner reads and `checkCarry()` checks. */
  board: Board;
  /** That board as JSON text, which the prompt shows. */
  boardText: string;
  /** The board branch's tip the drain read, and the revision the approval names. */
  tip: string;
  approvedSha: string;
  /** The status the drain read: each task's state, for the follow-on check (q2). */
  status: BuildStatus;
}

/** The board an amend left, as the status comment shows it: what `#showAmendStatus()` renders. */
interface AmendShown {
  board: Board;
  status: BuildStatus;
  tip: string;
  approvedSha: string;
  approval: RecordedApproval;
}

/** What one drain (`#drainAmends()`) did. */
interface Drained {
  /** Why it handled no comment, or null. */
  skipped: string | null;
  outcomes: AmendOutcome[];
  /** The comments it left for the issue's next run, past `MAX_DRAINED`. */
  left: number;
  /** The board it changed, to show in the status comment; null when the drain changed no task. */
  shown: AmendShown | null;
  /** The `add` or `edit` it stopped at, whose planner turn is the run's; null when it stopped at none. */
  pending: AmendPending | null;
}

/** What an amend's planner turn reads, once per run (`#amendSetup()`). */
interface AmendSetup {
  /** The default branch's head the sandbox cloned, which the planner reads. */
  headSha: string;
  /** The repository's policy there; `NO_POLICY` when the file is invalid. */
  policy: RepoPolicy;
  /** Whether that policy is invalid: the turn refuses as a board on hold. */
  policyProblem: boolean;
  /** The repository's root names there, for the changed tasks' patterns. */
  root: string[];
  /** The plan skill's text, which the prompt carries. */
  skill: string;
  /** The direction the board was planned for, as the planner sees it. */
  direction: Direction;
}

/**
 * Why an amend turn's note refused the change: fixed words, plus the planner's own reason or error
 * list where `#refuseCarry()` shows it, and never the writer's instruction.
 */
type AmendNote =
  | { kind: "on-hold" }
  | { kind: "follow-on"; tasks: readonly string[] }
  | { kind: "id-used"; tasks: readonly string[] }
  | { kind: "id-taken"; tasks: readonly string[] }
  | { kind: "moved" }
  | { kind: "broader"; reason: string }
  | { kind: "invalid"; errors: readonly string[] };

/**
 * The feedback entry an amend's check reads, for the task its comment names: `checkCarry()` lets a
 * named task change, and the tasks one hop from it with a reason (`followOnReach()`). An `add`
 * names no task, so no other task may change at all. The entry is synthetic — the writer's words
 * are the comment's, which the prompt shows as data, and an amend records no feedback on the board
 * — so its text is empty and is never stored.
 */
function amendFeedback(pending: AmendPending): BoardFeedback[] {
  if (pending.task === null) return [];
  return [
    {
      task: pending.task,
      text: "",
      by: pending.by,
      at: pending.at,
      comment: pending.comment,
      revision: pending.tip,
    },
  ];
}

/**
 * The ids of the reach's tasks an amend would change that have started work (q2): a follow-on must
 * be a task an `edit` may act on (`EDIT_STATES`: waiting, failed, or waiting for a confirm). A
 * task the status does not hold refuses too: a change the factory cannot place is not one it may
 * make. `reach` is `followOnReach()`'s set for an `edit`, and empty for an `add`.
 */
function amendStartedFollowOns(
  carry: CarryPlan,
  reach: ReadonlySet<string>,
  status: BuildStatus,
): string[] {
  const states = new Map(status.tasks.map((task) => [task.id, task.state]));
  return carry.changes
    .filter((change) => reach.has(change.task.id))
    .filter((change) => {
      const state: TaskState | undefined = states.get(change.task.id);
      return state === undefined || !EDIT_STATES.includes(state);
    })
    .map((change) => change.task.id);
}

/**
 * The checks an amend's answer must pass beyond `checkCarry()`'s, which reads a re-plan's answer:
 * a re-plan may change the summary and add tasks, and an amend may do neither of those beyond what
 * its command asks. An amend keeps the approved board's summary, an `edit` adds no task, and an
 * `add` returns exactly one new task. Without them a summary-only answer passes every check and
 * then fails the run on an id it does not have, and the fix round cannot correct it.
 */
function amendOutputErrors(carry: CarryPlan, pending: AmendPending): string[] {
  const errors: string[] = [];
  if (carry.summary !== null) {
    errors.push(
      "summary: an amend keeps the approved board's summary, and the instruction may not change it; leave `summary` out",
    );
  }
  // A broader-change declaration changes nothing here: it is refused as such, with its own note.
  if (carry.broader !== null) return errors;
  if (pending.task === null) {
    if (carry.adds.length !== 1) {
      const count = carry.adds.length === 0 ? "none" : carry.adds.length;
      errors.push(
        `adds: an \`${PLAN_COMMAND} add\` returns exactly one new task, and this returns ${count}; return the one task the instruction needs`,
      );
    }
    return errors;
  }
  for (const add of carry.adds) {
    errors.push(
      `${add.task.id}: is added, but an \`${PLAN_COMMAND} edit\` changes only the task it names and its follow-ons, and never adds a task; a new task needs its own \`${PLAN_COMMAND} add\``,
    );
  }
  return errors;
}

/**
 * The ids the board has ever used: its own tasks', and every id its cumulative amend record lists,
 * which keeps a task an earlier amend added and a later one dropped. A new task may take none of
 * them: the runs and the pull requests of the old one are keyed by its id.
 */
function amendUsedIds(board: Board): Set<string> {
  const record = amendCarry(board.amend ?? []);
  return new Set([
    ...board.tasks.map((task) => task.id),
    ...record.named,
    ...record.follow_ons.map((item) => item.id),
    ...record.adds.map((item) => item.id),
    ...record.drops.map((item) => item.id),
  ]);
}

/**
 * The errors `validatePlan()` gives a changed or added task's area: its file count at the commit
 * the planner read (`counts`, the size proxy `MAX_TASK_FILES` caps), its patterns against the
 * repository's root (`rootError()`), and its `changes` against the tree (`changesOutsideArea()`).
 * An amend checks the tasks it changed or added only, so an untouched task's area may have drifted
 * since the board was approved without refusing it. Worded as `validatePlan()` words them, since
 * the fix round reads them.
 */
function amendAreaErrors(
  tasks: readonly CarryTask[],
  root: readonly string[],
  counts: Readonly<Record<string, number>>,
  paths: readonly string[],
): string[] {
  const errors: string[] = [];
  for (const task of tasks) {
    for (const file of task.files) {
      const slip = rootError(file, root);
      if (slip !== null) errors.push(`${task.id}: the pattern ${JSON.stringify(file)} ${slip}`);
    }
    const count = counts[task.id];
    if (count !== undefined && count > MAX_TASK_FILES) {
      errors.push(
        `${task.id}: its area matches ${thousands(count)} files at the commit the plan read, over the ${MAX_TASK_FILES}-file cap; split the task, or narrow its area`,
      );
    }
    for (const { change, file } of changesOutsideArea(paths, task.changes ?? [], task.files)) {
      const written = file === change ? "" : ` (written ${JSON.stringify(change)})`;
      errors.push(
        `${task.id}: its changes name ${file}${written}, which matches none of its area patterns (${task.files.map((pattern) => JSON.stringify(pattern)).join(", ")}); add the file to its area, or drop it from its changes`,
      );
    }
  }
  return errors;
}

/** Why an amend turn's note refused the change, as the log and the run's result say it. */
function amendNoteReason(refusal: AmendNote): string {
  switch (refusal.kind) {
    case "on-hold":
      return "the board is on hold";
    case "follow-on":
      return `a follow-on has started work: ${refusal.tasks.join(", ")}`;
    case "id-used":
      return `the new task's id was used on this board before: ${refusal.tasks.join(", ")}`;
    case "id-taken":
      return `the new task's id names an existing build branch or pull request: ${refusal.tasks.join(", ")}`;
    case "moved":
      return "the board changed while the factory planned the change";
    case "broader":
      return "the instruction needs a broader change than an amend may make";
    case "invalid":
      return "the planner's change does not pass the board's checks";
  }
}

/**
 * The amend's planner turns, in order: the base turn and the three fix turns after it, each with
 * the errors the last one left. (`MAX_AMEND_TURNS` bounds something else: the `/plan` comments one
 * run drains.)
 */
const AMEND_TURNS: readonly (1 | 2 | 3 | 4)[] = [1, 2, 3, 4];

/**
 * The suffix an amend turn's steps take: the base turn's names have none, the first fix turn's is
 * `-fixed` (as they were with one fix round), and each later one adds its number.
 */
function amendStepSuffix(attempt: number): string {
  return attempt === 1 ? "" : attempt === 2 ? "-fixed" : `-fixed-${attempt - 1}`;
}

/** The step name the amend's turn `attempt` prompts under: the base turn's, then the fix turns'. */
function amendTurnStep(prefix: string, attempt: number): string {
  return attempt === 1
    ? `${prefix}-amend`
    : attempt === 2
      ? `${prefix}-fix-amend`
      : `${prefix}-fix-amend-${attempt - 1}`;
}

/**
 * The note an amend run posts when its planner turn could not change the board: the comment it
 * answers, then a fixed phrase, with the planner's own reason or error list where a re-plan's
 * refusal shows it. The writer's instruction is never echoed, and no login is named, so it pings
 * no one. It carries `amendMarker()`, so the comment is answered once and never planned again.
 */
function renderAmendNote(input: {
  repo: string;
  issue: number;
  comment: number;
  runId: string;
  refusal: AmendNote;
}): string {
  const { repo, issue, comment, runId, refusal } = input;
  if (refusal.kind === "on-hold") {
    return renderAmendRefused({ repo, issue, comment, refusal: { kind: "on-hold" } });
  }
  // The re-plan's own texts: a broader change and an invalid output read the same here, with the
  // planner's words as data, and the amend marker keeps the comment handled.
  if (refusal.kind === "broader") {
    return `${amendMarker(issue, comment)}\n${renderCarryRefused({ runId, reason: refusal.reason })}`;
  }
  if (refusal.kind === "invalid") {
    return `${amendMarker(issue, comment)}\n${renderPlanInvalid(runId, refusal.errors, AMEND_TURNS.length)}`;
  }
  const named = (ids: readonly string[]) => ids.map((id) => `\`${id}\``).join(", ");
  const answer =
    refusal.kind === "follow-on"
      ? `the change it planned reaches ${named(refusal.tasks)}, which has started work; comment the command again once its run ends, or narrow the instruction`
      : refusal.kind === "id-used"
        ? `the new task's id ${named(refusal.tasks)} was used on this board before; give the task an id the board has never used`
        : refusal.kind === "id-taken"
          ? `the new task's id ${named(refusal.tasks)} names an existing build branch or pull request; give the task an id nothing has built`
          : "the board changed while the factory planned the change; comment the command again";
  return [
    amendMarker(issue, comment),
    `Re [this comment](https://github.com/${repo}/issues/${issue}#issuecomment-${comment}): The factory did not change the board for this ${PLAN_COMMAND} command: ${answer}.`,
  ].join("\n");
}

/**
 * The most `add` and `edit` turns one run takes (`#amendDrains()`): each is a planner turn of up
 * to an hour, and the comments after the last one stay above the board's mark for the issue's
 * next run.
 */
const MAX_AMEND_TURNS = 3;

/** The approved board a drain acts on, as it reads it now. */
type AmendBoard =
  /** No board a `/plan` command can change: refused with `refusal`, nothing written. */
  | { kind: "blocked"; refusal: AmendRefusal }
  /** An approved board the scheduler has not written a status for yet: the comments wait. */
  | { kind: "wait" }
  | {
      kind: "ok";
      read: ApprovedBranch;
      board: Board;
      approval: ApprovalRecord;
      status: BuildStatus;
      policy: RepoPolicy;
    };

/** What an advance's main step found, and did to `status.json`. */
type Advanced =
  /**
   * `closed`: the advance skipped a closed issue (a person's close, or any close but the merge of
   * the board's last pull request), whatever its board's approval, so the board leaves the
   * registry (`#registry()`).
   */
  | { kind: "skip"; reason: string; closed?: boolean }
  /**
   * `reasons`: the planner's reasons the board's last re-plan recorded (`what_changed`), which the
   * on-hold ask lists, since no status can be written beside a board that fails the checks.
   */
  | { kind: "problem"; reason: string; details: string[]; reasons: string[] }
  | {
      kind: "ok";
      board: Board;
      approvedSha: string;
      approval: RecordedApproval;
      status: BuildStatus;
      /** The board branch's tip after the write: the one whose `status.json` is `status`. */
      tip: string;
      actions: Action[];
      buildingLabel: boolean;
      stop: number | "unknown" | null;
      /** The board's last pull request, which should end with `Closes #<issue>` (`advance-closing`). */
      closing: ClosingPull | null;
      /**
       * That pull request, when its merge already closed the issue (`readClosingPull()`); absent
       * from a result recorded before this field existed.
       */
      closedBy?: number | null;
      /**
       * The failures this advance files (`failureReports()`): the tasks it moved into `failed`
       * or `needs-person` on a failure q2 names. Absent from a result recorded before it existed.
       */
      filings?: Report[];
      /**
       * Whether this advance read the default branch's current head red, so its own step files
       * `main:red` (`#fileMainRed()`). Absent from a result recorded before it existed.
       */
      mainRed?: boolean;
    };

/**
 * The advance reasons that record a merge: only there does a merge this advance reads make a
 * sibling's pull request conflict, and only there may GitHub still be computing its `mergeable`.
 */
const MERGE_READ_REASONS: ReadonlySet<AdvanceReason> = new Set<AdvanceReason>([
  "pr-closed",
  "person-pr",
  "default-branch-merged",
]);

/** How many times an advance after a merge re-reads a pull request whose `mergeable` is null. */
const MERGEABLE_ATTEMPTS = 3;
/** How long it waits between those reads. */
const MERGEABLE_WAIT_MS = 2_000;

/**
 * The advance's read of `pull`, re-read while GitHub computes its `mergeable` (`null`) on a pull
 * request that is still open, on an advance that records a merge (`MERGE_READ_REASONS`): a merge
 * makes a sibling's pull request conflict, and GitHub answers `null` for a moment after it, so a
 * single read would find no conflict and no advance would follow to find it. A few reads with a
 * short wait between them, then the pull request as the last read left it, `null` included: the
 * next advance reads it again. Every other advance reads once, as it did.
 */
async function mergeablePull(
  github: Octokit,
  ref: RepoRef,
  pull: ListedPull,
  reason: AdvanceReason | undefined,
  runId: string,
): Promise<ListedPull> {
  if (reason === undefined || !MERGE_READ_REASONS.has(reason)) return pull;
  for (
    let attempt = 1;
    (pull.mergeable ?? null) === null && pull.state === "open" && attempt <= MERGEABLE_ATTEMPTS;
    attempt++
  ) {
    log("advance-mergeable-unknown", { runId, pr: pull.number, attempt });
    await new Promise((resolve) => setTimeout(resolve, MERGEABLE_WAIT_MS));
    pull = (await github.rest.pulls.get({ ...ref, pull_number: pull.number })).data;
  }
  return pull;
}

/** The blob SHA of each regular file at the root of tree `tree`. */
async function rootFiles(
  github: Octokit,
  ref: RepoRef,
  tree: string,
): Promise<Map<string, string>> {
  const { data } = await github.rest.git.getTree({ ...ref, tree_sha: tree });
  const files = new Map<string, string>();
  for (const entry of data.tree) {
    if (entry.type === "blob" && entry.mode === "100644" && entry.path && entry.sha) {
      files.set(entry.path, entry.sha);
    }
  }
  return files;
}

/**
 * The status of the newest approved board before `approvedSha` on the board branch at `tip`,
 * whose history `readApprovedBoard()` checked is the App's own and complete: the status a
 * re-plan carries (`carriedStatus()`). Null when no earlier revision holds one. Reads one tree per
 * earlier revision, once per approval: the first advance writes the carried status.
 */
async function previousStatus(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  tip: string,
  approvedSha: string,
): Promise<{ found: { board: Board; status: BuildStatus } | null } | { problem: string }> {
  const { commits, complete } = await readHistory(github, ref, issue, tip);
  const index = commits.findIndex((commit) => commit.sha === approvedSha);
  if (!complete || index < 0) return { problem: `the history below ${approvedSha} cannot be read` };
  for (const commit of commits.slice(index + 1)) {
    const tree = (commit.commit as { tree?: { sha?: string } }).tree?.sha;
    const files = tree
      ? await rootFiles(github, ref, tree)
      : await treeFiles(github, ref, commit.sha);
    const statusBlob = files.get(STATUS_FILE);
    if (statusBlob === undefined) continue;
    const approvalBlob = files.get(APPROVAL_FILE);
    const boardBlob = files.get(BOARD_FILE);
    const approval =
      approvalBlob === undefined ? null : parseApproval(await blobText(github, ref, approvalBlob));
    const board =
      boardBlob === undefined ? null : previousBoard(await blobText(github, ref, boardBlob));
    if (approval === null || board === null) {
      return { problem: `the earlier approved board at ${commit.sha} cannot be read` };
    }
    const status = parseStatus(
      await blobText(github, ref, statusBlob),
      board,
      approval.approved_sha,
      STATUS_CAPS,
    );
    if (!status.ok) {
      return {
        problem: `the status of the earlier approved board at ${commit.sha} cannot be carried (${status.errors.join("; ")})`,
      };
    }
    return { found: { board, status: status.status } };
  }
  return { found: null };
}

type Comments = Awaited<
  ReturnType<Awaited<ReturnType<typeof connectApp>>["github"]["rest"]["issues"]["listComments"]>
>["data"];

/** `quoteReplies()` over `comments`, each author checked live with `hasWriteAccess`. */
function readQuoteReplies(
  github: Awaited<ReturnType<typeof connectApp>>["github"],
  ref: RepoRef,
  comments: Comments,
  after: number,
): Promise<{ quotes: AnswerComment[]; readThrough: number; unchecked: boolean }> {
  return quoteReplies(comments, after, (login) => hasWriteAccess(github, ref, login));
}

/**
 * The names at the root of the tree of commit `commit`, a directory's with a trailing `/`, for
 * `validatePlan()`'s check that a task's patterns start with an existing root name or a new one,
 * not a near miss of one. A read that fails throws, so the step retries it; it never counts as
 * an empty root.
 */
async function rootNames(
  github: Awaited<ReturnType<typeof connectApp>>["github"],
  ref: RepoRef,
  commit: string,
): Promise<string[]> {
  const { data } = await github.rest.git.getTree({ ...ref, tree_sha: commit });
  if (data.truncated) throw new Error(`The tree of ${commit} is too large to list.`);
  return data.tree.flatMap((entry) =>
    entry.path ? [entry.type === "tree" ? `${entry.path}/` : entry.path] : [],
  );
}

/**
 * The tree at `commit`, from the trees API read recursively: the files each task's area matches
 * (`areaCounts()`), the size proxy `validatePlan()` checks, so a task whose area is a package
 * rather than a directory is refused before it is built, and every file's path, which
 * `validatePlan()` resolves a task's `changes` against (`changesOutsideArea()`). A truncated
 * listing throws, so the step retries and then fails: a count from part of the tree is no count.
 */
async function countFilesAt(
  github: Awaited<ReturnType<typeof connectApp>>["github"],
  ref: RepoRef,
  commit: string,
  tasks: unknown,
): Promise<TreeRead> {
  const { data } = await github.rest.git.getTree({ ...ref, tree_sha: commit, recursive: "1" });
  const paths = treePaths(data);
  return { counts: areaCounts(paths, tasks), paths };
}

/** A board's `replan`, or null when its text is not a board's. */
function boardReplan(text: string): boolean | null {
  try {
    const replan: unknown = (JSON.parse(text) as { replan?: unknown }).replan;
    return typeof replan === "boolean" ? replan : null;
  } catch {
    return null;
  }
}

/** What a refused plan, answer or tasks run's Planning line says. */
const REFUSED_RESULT = "refused; the run's comment says why";

/**
 * The `what_changed` a board's text holds, or undefined: the reasons an on-hold ask lists, read
 * from the board the advance could not build.
 */
function readChanges(text: string | null): BoardChanges | undefined {
  if (text === null) return undefined;
  try {
    const changes: unknown = (JSON.parse(text) as { what_changed?: unknown }).what_changed;
    return typeof changes === "object" && changes !== null ? (changes as BoardChanges) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The status comment's URL on `issue`, or null if there is none yet: the current App's, else a
 * former App's (`findOwn()`).
 */
async function findStatus(
  github: Awaited<ReturnType<typeof connectApp>>["github"],
  ref: RepoRef,
  issue: number,
  own: OwnLogins,
): Promise<string | null> {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  return liveStatus(comments, own, issue)?.html_url ?? null;
}

/**
 * Whether an error is a timeout, to choose among the factory's own failure phrases: by its name
 * (`ThinkPromptTimeoutError` for a prompt step), or, for any other step, its message, since a
 * prompt's error carries the agent's own text, which may mention a timeout.
 */
function timedOut(error: unknown, step: string | null): boolean {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  if (/timeout/i.test(String(name))) return true;
  // A prompt's error carries the planner's own text, which may mention a timeout.
  return plannerStepOf(step ?? "") === null && /\btimed out\b/i.test(String(message));
}

/**
 * The previous board as the plan's checks read it (`PreviousQuestions`): its questions, answers,
 * settled list and picks, the writers' comments that may reopen a settled question, and the
 * approval `approval.json` records when the board was approved, which settles its recommendations
 * as the approver's `accepted` answers (`carrySettled()`). The picks go whole, answered or not, so
 * the checks see every id the board used and count the answered ones the revision carries on. Null
 * when the run read no board. The checks read it whether or not the issue's title and body changed,
 * so a dropped answer and a settled list past the cap are refused where the fix round can correct
 * the output.
 */
function previousQuestions(
  previousBoard: string | null,
  direction: Direction,
  approval: ApprovalRecord | null,
): PreviousQuestions | null {
  const previous = previousAnswers(previousBoard);
  return previous === null ? null : { previous, comments: direction.comments, approval };
}

/**
 * The picks a published revision carries: the plan's own, each stamped with the run's `planned_at`
 * as its `asked_at`, as `carryAnswers()` stamps a question's, and the previous board's answered
 * picks, whole with their `asked_at` and the answer a writer gave them. A pick nobody answered is
 * not carried: it was the previous board's own, and the re-plan records it again or not. A
 * revision that carries none writes no list, as every board before picks did. A questions
 * revision carries the answered ones too, so a value a writer gave never lives only in a brief
 * (`fit.ts` counts the same list against the status comment's budget).
 */
function carriedPicks(
  plan: readonly PlanPick[] | undefined,
  previous: readonly PlanPick[] | undefined,
  at: string,
): PlanPick[] | undefined {
  const stamped = (plan ?? []).map((pick) => ({ ...pick, asked_at: at }));
  const answered = (previous ?? []).filter(
    (pick): pick is PlanPick & { answer: PickAnswer } => pick.answer !== undefined,
  );
  const picks = [...stamped, ...answered];
  return picks.length === 0 ? undefined : picks;
}

/**
 * What a run read of the direction's writer comments, as the board records them (`CommentRead`):
 * each comment's id, its author and the SHA-256 of its body, oldest first, and the last id it
 * read — the mark the board's `comments_read_through` takes. The hash is the body's, so a comment
 * edited after the run read it no longer matches its record, and the next run reads it as new. A
 * comment the read had no id for records nothing.
 */
async function readComments(direction: Direction): Promise<CommentRead> {
  const comments: ReadComment[] = [];
  for (const comment of direction.comments) {
    if (comment.id === undefined) continue;
    comments.push({ id: comment.id, by: comment.author, sha256: await sha256Hex(comment.body) });
  }
  const last = comments.at(-1);
  return last === undefined ? { read_through: 0, comments } : { read_through: last.id, comments };
}

/**
 * The previous board's comment record and mark, from `board.json`'s text as the runs pass it
 * around: its `comments` and `comments_read_through`, and nothing when the text is no board, or
 * a board planned before the record existed.
 */
function previousComments(previousBoard: string | null): {
  comments: BoardComment[];
  readThrough: number;
} {
  if (previousBoard === null) return { comments: [], readThrough: 0 };
  let board: unknown;
  try {
    board = JSON.parse(previousBoard);
  } catch {
    return { comments: [], readThrough: 0 };
  }
  if (typeof board !== "object" || board === null || Array.isArray(board)) {
    return { comments: [], readThrough: 0 };
  }
  const { comments, comments_read_through: mark } = board as {
    comments?: unknown;
    comments_read_through?: unknown;
  };
  return {
    comments: Array.isArray(comments) ? (comments as BoardComment[]) : [],
    readThrough: typeof mark === "number" && Number.isInteger(mark) && mark > 0 ? mark : 0,
  };
}

/**
 * The comment history a plan or questions check reads (`CommentHistory`): the previous board's
 * records and mark, and the comments this run read, each of which the check wants an outcome for
 * unless the board already records it (`commentOutcomeErrors()` in `fit.ts`).
 */
function commentHistory(previousBoard: string | null, read: CommentRead): CommentHistory {
  const previous = previousComments(previousBoard);
  return {
    previous: { comments: previous.comments, comments_read_through: previous.readThrough },
    comments: read.comments ?? [],
  };
}

/**
 * The comment record a planning run publishes: the previous board's records with this run's on
 * top (`mergeComments()`), one entry per comment the planner gave an outcome, and the mark moved
 * to the last comment the run read, never over one it has no outcome for (`commentReadMark()`;
 * the plan's checks refuse such a plan, so this holds the line on any path they miss). Null when
 * the run read no comment and recorded none, so a board that records nothing keeps its text.
 */
function publishedComments(
  previousBoard: string | null,
  read: CommentRead,
  outcomes: readonly CommentOutcomeOutput[],
): { comments: BoardComment[]; mark: number } | null {
  const previous = previousComments(previousBoard);
  const records = mergeComments(previous.comments, commentRecords(read.comments ?? [], outcomes));
  const mark =
    commentReadMark({
      previous: previous.readThrough,
      through: read.read_through,
      read: read.comments ?? [],
      records,
    }) ?? 0;
  return records.length === 0 && mark === 0 ? null : { comments: records, mark };
}

/**
 * The outcomes an answer run records, one per quote-reply it read: `applied` for each comment it
 * resolved into task feedback (with the tasks that feedback names), into an answer to a question
 * (`direction` for a design question, the question's tasks for a detail one) or into an answer to
 * a pick (`direction`, as an Other answer is: the re-plan plans by the value the writer gave), and
 * `not read` for each one it skipped, with the factory's reason from `resolveAnswers()`'s notes.
 * A comment that is no quote-reply records nothing here: the run gave it no outcome, so the next
 * full re-plan gives it one.
 */
function answerCommentOutcomes(
  resolved: Resolved,
  quotes: readonly AnswerComment[],
  questions: readonly BoardQuestion[],
): CommentOutcomeOutput[] {
  const read = new Set(quotes.map((quote) => quote.id));
  const applied = new Map<number, { tasks: string[]; direction: boolean }>();
  const apply = (comment: number | null, tasks: readonly string[], direction: boolean) => {
    if (comment === null || !read.has(comment)) return;
    const entry = applied.get(comment) ?? { tasks: [], direction: false };
    applied.set(comment, {
      tasks: [...new Set([...entry.tasks, ...tasks])],
      direction: entry.direction || direction,
    });
  };
  for (const item of resolved.feedback) apply(item.comment, [item.task], false);
  for (const answer of resolved.answers) {
    const question = questions.find((candidate) => candidate.id === answer.question);
    apply(answer.comment, question?.tasks ?? [], question?.kind === "design");
  }
  for (const entry of resolved.settled ?? []) apply(entry.answer.comment, [], true);
  // A pick's answer is the writer's value, which the re-plan plans by, never a named task's patch.
  for (const pick of resolved.picks ?? []) apply(pick.answer?.comment ?? null, [], true);
  const outcomes: CommentOutcomeOutput[] = [];
  for (const quote of quotes) {
    const record = applied.get(quote.id);
    if (record !== undefined) {
      outcomes.push({
        comment: quote.id,
        outcome: "applied",
        tasks: record.tasks,
        direction: record.direction,
      });
      continue;
    }
    const note = resolved.notes.find((entry) => entry.comment === quote.id);
    if (note === undefined) continue;
    outcomes.push({
      comment: quote.id,
      outcome: "not read",
      reason: clip(note.text, MAX_COMMENT_REASON_CHARS),
    });
  }
  return outcomes;
}

/**
 * The writer comments the status comment shows as `not read yet`: the issue's comments that
 * `writersComments()` would pass — not a bot's, no `/plan` command, no captain request, and by
 * someone who can push, checked live — and that no record on `board` gives an outcome for, or that
 * was edited since it did (`unreadComments()`). The step that renders the status comment reads
 * them, so a comment posted while the run planned shows as not read yet, and none the planner never
 * reads does.
 */
async function unreadWriterComments(
  github: Octokit,
  ref: RepoRef,
  comments: readonly IssueComment[],
  board: Board,
): Promise<UnreadComment[]> {
  const writers = await writersComments(comments, (login) => hasWriteAccess(github, ref, login));
  const read: ReadComment[] = [];
  for (const comment of writers) {
    if (comment.id === undefined) continue;
    read.push({ id: comment.id, by: comment.author, sha256: planCommandSha256(comment.body) });
  }
  return unreadComments(read, board);
}

/**
 * What `#publish()` writes: a questions revision, a plan's tasks, or a carry re-plan's merged
 * board, which is written as it is but for `planned_at`.
 */
type PublishContent =
  | {
      phase: "questions";
      questions_round: 1 | 2;
      summary: string;
      questions: BoardQuestion[];
      outline: string[];
      out_of_scope: string[];
      tasks: BoardTask[];
    }
  | { merged: Board }
  | {
      summary: string;
      questions: BoardQuestion[];
      out_of_scope: string[];
      tasks: BoardTask[];
      questions_round?: 1 | 2;
    };

/** What a carry re-plan reads and checks: the run's loads, and the board the feedback names. */
interface CarryInput {
  issue: number;
  direction: Direction;
  headSha: string;
  skill: string;
  /** The previous board as the run read it: the board the feedback was written on. */
  previous: Board;
  /** That board as the branch holds it, as JSON text, which the prompt shows. */
  previousBoard: string;
  /** The board branch's tip, which the run read. */
  boardTip: string | null;
  /** The task feedback the re-plan is driven by, which the carry record names. */
  feedback: readonly BoardFeedback[];
  /** The repository's policy at `headSha`, which gives a changed task its `build`. */
  policy: RepoPolicy;
  /** The repository's root names at `headSha`. */
  root: readonly string[];
  /** What the run read of the writer comments, whose records the merge keeps (`mergeCarry()`). */
  read: CommentRead;
}

/** One of the plan's turns: the step that prompts it, and the steps that count and check it. */
interface PlanTurnSteps {
  turn: string;
  count: string;
  validate: string;
}

/**
 * The plan's turns, in order: the base turn, then the fix turns `checkPlan()` allows a run. The
 * first fix turn keeps the names the run had with one (`fix-plan`, `count-fixed-files`,
 * `validate-fixed-plan`); each later one adds its number, so no step name a run in progress may
 * replay changes, and every turn's plan is counted and checked in steps of its own.
 */
const PLAN_TURNS: readonly PlanTurnSteps[] = [
  { turn: "plan", count: "count-files", validate: "validate-plan" },
  { turn: "fix-plan", count: "count-fixed-files", validate: "validate-fixed-plan" },
  { turn: "fix-plan-2", count: "count-fixed-files-2", validate: "validate-fixed-plan-2" },
  { turn: "fix-plan-3", count: "count-fixed-files-3", validate: "validate-fixed-plan-3" },
];

/** The questions round's turns, in order: the base turn, then the fix turns beside it. */
const QUESTIONS_TURNS: readonly { turn: string; validate: string }[] = [
  { turn: "questions", validate: "validate-questions" },
  { turn: "fix-questions", validate: "validate-fixed-questions" },
  { turn: "fix-questions-2", validate: "validate-fixed-questions-2" },
  { turn: "fix-questions-3", validate: "validate-fixed-questions-3" },
];

/** One carry re-plan's turn: the step that prompts it, and the steps that check and merge it. */
interface CarryTurnSteps {
  /** The turn's number: the base turn is 1, then each fix turn after it. */
  attempt: 1 | 2 | 3 | 4;
  turn: string;
  validate: string;
  merge: string;
  count: string;
  check: string;
}

/**
 * The carry re-plan's turns, in order: the base turn, then the fix turns the checks allow a run.
 * The first fix turn keeps the names the run had with one (`fix-carry`, `validate-fixed-carry`,
 * `merge-fixed-carry`, `count-fixed-carry-files`, `check-fixed-carry`); each later one adds its
 * number, so no step name a run in progress may replay changes, and every turn's merged board is
 * counted and checked in steps of its own.
 */
const CARRY_TURNS: readonly CarryTurnSteps[] = [
  {
    attempt: 1,
    turn: "carry",
    validate: "validate-carry",
    merge: "merge-carry",
    count: "count-carry-files",
    check: "check-carry",
  },
  {
    attempt: 2,
    turn: "fix-carry",
    validate: "validate-fixed-carry",
    merge: "merge-fixed-carry",
    count: "count-fixed-carry-files",
    check: "check-fixed-carry",
  },
  {
    attempt: 3,
    turn: "fix-carry-2",
    validate: "validate-fixed-carry-2",
    merge: "merge-fixed-carry-2",
    count: "count-fixed-carry-files-2",
    check: "check-fixed-carry-2",
  },
  {
    attempt: 4,
    turn: "fix-carry-3",
    validate: "validate-fixed-carry-3",
    merge: "merge-fixed-carry-3",
    count: "count-fixed-carry-files-3",
    check: "check-fixed-carry-3",
  },
];

/** How long an advance may spend on its pull requests' status comments, in milliseconds. */
const PULL_STATUSES_MS = 60_000;

/**
 * One run of a direction issue's plan agent. A `plan` run (`plan: run` added) reads the
 * direction and the code, has the planner write a plan, checks it (`checkPlan()`), commits it
 * to the board branch and labels the issue `plan: ready`; an `approve` run (`plan: approved`
 * added) checks the board at the branch's tip and records the approval on it. The agent never writes to GitHub; every write happens in a step here.
 */
export class PlanWorkflow extends ThinkWorkflow<PlanAgent, PlanTrigger> {
  /** Whether this run set (or tried to set) `plan: planning`, which its end then removes. */
  #planning = false;

  /**
   * The default branch's head this run's prepare step read, which a planner failure's report
   * names (`planFailureReport()`); null until prepare ran. Set from the step's result, so a replay
   * sets the same.
   */
  #headSha: string | null = null;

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

  /**
   * The reader a label check uses for a captain proof (`docs/design/captain-agent.md` §4): the
   * captain's Durable Object for the request's own thread, asked for the captain run's proof
   * record. A proof is never taken from the trigger, which a caller could build; only the record
   * the captain's own step wrote, in that object's storage, stands.
   */
  #captainProofs(): ProofReader {
    const repository = this.#repository;
    return async (proof) => {
      const agent = await captainAgent(this.env, repository, proof.request.issue);
      return await agent.proofRecord(proof.run);
    };
  }

  /**
   * The status comment's links: the website's board page, each task's current run page (from the
   * owner's state, which the build's events fill), and, given the issue's comments, each draft
   * task's draft comment. The task's cell links the run page now, never the builds comment or a
   * per-task progress comment.
   */
  async #statusLinks(
    comments: readonly IssueComment[] = [],
    own: readonly string[] = [],
    issue = 0,
  ): Promise<StatusLinks> {
    return {
      website: websiteUrl(this.env.WEBSITE_URL),
      runs: await this.#runLinks(),
      drafts: draftComments(comments, own, issue),
    };
  }

  /**
   * Each task's run id, from the owner's state: the newest run the owner was told of for the task,
   * which is the one its cell links. Empty before any run recorded an event.
   */
  async #runLinks(): Promise<Map<string, string>> {
    return runIdsByTask(await this.agent.statusState());
  }

  /**
   * The status comment's links and its `not read yet` lines, from one read of the issue's
   * comments: the website's board page, each task's current run page and each draft task's draft
   * comment, and the writer comments above the board's mark that no run has read
   * (`unreadWriterComments()`).
   */
  async #statusView(
    github: Octokit,
    issue: number,
    board: Board,
    ownLogins: readonly string[],
  ): Promise<{ links: StatusLinks; unread: UnreadComment[] }> {
    const comments = await github.paginate(github.rest.issues.listComments, {
      ...this.#repo,
      issue_number: issue,
      per_page: 100,
    });
    return {
      links: await this.#statusLinks(comments, ownLogins, issue),
      unread: await unreadWriterComments(github, this.#repo, comments, board),
    };
  }

  /**
   * The issue's status owner (`StatusOwner`): `this.agent` is the reader of the state the owner
   * keeps (`statusState()`), and the step's own client makes the GitHub calls
   * (`githubStatusComments()`). The board, the client and the credentials stay in the step; the
   * agent never writes to GitHub.
   */
  #statusOwner(
    github: Octokit,
    ownLogins: OwnLogins,
    botLogin: string,
    issue: number,
    open: boolean,
  ): StatusOwner {
    return new StatusOwner(
      this.agent,
      { kind: "issue", repo: this.#repository, number: issue },
      githubStatusComments(github, this.#repo, issue),
      ownLogins,
      botLogin,
      open,
    );
  }

  /**
   * Writes the issue's status comment through its owner, in the step `name`: the board comment
   * the owner's sections sit above, or the notice that replaces it when no board can be shown. The
   * links and the `not read yet` lines are read live in the step, and the write is awaited, so a
   * GitHub error fails the step and its retry writes again. A write of neither a board nor a
   * notice is skipped: an event alone never creates an issue's status comment.
   */
  async #writeStatus(
    step: ThinkWorkflowStep,
    name: string,
    issue: number,
    input: {
      /** The board the comment shows, as `renderStatus()` takes it; null for the notice below. */
      status: StatusInput | null;
      /** The body that replaces the board when there is none to show (`renderStatusFailed()`). */
      notice?: string | null;
      /** What the Now line says, when the run should say it rather than the newest run. */
      now?: StatusNow | null;
      /**
       * The pull requests to write beside the issue's comment, in the same step: the board's status
       * names each task's pull request, never the trigger (t06).
       */
      pulls?: readonly number[];
    },
  ): Promise<string> {
    return await step.do(name, GITHUB_RETRY, async () => {
      const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
      let status = input.status;
      if (status !== null) {
        const view = await this.#statusView(github, issue, status.board, ownLogins);
        status = { ...status, links: view.links, unread: view.unread };
      }
      const { data: current } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: issue,
      });
      const owner = this.#statusOwner(github, ownLogins, botLogin, issue, current.state === "open");
      const written = await owner.writeStatusComment({
        status,
        notice: input.notice ?? null,
        website: websiteUrl(this.env.WEBSITE_URL),
        now: input.now ?? (await this.#buildsNow(status)),
      });
      log("status-written", {
        issue,
        id: written.id,
        writes: written.writes,
        minimized: written.minimized,
      });
      if (input.pulls !== undefined) {
        // Bounded, so a request that hangs never spends the step's own time limit.
        await Promise.race([
          this.#writePullStatuses(github, ownLogins, botLogin, input.pulls),
          scheduler.wait(PULL_STATUSES_MS),
        ]);
      }
      return written.url;
    });
  }

  /**
   * Writes the status comment of each open, factory-opened pull request in `pulls`, inside the step
   * that wrote the issue's: the review agent holds what its comment shows, so the advance only
   * renders it. A pull request whose review agent holds no event, one that is closed or merged,
   * and a person's (Q9 a) are left alone, and a failed write is logged and never fails the step.
   */
  async #writePullStatuses(
    github: Octokit,
    ownLogins: OwnLogins,
    botLogin: string,
    pulls: readonly number[],
  ): Promise<void> {
    const website = websiteUrl(this.env.WEBSITE_URL);
    for (const number of new Set(pulls)) {
      try {
        const { data: pull } = await github.rest.pulls.get({ ...this.#repo, pull_number: number });
        // Only an open pull request the App opened itself: a merged one stays untouched, and a
        // person's gets no status comment (Q9 a).
        if (pull.state !== "open" || !factoryPullRequest(pull, ownLogins)) continue;
        const agent = await reviewAgent(this.env, this.#repository, number);
        // Nothing to show: its first review has not been queued or started yet.
        if ((await agent.statusState()).runs.length === 0) continue;
        const owner = new StatusOwner(
          agent,
          { kind: "pull-request", repo: this.#repository, number },
          githubStatusComments(github, this.#repo, number),
          ownLogins,
          botLogin,
          true,
        );
        const written = await owner.writeStatusComment({ status: null, website });
        log("pr-status-written", { pr: number, id: written.id, writes: written.writes });
      } catch (error) {
        log("pr-status-skipped", { pr: number, ...describeError(error) }, "warn");
      }
    }
  }

  /**
   * The Now line while tasks build and the owner was told of no run: a build run records its line
   * from its first stage, so a board whose task was just dispatched has nothing in the state yet.
   */
  async #buildsNow(status: StatusInput | null): Promise<StatusNow | null> {
    const running = (status?.build?.status.tasks ?? []).filter((task) =>
      RUNNING_STATES.includes(task.state),
    );
    if (running.length === 0 || nowRun(await this.agent.statusState()) !== null) return null;
    return { text: `The factory builds ${running.map((task) => task.id).join(", ")}.` };
  }

  /**
   * Records one status boundary in the issue's owner (`QueuedSandboxAgent.recordStatusEvent()`),
   * in the step `name`: the run's own line for the comment's sections. It needs no GitHub client,
   * and nothing it returns reaches a step result.
   */
  async #recordStatus(
    step: ThinkWorkflowStep,
    name: string,
    event: (at: string) => StatusEvent,
  ): Promise<void> {
    await step.do(name, () => this.agent.recordStatusEvent(event(new Date().toISOString())));
  }

  override async run(
    event: AgentWorkflowEvent<PlanTrigger>,
    step: ThinkWorkflowStep,
  ): Promise<PlanResult> {
    const trigger = event.payload;
    const runId = event.instanceId;
    this.#repository = await this.agent.repository();
    this.#planning = false;
    this.#headSha = null;
    let result: PlanResult;
    let failed: FailureCause | null = null;
    // Every step's rejection this invocation saw, by error: a step that fails after one the run
    // caught (a clean-up's) leaves the run's own error named.
    const rejections = new Map<unknown, string>();
    let thrown: { step: string; error: unknown } | null = null;
    // The steps in the finally block below are not tracked: they run after the cause is taken.
    const tracked = trackSteps(
      step,
      (name, error) => {
        rejections.set(error, name);
      },
      (name, error) => {
        thrown = { step: name, error };
      },
    );
    try {
      result =
        trigger.kind === "advance"
          ? await this.#advance(tracked, runId, trigger)
          : trigger.kind === "answer"
            ? await this.#answer(trigger, runId, tracked)
            : trigger.kind === "tasks"
              ? await this.#tasks(trigger, runId, tracked)
              : trigger.kind === "approve"
                ? await this.#approve(trigger as LabelTrigger, runId, tracked)
                : trigger.kind === "implement"
                  ? await this.#implement(trigger as LabelTrigger, runId, tracked)
                  : trigger.kind === "bug"
                    ? await this.#bug(trigger as BugTrigger, runId, tracked)
                    : trigger.kind === "bump"
                      ? await this.#bump(trigger as BumpTrigger, runId, tracked)
                      : trigger.kind === "amend"
                        ? await this.#amend(trigger, runId, tracked)
                        : await this.#plan(trigger as LabelTrigger, runId, tracked);
      // A refused run, and a plan that failed its checks, end here, before the reconcile's status
      // write, so neither shows as running.
      const ended = result.status;
      if (
        (trigger.kind === "plan" || trigger.kind === "answer" || trigger.kind === "tasks") &&
        (ended === "refused" || ended === "plan-invalid")
      ) {
        await this.#recordStatus(tracked, "status-refused", (at) => ({
          runId,
          agent: "plan",
          kind: "ended",
          result: ended === "refused" ? REFUSED_RESULT : "the plan failed the factory's checks",
          at,
        }));
      }
    } catch (error) {
      const failedStep = rejectedStep(rejections, error);
      const late = timedOut(error, failedStep);
      const own = thrown as { step: string; error: unknown } | null;
      // Code outside steps reruns on every replay, and the steps below replay the run. The
      // detail is read in a step, from the failing step's newest attempt's own error when this
      // invocation ran it, so a replay reads the recorded value. A timeout has none.
      const detail = await step
        .do("record-failure", async () => {
          const { name, cause } = (error ?? {}) as { name?: unknown; cause?: unknown };
          log(
            "run-end",
            {
              runId,
              status: "error",
              step: failedStep,
              name: typeof name === "string" ? name : undefined,
              ...describeError(error),
              ...(cause === undefined ? {} : { cause: describeError(cause) }),
            },
            "error",
          );
          // The run records its end and its result before its last status write (the reconcile
          // below), so an ended run never shows as running. A failed record is logged, never
          // raised: the run's own error is the one reported.
          if (
            trigger.kind === "plan" ||
            trigger.kind === "answer" ||
            trigger.kind === "tasks" ||
            trigger.kind === "amend"
          ) {
            try {
              await this.agent.recordStatusEvent({
                runId,
                agent: "plan",
                kind: "ended",
                result: "failed",
                at: new Date().toISOString(),
              });
            } catch (recordError) {
              log("status-failed-record", { runId, ...describeError(recordError) }, "warn");
            }
          }
          if (late) return null;
          // The planner's turn runs in the agent, which recorded why it failed under the
          // submission the prompt's error names: the error itself carries only its text. Every
          // planner step's turn is the agent's, the questions rounds' included.
          const { submissionId } = (error ?? {}) as { submissionId?: unknown };
          const turn =
            failedStep !== null &&
            plannerStepOf(failedStep) !== null &&
            typeof submissionId === "string"
              ? await this.agent.turnFailure(submissionId).catch(() => null)
              : null;
          return failureDetail(
            own !== null && own.step === failedStep ? own.error : error,
            failedStep,
            turn,
          );
        })
        .catch(() => null);
      failed = { step: failedStep, timedOut: late, detail: detail ?? null };
      throw error;
    } finally {
      // An approval or an advance never starts the sandbox; only a plan, answer or tasks run
      // cleans it up.
      if (trigger.kind === "plan" || trigger.kind === "answer" || trigger.kind === "tasks") {
        await step.do("plan-ended", () => this.agent.planEnded(runId));
        if (this.#planning) await this.#planningLabel(step, runId, trigger.issue, "off");
        await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
      } else if (trigger.kind === "amend") {
        // A `/plan drop` starts no sandbox, but an amend's planner turn will (#264 t07): the
        // cleanup is the amend run's from the start, so a sandbox never outlives one.
        await step.do("cleanup", CLEANUP_STEP, () => this.agent.destroySandbox());
      }
      // Every run ends by advancing the board (the reconcile step), a failed one too, so an
      // advance the queue dropped behind this run loses nothing. After cleanup: it holds no
      // sandbox. It never throws, so a failed run's own error is the one reported.
      const reconciled =
        trigger.kind === "advance" ? null : await this.#reconcile(step, runId, trigger);
      // After the reconcile, so its re-render of the status comment cannot hide the notice
      // (`failureNotice()`). An approval or an advance never renders a plan, so it leaves the
      // status comment as is.
      if (
        failed &&
        (trigger.kind === "plan" ||
          trigger.kind === "answer" ||
          trigger.kind === "tasks" ||
          trigger.kind === "amend")
      ) {
        const cause: FailureCause = failed;
        try {
          await step.do("mark-failed", GITHUB_RETRY, async () => {
            const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
            // The notice must not replace a status comment that shows a board that can still be
            // answered or approved. A failed read leaves the comment as it is.
            let board: "shown" | "not-shown" | "unknown" = "unknown";
            try {
              board = await this.#boardShown(github, ownLogins, trigger.issue);
            } catch (error) {
              log("mark-failed-read", { runId, ...describeError(error) }, "warn");
            }
            const notice = failureNotice({
              issue: trigger.issue,
              runId,
              statusRendered: reconciled?.status === "advanced",
              board,
              cause: failed,
              amend: trigger.kind === "amend",
            });
            if (notice.marker === statusMarker(trigger.issue)) {
              // No usable board: the owner writes the failure body in the status comment, with
              // the sections above it. A write of neither is skipped, not an error.
              const { data: current } = await github.rest.issues.get({
                ...this.#repo,
                issue_number: trigger.issue,
              });
              const owner = this.#statusOwner(
                github,
                ownLogins,
                botLogin,
                trigger.issue,
                current.state === "open",
              );
              await owner.writeStatusComment({
                status: null,
                notice: notice.body,
                website: websiteUrl(this.env.WEBSITE_URL),
              });
            } else {
              // A board is still shown: the run's own comment is a short ask.
              await upsertMarkedComment(
                github,
                this.#repo,
                trigger.issue,
                botLogin,
                notice.marker,
                notice.body,
              );
            }
            // A failure in the planner's own steps is reported once, from the run's own failure
            // record (`planFailureReport()`); any other step's files nothing. After the notice,
            // and best effort: a filing error is logged, and the notice stands.
            const report =
              this.#headSha === null
                ? null
                : planFailureReport({
                    repo: this.#repository,
                    issue: trigger.issue,
                    rev: this.#headSha,
                    run: runId,
                    cause,
                  });
            if (report !== null) {
              await this.#file({ github, botLogin, ownLogins }, runId, "mark-failed", [report]);
            }
          });
        } catch {
          // Best effort; the run's own error is the one to report.
        }
      }
    }
    // After cleanup, so the issue's next queued run never meets this run's sandbox.
    await step.reportComplete(result);
    return result;
  }

  /**
   * Whether the status comment shows a board that can still be answered or approved: the
   * branch's tip, unless it waits for a re-plan (`replan: true`, which only a new plan run
   * clears), or, on an approved branch, the revision `approval.json` approves.
   */
  async #boardShown(
    github: Awaited<ReturnType<typeof connectApp>>["github"],
    own: OwnLogins,
    issue: number,
  ): Promise<"shown" | "not-shown"> {
    const tip = await branchTip(github, this.#repo, planBranch(issue));
    if (tip === null) return "not-shown";
    const comments = await github.paginate(github.rest.issues.listComments, {
      ...this.#repo,
      issue_number: issue,
      per_page: 100,
    });
    const live = liveStatus(comments, own, issue);
    const shown = shownRevision(live?.body ?? "");
    if (shown === null) return "not-shown";
    const files = await treeFiles(github, this.#repo, tip);
    const approvalBlob = files.get(APPROVAL_FILE);
    if (approvalBlob !== undefined) {
      const approval = parseApproval(await blobText(github, this.#repo, approvalBlob));
      return approval !== null && shown === approval.approved_sha ? "shown" : "not-shown";
    }
    const boardBlob = files.get(BOARD_FILE);
    if (shown !== tip || boardBlob === undefined) return "not-shown";
    const board = boardReplan(await blobText(github, this.#repo, boardBlob));
    return board === false ? "shown" : "not-shown";
  }

  /**
   * Sets `plan: planning` once a plan or answer run starts planning (after plan-started) and
   * removes it when the run ends, published, refused or failed, so the issue shows a run is in
   * progress for the minutes a plan takes. Only a signal: approvals are refused from the agent's
   * own record (`planningAt()`), never from the label. Best effort: a failure is logged and
   * changes nothing else. A terminated run leaves the label until the issue's next plan or
   * answer run ends. `name` is the step's own, so a run that sets the label twice — a plan run,
   * then the amend turn its reconcile drains (`#amendDrains()`) — names its steps apart.
   */
  async #planningLabel(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    to: "on" | "off",
    name = `planning-label-${to}`,
  ) {
    // Set before the step, so a replay sets it too and a failed add still tries the removal.
    if (to === "on") this.#planning = true;
    try {
      await step.do(name, GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        if (to === "off") {
          await removeLabels(github, this.#repo, issue, [PLAN_LABELS.planning.name]);
          return;
        }
        // `readDirection()`, in load-direction or load-answers, created it with the plan labels.
        await github.rest.issues.addLabels({
          ...this.#repo,
          issue_number: issue,
          labels: [PLAN_LABELS.planning.name],
        });
      });
    } catch (error) {
      await step
        .do(`${name}-failed`, async () => {
          log("planning-label-failed", { runId, to, ...describeError(error) }, "warn");
        })
        .catch(() => {});
    }
  }

  /**
   * Minimizes the App's earlier asks of `kinds` on `issue` as outdated (`minimizeSupersededAsks()`),
   * keeping the comment at `keep`. Best effort, like the planning label: a failure is logged, and
   * the run goes on.
   */
  async #minimizeAsks(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    kinds: readonly AskKind[],
    keep: string | null,
  ): Promise<void> {
    try {
      await step.do("minimize-asks", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        const keepId = keep === null ? null : commentIdOf(keep);
        const count = await minimizeSupersededAsks(
          github,
          this.#repo,
          issue,
          botLogin,
          kinds,
          keepId,
        );
        log("asks-minimized", { runId, issue, kinds, count });
      });
    } catch (error) {
      await step
        .do("minimize-asks-failed", async () => {
          log("asks-minimize-failed", { runId, issue, ...describeError(error) }, "warn");
        })
        .catch(() => {});
    }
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
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      return findStatus(github, this.#repo, trigger.issue, ownLogins);
    });
    const comment = await this.#comment(
      step,
      runId,
      trigger.issue,
      renderRefused({
        runId,
        what:
          trigger.kind === "approve"
            ? "Approval"
            : trigger.kind === "implement"
              ? "Implementing"
              : "Planning",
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
      log("plan-start", { runId, repo: this.#repository, trigger });
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const loadedDirection = await loadDirection(
        github,
        this.#repo,
        trigger,
        this.#captainProofs(),
      );
      if ("skip" in loadedDirection) {
        log("run-end", { runId, status: "skipped", reason: loadedDirection.skip });
        return loadedDirection;
      }
      if ("refuse" in loadedDirection) return loadedDirection;
      const { direction, by } = loadedDirection;
      const current = await readBoardBranch(github, this.#repo, trigger.issue, ownLogins);
      if (current.tip !== null && current.problem === null && current.approved) {
        const refused = await this.#replanRefusal(github, trigger.issue, ownLogins, runId);
        if (refused !== null) return { refuse: refused };
      }
      const problem = current.tip !== null && current.problem !== null ? current.problem : null;
      const previousBoard = current.tip !== null && current.problem === null ? current.board : null;
      log("direction-loaded", {
        runId,
        issue: direction.url,
        by,
        comments: direction.comments.length,
        sha256: direction.pin.sha256,
        boardTip: current.tip,
        boardProblem: problem ?? undefined,
      });
      const approval = current.tip !== null && current.problem === null ? current.approval : null;
      // What this run read of the writer comments, which its board records when it publishes
      // (`#publish()`): the last id read, and each comment's author and body hash.
      return {
        direction,
        previousBoard,
        problem,
        boardTip: current.tip,
        approval,
        read: await readComments(direction),
      };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    if ("refuse" in loaded) return this.#refuseLabel(step, runId, trigger, loaded.refuse);
    // Removed once the labeler is checked, so adding it again plans again.
    await step.do("remove-run-label", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await removeLabels(github, this.#repo, trigger.issue, [PLAN_LABELS.run.name]);
    });
    await step.do("plan-started", () => this.agent.planStarted(runId));
    await this.#recordStatus(step, "status-start", (at) => ({
      runId,
      agent: "plan",
      kind: "started",
      phase: "planning",
      at,
    }));
    await this.#planningLabel(step, runId, trigger.issue, "on");
    if (loaded.problem !== null)
      return this.#refusePlan(step, runId, trigger.issue, loaded.problem);
    return this.#planFrom(step, runId, trigger.issue, {
      direction: loaded.direction,
      previousBoard: loaded.previousBoard,
      boardTip: loaded.boardTip,
      // A label never carries: it re-plans the whole board (`carriesOnlyFeedback()`).
      run: "label",
      previous: null,
      approval: loaded.approval,
      read: loaded.read,
    });
  }

  /**
   * Plans the direction in a fresh conversation and sandbox: the questions round first, which asks
   * the design decisions the task list depends on and publishes a questions revision instead of
   * tasks, then, when it asks none, the plan itself in the same conversation. Each turn's report is
   * asked for again if its schema refuses it (`promptReportAgain()`), and the plan is checked, with
   * up to `PLAN_TURNS.length - 1` fix turns, then published as a new revision on top of `boardTip`
   * (the tip read before), with the previous board's people's answers carried to the questions it
   * asks again in the same words (`carryAnswers()`), and its answered questions on the revision's
   * settled list (`carrySettled()`).
   *
   * An answer run whose only change is task feedback carries the board instead
   * (`carriesOnlyFeedback()`): it asks no design question, and the planner returns just the tasks
   * the feedback changes, which the factory merges into the previous board (`#carry()`).
   */
  async #planFrom(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    loaded: {
      direction: Direction;
      previousBoard: string | null;
      boardTip: string | null;
      /** What started this re-plan; only an answer run may carry (`carriesOnlyFeedback()`). */
      run: CarryRun;
      /** The previous board as a board, when the run read one; null when it read none. */
      previous: Board | null;
      /** What the run read of the writer comments, which its board records (`readComments()`). */
      read: CommentRead;
      /** The answer run's resolved answers and feedback, when it recorded some. */
      resolved?: Resolved | null;
      /**
       * The previous board's approval record, when the branch held one: its `recommended`
       * answers became the approver's `accepted` ones, so they ride the settled list and the
       * prompts show them as taken (`carrySettled()`).
       */
      approval?: ApprovalRecord | null;
    },
  ): Promise<PlanResult> {
    const repo = this.#repository;
    const { direction, previousBoard } = loaded;
    const approval = loaded.approval ?? null;
    // Earlier runs are on the issue as comments and on the board branch; this run starts a fresh
    // conversation. A step, so a replay never clears a prompt this run already submitted.
    await step.do("reset-conversation", () => this.agent.resetConversation());

    const { headSha } = await step.do("prepare", PREPARE_STEP, () =>
      prepareSandbox(this.agent, this.#creds, repo, runId),
    );
    this.#headSha = headSha;

    const policy = await step.do("read-policy", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return readPolicyFile(github, this.#repo, headSha, runId);
    });
    if (!policy.ok) {
      return this.#refusePlan(
        step,
        runId,
        issue,
        `\`${POLICY_PATH}\` on the default branch is invalid, and the board's checks depend on it; fix it, then add \`${PLAN_LABELS.run.name}\` again`,
      );
    }

    // The repository's root at the commit the planner reads, from the API, never the sandbox.
    const root = await step.do("read-root", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return rootNames(github, this.#repo, headSha);
    });

    // The agent's skills at the commit it already trusts: the core skill, pasted whole into the
    // prompts whole, and the extras it may activate. Those go into the
    // agent's own store inside this step, so no later step carries them and the log keeps only the
    // core skill's size. `reset-conversation` runs before this, so nothing clears the store between
    // the read and the turns.
    const skills = await step.do("read-skills", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const read = await readSkillsAt(github, this.#repo, headSha, runId, "plan", SKILL_PATH);
      await this.agent.storeSkills(runId, "plan", read.skills);
      await storeGuidesAt(this.agent, github, this.#repo, headSha, runId);
      log("skill", {
        runId,
        path: SKILL_PATH,
        at: headSha,
        chars: read.core.text.length,
        source: read.core.source,
        extras: read.names.length,
      });
      return { core: read.core.text };
    });

    // A re-plan that only task feedback asks for carries the board: the planner returns just the
    // tasks the feedback changes, and the factory merges them into the previous board. It asks no
    // design question — a new one would publish a questions revision with no tasks, which plans
    // the whole board again — so the carry path starts here, before the questions round.
    const previous = loaded.previous;
    if (
      previous !== null &&
      previousBoard !== null &&
      carriesOnlyFeedback({
        previous,
        run: loaded.run,
        headSha,
        pin: direction.pin,
        comments: direction.comments,
      })
    ) {
      return this.#carry(step, runId, {
        issue,
        direction,
        headSha,
        skill: skills.core,
        previous,
        previousBoard,
        boardTip: loaded.boardTip,
        feedback: loaded.resolved?.feedback ?? previous.feedback ?? [],
        policy: policy.policy,
        root,
        read: loaded.read,
      });
    }

    // The previous board and the writers' comments, as the questions round and the plan checks
    // read them (`previousQuestions()`).
    const history = previousQuestions(previousBoard, direction, approval);
    // The previous board's comment record and the comments this run read: every comment the board
    // has not recorded needs an outcome from the planner (`commentOutcomeErrors()`).
    const comments = commentHistory(loaded.previousBoard, loaded.read);

    // The questions round: a plan that depends on a design decision asks it before it plans a
    // task, and publishes a questions revision instead.
    const asked = await this.#questionsRound(step, runId, {
      issue,
      direction,
      headSha,
      skill: skills.core,
      previousBoard,
      previous: history,
      approval,
      comments,
    });
    if (!asked.ok) return asked.result;
    if (asked.revision !== null) {
      return this.#publish(step, runId, {
        issue,
        direction,
        headSha,
        boardTip: loaded.boardTip,
        previousBoard,
        approval,
        content: { phase: "questions", revision: asked.revision },
        comments: { read: loaded.read, outcomes: asked.outcomes },
      });
    }

    // No design question: the plan itself, in the conversation the questions round opened. Its
    // turns are the base turn, then the fix turns the checks allow, each prompted with the errors
    // the last one left and each counted and checked in steps of its own. The phase's two asks are
    // the plan's and every fix turn's together (`promptReportAgain()`).
    const asks: ReportAsks = { asked: 0 };
    let output: PlanOutput = await promptReportAgain(
      step,
      this.agent,
      runId,
      PLAN_TURNS[0]!.turn,
      {
        prompt: planPrompt({
          repo,
          headSha,
          skill: skills.core,
          direction,
          previousBoard,
          approval,
        }),
        output: planOutputSchema,
        timeout: "60 minutes",
      },
      asks,
    );
    let plan: ValidPlan | null = null;
    let errors: string[] = [];
    for (const [index, names] of PLAN_TURNS.entries()) {
      if (index > 0) {
        output = await promptReportAgain(
          step,
          this.agent,
          runId,
          names.turn,
          { prompt: fixPlanPrompt(errors), output: planOutputSchema, timeout: "20 minutes" },
          asks,
        );
      }
      // The plan's size proxy and the tree its `changes` are resolved against: the files each
      // task's area matches and every file's path at the commit the planner read, through the API,
      // never the sandbox. Every turn's plan is counted again.
      const counted = await step.do(names.count, GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        const read = await countFilesAt(github, this.#repo, headSha, output.tasks);
        log("plan-counts", { runId, attempt: index + 1, counts: read.counts });
        return read;
      });
      const checked = await step.do(names.validate, async () => {
        const result = checkPlan(
          output,
          policy.policy,
          root,
          counted.counts,
          counted.paths,
          undefined,
          history ?? undefined,
          comments,
        );
        log("plan", { runId, ...output, valid: result.ok, attempt: index + 1 });
        if (!result.ok) {
          log("plan-invalid", { runId, attempt: index + 1, errors: result.errors }, "warn");
        }
        return result;
      });
      if (checked.ok) {
        plan = checked.plan;
        break;
      }
      errors = checked.errors;
    }
    if (plan === null) {
      const comment = await this.#comment(
        step,
        runId,
        issue,
        renderPlanInvalid(runId, errors, PLAN_TURNS.length),
      );
      await step.do("record-end", async () => {
        log("run-end", { runId, status: "plan-invalid", errors });
      });
      return { status: "plan-invalid", errors, comment };
    }

    return this.#publish(step, runId, {
      issue,
      direction,
      headSha,
      boardTip: loaded.boardTip,
      previousBoard,
      approval,
      content: { plan },
      // The planner's outcome per writer comment, which the board records with the comment's
      // author and body hash (`commentRecords()`).
      comments: { read: loaded.read, outcomes: readCommentOutcomes(output).outcomes },
    });
  }

  /**
   * A re-plan driven only by task feedback (`carriesOnlyFeedback()`): the planner returns just the
   * tasks the feedback changes, the tasks one hop from them, and the tasks it adds or drops, and
   * the factory merges them into the previous board (`mergeCarry()`) instead of planning the whole
   * board again. It asks no design question, so it skips the questions round. The merged board is
   * checked as a whole (`checkPlan()`), with the previous board, its feedback and the carry
   * record. Each turn's report is asked for again if its schema refuses it
   * (`promptReportAgain()`): the base turn and its fix turns share one counter, so the phase asks
   * twice at most. Up to three fix turns follow, each prompted with the errors the last one left;
   * a failure on every one ends the run `plan-invalid`. A declaration that the feedback needs a
   * broader change is refused with a comment, and the board stands (`#refuseCarry()`).
   */
  async #carry(step: ThinkWorkflowStep, runId: string, input: CarryInput): Promise<PlanResult> {
    // The carry's turns: the base turn, then the fix turns the checks allow, each prompted with
    // the errors the last one left. The phase's two asks are the base turn's and every fix turn's
    // together (`promptReportAgain()`).
    const asks: ReportAsks = { asked: 0 };
    let output: CarryOutput = await promptReportAgain(
      step,
      this.agent,
      runId,
      CARRY_TURNS[0]!.turn,
      {
        prompt: carryPrompt({
          repo: this.#repository,
          headSha: input.headSha,
          skill: input.skill,
          direction: input.direction,
          previousBoard: input.previousBoard,
        }),
        output: carryOutputSchema,
        timeout: "60 minutes",
      },
      asks,
    );
    let errors: string[] = [];
    for (const names of CARRY_TURNS) {
      if (names.attempt > 1) {
        output = await promptReportAgain(
          step,
          this.agent,
          runId,
          names.turn,
          { prompt: fixCarryPrompt(errors), output: carryOutputSchema, timeout: "20 minutes" },
          asks,
        );
      }
      const result = await this.#carryResult(step, runId, input, output, names.attempt);
      if (result.kind === "refused") return this.#refuseCarry(step, runId, input, result.reason);
      if (result.kind === "merged") return this.#publishCarry(step, runId, input, result.merged);
      errors = result.errors;
    }
    const comment = await this.#comment(
      step,
      runId,
      input.issue,
      renderPlanInvalid(runId, errors, CARRY_TURNS.length),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "plan-invalid", errors });
    });
    return { status: "plan-invalid", errors, comment };
  }

  /** Publishes a carry re-plan's merged board, which `#publish()` writes as it is. */
  async #publishCarry(
    step: ThinkWorkflowStep,
    runId: string,
    input: CarryInput,
    merged: Board,
  ): Promise<PlanResult> {
    return this.#publish(step, runId, {
      issue: input.issue,
      direction: input.direction,
      headSha: input.headSha,
      boardTip: input.boardTip,
      previousBoard: input.previousBoard,
      content: { merged },
    });
  }

  /**
   * One carry turn's output, checked and merged: `checkCarry()` against the previous board and its
   * feedback, then `mergeCarry()`, the file counts of every merged task's area, and `checkPlan()`
   * over the whole merged board with the carry record (`carryBoardErrors()`). `attempt` names the
   * steps (`CARRY_TURNS`), so every fix turn has steps of its own.
   */
  async #carryResult(
    step: ThinkWorkflowStep,
    runId: string,
    input: CarryInput,
    output: CarryOutput,
    attempt: 1 | 2 | 3 | 4,
  ): Promise<
    | { kind: "merged"; merged: Board }
    | { kind: "refused"; reason: string }
    | { kind: "invalid"; errors: string[] }
  > {
    const names = CARRY_TURNS[attempt - 1]!;
    const checked = await step.do(names.validate, async () => {
      const checked = checkCarry(output, input.previous, input.feedback);
      log("carry", {
        runId,
        attempt,
        valid: checked.ok,
        ...(checked.ok ? { broader: checked.carry.broader !== null } : { errors: checked.errors }),
      });
      if (!checked.ok) log("carry-invalid", { runId, attempt, errors: checked.errors }, "warn");
      return checked;
    });
    if (!checked.ok) return { kind: "invalid", errors: checked.errors };
    if (checked.carry.broader !== null) {
      return { kind: "refused", reason: checked.carry.broader.reason };
    }
    const merged = await step.do(names.merge, async () =>
      mergeCarry({
        previous: input.previous,
        feedback: input.feedback,
        carry: checked.carry,
        policy: input.policy,
        // The comments the run read: the feedback's quote-replies get an `applied` record, and
        // the mark moves over them (`mergeCarry()`), never over a comment it gave no outcome.
        comments: input.read,
        run: {
          plan_run: runId,
          // `#publish()`'s `planned-at` step sets the board's own time; the merge needs one.
          planned_at: new Date().toISOString(),
          base_sha: input.headSha,
          direction: input.direction.pin,
        },
      }),
    );
    // The size proxy and the tree a task's `changes` resolve against: the files every merged
    // task's area matches at the commit the planner read, through the API, never the sandbox.
    const counted = await step.do(names.count, GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const read = await countFilesAt(github, this.#repo, input.headSha, merged.tasks);
      log("carry-counts", { runId, attempt, counts: read.counts });
      return read;
    });
    const board = await step.do(names.check, async () => {
      // The merged board with the previous board, its feedback and the carry record: the checks a
      // plan passes, and `carryBoardErrors()`, which refuses a change the feedback allows no one
      // to make.
      const carry =
        merged.carry === undefined
          ? undefined
          : { previous: input.previous, feedback: input.feedback, record: merged.carry };
      // A board stores a question's options as a lettered record, and `checkPlan()` reads an
      // array: `planFields()` is the board's shape as a plan's (`checkBoard()`'s too).
      const checked = checkPlan(
        planFields(merged),
        input.policy,
        input.root,
        counted.counts,
        counted.paths,
        carry,
      );
      log("carry-board", {
        runId,
        attempt,
        valid: checked.ok,
        ...(checked.ok ? {} : { errors: checked.errors }),
      });
      if (!checked.ok) log("carry-invalid", { runId, attempt, errors: checked.errors }, "warn");
      return checked;
    });
    if (!board.ok) return { kind: "invalid", errors: board.errors };
    return { kind: "merged", merged };
  }

  /**
   * Ends a carry re-plan whose planner declared that the feedback needs a broader change than a
   * re-plan driven by feedback may make: the refusal comment says what a writer can do, the status
   * comment shows the board as it stands with the refusal note instead of "the factory is planning
   * again", and no revision is written. `#refusePlan()` is not used: it says the branch cannot be
   * written, and it can — the board simply stands. The run's end removes `plan: planning`.
   */
  async #refuseCarry(
    step: ThinkWorkflowStep,
    runId: string,
    input: CarryInput,
    reason: string,
  ): Promise<PlanResult> {
    const comment = await this.#comment(
      step,
      runId,
      input.issue,
      renderCarryRefused({ runId, reason }),
    );
    const sha = await step.do("status-tip", GITHUB_RETRY, async () => {
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      // The tip the board stands at, read again: nothing here writes a revision.
      const current = await readBoardBranch(github, this.#repo, input.issue, ownLogins);
      const tip = current.tip ?? input.boardTip;
      if (tip === null) log("carry-refused-no-board", { runId, issue: input.issue }, "warn");
      return tip;
    });
    // Before the write below, so the run's Planning line says it was refused.
    await this.#recordStatus(step, "status-end-refused", (at) => ({
      runId,
      agent: "plan",
      kind: "ended",
      result: REFUSED_RESULT,
      at,
    }));
    if (sha !== null) {
      await this.#writeStatus(step, "status", input.issue, {
        status: {
          repo: this.#repository,
          board: input.previous,
          sha,
          branch: planBranch(input.issue),
          approval: null,
          refusal: { reason, url: comment },
        },
      });
    }
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "refused", reason, carry: "broader" });
    });
    return { status: "refused", reason, comment };
  }

  /**
   * The questions round, before any task is planned: one planner turn that decides whether the
   * plan depends on a design decision, checked by `checkQuestions()` — `validateQuestions()`, and
   * the revision's status comment must fit — and fixed up to `QUESTIONS_TURNS.length - 1` times,
   * each fix turn prompted with the errors the last one left. Its report is asked for again if its
   * schema refuses it, as the plan's is (`promptReportAgain()`). Returns the revision to publish,
   * `revision: null` when the plan needs no design question (the run goes on to the tasks in the
   * same conversation), or the result of a run whose round failed on every turn. Past
   * `MAX_QUESTION_ROUNDS` the fix turn asks for no design questions, so the planner recommends
   * and plans (`validateQuestions()`).
   */
  async #questionsRound(
    step: ThinkWorkflowStep,
    runId: string,
    input: {
      issue: number;
      direction: Direction;
      headSha: string;
      skill: string;
      previousBoard: string | null;
      /** The previous board, its writers' comments and its approval, when the run read one. */
      previous: PreviousQuestions | null;
      /** The previous board's approval record, which the prompt shows (`approvalLines()`). */
      approval: ApprovalRecord | null;
      /** The previous board's comment record and the comments this run read. */
      comments: CommentHistory;
    },
  ): Promise<
    | { ok: true; revision: QuestionsRevision | null; outcomes: CommentOutcomeOutput[] }
    | { ok: false; result: PlanResult }
  > {
    const repo = this.#repository;
    const previousRound = questionsRoundOf(input.previousBoard, input.direction.pin.sha256);
    // A design question a writer already answered in the same words is settled, not asked again:
    // a round of only those plans the tasks (`checkQuestions()`). The round reads the previous
    // board whether or not the issue's title and body changed, as the carry does.
    const previous = input.previous?.previous ?? null;
    // The round's turns: the base turn, then the fix turns the checks allow, each prompted with
    // the errors the last one left. The phase's two asks are the round's and every fix turn's
    // together (`promptReportAgain()`).
    const asks: ReportAsks = { asked: 0 };
    let output: QuestionsOutput = await promptReportAgain(
      step,
      this.agent,
      runId,
      QUESTIONS_TURNS[0]!.turn,
      {
        prompt: questionsPrompt({
          repo,
          headSha: input.headSha,
          skill: input.skill,
          direction: input.direction,
          previousBoard: input.previousBoard,
          approval: input.approval,
        }),
        output: questionsOutputSchema,
        timeout: "30 minutes",
      },
      asks,
    );
    let errors: string[] = [];
    for (const [index, names] of QUESTIONS_TURNS.entries()) {
      if (index > 0) {
        output = await promptReportAgain(
          step,
          this.agent,
          runId,
          names.turn,
          {
            prompt: fixQuestionsPrompt(errors),
            output: questionsOutputSchema,
            timeout: "20 minutes",
          },
          asks,
        );
      }
      const checked = await step.do(names.validate, async () => {
        const result = checkQuestions(
          output,
          previousRound,
          previous,
          input.previous,
          input.comments,
        );
        const settled = result.ok && result.revision === null && output.questions.length > 0;
        log("questions", { runId, ...output, valid: result.ok, attempt: index + 1, settled });
        if (!result.ok) {
          log("questions-invalid", { runId, attempt: index + 1, errors: result.errors }, "warn");
        }
        return result;
      });
      if (checked.ok) {
        return {
          ok: true,
          revision: checked.revision,
          outcomes: readCommentOutcomes(output).outcomes,
        };
      }
      errors = checked.errors;
    }
    const comment = await this.#comment(
      step,
      runId,
      input.issue,
      renderPlanInvalid(runId, errors, QUESTIONS_TURNS.length),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "plan-invalid", errors });
    });
    return { ok: false, result: { status: "plan-invalid", errors, comment } };
  }

  /**
   * Commits a plan revision — the tasks the planner returned, or a questions revision asking the
   * design questions the task list depends on — on top of the board branch's tip, shows it in the
   * status comment, and labels the issue `plan: ready`, so a writer can answer its questions or
   * approve it. The previous board's people's answers are carried to the questions asked again in
   * the same words (`carryAnswers()`), and every answered question rides the revision's settled
   * list, whole with its answer, so `questions` asks only what is still open (`carrySettled()`).
   * When the previous board was approved (`approval`), its `recommended` answers settle as that
   * approver's `accepted` ones, at the approval time. Nothing here is approved, so
   * `plan: approved` goes.
   *
   * A carry re-plan's board comes ready-made (`mergeCarry()`): it is written as it is, but for
   * `planned_at`, which this run sets. Its questions, answers and questions round are the merge's,
   * never carried again.
   */
  async #publish(
    step: ThinkWorkflowStep,
    runId: string,
    input: {
      issue: number;
      direction: Direction;
      headSha: string;
      boardTip: string | null;
      previousBoard: string | null;
      /** The previous board's approval record, whose recommendations settle as `accepted`. */
      approval?: ApprovalRecord | null;
      /**
       * The writer comments this run read and the planner's outcome for each, which the board
       * records beside its tasks and its settled list (`publishedComments()`). Absent on a carry
       * re-plan, whose merge wrote the record itself (`mergeCarry()`).
       */
      comments?: { read: CommentRead; outcomes: readonly CommentOutcomeOutput[] };
      content:
        | { phase: "questions"; revision: QuestionsRevision }
        | { plan: ValidPlan }
        | { merged: Board };
    },
  ): Promise<PlanResult> {
    const repo = this.#repository;
    const branch = planBranch(input.issue);
    const { direction, headSha } = input;
    const previous = previousAnswers(input.previousBoard);
    // The plan's own picks, which the publish stamps with this run's `planned_at` as their
    // `asked_at` (`carriedPicks()`): they never reach the board as the planner wrote them.
    const planPicks = "plan" in input.content ? input.content.plan.picks : undefined;
    const content: PublishContent =
      "phase" in input.content
        ? {
            phase: "questions" as const,
            questions_round: input.content.revision.questions_round,
            summary: input.content.revision.summary,
            questions: input.content.revision.questions,
            outline: input.content.revision.outline,
            out_of_scope: [],
            tasks: [],
          }
        : "merged" in input.content
          ? { merged: input.content.merged }
          : {
              summary: input.content.plan.summary,
              // A tasks revision carries a design question's kind, and the direction's questions
              // rounds, so a re-plan counts them; the carry below moves the answered ones onto
              // the settled list.
              questions: carryQuestionKinds(previous, input.content.plan.questions),
              out_of_scope: input.content.plan.out_of_scope,
              tasks: input.content.plan.tasks,
              ...carriedQuestionsRound(input.previousBoard, direction.pin.sha256),
            };
    // Its own step, so a retried publish-board writes the very board it wrote before.
    const plannedAt = await step.do("planned-at", async () => new Date().toISOString());
    // The revision's open questions, its settled list and its picks, composed from the previous
    // board (`carrySettled()`, `carriedPicks()`): every answered question rides the settled list,
    // whole with its answer, `questions` holds only what is still open, and the previous board's
    // answered picks ride whole, so a value a writer gave never lives only in a brief. Its own
    // step, so a retried publish-board writes the same lists.
    const carried = await step.do("carry-settled", async () => {
      // A carry re-plan's board is the merge itself: its settled list and picks are the merge's.
      if ("merged" in content) return null;
      const settled = carrySettled({
        previous: previous ?? { questions: [], answers: [] },
        questions: content.questions,
        comments: direction.comments,
        approval: input.approval ?? null,
      });
      // The plan's own picks, stamped with this run's `planned_at`, beside the answered ones a
      // questions revision carries too.
      const picks = carriedPicks(planPicks, previous?.picks, plannedAt);
      log("settled", {
        runId,
        questions: settled.questions.length,
        settled: settled.settled.length,
        picks: picks?.length ?? 0,
      });
      const pickField: { picks?: PlanPick[] } = picks === undefined ? {} : { picks };
      return { ...settled, ...pickField };
    });
    const published = await step.do("publish-board", GITHUB_RETRY, async () => {
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      // Read again: the branch may have changed since load-direction.
      const current = await readBoardBranch(github, this.#repo, input.issue, ownLogins);
      if (current.tip !== null && current.problem !== null) {
        return { ok: false as const, refused: current.problem as string };
      }
      // The writer comments this run read, with the planner's outcome for each: the previous
      // board's records with this run's on top, and the mark moved to the last comment it read
      // (`publishedComments()`). A carry re-plan passes none: its merge wrote the record.
      const recorded =
        input.comments === undefined
          ? null
          : publishedComments(input.previousBoard, input.comments.read, input.comments.outcomes);
      // The board's comment record and its mark, beside the settled list it carries: a board that
      // records nothing keeps the keys it had.
      const commentFields =
        recorded === null
          ? {}
          : {
              comments_read_through: recorded.mark,
              ...(recorded.comments.length === 0 ? {} : { comments: recorded.comments }),
            };
      // A carry re-plan's board is the merge itself: its questions, its answers and its questions
      // round are the ones `mergeCarry()` kept, never carried again. Only `planned_at` is this
      // run's, from the step above, and its settled list is named even when the board it merged
      // was written before the list existed.
      let board: Board;
      if ("merged" in content) {
        board = { ...content.merged, settled: content.merged.settled ?? [], planned_at: plannedAt };
      } else {
        // An answered question the planner returned in the same words rides `settled`, not
        // `questions` (`carrySettled()`), and its answer goes with it, so `answers` holds one
        // answer per open question only.
        const questions = carried?.questions ?? content.questions;
        const answers = carryAnswers(previous, questions, plannedAt);
        const settled = carried?.settled ?? [];
        // The plan's own picks, stamped, and the previous board's answered ones (`carriedPicks()`);
        // the plan's unstamped list never reaches the board.
        const picks = carried?.picks;
        const pickField = picks === undefined ? {} : { picks };
        board =
          "phase" in content
            ? {
                version: 1,
                repo,
                issue: input.issue,
                direction: direction.pin,
                base_sha: headSha,
                plan_run: runId,
                planned_at: plannedAt,
                phase: "questions",
                questions_round: content.questions_round,
                summary: content.summary,
                questions,
                outline: content.outline,
                out_of_scope: [],
                tasks: [],
                ...pickField,
                answers,
                settled,
                replan: false,
                answers_read_through: previous?.readThrough ?? 0,
                ...commentFields,
              }
            : {
                version: 1,
                repo,
                issue: input.issue,
                direction: direction.pin,
                base_sha: headSha,
                plan_run: runId,
                planned_at: plannedAt,
                ...content,
                questions,
                ...pickField,
                answers,
                settled,
                replan: false,
                answers_read_through: previous?.readThrough ?? 0,
                ...commentFields,
              };
      }
      // What the re-plan changed since the board it read, worked out here, where both boards
      // exist: field by field, never as a text compare, which would show a whole brief as changed.
      // Every later render shows it as stored, so an approval or an answer run shows the same
      // list. It is null on a first plan, and on a re-plan of a questions revision.
      // The planner's own reasons for the tasks it changed, added or dropped ride the list, so a
      // writer reads them on the status comment's Plan changes lines.
      const planned = "plan" in input.content ? input.content.plan.changes : undefined;
      const changes = boardChanges(input.previousBoard, input.boardTip, board, planned);
      if (changes !== null) board = { ...board, what_changed: changes };
      const { data: repository } = await github.rest.repos.get(this.#repo);
      const sha = await writeRevision(github, this.#repo, {
        repositoryId: repository.node_id,
        issue: input.issue,
        from: current.tip,
        // A retry after the move finds this revision at the tip, on top of the tip read in
        // load-direction, and keeps it.
        parent: input.boardTip,
        files: { [BOARD_FILE]: `${JSON.stringify(board, null, 2)}\n` },
        message: `Plan #${input.issue}\n\nRun ${runId}, from ${headSha}.`,
      });
      log("board-published", {
        runId,
        branch,
        sha,
        from: current.tip,
        phase: board.phase ?? "tasks",
        tasks: board.tasks.length,
        questions: board.questions.length,
        settled: board.settled?.length ?? 0,
      });
      return { ok: true as const, sha, board };
    });
    if (!published.ok) return this.#refusePlan(step, runId, input.issue, published.refused);

    // The run records its end and its result before its last status write, so an ended run never
    // shows as running, and its Planning line names the revision it wrote.
    await this.#recordStatus(step, "status-published", (at) => ({
      runId,
      agent: "plan",
      kind: "ended",
      revision: published.sha,
      result:
        "phase" in input.content
          ? "published a questions revision"
          : "published the board for approval",
      at,
    }));
    const status = await this.#writeStatus(step, "status", input.issue, {
      status: {
        repo,
        board: published.board,
        sha: published.sha,
        branch,
        approval: null,
      },
    });
    // A new board is not approved: `plan: approved` goes, and `plan: ready` says it waits.
    await step.do("labels", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await removeLabels(github, this.#repo, input.issue, [PLAN_LABELS.approved.name]);
      await github.rest.issues.addLabels({
        ...this.#repo,
        issue_number: input.issue,
        labels: [PLAN_LABELS.ready.name],
      });
    });
    const comment = await this.#comment(
      step,
      runId,
      input.issue,
      renderPlanReady(runId, repo, published.sha, status),
    );
    // The board asked for before this one can no longer be approved. Only with this run's own
    // comment to keep, so it never minimizes the ask it just posted.
    if (typeof comment === "string") {
      await this.#minimizeAsks(step, runId, input.issue, ["plan-ready"], comment);
    }
    await step.do("record-end", async () => {
      log("run-end", {
        runId,
        status: "published",
        sha: published.sha,
        phase: published.board.phase ?? "tasks",
        comment,
      });
    });
    return {
      status: "published",
      sha: published.sha,
      tasks: published.board.tasks.length,
      comment,
    };
  }

  /**
   * Why `plan: run` may not re-plan the issue's approved board, or null if it may: while it
   * builds, no task may be building, in review or fixing; once it is stopped, none may still be
   * building or fixing (`replanRefusal()`). A status that cannot be read refuses too, since a run
   * may be in flight. A board on hold (it fails `checkApprovedBoard()` against the policy at the
   * default branch's head, or that policy is invalid) keeps a status no advance can change, so
   * once a writer's `plan: stop` is on the issue its re-plan is allowed whatever the status says,
   * as the on-hold comment advises (`replanCheck()`). A re-plan replaces the board with an
   * unapproved revision, so nothing builds until a writer approves it, which carries the status
   * over (`carriedStatus()`).
   */
  async #replanRefusal(
    github: Octokit,
    issue: number,
    ownLogins: OwnLogins,
    runId: string,
  ): Promise<string | null> {
    const read = await readApprovedBoard(github, this.#repo, issue, ownLogins);
    if (read.kind !== "approved") {
      return read.kind === "problem"
        ? `the approved board on \`${planBranch(issue)}\` cannot be read (${read.problem})`
        : null;
    }
    if (read.status === null) return null;
    // The same checks as the advance's, so the board is on hold here exactly when it is there.
    const defaultBranch = (await github.rest.repos.get(this.#repo)).data.default_branch;
    const head = await branchTip(github, this.#repo, defaultBranch);
    if (head === null) throw new Error(`The default branch ${defaultBranch} is missing`);
    const policy = await readPolicyFile(github, this.#repo, head, runId);
    const onHold =
      !policy.ok ||
      !checkApprovedBoard(
        { board: read.board, approval: read.approval, status: read.status },
        { repo: this.#repository, issue, approvedSha: read.approvedSha },
        policy.policy,
        STATUS_CAPS,
      ).ok;
    let stop: number | "unknown" | null = null;
    let stopOnIssue = false;
    if (onHold) {
      const { data: issueData } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: issue,
      });
      const events = (await github.paginate(github.rest.issues.listEvents, {
        ...this.#repo,
        issue_number: issue,
        per_page: 100,
      })) as ListedEvent[];
      const labels = labelNames(issueData.labels);
      stopOnIssue = labels.some((label) => label.toLowerCase() === PLAN_LABELS.stop.name);
      stop = await stopFact(events, labels, (login) => hasWriteAccess(github, this.#repo, login));
    }
    return replanRefusalReason(replanCheck(read.status, onHold, stop), stopOnIssue);
  }

  /** Ends a plan run that may not write the board, saying why on the issue. */
  async #refusePlan(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    reason: string,
    details: string[] = [],
  ): Promise<PlanResult> {
    const comment = await this.#comment(
      step,
      runId,
      issue,
      renderRefused({
        runId,
        what: "Planning",
        reason: `\`${planBranch(issue)}\` cannot be written (${reason})`,
        details,
      }),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "refused", reason });
    });
    return { status: "refused", reason, comment };
  }

  /**
   * Ends an answer, tasks or amend run whose issue's writer comments hold more than a run reads
   * (`readDirection()`'s refusal, `MAX_COMMENT_TOTAL_CHARS`): posts the factory's own words, with
   * one line per comment that does not fit, and records and plans nothing. The plan run posts the
   * same refusal from `loadDirection()` (`#refuseLabel()`), before it plans.
   */
  async #refuseComments(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    what: string,
    refusal: DirectionRefusal,
  ): Promise<PlanResult> {
    const comment = await this.#comment(
      step,
      runId,
      issue,
      renderRefused({ runId, what, reason: refusal.reason, details: refusal.details }),
    );
    await step.do("record-end", async () => {
      log("run-end", {
        runId,
        status: "refused",
        reason: refusal.reason,
        details: refusal.details,
      });
    });
    return { status: "refused", reason: refusal.reason, comment };
  }

  async #approve(
    trigger: LabelTrigger,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<PlanResult> {
    const repo = this.#repository;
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
      const checked = await checkLabeler(
        github,
        this.#repo,
        trigger,
        labelNames(issue.labels),
        this.#captainProofs(),
      );
      if ("skip" in checked) {
        log("run-end", { runId, status: "skipped", reason: checked.skip });
        return checked;
      }
      if ("refuse" in checked) return checked;
      return { by: checked.by, labeled: checked.labeled };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    if ("refuse" in loaded) return this.#refuseLabel(step, runId, trigger, loaded.refuse);
    const label = PLAN_LABELS.approved.name;

    const checked = await step.do("check-board", GITHUB_RETRY, async () => {
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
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
      const current = await readBoardBranch(github, this.#repo, trigger.issue, ownLogins);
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
      // A questions revision asks before it plans: there are no tasks to approve yet, and its
      // answers start the tasks run (as `checkApprovedBoard()` refuses it, with the same words).
      if (board.board.phase === "questions") {
        return refuse("answer the questions; the factory plans the tasks next");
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
      const live = liveStatus(comments, ownLogins, trigger.issue);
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
        tasks: board.board.tasks,
        plannedAt: board.board.planned_at,
        feedback: board.board.feedback ?? [],
        // An unrecorded reopen of a settled question is an answer given before the label.
        ...(board.board.settled === undefined ? {} : { settled: board.board.settled }),
        // An unrecorded answer to a pick is one too.
        ...(board.board.picks === undefined ? {} : { picks: board.board.picks }),
        expected: renderStatus({ repo, board: board.board, sha, branch, approval: null }),
        live: live?.body ?? null,
        quotes: replies.quotes,
        unchecked: replies.unchecked,
      });
      // A failed run's status comment shows no revision and no boxes, so only a new plan run
      // brings them back.
      if (live === null || shownRevision(live.body ?? "") === null) {
        return refuse(
          `the status comment does not show the plan (did the last run fail?); add \`${PLAN_LABELS.run.name}\` to plan again, then add \`${label}\``,
          pending,
        );
      }
      if (pending.length > 0) {
        return refuse(
          `answers or task feedback given on the issue are not all recorded on ${sha}; wait for the factory's answer run to post; if none comes (a tick by someone who cannot push, or one whose run was dropped), set the boxes back to the board's answers, or untick and tick a box again to answer it; then add \`${label}\` again`,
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
    const commit = await this.#recordApproval(
      step,
      runId,
      trigger.issue,
      record,
      checked.boardBlob,
    );

    await this.#writeStatus(step, "status", trigger.issue, {
      status: {
        repo,
        board: checked.board,
        sha,
        branch,
        approval: { by: loaded.by, sha, commit, at: loaded.labeled.at },
      },
    });
    // Approved: no longer waiting for an approval.
    await step.do("labels", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await removeLabels(github, this.#repo, trigger.issue, [PLAN_LABELS.ready.name]);
    });
    // No comment of its own: the status comment shows the approval, and the label's adder knows.
    // The asks to approve are answered.
    await this.#minimizeAsks(step, runId, trigger.issue, ["plan-ready"], null);
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "approved", sha, by: loaded.by, commit });
    });
    return { status: "approved", sha, by: loaded.by, commit };
  }

  /**
   * An implement run (`implement: run` added): the plan-free shortcut. Checks the labeler live
   * (`checkLabeler()`), refuses an issue that already has a board branch or changed after the
   * label was added (`changedAfterLabel()`), writes the one-task board `implementBoard()` makes
   * from the issue as the branch's first revision, and records the label as its approval, so the
   * reconcile that ends the run starts its build like any approved board's. No sandbox and no
   * planner: nothing but the issue's own title and body reaches the board.
   *
   * A trigger the captain handed on (`docs/design/captain-agent.md` §4) is checked by its proof
   * instead of by a writer's label event: the App added the label, so `checkCaptainProof()` reads
   * the request, its author's permission and the captain's record live. The maintainer the request
   * names is then the approver `approval.json` records, and the issue may have changed since the
   * label only by the captain run's own reply (`changedUnderProof()`); a title or body edit still
   * refuses it.
   */
  async #implement(
    trigger: LabelTrigger,
    runId: string,
    step: ThinkWorkflowStep,
  ): Promise<PlanResult> {
    const repo = this.#repository;
    const branch = planBranch(trigger.issue);
    const label = IMPLEMENT_LABEL.name;

    type Load =
      | { skip: string }
      | { refuse: string; details?: string[] }
      | { labeled: Labeled; by: string; text: string; hadApproved: boolean };
    const loaded = await step.do("load-implement", GITHUB_RETRY, async (): Promise<Load> => {
      log("implement-start", { runId, repo, trigger });
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      if (issue.pull_request || issue.state !== "open") {
        log("run-end", { runId, status: "skipped", reason: "the issue is not an open issue" });
        return { skip: "the issue is not an open issue" };
      }
      const checked = await checkLabeler(
        github,
        this.#repo,
        trigger,
        labelNames(issue.labels),
        this.#captainProofs(),
      );
      if ("skip" in checked) {
        log("run-end", { runId, status: "skipped", reason: checked.skip });
        return checked;
      }
      if ("refuse" in checked) return checked;
      const { labeled, by } = checked;
      // The label approves the issue as it stood then: an edit since may not be what the writer
      // read. Under a captain proof the App wrote the label, and the captain's own reply follows
      // it, so only that reply may have changed the issue since (`changedUnderProof()`).
      if (trigger.captain === undefined) {
        if (changedAfterLabel(issue.updated_at, labeled.at)) {
          return {
            refuse: `the issue changed at ${issue.updated_at}, after \`${label}\` was added at ${labeled.at}; review it, then add \`${label}\` again`,
          };
        }
      } else {
        const changed = await changedUnderProof(
          github,
          this.#repo,
          trigger.issue,
          issue.updated_at,
          labeled,
          trigger.captain.run,
        );
        if (changed !== null) {
          return {
            refuse: `the issue changed after \`${label}\` was added at ${labeled.at}: ${changed}; review it, then ask the captain for it again`,
          };
        }
      }
      // `updated_at` is only to the second, and the label itself sets it: read the edits' own
      // times, after the issue, so an edit since the read above shows too.
      const edits = await readEditTimes(github, this.#repo, trigger.issue);
      if (editedSinceLabel([edits.body, edits.title], labeled.at)) {
        return {
          refuse: `the issue's title or body was edited at or after the second \`${label}\` was added (${labeled.at}); review it, then add \`${label}\` again`,
        };
      }
      const current = await readBoardBranch(github, this.#repo, trigger.issue, ownLogins);
      if (current.tip !== null) {
        return {
          refuse: `the issue already has a plan board, \`${branch}\`; use the \`plan:\` labels for it`,
        };
      }
      const defaultBranch = (await github.rest.repos.get(this.#repo)).data.default_branch;
      const head = await branchTip(github, this.#repo, defaultBranch);
      if (head === null) throw new Error(`The default branch ${defaultBranch} is missing`);
      const policy = await readPolicyFile(github, this.#repo, head, runId);
      if (!policy.ok) {
        return { refuse: `\`${POLICY_PATH}\` on the default branch is invalid` };
      }
      const body = issue.body ?? "";
      const board = implementBoard({
        repo,
        issue: trigger.issue,
        url: issue.html_url,
        title: issue.title,
        body,
        direction: {
          title: issue.title,
          sha256: await directionHash(issue.title, body),
          updated_at: issue.updated_at,
        },
        baseSha: head,
        runId,
        plannedAt: new Date().toISOString(),
      });
      // Checked as every later reader checks it, so a board they would refuse is never written.
      const text = `${JSON.stringify(board, null, 2)}\n`;
      const valid = checkBoard(text, { repo, issue: trigger.issue }, policy.policy);
      if (!valid.ok)
        return { refuse: "the issue does not make a valid board", details: valid.errors };
      // The labels the build's advance sets.
      const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
        ...this.#repo,
        per_page: 100,
      });
      await ensureLabels(
        github,
        this.#repo,
        repoLabels.map((name) => name.name),
        Object.values(PLAN_LABELS),
      );
      log("implement-loaded", { runId, by, sha256: board.direction.sha256, head });
      const approved = PLAN_LABELS.approved.name.toLowerCase();
      const hadApproved = labelNames(issue.labels).some((name) => name.toLowerCase() === approved);
      return { labeled, by, text, hadApproved };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    if ("refuse" in loaded) {
      return this.#refuseLabel(step, runId, trigger, loaded.refuse, loaded.details ?? []);
    }
    const { labeled, by, text } = loaded;
    // A run that writes no board takes back the `plan: approved` that remove-implement-label
    // added: left on, it would keep triage off an issue that has no approved board.
    const dropApproved = () =>
      step.do("remove-approved-label", GITHUB_RETRY, async () => {
        // Kept when the issue had it before this run, or a person added it since the label.
        if (loaded.hadApproved) return;
        const { github } = await connectApp(this.#creds, this.#repo);
        const approved = PLAN_LABELS.approved.name;
        const last = await readLabeled(github, this.#repo, trigger.issue, approved);
        if (last !== null && !last.bot && Date.parse(last.at) >= Date.parse(labeled.at)) return;
        await removeLabels(github, this.#repo, trigger.issue, [approved]);
      });
    // Removed once the labeler is checked, so adding it again tries again. `plan: approved` goes
    // on first and stays, as on an approved plan board: it keeps triage off the issue
    // (`isPlanLabel()`) once the build ends or holds and `plan: building` is gone. Added by the
    // App, it resumes and approves nothing: those read only writers' label events.
    await step.do("remove-implement-label", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      await github.rest.issues.addLabels({
        ...this.#repo,
        issue_number: trigger.issue,
        labels: [PLAN_LABELS.approved.name],
      });
      await removeLabels(github, this.#repo, trigger.issue, [label]);
    });

    // Who added the label, as the commit says it: the writer, or the captain at a maintainer's
    // request, where the maintainer is the approver.
    const added =
      trigger.captain === undefined
        ? `\`${label}\` added by ${by}`
        : `\`${label}\` added by the captain at ${by}'s request`;
    const published = await this.#publishShortcutBoard(step, runId, trigger.issue, {
      text,
      message: `Implement #${trigger.issue}\n\nRun ${runId}: ${added}.`,
      kind: "implement",
    }).catch(async (error: unknown) => {
      // Best effort: the run's own error is the one reported.
      await dropApproved().catch(() => {});
      throw error;
    });
    if (!published.ok) {
      await dropApproved();
      return this.#refusePlan(step, runId, trigger.issue, published.refused);
    }
    const { sha } = published;

    // The label's own event: the App's, under a captain proof, and the maintainer the request
    // names is the approver.
    const record: ApprovalRecord = {
      approved_sha: sha,
      by,
      event_id: labeled.eventId,
      at: labeled.at,
    };
    const commit = await this.#recordApproval(step, runId, trigger.issue, record, published.blob);
    const board = JSON.parse(text) as Board;
    const status = await this.#writeStatus(step, "status", trigger.issue, {
      status: { repo, board, sha, branch, approval: { by, sha, commit, at: labeled.at } },
    });
    const comment = await this.#comment(
      step,
      runId,
      trigger.issue,
      renderImplementing(
        runId,
        repo,
        by,
        sha,
        status,
        trigger.captain === undefined ? "label" : "captain",
      ),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "implementing", sha, by, commit });
    });
    return { status: "implementing", sha, by, commit, comment };
  }

  /**
   * A bug hand-off (`docs/design/factory-improvement-plan.md` §4, #78): the triage agent confirmed
   * and reproduced a bug and enqueued this trigger on the plan agent (`BugTrigger`), which is the
   * factory's own hand-over, so the event is its authority. With no sandbox and no planner turn,
   * the run loads the issue live, refuses one that already has a board branch or whose
   * default-branch policy is invalid (with a comment and no board), and writes the one-task board
   * `bugBoard()` makes from the investigation the trigger carries. When the hand-off approves the
   * board (`BugHandOff.approved`: the repository's config opts in, `triage.fast_path`), the run
   * adds `plan: approved`, records it as the approval — naming the hand-off, not a person, with
   * the event of the label it added — and its reconcile starts the build. Otherwise it publishes
   * the board with `plan: ready`, and a writer's `plan: approved` starts it. Either way the issue ends with a `plan:` label, so
   * triage stays off it (`isPlanLabel()`).
   */
  async #bug(trigger: BugTrigger, runId: string, step: ThinkWorkflowStep): Promise<PlanResult> {
    const repo = this.#repository;
    const branch = planBranch(trigger.issue);

    type Load = { skip: string } | { refuse: string; details?: string[] } | { text: string };
    const loaded = await step.do("load-bug", GITHUB_RETRY, async (): Promise<Load> => {
      // Not the investigation itself: the log line stays short, and the board carries it.
      log("bug-start", { runId, repo, issue: trigger.issue, approved: trigger.bug.approved });
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      if (issue.pull_request || issue.state !== "open") {
        log("run-end", { runId, status: "skipped", reason: "the issue is not an open issue" });
        return { skip: "the issue is not an open issue" };
      }
      // The board the hand-off writes would be a second one: the issue's own board wins.
      const current = await readBoardBranch(github, this.#repo, trigger.issue, ownLogins);
      if (current.tip !== null) {
        return {
          refuse: `the issue already has a plan board, \`${branch}\`; use the \`plan:\` labels for it`,
        };
      }
      const defaultBranch = (await github.rest.repos.get(this.#repo)).data.default_branch;
      const head = await branchTip(github, this.#repo, defaultBranch);
      if (head === null) throw new Error(`The default branch ${defaultBranch} is missing`);
      const policy = await readPolicyFile(github, this.#repo, head, runId);
      if (!policy.ok) {
        return { refuse: `\`${POLICY_PATH}\` on the default branch is invalid` };
      }
      const body = issue.body ?? "";
      const board = bugBoard({
        repo,
        issue: trigger.issue,
        url: issue.html_url,
        title: issue.title,
        body,
        direction: {
          title: issue.title,
          sha256: await directionHash(issue.title, body),
          updated_at: issue.updated_at,
        },
        baseSha: head,
        runId,
        plannedAt: new Date().toISOString(),
        bug: trigger.bug,
      });
      // Checked as every later reader checks it, so a board they would refuse is never written.
      const text = `${JSON.stringify(board, null, 2)}\n`;
      const valid = checkBoard(text, { repo, issue: trigger.issue }, policy.policy);
      if (!valid.ok) {
        return { refuse: "the hand-off does not make a valid board", details: valid.errors };
      }
      // The labels the build's advance sets.
      const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
        ...this.#repo,
        per_page: 100,
      });
      await ensureLabels(
        github,
        this.#repo,
        repoLabels.map((name) => name.name),
        Object.values(PLAN_LABELS),
      );
      log("bug-loaded", {
        runId,
        sha256: board.direction.sha256,
        head,
        approved: trigger.bug.approved,
      });
      return { text };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    if ("refuse" in loaded) {
      return this.#refusePlan(step, runId, trigger.issue, loaded.refuse, loaded.details ?? []);
    }
    const published = await this.#publishShortcutBoard(step, runId, trigger.issue, {
      text: loaded.text,
      message: `Bug #${trigger.issue}\n\nRun ${runId}: the triage agent's hand-off.`,
      kind: "bug",
    });
    if (!published.ok) {
      return this.#refusePlan(step, runId, trigger.issue, published.refused);
    }
    const { sha } = published;
    const board = JSON.parse(loaded.text) as Board;

    if (!trigger.bug.approved) {
      // No approval: `plan: ready` says a writer's `plan: approved` starts it, and keeps triage
      // off the issue. A `plan: approved` already on the issue approved no board of this one's.
      await step.do("labels", GITHUB_RETRY, async () => {
        const { github } = await connectApp(this.#creds, this.#repo);
        await removeLabels(github, this.#repo, trigger.issue, [PLAN_LABELS.approved.name]);
        await github.rest.issues.addLabels({
          ...this.#repo,
          issue_number: trigger.issue,
          labels: [PLAN_LABELS.ready.name],
        });
      });
      const status = await this.#writeStatus(step, "status", trigger.issue, {
        status: { repo, board, sha, branch, approval: null },
      });
      const comment = await this.#comment(
        step,
        runId,
        trigger.issue,
        renderBugReady(runId, repo, sha, status),
      );
      await step.do("record-end", async () => {
        log("run-end", { runId, status: "bug-ready", sha });
      });
      return { status: "bug-ready", sha, comment };
    }

    // The hand-off approves the board it wrote, as its repository's config opts in. The approval
    // names it, not a person, and carries the event of the `plan: approved` this run adds: a
    // resume is measured from it.
    const labeled = await step.do("approve-bug", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      // Removed first, so the label's newest event is this run's even when a writer's stale
      // `plan: approved` is still on the issue: it approved no board of this one's.
      await removeLabels(github, this.#repo, trigger.issue, [PLAN_LABELS.approved.name]);
      await github.rest.issues.addLabels({
        ...this.#repo,
        issue_number: trigger.issue,
        labels: [PLAN_LABELS.approved.name],
      });
      const last = await readLabeled(github, this.#repo, trigger.issue, PLAN_LABELS.approved.name);
      // The issue's events can lag the label: a step that reads none retries.
      if (last === null || !last.bot) {
        throw new Error(
          `The issue's events do not show the factory's \`${PLAN_LABELS.approved.name}\` yet`,
        );
      }
      return { eventId: last.eventId, at: last.at };
    });
    const record: ApprovalRecord = {
      approved_sha: sha,
      by: BUG_HAND_OFF,
      event_id: labeled.eventId,
      at: labeled.at,
    };
    const commit = await this.#recordApproval(step, runId, trigger.issue, record, published.blob);
    const status = await this.#writeStatus(step, "status", trigger.issue, {
      status: { repo, board, sha, branch, approval: { by: record.by, sha, commit, at: record.at } },
    });
    const comment = await this.#comment(
      step,
      runId,
      trigger.issue,
      renderBugBuilding(runId, repo, sha, status),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "bug-building", sha, by: record.by, commit });
    });
    return { status: "bug-building", sha, by: record.by, commit, comment };
  }

  /**
   * The weekly dependency upgrade's board (#208): the `weekly` run the cron or `POST /run` starts
   * filed the week's issue and enqueued this trigger on its plan agent (`BumpTrigger`), which is the factory's own
   * hand-off, so the event is its authority. With no sandbox and no planner turn, the run loads
   * the issue live, refuses one that is not open or holds another board, and writes the one-task
   * board `bumpBoard()` makes on the default branch's head. It always approves it as the factory's
   * own hand-off (q1): it adds `plan: approved`, records the event it reads back as
   * `approval.json` — naming `BUMP_HAND_OFF`, not a person — and its reconcile starts the build.
   * When the week's board is already there (a re-delivered cron under another delivery id, or a
   * second `POST /run`), the run joins it: an unapproved board, one a run left behind before its
   * approval, is approved, an approved one is left as it is, and either way the reconcile advances
   * the board. The issue ends with a `plan:` label, so triage stays off it (`isPlanLabel()`).
   */
  async #bump(trigger: BumpTrigger, runId: string, step: ThinkWorkflowStep): Promise<PlanResult> {
    const repo = this.#repository;
    const branch = planBranch(trigger.issue);

    type Load =
      | { skip: string }
      | { refuse: string; details?: string[] }
      /** The week's board is already there: its revision, its `board.json` blob and its board. */
      | { joined: { sha: string; blob: string; board: Board; approved: boolean } }
      | { text: string };
    const loaded = await step.do("load-bump", GITHUB_RETRY, async (): Promise<Load> => {
      log("bump-start", { runId, repo, issue: trigger.issue, week: trigger.week });
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      if (issue.pull_request || issue.state !== "open") {
        log("run-end", { runId, status: "skipped", reason: "the issue is not an open issue" });
        return { skip: "the issue is not an open issue" };
      }
      // The week's board, or another one: only a bump board is the one this trigger writes.
      const current = await readBoardBranch(github, this.#repo, trigger.issue, ownLogins);
      if (current.tip !== null) {
        const board =
          current.problem === null && current.board !== null
            ? readShortcutBoard(current.board)
            : null;
        if (current.problem !== null || board === null || board.source !== "bump") {
          return {
            refuse: `the issue already has a plan board, \`${branch}\`; use the \`plan:\` labels for it`,
          };
        }
        const blob = (await treeFiles(github, this.#repo, current.tip)).get(BOARD_FILE);
        if (blob === undefined) throw new Error(`${current.tip} has no ${BOARD_FILE}`);
        log("bump-joined", { runId, sha: current.tip, approved: current.approved });
        return { joined: { sha: current.tip, blob, board, approved: current.approved } };
      }
      const defaultBranch = (await github.rest.repos.get(this.#repo)).data.default_branch;
      const head = await branchTip(github, this.#repo, defaultBranch);
      if (head === null) throw new Error(`The default branch ${defaultBranch} is missing`);
      const policy = await readPolicyFile(github, this.#repo, head, runId);
      if (!policy.ok) {
        return { refuse: `\`${POLICY_PATH}\` on the default branch is invalid` };
      }
      const body = issue.body ?? "";
      const board = bumpBoard({
        repo,
        issue: trigger.issue,
        week: trigger.week,
        direction: {
          title: issue.title,
          sha256: await directionHash(issue.title, body),
          updated_at: issue.updated_at,
        },
        baseSha: head,
        runId,
        plannedAt: new Date().toISOString(),
      });
      // Checked as every later reader checks it, so a board they would refuse is never written.
      const text = `${JSON.stringify(board, null, 2)}\n`;
      const valid = checkBoard(text, { repo, issue: trigger.issue }, policy.policy);
      if (!valid.ok) {
        return { refuse: "the weekly upgrade does not make a valid board", details: valid.errors };
      }
      // The labels the build's advance sets.
      const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
        ...this.#repo,
        per_page: 100,
      });
      await ensureLabels(
        github,
        this.#repo,
        repoLabels.map((name) => name.name),
        Object.values(PLAN_LABELS),
      );
      log("bump-loaded", { runId, sha256: board.direction.sha256, head, week: trigger.week });
      return { text };
    });
    if ("skip" in loaded) return { status: "skipped", reason: loaded.skip };
    if ("refuse" in loaded) {
      return this.#refusePlan(step, runId, trigger.issue, loaded.refuse, loaded.details ?? []);
    }

    let sha: string;
    let blob: string;
    let board: Board;
    if ("joined" in loaded) {
      const joined = loaded.joined;
      // The week's board is already there: a second trigger joins it, and its reconcile advances
      // it. An approved board is left as it is; one a run left before its approval is approved.
      if (joined.approved) {
        await step.do("record-end", async () => {
          log("run-end", { runId, status: "bump-joined", sha: joined.sha });
        });
        return { status: "skipped", reason: "the week's board is already approved" };
      }
      sha = joined.sha;
      blob = joined.blob;
      board = joined.board;
    } else {
      const published = await this.#publishShortcutBoard(step, runId, trigger.issue, {
        text: loaded.text,
        message: `Upgrade dependencies: week of ${trigger.week}\n\nRun ${runId}: the factory's weekly upgrade.`,
        kind: "bump",
      });
      if (!published.ok) {
        return this.#refusePlan(step, runId, trigger.issue, published.refused);
      }
      sha = published.sha;
      blob = published.blob;
      board = JSON.parse(loaded.text) as Board;
    }

    // q1: the hand-off approves the board it wrote. The approval names it, not a person, and
    // carries the event of the `plan: approved` this run adds: a resume is measured from it.
    const labeled = await step.do("approve-bump", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      // Removed first, so the label's newest event is this run's even when a stale
      // `plan: approved` is still on the issue: it approved no board of this one's.
      await removeLabels(github, this.#repo, trigger.issue, [PLAN_LABELS.approved.name]);
      await github.rest.issues.addLabels({
        ...this.#repo,
        issue_number: trigger.issue,
        labels: [PLAN_LABELS.approved.name],
      });
      const last = await readLabeled(github, this.#repo, trigger.issue, PLAN_LABELS.approved.name);
      // The issue's events can lag the label: a step that reads none retries.
      if (last === null || !last.bot) {
        throw new Error(
          `The issue's events do not show the factory's \`${PLAN_LABELS.approved.name}\` yet`,
        );
      }
      return { eventId: last.eventId, at: last.at };
    });
    const record: ApprovalRecord = {
      approved_sha: sha,
      by: BUMP_HAND_OFF,
      event_id: labeled.eventId,
      at: labeled.at,
    };
    const commit = await this.#recordApproval(step, runId, trigger.issue, record, blob);
    const status = await this.#writeStatus(step, "status", trigger.issue, {
      status: { repo, board, sha, branch, approval: { by: record.by, sha, commit, at: record.at } },
    });
    const comment = await this.#comment(
      step,
      runId,
      trigger.issue,
      renderBumpBuilding(runId, repo, sha, status),
    );
    await step.do("record-end", async () => {
      log("run-end", { runId, status: "bump-building", sha, by: record.by, commit });
    });
    return { status: "bump-building", sha, by: record.by, commit, comment };
  }

  /**
   * Writes a one-task board a shortcut made — an `implement: run` board's or a bug hand-off's
   * (`text`, which `checkBoard()` passed) — as the first revision of `factory/plan-<n>`, and
   * returns its commit and `board.json`'s blob. A retry after the move finds this very revision
   * at the tip, a root holding this board, and keeps it; a board anyone else wrote since the load
   * refuses.
   */
  async #publishShortcutBoard(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    input: { text: string; message: string; kind: "implement" | "bug" | "bump" },
  ): Promise<{ ok: true; sha: string; blob: string } | { ok: false; refused: string }> {
    const branch = planBranch(issue);
    return step.do("publish-board", GITHUB_RETRY, async () => {
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const current = await readBoardBranch(github, this.#repo, issue, ownLogins);
      let sha: string;
      if (current.tip === null) {
        sha = await writeRevision(github, this.#repo, {
          repositoryId: (await github.rest.repos.get(this.#repo)).data.node_id,
          issue,
          from: null,
          parent: null,
          files: { [BOARD_FILE]: input.text },
          message: input.message,
        });
      } else {
        // A retry after the move finds this very revision, a root holding this board; a board
        // anyone else wrote since the load refuses.
        const { data: tipCommit } = await github.rest.git.getCommit({
          ...this.#repo,
          commit_sha: current.tip,
        });
        const { data: tree } = await github.rest.git.createTree({
          ...this.#repo,
          tree: [{ path: BOARD_FILE, mode: "100644", type: "blob", content: input.text }],
        });
        const mine =
          current.problem === null &&
          isOwnRevision(
            { parents: tipCommit.parents.map((commit) => commit.sha), tree: tipCommit.tree.sha },
            { parent: null, tree: tree.sha },
          );
        if (!mine) return { ok: false as const, refused: `\`${branch}\` appeared meanwhile` };
        sha = current.tip;
      }
      const blob = (await treeFiles(github, this.#repo, sha)).get(BOARD_FILE);
      if (blob === undefined) throw new Error(`${sha} has no ${BOARD_FILE}`);
      log("board-published", { runId, branch, sha, [input.kind]: true });
      return { ok: true as const, sha, blob };
    });
  }

  /**
   * Records `record` as the approval of `record.approved_sha`, the board branch's tip: a revision
   * on top of it that keeps its `board.json` blob (`boardBlob`) and adds `approval.json`, by
   * compare-and-swap. A retry after the move finds this very commit at the tip and keeps it.
   * Returns the approval commit.
   */
  async #recordApproval(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    record: ApprovalRecord,
    boardBlob: string,
  ): Promise<string> {
    const branch = planBranch(issue);
    const sha = record.approved_sha;
    return step.do("record", GITHUB_RETRY, async () => {
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const current = await readBoardBranch(github, this.#repo, issue, ownLogins);
      if (current.tip === null || current.problem !== null) {
        throw new Error(`${branch} changed while the approval was recorded`);
      }
      const approvalText = `${JSON.stringify(record, null, 2)}\n`;
      const files = { [BOARD_FILE]: { sha: boardBlob }, [APPROVAL_FILE]: approvalText };
      let tip: string;
      if (current.tip === sha) {
        tip = await writeRevision(github, this.#repo, {
          repositoryId: (await github.rest.repos.get(this.#repo)).data.node_id,
          issue: issue,
          from: sha,
          parent: sha,
          files,
          message: `Approve the plan for #${issue}\n\nApproved by ${record.by} at ${sha}.`,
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
            { path: BOARD_FILE, mode: "100644", type: "blob", sha: boardBlob },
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
      log("approval-recorded", { runId, branch, sha, by: record.by, commit: tip });
      return tip;
    });
  }

  /**
   * An answer run: records the answers writers gave since the board's last revision, the boxes
   * the trigger's edit ticked in the status comment and the comments that quote-reply a question,
   * and the task feedback of comments that quote-reply a task line (`resolveAnswers()`), in a
   * revision of its own, then plans again with them (`#planFrom`). A questions revision's answers
   * are recorded the same way but plan nothing: the revision keeps `phase: "questions"` and
   * `replan: false`, with no sandbox and no planner, and once every design question has a
   * writer's answer the run starts the tasks run (`#tasks`). A tasks revision whose changes are
   * only option ticks on detail questions is a **patch** (`answerEffect()`): the run records them
   * with `replan: false`, with no sandbox, no planner and no `plan-started`, so the board can
   * still be approved and each build gets the answer beside its brief (`buildPrompt()`).
   * Answers that change nothing, or that may not be recorded, end the run with a short ask, and
   * the status comment is rendered from the board again, which undoes stray ticks. A quote-reply
   * that holds a task on an approved board (#404) is the run's Planning line, never an ask.
   */
  async #answer(trigger: PlanTrigger, runId: string, step: ThinkWorkflowStep): Promise<PlanResult> {
    const repo = this.#repository;
    const branch = planBranch(trigger.issue);

    const loaded = await step.do("load-answers", GITHUB_RETRY, async () => {
      log("answer-start", { runId, repo, trigger });
      const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
      const skip = (reason: string) => {
        log("run-end", { runId, status: "skipped", reason });
        return { kind: "skip" as const, skip: reason };
      };
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      if (issue.pull_request || issue.state !== "open") return skip("the issue is not open");
      const current = await readBoardBranch(github, this.#repo, trigger.issue, ownLogins);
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
          !isOwnLogin(ownLogins, comment.user?.login) ||
          !comment.body?.includes(statusMarker(trigger.issue)) ||
          !comment.issue_url.endsWith(`/issues/${trigger.issue}`)
        ) {
          return skip(`comment ${edit.comment} is not the plan's status comment`);
        }
        // A former App's status comment counts only while it is the live one: once the current
        // App has posted its own, a tick on the old comment answers a board no longer shown there.
        if (comment.user?.login !== botLogin) {
          const comments = await github.paginate(github.rest.issues.listComments, {
            ...this.#repo,
            issue_number: trigger.issue,
            per_page: 100,
          });
          if (liveStatus(comments, ownLogins, trigger.issue)?.id !== comment.id) {
            return skip(`comment ${edit.comment} is a former App's status comment`);
          }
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
      let approval: RecordedApproval | null = null;
      let build: { status: BuildStatus; tip: string } | null = null;
      if (current.approved) {
        // The approved board as the scheduler reads it, so a re-render keeps its build status.
        const read = await readApprovedBoard(github, this.#repo, trigger.issue, ownLogins);
        if (read.kind !== "approved") return skip(`the approved board at ${tip} cannot be read`);
        const record = parseApproval(read.approval);
        if (record === null) return skip(`${APPROVAL_FILE} at ${tip} is not well-formed`);
        approval = {
          by: record.by,
          sha: record.approved_sha,
          commit: read.approvalCommit,
          at: record.at,
        };
        if (read.status !== null) {
          const status = parseStatus(read.status, board, record.approved_sha, STATUS_CAPS);
          if (!status.ok) return skip(`${STATUS_FILE} at ${tip} does not fit its board`);
          build = { status: status.status, tip: read.tip };
        }
      }
      const notes: string[] = [];
      // #404: a quote-reply on an approved board holds its task, and that note is the run's
      // Planning line, never an ask (`held`).
      let held = false;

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
          `More than ${MAX_QUOTE_WRITERS} people who can push, or ${MAX_QUOTE_CHECKS} people in all, quote-replied a question or task since the answers were last recorded, so later quote-replies are not read yet; delete the ones that are not answers`,
        );
      }
      if (approval) {
        // On an approved board an answer is no answer: a quote-reply of a task's line holds the
        // task instead, and the advance that ends this run records the hold (`plan/hold.ts`). The
        // run's Planning line says so, and no ask is posted (#404).
        if ((edit && writer) || quotes.length > 0) held = true;
        log("answers-resolved", { runId, tip, approved: true, held });
        return {
          kind: "unchanged" as const,
          tip,
          board,
          approval,
          build,
          notes,
          held,
          rerender: edit !== null,
        };
      }
      const resolved = resolveAnswers({
        tip,
        questions: board.questions,
        answers: board.answers,
        tasks: board.tasks,
        plannedAt: board.planned_at,
        feedback: board.feedback ?? [],
        phase: board.phase,
        // A quote-reply of a settled question's line reopens it in place (`resolved.settled`).
        ...(board.settled === undefined ? {} : { settled: board.settled }),
        // A quote-reply of a pick's line records the writer's value (`resolved.picks`), and the
        // run plans again (`answerEffect()`).
        ...(board.picks === undefined ? {} : { picks: board.picks }),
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
      // A patch records the answer without planning anything; anything else plans again.
      const effect = answerEffect(board, resolved);
      log("answers-resolved", {
        runId,
        tip,
        changed: resolved.changed,
        effect,
        quotes: quotes.map((quote) => quote.id),
        notes: resolved.notes,
      });
      if (!resolved.changed) {
        return {
          kind: "unchanged" as const,
          tip,
          board,
          approval,
          build,
          notes,
          rerender: edit !== null,
        };
      }
      const direction = await readDirection(github, this.#repo, issue);
      // Every run that reads the direction's comments refuses past the limit, before it records
      // anything on a cut: the refusal is the factory's own words (`readDirection()`).
      if (direction.refusal !== undefined) {
        log("run-end", { runId, status: "refused", reason: direction.refusal.reason });
        return { kind: "refuse" as const, refusal: direction.refusal };
      }
      const read = await readComments(direction);
      // What the run did with each quote-reply it read: `applied` for the ones it recorded,
      // `not read` for the ones it skipped. A comment that is no quote-reply records nothing, so
      // the next full re-plan gives it its outcome.
      const records = mergeComments(
        board.comments,
        commentRecords(
          read.comments ?? [],
          answerCommentOutcomes(resolved, quotes, board.questions),
        ),
      );
      // The mark moves only over the comments the run gave an outcome: it stops just below the
      // first plain comment, even one that comes before a quote-reply the run recorded, so the
      // next full re-plan reads it as new (`commentReadMark()`).
      const mark = commentReadMark({
        previous: board.comments_read_through,
        through: read.read_through,
        read: read.comments ?? [],
        records,
      });
      return {
        kind: "record" as const,
        tip,
        board: {
          ...board,
          answers: resolved.answers,
          // A reopen replaces a settled entry's answer in place: the spread of the old board
          // would keep the answer it had.
          settled: resolved.settled,
          // A pick keeps its `asked_at` and takes the answer a quote-reply gave it.
          picks: resolved.picks,
          ...(resolved.feedback.length > 0 ? { feedback: resolved.feedback } : {}),
          // A questions revision waits for its answers, not for a re-plan: it keeps its phase,
          // and the tasks run plans them once every design question has a writer's answer. A
          // patch waits for no re-plan either: a detail question's answer leaves the tasks as
          // they are, and the board can still be approved.
          replan: board.phase === "questions" || effect === "patch" ? false : true,
          answers_read_through: readThrough,
          ...(records.length === 0 ? {} : { comments: records }),
          ...(mark === undefined || (mark === 0 && records.length === 0)
            ? {}
            : { comments_read_through: mark }),
        },
        patch: effect === "patch",
        notes,
        // What the answers and the feedback resolved to, which a carry re-plan reads.
        resolved,
        direction,
        read,
      };
    });
    if (loaded.kind === "skip") return { status: "skipped", reason: loaded.skip };
    if (loaded.kind === "refuse") {
      return this.#refuseComments(step, runId, trigger.issue, "The answer run", loaded.refusal);
    }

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
              renderAsk(marker, answerNotesAsk(loaded.notes)),
            );
          })
        : null;

    // The Now line says what the ask above says, while it is the newest thing that needs a writer.
    const notesNow: StatusNow | null =
      loaded.notes.length > 0
        ? { text: "Needs a writer: some answers or task feedback were not recorded." }
        : null;

    if (loaded.kind === "unchanged") {
      await this.#recordStatus(step, "status-end", (at) => ({
        runId,
        agent: "plan",
        kind: "ended",
        result: loaded.held
          ? "recorded no answer: the plan is approved, where only a task's quote-reply or a Hold line counts, and holds the task"
          : "recorded nothing new",
        at,
      }));
      if (loaded.rerender) {
        // Undoes ticks the board does not record.
        await this.#writeStatus(step, "status", trigger.issue, {
          status: {
            repo,
            board: loaded.board,
            sha: loaded.approval?.sha ?? loaded.tip,
            branch,
            approval: loaded.approval,
            build: loaded.build,
          },
          now: notesNow,
        });
      }
      await step.do("record-end", async () => {
        log("run-end", { runId, status: "answers-ignored", notes: loaded.notes });
      });
      return { status: "answers-ignored", notes: loaded.notes, comment: notesComment };
    }

    // A questions revision records its answers without planning anything: the tasks run plans
    // them once every design question has a writer's answer (`#tasks()`), and until then this run
    // has no sandbox, no planner and no approval to hold off. A patch records a detail question's
    // answer the same way: the tasks stay as planned, and the board can still be approved.
    const questions = loaded.board.phase === "questions";
    const patch = !questions && loaded.patch;
    if (!questions && !patch) {
      // From here on an approval waits for this run's board.
      await step.do("plan-started", () => this.agent.planStarted(runId));
      await this.#planningLabel(step, runId, trigger.issue, "on");
    }
    const boardText = `${JSON.stringify(loaded.board, null, 2)}\n`;
    const recorded = await step.do("record-answers", GITHUB_RETRY, async () => {
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const current = await readBoardBranch(github, this.#repo, trigger.issue, ownLogins);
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
      log("answers-recorded", {
        runId,
        branch,
        sha,
        patch: loaded.patch,
        answers: loaded.board.answers,
        feedback: loaded.board.feedback ?? [],
      });
      return sha;
    });
    await this.#recordStatus(step, "status-end", (at) => ({
      runId,
      agent: "plan",
      // A re-plan goes on in this run, which its publish, refusal or failure ends.
      ...(questions || patch
        ? {
            kind: "ended" as const,
            revision: recorded,
            result: questions
              ? "recorded the answers on the questions revision"
              : "recorded the answers on the board",
          }
        : { kind: "phase" as const, phase: "planning again" }),
      at,
    }));
    await this.#writeStatus(step, "status-answers", trigger.issue, {
      status: { repo, board: loaded.board, sha: recorded, branch, approval: null },
      now: notesNow,
    });
    if (questions) {
      // Every design question has a writer's answer: the tasks run plans them, in a run of its
      // own, which refuses unless this revision is still the branch's tip.
      const requested: string | { id: string; disposition: Disposition } | null = allAnswered(
        loaded.board.answers,
      )
        ? await step.do("start-tasks", async () => {
            const next: PlanTrigger = {
              issue: trigger.issue,
              kind: "tasks",
              deliveryId: `${runId}-tasks`,
              tip: recorded,
            };
            const result = await (
              await planAgent(this.env, this.#repository, trigger.issue)
            ).enqueue(next);
            log("tasks-requested", { runId, trigger: next, ...result });
            return result;
          })
        : null;
      // A step saved before it returned the disposition holds the run id alone.
      const started: { id: string; disposition?: Disposition } | null =
        typeof requested === "string" ? { id: requested } : requested;
      if (started?.disposition === "dropped") {
        // The queue keeps the tasks trigger out while another run waits, and nothing else plans a
        // fully answered questions revision: say so, so a writer can.
        // Best effort: the answers are recorded whether or not the note is posted.
        await step.do("tasks-not-started", GITHUB_RETRY, async () => {
          try {
            const { github, botLogin } = await connectApp(this.#creds, this.#repo);
            const marker = runMarker(`${runId}-tasks-not-started`);
            const url = await upsertMarkedComment(
              github,
              this.#repo,
              trigger.issue,
              botLogin,
              marker,
              renderAsk(marker, tasksNotStartedAsk()),
            );
            log("tasks-not-started", { runId, url }, "warn");
          } catch (error) {
            log("tasks-not-started-failed", { runId, ...describeError(error) }, "warn");
          }
        });
      }
      await step.do("record-end", async () => {
        log("run-end", {
          runId,
          status: "answers-recorded",
          sha: recorded,
          questions: questions,
          tasks: started?.id ?? null,
          tasksDisposition: started?.disposition,
        });
      });
      return {
        status: "answers-recorded",
        sha: recorded,
        tasks: started?.id ?? null,
        comment: notesComment,
      };
    }
    if (patch) {
      // Nothing is planned again: the revision stands as the board, ready to approve.
      await step.do("record-end", async () => {
        log("run-end", { runId, status: "answers-recorded", sha: recorded, patch: true });
      });
      return {
        status: "answers-recorded",
        sha: recorded,
        tasks: null,
        patch: true,
        comment: notesComment,
      };
    }
    return this.#planFrom(step, runId, trigger.issue, {
      direction: loaded.direction,
      previousBoard: boardText,
      boardTip: recorded,
      // Only an answer run may carry, and only when nothing but task feedback changed
      // (`carriesOnlyFeedback()`).
      run: "answer",
      previous: loaded.board,
      resolved: loaded.resolved,
      read: loaded.read,
    });
  }

  /**
   * An amend run (`amend`, a writer's `/plan` command, `plan/amend-command.ts`): drains the issue's
   * `/plan` comments (`#amendDrains()`), its own first among them, with the hash its delivery
   * carried. A `drop` and a `confirm` need no planner and no sandbox, and change the board in the
   * drain's own step; an `add` and an `edit` take the planner's turn (`#amendTurn()`), which starts
   * a sandbox and shows `plan: planning` while it runs (#264 t07). The board keeps
   * `plan: approved`, and the run ends, as every run does, by advancing the board (the reconcile
   * step), so the other tasks go on building. Its result is what became of its own comment.
   */
  async #amend(trigger: PlanTrigger, runId: string, step: ThinkWorkflowStep): Promise<PlanResult> {
    const drained = await this.#amendDrains(step, runId, trigger.issue, "amend-drain", trigger);
    const own = drained.outcomes.find((outcome) => outcome.comment === trigger.comment);
    const result: PlanResult =
      drained.skipped !== null
        ? { status: "skipped", reason: drained.skipped }
        : own === undefined
          ? { status: "skipped", reason: "the /plan comment was handled already" }
          : own.kind === "dropped" || own.kind === "amended"
            ? { status: "amended", tip: own.tip, task: own.task, comment: own.comment }
            : own.kind === "confirmed"
              ? { status: "confirmed", tip: own.tip, task: own.task, comment: own.comment }
              : own.kind === "refused"
                ? { status: "refused", reason: own.reason, comment: own.url }
                : {
                    status: "skipped",
                    reason: "the comment's author cannot push, or is not a person",
                  };
    await step.do("record-end", async () => {
      log("run-end", { runId, ...result });
    });
    return result;
  }

  /**
   * Drains the issue's `/plan` comments and takes the planner's turn for every `add` and `edit` the
   * drain stops at (#264 t07), until no comment is left pending or `MAX_AMEND_TURNS` turns ran. The
   * label, the conversation and the sandbox are the run's, read once: a plan run's
   * `plan: planning` shows while the turns run, and the turn's sandbox and the label both end
   * before the reconcile's advance, since a reconcile drains a comment after the run's own
   * cleanup.
   */
  async #amendDrains(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    name: string,
    own: PlanTrigger | null,
  ): Promise<Drained> {
    let drained = await this.#drainAmends(step, runId, issue, name, own);
    const skipped = drained.skipped;
    const outcomes = [...drained.outcomes];
    let shown = drained.shown;
    let left = drained.left;
    let setup: AmendSetup | null = null;
    let turns = 0;
    // Whether a turn's conversation, label and sandbox were started, so a setup that fails part
    // way still ends them: a non-amend run's reconcile has no cleanup of its own.
    let entered = false;
    try {
      while (drained.pending !== null && turns < MAX_AMEND_TURNS) {
        if (setup === null) {
          entered = true;
          // A fresh conversation for the turns, and the label a plan run shows while it plans.
          await step.do(`${name}-reset-conversation`, () => this.agent.resetConversation());
          await this.#planningLabel(step, runId, issue, "on", `${name}-planning-on`);
          setup = await this.#amendSetup(step, runId, issue, name);
        }
        const turn = await this.#amendTurn(step, runId, issue, drained.pending, setup, name);
        outcomes.push(turn.outcome);
        if (turn.shown !== null) shown = turn.shown;
        turns += 1;
        if (turns >= MAX_AMEND_TURNS) break;
        drained = await this.#drainAmends(step, runId, issue, `${name}-next-${turns}`, null);
        outcomes.push(...drained.outcomes);
        if (drained.shown !== null) shown = drained.shown;
        left = drained.left;
      }
    } finally {
      // The reconcile's drain runs after the run's own cleanup, so the turn's sandbox is this
      // helper's to end, and the label's too, whether or not the setup finished.
      if (entered) {
        await this.#planningLabel(step, runId, issue, "off", `${name}-planning-off`);
        await step.do(`${name}-cleanup`, CLEANUP_STEP, () => this.agent.destroySandbox());
      }
    }
    return { skipped, outcomes, left, shown, pending: drained.pending };
  }

  /**
   * What an amend's planner turn reads, once per run: the sandbox and the commit it cloned, the
   * policy, the root, the skill the prompts carry and the direction the board was planned for.
   */
  async #amendSetup(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    name: string,
  ): Promise<AmendSetup> {
    const { headSha } = await step.do(`${name}-prepare`, PREPARE_STEP, () =>
      prepareSandbox(this.agent, this.#creds, this.#repository, runId),
    );
    this.#headSha = headSha;
    const policy = await step.do(`${name}-read-policy`, GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return readPolicyFile(github, this.#repo, headSha, runId);
    });
    // The repository's root at the commit the planner reads, from the API, never the sandbox.
    const root = await step.do(`${name}-read-root`, GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      return rootNames(github, this.#repo, headSha);
    });
    // The agent's skills at the commit it already trusts, as a plan run reads them: the core skill
    // goes into the prompt, and the bodies go into the agent's own store inside this step.
    const skills = await step.do(`${name}-read-skills`, GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const read = await readSkillsAt(github, this.#repo, headSha, runId, "plan", SKILL_PATH);
      await this.agent.storeSkills(runId, "plan", read.skills);
      await storeGuidesAt(this.agent, github, this.#repo, headSha, runId);
      log("skill", {
        runId,
        path: SKILL_PATH,
        at: headSha,
        chars: read.core.text.length,
        source: read.core.source,
        extras: read.names.length,
      });
      return { core: read.core.text };
    });
    // The direction the board was planned for, as the planner sees it: the issue and its writers'
    // comments, read live.
    const direction = await step.do(`${name}-read-direction`, GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const { data } = await github.rest.issues.get({ ...this.#repo, issue_number: issue });
      return readDirection(github, this.#repo, data);
    });
    return {
      headSha,
      policy: policy.ok ? policy.policy : NO_POLICY,
      policyProblem: !policy.ok,
      root,
      skill: skills.core,
      direction,
    };
  }

  /**
   * The planner's turn for one `/plan add` or `/plan edit` (#264 t07): a carry re-plan's shape
   * (`#carry()`) on the approved board. The base turn and up to three fix turns return the change
   * (`amendPrompt()`), each fix turn with the errors the last one left, and each turn's report is
   * asked for again if its schema refuses it (`promptReportAgain()`). `checkCarry()` checks it
   * with a synthetic feedback entry naming the edited task (`amendFeedback()`), and t04's reach:
   * `followOnReach()` for an `edit`, and no other task for an `add`. A returned follow-on that has
   * started work is refused before the merge, naming it (q2), as is an added id the board has ever
   * used or one that names a build branch or a pull request. Only the changed and added tasks are
   * counted and resolved against the tree, so drift in an untouched task cannot refuse an amend,
   * and `checkPlan()` runs over the whole merged board. The board is written with its status
   * (`writeAmend()`), and every task the amend changed or added waits for a writer's
   * `/plan confirm`.
   */
  async #amendTurn(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    pending: AmendPending,
    setup: AmendSetup,
    name: string,
  ): Promise<{ outcome: AmendOutcome; shown: AmendShown | null }> {
    const prefix = `${name}-${pending.comment}`;
    if (setup.policyProblem) {
      // The board's checks depend on the policy, and the drain read it valid: it broke since.
      return this.#amendNote(step, runId, issue, pending, prefix, { kind: "on-hold" });
    }
    // An amend reads the direction's comments too, and refuses past the limit rather than plan on
    // a cut: the comment is answered once, and the board and its comment mark stand.
    if (setup.direction.refusal !== undefined) {
      return this.#amendRefusal(step, runId, issue, pending, prefix, setup.direction.refusal);
    }
    // The amend's turns: the base turn, then the fix turns the checks allow, each prompted with
    // the errors the last one left. The amend's own two asks are its turns' together
    // (`promptReportAgain()`), so a drain's other amends have counters of their own.
    const asks: ReportAsks = { asked: 0 };
    let output: CarryOutput = await promptReportAgain(
      step,
      this.agent,
      runId,
      amendTurnStep(prefix, 1),
      {
        prompt: amendPrompt({
          repo: this.#repository,
          headSha: setup.headSha,
          skill: setup.skill,
          direction: setup.direction,
          board: pending.boardText,
          command: pending.command,
          task: pending.task,
          instruction: pending.instruction,
        }),
        output: carryOutputSchema,
        timeout: "60 minutes",
      },
      asks,
    );
    let errors: string[] = [];
    for (const attempt of AMEND_TURNS) {
      if (attempt > 1) {
        output = await promptReportAgain(
          step,
          this.agent,
          runId,
          amendTurnStep(prefix, attempt),
          { prompt: fixAmendPrompt(errors), output: carryOutputSchema, timeout: "20 minutes" },
          asks,
        );
      }
      const result = await this.#amendResult(
        step,
        runId,
        issue,
        pending,
        setup,
        output,
        attempt,
        prefix,
      );
      if (result.kind !== "invalid") return result;
      errors = result.errors;
    }
    // Every turn the checks refuse: the note names the last turn's errors and the board stands, so
    // the comment is answered once and never planned again.
    return this.#amendNote(step, runId, issue, pending, prefix, { kind: "invalid", errors });
  }

  /**
   * One amend turn's output, checked and written: `checkCarry()` against the approved board and the
   * synthetic feedback entry that names the edited task, then the follow-on states (q2), the added
   * ids, `mergeAmend()`, the file counts of the changed and added tasks only, and `checkPlan()`
   * over the whole merged board with the amend's record. `attempt` names the steps
   * (`amendStepSuffix()`), so every fix turn has steps of its own.
   */
  async #amendResult(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    pending: AmendPending,
    setup: AmendSetup,
    output: CarryOutput,
    attempt: 1 | 2 | 3 | 4,
    prefix: string,
  ): Promise<
    | { kind: "written"; outcome: AmendOutcome; shown: AmendShown | null }
    | { kind: "refused"; outcome: AmendOutcome; shown: null }
    | { kind: "invalid"; errors: string[] }
  > {
    const suffix = amendStepSuffix(attempt);
    const feedback = amendFeedback(pending);
    const checked = await step.do(`${prefix}-validate${suffix}`, async () => {
      const result = checkCarry(output, pending.board, feedback);
      // The amend's own rules too (`amendOutputErrors()`): a re-plan's check reads a re-plan's
      // answer, and an amend's is narrower.
      const errors = result.ok ? amendOutputErrors(result.carry, pending) : result.errors;
      const carry = result.ok ? result.carry : null;
      log("amend", {
        runId,
        issue,
        comment: pending.comment,
        attempt,
        command: pending.command,
        task: pending.task,
        valid: errors.length === 0,
        ...(errors.length === 0 && carry !== null
          ? { broader: carry.broader !== null }
          : { errors }),
      });
      if (errors.length > 0) log("amend-invalid", { runId, attempt, errors }, "warn");
      return { ok: errors.length === 0, carry, errors };
    });
    if (!checked.ok || checked.carry === null) return { kind: "invalid", errors: checked.errors };
    const carry = checked.carry;
    if (carry.broader !== null) {
      return this.#amendNote(step, runId, issue, pending, prefix, {
        kind: "broader",
        reason: carry.broader.reason,
      });
    }
    // q2: a returned follow-on must be a task that has not started. `checkCarry()` has already
    // refused every task outside the reach, which is `followOnReach()`'s for an `edit` and none at
    // all for an `add`, so the only changes left to read are the follow-ons.
    const reach =
      pending.task === null ? new Set<string>() : followOnReach(pending.board, [pending.task]);
    const started = amendStartedFollowOns(carry, reach, pending.status);
    if (started.length > 0) {
      return this.#amendNote(step, runId, issue, pending, prefix, {
        kind: "follow-on",
        tasks: started,
      });
    }
    // An id the board has ever used: the cumulative record keeps the ids of tasks an earlier amend
    // added and a later one dropped, which the board no longer holds.
    const used = amendUsedIds(pending.board);
    const reused = carry.adds.map((add) => add.task.id).filter((id) => used.has(id));
    if (reused.length > 0) {
      return this.#amendNote(step, runId, issue, pending, prefix, {
        kind: "id-used",
        tasks: reused,
      });
    }
    const merged = await step.do(`${prefix}-merge${suffix}`, async () =>
      mergeAmend({
        previous: pending.board,
        policy: setup.policy,
        amend: {
          comment: pending.comment,
          by: pending.by,
          run: runId,
          task: pending.task,
          carry,
          readThrough: pending.comment,
        },
      }),
    );
    // The size proxy and the tree a task's `changes` resolve against, for the tasks the amend
    // changed or added only: an untouched task's area may have drifted since the approval.
    const touched = [
      ...carry.changes.map((change) => change.task),
      ...carry.adds.map((add) => add.task),
    ];
    const counted = await step.do(`${prefix}-count${suffix}`, GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      const read = await countFilesAt(github, this.#repo, setup.headSha, touched);
      log("amend-counts", { runId, attempt, counts: read.counts });
      return read;
    });
    // An id a build branch or a pull request of this issue already names: the task it built is
    // still there, and a new task under the same id would take its runs.
    const taken = await step.do(`${prefix}-ids${suffix}`, GITHUB_RETRY, async () => {
      if (carry.adds.length === 0) return [];
      const { github } = await connectApp(this.#creds, this.#repo);
      const ids: string[] = [];
      for (const add of carry.adds) {
        const branch = buildBranch(issue, add.task.id);
        const tip = await branchTip(github, this.#repo, branch);
        const { data } = await github.rest.pulls.list({
          ...this.#repo,
          state: "all",
          head: `${this.#repo.owner}:${branch}`,
          per_page: 1,
        });
        if (tip !== null || data.length > 0) ids.push(add.task.id);
      }
      return ids;
    });
    if (taken.length > 0) {
      return this.#amendNote(step, runId, issue, pending, prefix, {
        kind: "id-taken",
        tasks: taken,
      });
    }
    // The whole merged board, as an approval checks it (`checkBoard()`: no root, counts or tree),
    // with the amend's record; and the changed and added tasks against the commit the planner read.
    const errors = await step.do(`${prefix}-check${suffix}`, async () => {
      const whole = checkPlan(planFields(merged), setup.policy, undefined, undefined, undefined, {
        previous: pending.board,
        feedback,
        // The amend's own record: the board holds it in its cumulative `amend` list, and the
        // plan's `carry` is the last re-plan's, which is not this change.
        record: carryRecord(carry, pending.task === null ? [] : [pending.task]),
      });
      const areas = amendAreaErrors(touched, setup.root, counted.counts, counted.paths);
      const errors = [...(whole.ok ? [] : whole.errors), ...areas];
      log("amend-board", {
        runId,
        attempt,
        valid: errors.length === 0,
        ...(errors.length === 0 ? {} : { errors }),
      });
      if (errors.length > 0) log("amend-invalid", { runId, attempt, errors }, "warn");
      return errors;
    });
    if (errors.length > 0) return { kind: "invalid", errors };
    // The write: the board as it stands now, with the checked change merged into it, and the status
    // in the same commit. A board that moved since the drain, or no longer passes its checks, is
    // left alone.
    const written = await step.do(`${prefix}-write${suffix}`, GITHUB_RETRY, async () => {
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const read = await readApprovedBoard(github, this.#repo, issue, ownLogins);
      if (read.kind !== "approved") return { kind: "moved" as const };
      const current = checkApprovedBoard(
        { board: read.board, approval: read.approval, status: read.status },
        { repo: this.#repository, issue, approvedSha: read.approvedSha },
        setup.policy,
        STATUS_CAPS,
      );
      if (!current.ok || current.status === null) return { kind: "moved" as const };
      const { data: repository } = await github.rest.repos.get(this.#repo);
      const next = mergeAmend({
        previous: current.board,
        policy: setup.policy,
        amend: {
          comment: pending.comment,
          by: pending.by,
          run: runId,
          task: pending.task,
          carry,
          readThrough: pending.comment,
        },
      });
      const status = amendStatus({ board: current.board, status: current.status }, next, read.tip);
      const tip = await writeAmend(github, this.#repo, {
        repositoryId: repository.node_id,
        issue,
        read,
        parent: read.tip,
        policy: setup.policy,
        board: `${JSON.stringify(next, null, 2)}\n`,
        status,
        message: `Amend the board of #${issue}: ${pending.command} ${pending.task ?? carry.adds[0]!.task.id}\n\nRun ${runId}, for comment ${pending.comment}.`,
      });
      log("amend-written", {
        runId,
        issue,
        comment: pending.comment,
        command: pending.command,
        task: pending.task,
        adds: carry.adds.map((add) => add.task.id),
        tip,
      });
      return {
        kind: "written" as const,
        tip,
        status,
        board: next,
        approvedSha: read.approvedSha,
        approval: {
          by: current.approval.by,
          sha: read.approvedSha,
          commit: read.approvalCommit,
          at: current.approval.at,
        },
      };
    });
    if (written.kind === "moved") {
      return this.#amendNote(step, runId, issue, pending, prefix, { kind: "moved" });
    }
    return {
      kind: "written",
      outcome: {
        kind: "amended",
        comment: pending.comment,
        task: pending.task ?? carry.adds[0]!.task.id,
        tip: written.tip,
      },
      shown: {
        board: written.board,
        status: written.status,
        tip: written.tip,
        approvedSha: written.approvedSha,
        approval: written.approval,
      },
    };
  }

  /**
   * Answers a `/plan` comment whose amend may not read the direction's comments: they hold more
   * than a run reads (`MAX_COMMENT_TOTAL_CHARS`), so the run refuses rather than plan on a cut
   * (`readDirection()`'s refusal). The comment is answered once, with the factory's own words and
   * one line per comment that does not fit, and carries `amendMarker()` so it is never planned
   * again; the board stands, and so does its comment mark (`mergeAmend()` never moves it).
   */
  async #amendRefusal(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    pending: AmendPending,
    name: string,
    refusal: DirectionRefusal,
  ): Promise<{ kind: "refused"; outcome: AmendOutcome; shown: null }> {
    // The note names the `/plan` comment it answers in its body, as `renderAmendRefused()`'s does:
    // the drain reads that marker to know the comment is handled (`notedAmends()`), and a retried
    // step finds the note it wrote instead of posting a second one.
    const body = [
      amendMarker(issue, pending.comment),
      renderRefused({
        runId,
        what: "The amend",
        reason: refusal.reason,
        details: refusal.details,
      }),
    ].join("\n");
    const url = await step.do(`${name}-refusal`, GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const url = await upsertMarkedComment(
        github,
        this.#repo,
        issue,
        botLogin,
        amendMarker(issue, pending.comment),
        body,
      );
      log("amend-refused", {
        runId,
        issue,
        comment: pending.comment,
        reason: refusal.reason,
        url,
      });
      return url;
    });
    return {
      kind: "refused",
      outcome: { kind: "refused", comment: pending.comment, reason: refusal.reason, url },
      shown: null,
    };
  }

  /**
   * Answers a `/plan` comment the amend could not run with one note in fixed words, and changes
   * nothing: the note carries `amendMarker()`, so the comment is never planned again. The planner's
   * own reason or error list is shown as data where `#refuseCarry()` shows it; the writer's
   * instruction never is.
   */
  async #amendNote(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    pending: AmendPending,
    name: string,
    refusal: AmendNote,
  ): Promise<{ kind: "refused"; outcome: AmendOutcome; shown: null }> {
    const body = renderAmendNote({
      repo: this.#repository,
      issue,
      comment: pending.comment,
      runId,
      refusal,
    });
    const url = await step.do(`${name}-note`, GITHUB_RETRY, async () => {
      const { github, botLogin } = await connectApp(this.#creds, this.#repo);
      const url = await upsertMarkedComment(
        github,
        this.#repo,
        issue,
        botLogin,
        amendMarker(issue, pending.comment),
        body,
      );
      log("amend-refused", {
        runId,
        issue,
        comment: pending.comment,
        reason: amendNoteReason(refusal),
        url,
      });
      return url;
    });
    return {
      kind: "refused",
      outcome: { kind: "refused", comment: pending.comment, reason: amendNoteReason(refusal), url },
      shown: null,
    };
  }

  /**
   * Handles every `/plan` comment on the issue that no run has handled yet, in id order: the one
   * drain both an amend run and the reconcile step that ends every other run call, since the
   * issue's queue keeps one pending run and a newer writer's trigger replaces it, so a `/plan`
   * comment's own delivery can be dropped. The board records the highest comment id handled
   * (`plans_read_through`), and the factory's note on a refused comment names it
   * (`amendMarker()`): a comment at or below the mark, or one with a note, is never handled again,
   * and one above it is, whether or not its delivery ran.
   *
   * Only comments written after the board's approval count: one from before it was refused by its
   * own run, or asked about a board no one approved. Each is re-read by its id, never taken from a
   * payload or the listing: `own` (an amend run's trigger) gives its comment the hash of the body
   * it was delivered with, so an edit since is refused; a comment whose delivery was dropped has
   * no hash and is handled from its re-read alone. Its author is checked live: a bot or someone who
   * cannot push gets no reply at all, and the mark passes their comment.
   *
   * A command that cannot run gets one short note in fixed words (`renderAmendRefused()`), and
   * changes nothing but the mark: an issue with no approved board, a board on hold, stopped (by a
   * writer or its budget) or whose direction pin no longer matches the issue (`plan/answers.ts`
   * compares the same title and hash), and the command's own checks against the board
   * (`commandRefusal()`), which refuses an `add` on a full board and an `edit` of a task that has
   * started. A `/plan drop` removes the task in code (`mergeAmend()`),
   * keeps every other task's status (`amendStatus()`), and writes both files in one commit
   * (`writeAmend()`); a `/plan confirm tNN` moves the task a writer confirms to the state a fresh
   * task has (`confirmStatus()`), so the advance that ends the run starts it, and writes the status
   * with the mark. The status comment is then rendered from the new board and tip.
   *
   * A `/plan add` or `/plan edit` needs the planner's turn, which no step here may run: the drain
   * stops at it, hands back what the turn reads (`AmendPending`), and leaves it and the comments
   * after it above the mark. The run takes the turn (`#amendDrains()`, `#amendTurn()`) and drains
   * again.
   *
   * One step: every attempt reads the board and the mark again, so a retry never handles a comment
   * twice. A note is posted before the mark passes its comment, so a retry updates it.
   */
  async #drainAmends(
    step: ThinkWorkflowStep,
    runId: string,
    issue: number,
    name: string,
    own: PlanTrigger | null,
  ): Promise<Drained> {
    const repo = this.#repository;
    const drained = await step.do(name, GITHUB_RETRY, async (): Promise<Drained> => {
      const { github, botLogin, ownLogins } = await connectApp(this.#creds, this.#repo);
      const ownId = own?.comment;
      const skip = (reason: string): Drained => {
        log("amend-drain", { runId, issue, comment: ownId ?? null, skipped: reason });
        return { skipped: reason, outcomes: [], left: 0, shown: null, pending: null };
      };
      const { data: issueData } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: issue,
      });
      if (issueData.pull_request || issueData.state !== "open") {
        return skip("the issue is not open");
      }
      const comments = await github.paginate(github.rest.issues.listComments, {
        ...this.#repo,
        issue_number: issue,
        per_page: 100,
      });
      const noted = notedAmends(comments, ownLogins, issue);
      const listed = comments.filter(
        (comment) =>
          !noted.has(comment.id) &&
          !isBot(comment.user ?? undefined) &&
          isPlanCommand(comment.body),
      );
      const ownPending = ownId !== undefined && !noted.has(ownId);
      // Most runs meet no `/plan` comment: they read no board for one.
      if (listed.length === 0 && !ownPending) return skip("no /plan comment to handle");

      const { data: repository } = await github.rest.repos.get(this.#repo);
      const writers = new Map<string, Promise<boolean>>();
      const canPush = (login: string) => {
        const key = login.toLowerCase();
        if (!writers.has(key)) writers.set(key, hasWriteAccess(github, this.#repo, login));
        return writers.get(key)!;
      };
      // The policy at the default branch's head, read once, and only for an approved board.
      let policy: Awaited<ReturnType<typeof readPolicyFile>> | null = null;
      const readPolicy = async () => {
        if (policy !== null) return policy;
        const head = await branchTip(github, this.#repo, repository.default_branch);
        if (head === null) {
          throw new Error(`The default branch ${repository.default_branch} is missing`);
        }
        policy = await readPolicyFile(github, this.#repo, head, runId);
        return policy;
      };
      const load = async (): Promise<AmendBoard> => {
        const read = await readApprovedBoard(github, this.#repo, issue, ownLogins);
        if (read.kind === "missing" || read.kind === "unapproved") {
          return { kind: "blocked", refusal: { kind: "no-board" } };
        }
        if (read.kind === "problem") return { kind: "blocked", refusal: { kind: "on-hold" } };
        const policy = await readPolicy();
        if (!policy.ok) return { kind: "blocked", refusal: { kind: "on-hold" } };
        const checked = checkApprovedBoard(
          { board: read.board, approval: read.approval, status: read.status },
          { repo, issue, approvedSha: read.approvedSha },
          policy.policy,
          STATUS_CAPS,
        );
        if (!checked.ok) return { kind: "blocked", refusal: { kind: "on-hold" } };
        if (checked.status === null) return { kind: "wait" };
        return {
          kind: "ok",
          read,
          board: checked.board,
          approval: checked.approval,
          status: checked.status,
          policy: policy.policy,
        };
      };
      let current = await load();
      // The scheduler writes the first status on the approval's own reconcile: until then the
      // comments wait above the mark for the issue's next run.
      if (current.kind === "wait") return skip("the approved board has no build status yet");

      const startMark = current.kind === "ok" ? (current.board.plans_read_through ?? 0) : 0;
      let mark = startMark;
      // On an approved board, every comment above the mark written after the approval; on no
      // board, only the run's own comment, which is answered and never marked.
      const approvedAt = current.kind === "ok" ? Date.parse(current.approval.at) : Infinity;
      const ids = new Set(
        current.kind === "ok"
          ? listed
              .filter((comment) => comment.id > mark && Date.parse(comment.created_at) > approvedAt)
              .map((comment) => comment.id)
          : [],
      );
      if (ownPending && (current.kind !== "ok" || ownId > mark)) ids.add(ownId);
      const queue = [...ids].sort((a, b) => a - b);
      const handled = queue.slice(0, MAX_DRAINED);
      const left = queue.length - handled.length;

      // The board's stop and direction pin, read once: a stop or an edit of the issue while the
      // drain runs is the next run's.
      let stopped = false;
      let moved = false;
      if (current.kind === "ok" && handled.length > 0) {
        const events = (await github.paginate(github.rest.issues.listEvents, {
          ...this.#repo,
          issue_number: issue,
          per_page: 100,
        })) as ListedEvent[];
        stopped =
          current.status.state === "stopped" ||
          (await stopFact(events, labelNames(issueData.labels), canPush)) !== null;
        const hash = await directionHash(issueData.title, issueData.body ?? "");
        moved =
          current.board.direction.title !== issueData.title ||
          current.board.direction.sha256 !== hash;
      }

      const outcomes: AmendOutcome[] = [];
      // Whether the drain changed a task, which the status comment then shows again.
      let wrote = false;
      const note = async (id: number, body: string, reason: string): Promise<AmendOutcome> => {
        const url = await upsertMarkedComment(
          github,
          this.#repo,
          issue,
          botLogin,
          amendMarker(issue, id),
          body,
        );
        log("amend-refused", { runId, issue, comment: id, reason, url });
        return { kind: "refused", comment: id, reason, url };
      };
      const refuse = (id: number, refusal: AmendRefusal) =>
        note(
          id,
          renderAmendRefused({ repo, issue, comment: id, refusal }),
          amendRefusalReason(refusal),
        );
      const handle = async (id: number): Promise<AmendOutcome> => {
        let live: Awaited<ReturnType<typeof github.rest.issues.getComment>>["data"] | null = null;
        try {
          live = (await github.rest.issues.getComment({ ...this.#repo, comment_id: id })).data;
        } catch (error) {
          if (httpStatus(error) !== 404) throw error;
        }
        // An id on another issue (or pull request) is not this board's to act on.
        if (live !== null && !live.issue_url.endsWith(`/issues/${issue}`)) {
          return { kind: "silent", comment: id };
        }
        const delivered = id === ownId ? own?.sha256 : undefined;
        const problem = amendCommentProblem(live, delivered);
        if (problem === "silent") return { kind: "silent", comment: id };
        // A deleted comment names no author: the delivery's sender, checked live, stands for it.
        const author = live?.user?.login ?? (id === ownId ? own?.sender : undefined);
        if (author === undefined || !(await canPush(author))) {
          return { kind: "silent", comment: id };
        }
        if (problem !== null) return refuse(id, problem);
        const command = parsePlanCommand(live!.body);
        if (command === null) return refuse(id, { kind: "edited" });
        if (current.kind !== "ok") {
          return refuse(id, current.kind === "blocked" ? current.refusal : { kind: "no-board" });
        }
        if (Date.parse(live!.created_at) <= approvedAt) return refuse(id, { kind: "no-board" });
        if (stopped) return refuse(id, { kind: "stopped" });
        if (moved) return refuse(id, { kind: "direction-moved" });
        const { read, board, status } = current;
        const states = new Map(status.tasks.map((task) => [task.id, task.state]));
        const refusal = commandRefusal(command, board.tasks, states);
        if (refusal !== null) return refuse(id, refusal);
        if (command.command === "add" || command.command === "edit") {
          // A planner turn, which no step of this drain may run: the run takes it, and comes back
          // for the comments after this one (#264 t07).
          return {
            kind: "pending",
            comment: id,
            pending: {
              comment: id,
              by: author,
              at: live!.created_at,
              command: command.command,
              task: command.command === "edit" ? command.task : null,
              instruction: command.text,
              board,
              boardText: read.board,
              tip: read.tip,
              approvedSha: read.approvedSha,
              status,
            },
          };
        }
        if (command.command === "confirm") {
          // The task waits for its brief to be confirmed: the confirm writes the status that lets it
          // start, in the state a fresh task has and under the revision the amend named, and the
          // advance that ends this run starts it. Only `status.json` changes, and the mark passes
          // the comment.
          const task = board.tasks.find((item) => item.id === command.task)!;
          const tip = await writeAmend(github, this.#repo, {
            repositoryId: repository.node_id,
            issue,
            read,
            parent: read.tip,
            policy: current.policy,
            board: `${JSON.stringify({ ...board, plans_read_through: Math.max(mark, id) }, null, 2)}\n`,
            status: confirmStatus(status, task),
            message: `Confirm ${command.task} on the board of #${issue}\n\nRun ${runId}, for comment ${id}.`,
          });
          wrote = true;
          log("amend-confirmed", {
            runId,
            issue,
            comment: id,
            task: command.task,
            from: read.tip,
            tip,
          });
          return { kind: "confirmed", comment: id, task: command.task, tip };
        }
        const next = mergeAmend({
          previous: board,
          policy: current.policy,
          amend: {
            comment: id,
            by: author,
            run: runId,
            task: command.task,
            carry: {
              summary: null,
              changes: [],
              adds: [],
              drops: [{ id: command.task, reason: DROP_REASON }],
              broader: null,
            },
            readThrough: Math.max(mark, id),
          },
        });
        const tip = await writeAmend(github, this.#repo, {
          repositoryId: repository.node_id,
          issue,
          read,
          parent: read.tip,
          policy: current.policy,
          board: `${JSON.stringify(next, null, 2)}\n`,
          // The tip it writes on keys the runs of a task the amend restarts; a drop restarts none.
          status: amendStatus({ board, status }, next, read.tip),
          message: `Drop ${command.task} from the board of #${issue}\n\nRun ${runId}, for comment ${id}.`,
        });
        wrote = true;
        log("amend-dropped", {
          runId,
          issue,
          comment: id,
          task: command.task,
          from: read.tip,
          tip,
        });
        return { kind: "dropped", comment: id, task: command.task, tip };
      };

      // Whether the drain wrote since it last read the board: a write leaves the board it reads next.
      let stale = false;
      // The `add` or `edit` it stops at: its planner turn is the run's, and the comments after it
      // wait above the mark for the drain that follows the turn.
      let pending: AmendPending | null = null;
      for (const id of handled) {
        if (stale) {
          current = await load();
          stale = false;
          if (current.kind !== "ok") {
            log("amend-drain-stopped", { runId, issue, board: current.kind }, "warn");
            break;
          }
        }
        const outcome = await handle(id);
        if (outcome.kind === "pending") {
          pending = outcome.pending;
          break;
        }
        outcomes.push(outcome);
        if (outcome.kind === "dropped" || outcome.kind === "confirmed") stale = true;
        if (current.kind === "ok") mark = Math.max(mark, id);
      }
      if (stale) current = await load();
      // The mark passes every comment handled since the last write: refused and silent ones too.
      if (current.kind === "ok" && mark > (current.board.plans_read_through ?? 0)) {
        const { read, board, status } = current;
        const tip = await writeAmend(github, this.#repo, {
          repositoryId: repository.node_id,
          issue,
          read,
          parent: read.tip,
          policy: current.policy,
          board: `${JSON.stringify({ ...board, plans_read_through: mark }, null, 2)}\n`,
          status,
          message: `Mark the /plan comments of #${issue} handled\n\nRun ${runId}, through comment ${mark}.`,
        });
        log("amend-mark", { runId, issue, from: read.tip, tip, mark });
      }
      let shown: Drained["shown"] = null;
      if (wrote) {
        const after = await load();
        if (after.kind === "ok") {
          shown = {
            board: after.board,
            status: after.status,
            tip: after.read.tip,
            approvedSha: after.read.approvedSha,
            approval: {
              by: after.approval.by,
              sha: after.read.approvedSha,
              commit: after.read.approvalCommit,
              at: after.approval.at,
            },
          };
        }
      }
      log("amend-drain", {
        runId,
        issue,
        comment: ownId ?? null,
        from: startMark,
        mark,
        outcomes,
        left,
      });
      if (left > 0) log("amend-drain-left", { runId, issue, left }, "warn");
      return { skipped: null, outcomes, left, shown, pending };
    });

    const shown = drained.shown;
    if (shown !== null) {
      // The status comment shows the new board and its amends at once; the reconcile's advance
      // renders it again with what it starts.
      await this.#writeStatus(step, `${name}-status`, issue, {
        status: {
          repo,
          board: shown.board,
          sha: shown.approvedSha,
          branch: planBranch(issue),
          approval: shown.approval,
          build: { status: shown.status, tip: shown.tip },
        },
      });
    }
    return drained;
  }

  /**
   * A tasks run (`tasks`, started in a step of an answer run on a questions revision): plans the
   * tasks on the writers' answers, as a plan run does, in a fresh conversation and sandbox. It
   * has no label and no labeler to check — the answer run's live checks are the ones that counted
   * its answers — and it refuses unless the branch's tip is still the fully answered questions
   * revision it was started for, so a later answer's own run plans the tasks it answered.
   */
  async #tasks(trigger: PlanTrigger, runId: string, step: ThinkWorkflowStep): Promise<PlanResult> {
    const repo = this.#repository;
    const branch = planBranch(trigger.issue);

    const loaded = await step.do("load-tasks", GITHUB_RETRY, async () => {
      log("tasks-start", { runId, repo, trigger });
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const skip = (reason: string) => {
        log("run-end", { runId, status: "skipped", reason });
        return { kind: "skip" as const, skip: reason };
      };
      const { data: issue } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: trigger.issue,
      });
      if (issue.pull_request || issue.state !== "open") return skip("the issue is not open");
      const tip = trigger.tip;
      if (tip === undefined) return skip("the run names no questions revision");
      const current = await readBoardBranch(github, this.#repo, trigger.issue, ownLogins);
      if (current.tip === null || current.problem !== null || current.board === null) {
        return skip(`\`${branch}\` holds no board of the factory's`);
      }
      if (current.tip !== tip) {
        return skip(
          `\`${branch}\` is at ${current.tip}, not the questions revision ${tip} this run was started for; that revision's own answer run starts the tasks`,
        );
      }
      const defaultBranch = (await github.rest.repos.get(this.#repo)).data.default_branch;
      const head = await branchTip(github, this.#repo, defaultBranch);
      if (head === null) throw new Error(`The default branch ${defaultBranch} is missing`);
      const policy = await readPolicyFile(github, this.#repo, head, runId);
      if (!policy.ok) return skip(`\`${POLICY_PATH}\` on the default branch is invalid`);
      const checked = checkBoard(current.board, { repo, issue: trigger.issue }, policy.policy);
      if (!checked.ok) return skip(`the board at ${tip} does not pass the factory's checks`);
      if (checked.board.phase !== "questions") {
        return skip(`the board at ${tip} is not a questions revision`);
      }
      if (!allAnswered(checked.board.answers)) {
        return skip(`the questions at ${tip} are not all answered`);
      }
      log("tasks-loaded", {
        runId,
        tip,
        questions: checked.board.questions.length,
        answers: checked.board.answers.map((answer) => answer.kind),
      });
      const direction = await readDirection(github, this.#repo, issue);
      // A run that reads the comments refuses past the limit, before it plans on a cut.
      if (direction.refusal !== undefined) {
        log("run-end", { runId, status: "refused", reason: direction.refusal.reason });
        return { kind: "refuse" as const, refusal: direction.refusal };
      }
      return {
        kind: "ok" as const,
        tip,
        // The questions revision itself, answers and all, is the previous board the planner reads.
        previousBoard: current.board,
        direction,
        read: await readComments(direction),
      };
    });
    if (loaded.kind === "skip") return { status: "skipped", reason: loaded.skip };
    if (loaded.kind === "refuse") {
      return this.#refuseComments(step, runId, trigger.issue, "Planning", loaded.refusal);
    }

    await step.do("plan-started", () => this.agent.planStarted(runId));
    await this.#recordStatus(step, "status-start", (at) => ({
      runId,
      agent: "plan",
      kind: "started",
      phase: "planning the tasks",
      at,
    }));
    await this.#planningLabel(step, runId, trigger.issue, "on");
    return this.#planFrom(step, runId, trigger.issue, {
      direction: loaded.direction,
      previousBoard: loaded.previousBoard,
      boardTip: loaded.tip,
      // The tasks run never carries: it plans a questions revision in full.
      run: "tasks",
      previous: null,
      read: loaded.read,
    });
  }

  /**
   * Files `reports` through the one filing helper (`fileReport()`), inside the caller's own
   * `step.do` named `stepName`, with the client that step connected: the repository's config
   * decides, read here (`readRepositoryConfig()`), so a repository with `agents.self_filing` off
   * files only in the factory's own repository, and nothing away from it (`decide()` in
   * `filing/decide.ts`). Best effort (§12): each report's error is logged and the next goes on, so
   * filing never fails the step that calls it. Returns the issue each report is on, in the order
   * of `reports`: null for one that filed nothing or failed.
   */
  async #file(
    app: Pick<AppConnection, "github" | "botLogin" | "ownLogins">,
    runId: string,
    stepName: string,
    reports: readonly Report[],
  ): Promise<(number | null)[]> {
    let config;
    try {
      config = await readRepositoryConfig(app.github, this.#repository, runId);
    } catch (error) {
      log("filing-failed", { runId, step: stepName, ...describeError(error) }, "warn");
      return reports.map(() => null);
    }
    const issues: (number | null)[] = [];
    for (const report of reports) {
      try {
        const filed = await fileReport({
          env: this.env,
          github: app.github,
          botLogin: app.botLogin,
          ownLogins: app.ownLogins,
          report,
          config,
          caller: { run: runId, step: stepName },
          website: websiteUrl(this.env.WEBSITE_URL),
        });
        issues.push(filed.issue);
      } catch (error) {
        log(
          "filing-failed",
          { runId, step: stepName, kind: report.kind, ...describeError(error) },
          "warn",
        );
        issues.push(null);
      }
    }
    return issues;
  }

  /**
   * The advance's filing step (§12): files the failures of the tasks this advance moved into
   * `failed` or `needs-person` (`failureReports()`), through `#file()`, in its own `step.do`.
   * Only when there is one to file, so an advance that gives up on no task runs no such step; a
   * step that cannot connect is logged, and the advance goes on.
   */
  async #fileFailures(step: ThinkWorkflowStep, runId: string, reports: readonly Report[]) {
    if (reports.length === 0) return;
    await step
      .do("advance-file", async () => {
        let app;
        try {
          app = await connectApp(this.#creds, this.#repo);
        } catch (error) {
          log("filing-failed", { runId, step: "advance-file", ...describeError(error) }, "warn");
          return null;
        }
        const issues = await this.#file(app, runId, "advance-file", reports);
        log("advance-filed", {
          runId,
          reports: reports.map((report, index) => ({
            kind: report.kind,
            ...(report.kind === "build" ? { task: report.task, why: report.why.kind } : {}),
            issue: issues[index] ?? null,
          })),
        });
        return issues;
      })
      .catch(() => {
        // Best effort: the step logs its own errors, and the advance goes on.
      });
  }

  /**
   * The advance's `main:red` step (§1, §8): when this advance read the default branch's current
   * head red, files `main:red` through `#file()`, in its own `step.do` — never through
   * `#fileFailures()`'s, which runs only on a task the advance gave up on. One issue serves every
   * board: the report's key names the repository, so a later red main comments on the issue the
   * first one opened. Best effort (§12): a failure is logged, and the advance goes on.
   */
  async #fileMainRed(step: ThinkWorkflowStep, runId: string, red: boolean) {
    if (!red) return;
    await step
      .do("advance-main-red", async () => {
        let app;
        try {
          app = await connectApp(this.#creds, this.#repo);
        } catch (error) {
          log(
            "filing-failed",
            { runId, step: "advance-main-red", ...describeError(error) },
            "warn",
          );
          return null;
        }
        const issues = await this.#file(app, runId, "advance-main-red", [
          mainRedReport(this.#repository),
        ]);
        log("advance-main-red", { runId, issue: issues[0] ?? null });
        return issues;
      })
      .catch(() => {
        // Best effort: the step logs its own errors, and the advance goes on.
      });
  }

  /**
   * The advance's registry step (§4): puts the board in the filing object's registry, the boards
   * the sweep watches, with its revision (the board branch's revisions at the advance's tip) and
   * approved sha, or removes it once the board is done or its issue is closed (`registryChange()`).
   * Every advance does it, so a board approved before the registry existed is registered by its
   * next advance. An advance that skipped an open issue, or put its board on hold, changes nothing.
   * Best effort (§12): an error is logged, and the advance goes on.
   */
  async #registry(step: ThinkWorkflowStep, runId: string, issue: number, advanced: Advanced) {
    if (advanced.kind === "problem" || (advanced.kind === "skip" && advanced.closed !== true)) {
      return;
    }
    await step
      .do("advance-registry", async () => {
        try {
          let revision = 0;
          if (advanced.kind === "ok" && advanced.status.state !== "done") {
            const { github } = await connectApp(this.#creds, this.#repo);
            revision = (await readHistory(github, this.#repo, issue, advanced.tip)).commits.length;
          }
          const change = registryChange({
            issue,
            state: advanced.kind === "ok" ? advanced.status.state : "done",
            closed: advanced.kind === "skip",
            revision,
            approved: advanced.kind === "ok" ? advanced.approvedSha : "",
          });
          const filing = filingAgent(this.env, this.#repository);
          if (change.kind === "put") await filing.putBoard(change.board);
          else await filing.removeBoard(change.issue);
          log("advance-registry", { runId, issue, change });
        } catch (error) {
          log("advance-registry-failed", { runId, issue, ...describeError(error) }, "warn");
        }
      })
      .catch(() => {
        // Best effort: the step logs its own errors, and the advance goes on.
      });
  }

  /**
   * The builder the scheduler hands builds and fix rounds to (`createBuilder()`), or null while the
   * Worker binds no build agent. Row 7 of the spec's §8 binds it; until then the scheduler starts
   * nothing and records nothing (`#advance()`), so an approved board stays as M1 left it, instead
   * of showing tasks as building that nothing builds.
   */
  #builder(): Builder | null {
    return createBuilder(this.env, this.#repository);
  }

  /**
   * The reconcile step that ends every plan, approval, answer and amend run: drains the `/plan`
   * comments no run has handled (`#drainAmends()`), then advances the board as an `advance` run
   * would, so an advance trigger the queue dropped behind this run loses nothing.
   * The run's own result stands whatever this does; a failure is logged, and the next trigger
   * advances again.
   */
  async #reconcile(
    step: ThinkWorkflowStep,
    runId: string,
    trigger: PlanTrigger,
  ): Promise<PlanResult | null> {
    // First the `/plan` comments no run has handled (a delivery the queue dropped behind this
    // run), so the advance below builds the board they leave.
    try {
      await this.#amendDrains(step, runId, trigger.issue, "reconcile-drain", null);
    } catch (error) {
      await step
        .do("record-drain-failure", async () => {
          log("amend-drain-failed", { runId, ...describeError(error) }, "warn");
        })
        .catch(() => {
          // Best effort.
        });
    }
    try {
      return await this.#advance(step, runId, {
        issue: trigger.issue,
        kind: "advance",
        deliveryId: "",
      });
    } catch (error) {
      await step
        .do("record-reconcile-failure", async () => {
          log("advance-failed", { runId, ...describeError(error) }, "warn");
        })
        .catch(() => {
          // Best effort.
        });
      return null;
    }
  }

  /**
   * An advance (`docs/design/self-development-m2.md` §1, §3): reads the issue's approved board,
   * its `status.json` and what its tasks' runs and pull requests show now, and reads the
   * issue's comments live, asks `nextActions()` what to do, records the holds the writers'
   * comments put on tasks in the status it writes (`plan/hold.ts`; a deleted comment's holds are
   * lifted there), writes it by compare-and-swap, then starts the builds and fix rounds it names,
   * sets `plan: building`, removes a recorded `plan: stop`, renders the status comment from the
   * new status, and posts the notices a writer must act on. Level-triggered: everything
   * is read again from GitHub, and the trigger only says why it ran. A board that fails the
   * factory's checks now is on hold: nothing starts, and a short ask says why, with one line per
   * reason the board's last re-plan recorded, since a status is never written beside a board that
   * fails them (`writeStatus()`), and its Plan changes lines cannot show.
   */
  async #advance(
    step: ThinkWorkflowStep,
    runId: string,
    trigger: PlanTrigger,
  ): Promise<PlanResult> {
    const repo = this.#repository;
    const issue = trigger.issue;
    const branch = planBranch(issue);
    const builder = this.#builder();
    if (builder === null) {
      await step.do("advance-skipped", async () => {
        log("advance", { runId, issue, skipped: "no builder is deployed" });
      });
      return { status: "skipped", reason: "no builder is deployed" };
    }

    // One step reads and writes, so a retry reads the tip it writes on again.
    const advanced: Advanced = await step.do("advance", GITHUB_RETRY, async () => {
      log("advance-start", { runId, repo, trigger });
      const { github, ownLogins } = await connectApp(this.#creds, this.#repo);
      const skip = (reason: string, closedIssue = false) => {
        log("advance", { runId, issue, skipped: reason });
        return { kind: "skip" as const, reason, ...(closedIssue ? { closed: true } : {}) };
      };
      // A closed issue is never put on hold: it is skipped, unless its board's last pull request
      // closed it, which only a board that passes the checks can show.
      let closed = false;
      const problem = (reason: string, details: string[] = []) => {
        if (closed) return skip("the issue is not open", true);
        log("advance-problem", { runId, issue, reason, details }, "warn");
        // The reasons the board's last re-plan recorded, which the on-hold ask lists: the status
        // comment's Plan changes lines cannot show while no status is written.
        return {
          kind: "problem" as const,
          reason,
          details,
          reasons: changeReasons(readChanges("board" in read ? read.board : null)),
        };
      };
      const { data: issueData } = await github.rest.issues.get({
        ...this.#repo,
        issue_number: issue,
      });
      if (issueData.pull_request) return skip("the issue is not open");
      closed = issueData.state !== "open";
      const read = await readApprovedBoard(github, this.#repo, issue, ownLogins);
      // A closed issue's board leaves the registry whatever its approval: a re-plan published
      // before the close leaves the branch unapproved, and no later advance would remove it.
      if (read.kind === "missing" || read.kind === "unapproved") {
        return skip("no approved board", closed);
      }
      if (read.kind === "problem") {
        return problem(`\`${branch}\` is not an approved board the factory can build`, [
          read.problem,
        ]);
      }
      const defaultBranch = (await github.rest.repos.get(this.#repo)).data.default_branch;
      const head = await branchTip(github, this.#repo, defaultBranch);
      if (head === null) throw new Error(`The default branch ${defaultBranch} is missing`);
      const policy = await readPolicyFile(github, this.#repo, head, runId);
      if (!policy.ok) return problem(`\`${POLICY_PATH}\` on the default branch is invalid`);
      const checked = checkApprovedBoard(
        { board: read.board, approval: read.approval, status: read.status },
        { repo, issue, approvedSha: read.approvedSha },
        policy.policy,
        STATUS_CAPS,
      );
      if (!checked.ok) {
        return problem("the approved board does not pass the factory's checks now", checked.errors);
      }
      const { board, approval } = checked;
      let status = checked.status;
      // The board's last pull request closes the issue when it merges (`Closes #N`), before the
      // review's hand-back reaches this advance: that close is the board finishing, so the advance
      // goes on to record the merge, and never reopens the issue. Any other close, or a close
      // GitHub does not name, skips it.
      // A read error is thrown to the step's retries: this is the advance that records the merge.
      let closedBy: number | null = null;
      if (closed) {
        const closing = status === null ? null : closingPull(status);
        if (closing === null) return skip("the issue is not open", true);
        closedBy = await readClosingPull(github, this.#repo, issue);
        if (closedBy !== closing.pr) return skip("the issue is not open", true);
        log("advance-closed-by-board", { runId, issue, pr: closedBy });
      }
      let carried = false;
      if (status === null) {
        const previous = await previousStatus(
          github,
          this.#repo,
          issue,
          read.tip,
          read.approvedSha,
        );
        if ("problem" in previous) return problem(previous.problem);
        if (previous.found !== null) {
          status = carriedStatus(previous.found, board, read.approvedSha, approval.event_id);
          carried = true;
        }
      }

      // What reached the default branch since the board was planned (`build/base-diff.ts`): one
      // compare of the board's base with the head read above, minus the files of this board's own
      // work, which never marks its own tasks (`mergedPaths()`). One `pulls.listFiles` per pull
      // request the status names, and the trigger's own person pull request; a list GitHub cut at
      // its limit cannot be excluded, so the whole mark is unknown, as a refused compare is.
      const ownPrs = new Set<number>();
      for (const task of status?.tasks ?? []) {
        if (task.pr !== null) ownPrs.add(task.pr);
      }
      if (trigger.reason === "person-pr" && trigger.pr !== undefined) ownPrs.add(trigger.pr);
      const own: SiblingPull[] = [];
      for (const pr of ownPrs) {
        const listed = await github.paginate(github.rest.pulls.listFiles, {
          ...this.#repo,
          pull_number: pr,
          per_page: 100,
        });
        own.push(siblingPull(pr, listed));
      }
      let compare: BaseCompare;
      try {
        const { data } = await github.rest.repos.compareCommitsWithBasehead({
          ...this.#repo,
          basehead: `${board.base_sha}...${head}`,
          per_page: 100,
        });
        compare = shapeCompare({ status: data.status, commits: data.commits, files: data.files });
      } catch (error) {
        // A base commit that is gone, or a head with no history in common with it: no retry helps.
        const code = httpStatus(error);
        if (code !== 404 && code !== 422) throw error;
        log("advance-merged-refused", { runId, issue, base: board.base_sha, head, code }, "warn");
        compare = shapeCompare(null);
      }
      const merged: MergedWork = {
        paths: mergedPaths(compare, own),
        // Only a merge that woke the board names a pull request: a task marked on any other
        // advance has none to name.
        pr: trigger.reason === "default-branch-merged" ? (trigger.pr ?? null) : null,
      };
      log("advance-merged", {
        runId,
        issue,
        base: board.base_sha,
        head,
        status: compare.status,
        complete: compare.complete,
        own: [...ownPrs],
        paths: merged.paths,
        pr: merged.pr,
      });

      // Each person is checked live once per advance.
      const writers = new Map<string, Promise<boolean>>();
      const canPush = (login: string) => {
        const key = login.toLowerCase();
        if (!writers.has(key)) writers.set(key, hasWriteAccess(github, this.#repo, login));
        return writers.get(key)!;
      };
      const events = (await github.paginate(github.rest.issues.listEvents, {
        ...this.#repo,
        issue_number: issue,
        per_page: 100,
      })) as ListedEvent[];
      const stop = await stopFact(events, labelNames(issueData.labels), canPush);
      const resume = await resumeFact(events, status?.handled_resume ?? approval.event_id, canPush);
      const closer =
        trigger.reason === "close-out" && trigger.sender ? await canPush(trigger.sender) : false;
      // A carried status was never rendered, so no tick was made against it.
      const closedOut = carried ? [] : closedOutFact(trigger.closeOut, closer, read.tip);
      // A writer's `/fix` on a build pull request: the sender, the comment and its author are read
      // live again here, never trusted from the trigger. A request that no longer stands starts
      // nothing, and is not answered: it is as if it had never been made.
      const fixProblem =
        trigger.reason === "fix-request" && trigger.pr !== undefined
          ? await fixCommandProblem(github, this.#repo, trigger.pr, trigger.comment)
          : null;
      const fixRequest = fixRequestFact(
        trigger,
        trigger.sender !== undefined && (await canPush(trigger.sender)),
        fixProblem,
      );
      // The writers' `/fix` requests waiting in the status for a slot, read live again the same
      // way: one that no longer stands is dropped unanswered. One the new request replaces is not
      // read.
      const standingFixes: number[] = [];
      for (const task of status?.tasks ?? []) {
        const waiting = task.fix_request;
        if (waiting === undefined || waiting.pr === fixRequest?.pr) continue;
        const problem = await fixCommandProblem(github, this.#repo, waiting.pr, waiting.comment);
        if (problem === null) standingFixes.push(waiting.comment);
      }
      // A writer's comment that holds tasks (#256 Part C, `plan/hold.ts`): the issue's comments
      // are read live, never from the trigger, each author's write access is checked live like
      // any writer's, and only a comment written after the approval holds. A comment that this
      // read no longer finds was deleted, and its holds are lifted.
      const comments = (await github.paginate(github.rest.issues.listComments, {
        ...this.#repo,
        issue_number: issue,
        per_page: 100,
      })) as ListedComment[];
      const holds = await commentHolds(comments, approval.at, canPush);
      const holdsRead = holdRecords({
        tasks: board.tasks,
        comments: holds,
        previous: status?.tasks ?? [],
        live: new Set(comments.map((comment) => comment.id)),
      });
      const tasks: Record<string, TaskFacts> = {};
      for (const task of status?.tasks ?? []) {
        const run: RunOutcome = RUNNING_STATES.includes(task.state)
          ? await builder.outcome(issue, read.approvedSha, task, approval.at)
          : { kind: "none" };
        const taskBranch = buildBranch(issue, task.id);
        let pull: ListedPull | null = null;
        if (task.pr !== null) {
          pull = await mergeablePull(
            github,
            this.#repo,
            (await github.rest.pulls.get({ ...this.#repo, pull_number: task.pr })).data,
            trigger.reason,
            runId,
          );
        } else if (task.state === "building" && run.kind === "succeeded") {
          const { data } = await github.rest.pulls.list({
            ...this.#repo,
            head: `${this.#repo.owner}:${taskBranch}`,
            state: "all",
            per_page: 100,
          });
          const found = buildPull(data, repo, taskBranch);
          // The list does not carry `mergeable`.
          pull = found
            ? await mergeablePull(
                github,
                this.#repo,
                (await github.rest.pulls.get({ ...this.#repo, pull_number: found.number })).data,
                trigger.reason,
                runId,
              )
            : null;
        }
        if (pull === null) {
          tasks[task.id] = { run, pr: null, review: "none" };
          continue;
        }
        const open = pull.state === "open" && pull.merged_at === null;
        const foreign = open
          ? (
              await branchState(github, this.#repo, {
                branch: taskBranch,
                base: defaultBranch,
                ownLogins,
              })
            ).foreign
          : [];
        // The review agent's verdict on the head, with the findings it posted: the scheduler
        // decides with the verdict and counts the findings in the board's measures.
        const reviewed = open
          ? await builder.review(issue, task.id, pull.number, pull.head.sha)
          : null;
        tasks[task.id] = {
          run,
          pr: pullFacts(pull, foreign),
          review: reviewed?.verdict ?? "none",
          // A pending verdict recorded nothing: its counts are absent, so nothing is counted.
          ...(reviewed && reviewed.verdict !== "pending" ? { counts: reviewed.counts } : {}),
        };
      }

      // A gate failure's base (§1, §8): the default branch's own checks on the commit the run was
      // based on, read once per base. Red means the failure is the default branch's, not the
      // task's, so the scheduler spends no retry and no round on it. On a red base the advance
      // reads the default branch's current head too, which is what the hold is judged by and the
      // head a free retry is granted for. A rate-limited read is unknown, never a failed advance.
      const config = await readRepositoryConfig(github, this.#repository, runId);
      const filing = filingEnabled(config);
      const readChecks = async (
        sha: string,
      ): Promise<{ head: string | null; state: CheckState }> => {
        try {
          return await readBaseChecks(github, this.#repo, defaultBranch, sha);
        } catch (error) {
          if (!isRateLimited(error)) throw error;
          log(
            "advance-base-checks-limited",
            { runId, issue, sha, ...describeError(error) },
            "warn",
          );
          return { head: null, state: "unknown" };
        }
      };
      const bases = new Map<string, { state: CheckState; main: BaseFacts["main"] }>();
      let redHead = false;
      for (const { task: id, base } of gateFailures(tasks)) {
        let read = bases.get(base);
        if (read === undefined) {
          const baseRead = await readChecks(base);
          let main: BaseFacts["main"] = null;
          if (baseRead.state === "red" && baseRead.head !== null) {
            const headRead = await readChecks(baseRead.head);
            main = { head: baseRead.head, state: headRead.state };
            // The advance always reports its own read of the head, whatever `agents.self_filing`
            // says: a red one starts the hold, and only the sweep's green reads release it
            // (`recordMainRead()` in `filing/main.ts`).
            await filingAgent(this.env, repo).recordMain(
              advanceMainRead(baseRead.head, headRead.state, Date.now()),
            );
            if (headRead.state === "red") redHead = true;
          }
          read = { state: baseRead.state, main };
          bases.set(base, read);
        }
        const factsOf = tasks[id];
        if (factsOf) tasks[id] = { ...factsOf, base: baseFacts({ sha: base, ...read }) };
      }

      // The hold (§8): the filing object's red-main record, read here, after this advance's own
      // head read is recorded. A failed read fails the step, so it is retried, and is never read
      // as "no hold". It is read whatever `agents.self_filing` says: the hold is the factory's
      // own record, and the sweep releases it either way.
      const hold = await holdFact(() => filingAgent(this.env, repo).mainHeld());

      // A person's merged pull request that named a task (`personBuildLine()`): read live here,
      // with its merger's write access, never trusted from the trigger.
      const personPull =
        trigger.reason === "person-pr" && trigger.pr !== undefined
          ? (await github.rest.pulls.get({ ...this.#repo, pull_number: trigger.pr })).data
          : null;
      const personMerge = personMergeFact(
        trigger,
        personPull,
        board,
        issue,
        defaultBranch,
        personPull?.merged_by != null && (await canPush(personPull.merged_by.login)),
      );
      const schedule = nextActions(
        board,
        status,
        { stop, resume, closedOut, personMerge, fixRequest, standingFixes, tasks, merged, hold },
        read.approvedSha,
      );
      // The holds are this advance's own record in `status.json` (`TaskStatus.held`), which the
      // scheduler reads there: no other part of the schedule changes here. A board whose holds
      // changed is written even when the schedule itself did not change.
      const held = withHolds(schedule.status, holdsRead);
      const nextStatus = held.status;
      let tip = read.tip;
      if (schedule.changed || carried || held.changed) {
        const { data: repository } = await github.rest.repos.get(this.#repo);
        tip = await writeStatus(github, this.#repo, {
          repositoryId: repository.node_id,
          issue,
          read,
          parent: read.tip,
          policy: policy.policy,
          status: nextStatus,
          message: `Advance the build of #${issue}\n\nRun ${runId}.`,
        });
      }
      log("advance", {
        runId,
        issue,
        from: read.tip,
        tip,
        carried,
        state: nextStatus.state,
        measures: nextStatus.measures,
        facts: {
          stop,
          resume,
          closedOut,
          personMerge,
          fixRequest,
          standingFixes,
          tasks,
          merged,
          hold,
          holds,
        },
        actions: schedule.actions,
      });
      // Each task this advance marks stale, with the paths that mark it: the issue, the task, the
      // pull request it names and its paths (null when the compare cannot tell which changed).
      for (const action of schedule.actions) {
        if (action.kind !== "notify" || action.notice.kind !== "stale") continue;
        for (const id of action.notice.tasks) {
          const marked = nextStatus.tasks.find((task) => task.id === id);
          log("board-stale-mark", {
            runId,
            issue,
            task: id,
            pr: marked?.stale?.pr ?? null,
            paths: marked?.stale?.paths ?? null,
          });
        }
      }
      for (const [index, task] of nextStatus.tasks.entries()) {
        const before = status?.tasks[index];
        if (before?.state !== task.state) {
          log("task-state", {
            runId,
            issue,
            task: task.id,
            from: before?.state ?? null,
            to: task.state,
          });
        }
      }
      if (nextStatus.state === "done" && status?.state !== "done") {
        log("board-done", { runId, issue, tip });
      }
      // Only a task this advance gave up on files, never an attempt it retries (§12).
      const filings = failureReports({
        repo,
        issue,
        board: read.approvedSha,
        before: status,
        after: nextStatus,
        tasks,
      });
      return {
        kind: "ok" as const,
        board,
        approvedSha: read.approvedSha,
        approval: {
          by: approval.by,
          sha: read.approvedSha,
          commit: read.approvalCommit,
          at: approval.at,
        },
        status: nextStatus,
        tip,
        actions: schedule.actions,
        buildingLabel: schedule.buildingLabel,
        stop,
        closing: schedule.closing,
        closedBy,
        filings,
        // Only `main:red` keeps the switch: it opens in the repository the run worked on, while
        // the hold itself is kept whatever the switch says.
        mainRed: filing && redHead,
      };
    });

    await this.#registry(step, runId, issue, advanced);
    if (advanced.kind === "skip") return { status: "skipped", reason: advanced.reason };
    if (advanced.kind === "problem") {
      // The on-hold comment stopped: its notice is a short ask now, and `status.json` holds no
      // reason, so the step compares its text with the last on-hold ask's and posts again only
      // when it differs.
      const comment = await step.do("advance-problem", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        await removeLabels(github, this.#repo, issue, [PLAN_LABELS.building.name]);
        const marker = runMarker(`${runId}-on-hold`);
        const body = renderAsk(
          marker,
          onHoldAsk({
            reason: advanced.reason,
            details: advanced.details,
            // A problem cached before the deploy that added the reasons has none.
            reasons: advanced.reasons ?? [],
          }),
        );
        const comments = await github.paginate(github.rest.issues.listComments, {
          ...this.#repo,
          issue_number: issue,
          per_page: 100,
        });
        const last = comments
          .filter(
            (comment) =>
              comment.user?.login === botLogin && askKind(comment.body ?? "") === "on-hold",
          )
          .at(-1);
        // The ask's own text, without the run marker the last one carried: the same words say
        // nothing new, whatever run wrote them.
        const text = (body: string): string => body.split("\n").slice(1).join("\n");
        if (last !== undefined && text(last.body ?? "") === text(body)) {
          log("advance-problem-unchanged", { runId, issue, comment: last.id });
          return last.html_url;
        }
        const url = await upsertMarkedComment(github, this.#repo, issue, botLogin, marker, body);
        log("advance-problem", { runId, issue, reason: advanced.reason, url });
        return url;
      });
      return { status: "on-hold", reason: advanced.reason, comment };
    }

    await this.#fileFailures(step, runId, advanced.filings ?? []);
    await this.#fileMainRed(step, runId, advanced.mainRed === true);
    // The status names each attempt before it starts, so a dispatch lost here is sent again by
    // the next advance, and a repeat starts nothing new.
    const builds = advanced.actions.filter(
      (action): action is BuildAction => action.kind === "build" || action.kind === "fix",
    );
    if (builds.length > 0) {
      await step.do("advance-dispatch", GITHUB_RETRY, async () => {
        // An advance replayed across the deploy that named runs by revision has cached actions
        // without one: they build the revision this advance read.
        const actions = builds.map((action) =>
          "board" in action ? action : { ...(action as BuildAction), board: advanced.approvedSha },
        );
        for (const action of actions) await builder.dispatch(issue, action);
        log("advance-dispatched", { runId, issue, actions });
      });
    }
    // A writer's `/fix` that started nothing is answered on its pull request, in fixed phrases:
    // never the writer's words, and never a login. The marker makes a retried step update its own
    // answer instead of posting another.
    const refusals = advanced.actions.filter(
      (action): action is Extract<Action, { kind: "fix-refused" }> => action.kind === "fix-refused",
    );
    if (refusals.length > 0) {
      await step.do("advance-fix-refusals", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        for (const refusal of refusals) {
          const marker = runMarker(`${runId}-fix-refused-${refusal.pr}`);
          const body = [marker, fixRefusalBody(refusal.reason)].join("\n\n");
          const url = await upsertMarkedComment(
            github,
            this.#repo,
            refusal.pr,
            botLogin,
            marker,
            body,
          );
          log("fix-refused", { runId, pr: refusal.pr, reason: refusal.reason, url });
        }
      });
    }
    await step.do("advance-labels", GITHUB_RETRY, async () => {
      const { github } = await connectApp(this.#creds, this.#repo);
      if (advanced.buildingLabel) {
        await github.rest.issues.addLabels({
          ...this.#repo,
          issue_number: issue,
          labels: [PLAN_LABELS.building.name],
        });
      } else {
        await removeLabels(github, this.#repo, issue, [PLAN_LABELS.building.name]);
      }
      const stop = advanced.stop;
      if (stop !== null && advanced.actions.some((action) => action.kind === "remove-stop-label")) {
        // Read again: a stop added while this advance ran stays for the next one.
        const events = (await github.paginate(github.rest.issues.listEvents, {
          ...this.#repo,
          issue_number: issue,
          per_page: 100,
        })) as ListedEvent[];
        if (mayRemoveStop(events, stop)) {
          await removeLabels(github, this.#repo, issue, [PLAN_LABELS.stop.name]);
        }
      }
    });
    // The issue's timeline lists each task's pull request, and the board's last one closes it.
    // Only that line changes, so a body a fix round wrote is never rewritten; a pull request that
    // is no longer the last loses it again. Best effort: a pull request that cannot be read or
    // updated never fails the advance, which the next one repeats.
    await step.do("advance-closing", GITHUB_RETRY, async () => {
      const connection = await connectApp(this.#creds, this.#repo).catch((error: unknown) => {
        log("advance-closing-failed", { runId, ...describeError(error) }, "warn");
        return null;
      });
      if (connection === null) return;
      const { github, ownLogins } = connection;
      // The board's tasks, not the status's pull requests: a re-plan that adds a task drops the
      // pull request its status named, and that one must lose the line too.
      for (const task of advanced.board.tasks) {
        try {
          const branch = buildBranch(issue, task.id);
          const { data } = await github.rest.pulls.list({
            ...this.#repo,
            state: "open",
            head: `${this.#repo.owner}:${branch}`,
            per_page: 100,
          });
          const pull = buildPull(data, repo, branch);
          // Only the App's own open pull request from the task's build branch, a former App's too:
          // a pull request's body is the repository's to edit, whoever opened it.
          if (!pull || !isOwnLogin(ownLogins, pull.user?.login)) continue;
          const closes = advanced.closing?.task === task.id && advanced.closing.pr === pull.number;
          const body = withClosingLine(pull.body ?? "", issue, closes);
          if (body === (pull.body ?? "")) continue;
          await github.rest.pulls.update({ ...this.#repo, pull_number: pull.number, body });
          log("advance-closing", { runId, pr: pull.number, closes });
        } catch (error) {
          log("advance-closing-failed", { runId, task: task.id, ...describeError(error) }, "warn");
        }
      }
    });
    const notices = advanced.actions
      .filter((action): action is { kind: "notify"; notice: Notice } => action.kind === "notify")
      .map((action) => action.notice);
    // A done board asks no one: advance-close below says so and closes the issue.
    const asks = openAsks(advanced.status);
    const shown = asks.length > 0 ? asks : notices.filter((notice) => notice.kind !== "done");
    const statusUrl = await this.#writeStatus(step, "advance-status", issue, {
      status: {
        repo,
        board: advanced.board,
        sha: advanced.approvedSha,
        branch,
        approval: advanced.approval,
        build: { status: advanced.status, tip: advanced.tip },
      },
      // The Now line says what the ask below says, in the same words.
      now: shown.length > 0 ? { text: noticesNow(shown.length) } : null,
      // Each task's pull request, read from the status this step just wrote, never from the
      // trigger: its own review agent's comment shows a first review that waits, and t05's lines.
      pulls: advanced.status.tasks.map((task) => task.pr).filter((pr): pr is number => pr !== null),
    });
    if (notices.length > 0 && shown.length > 0) {
      // A new comment notifies; it lists every ask still open, so the earlier one can go.
      const url = await step.do("advance-notices", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        const marker = runMarker(`${runId}-advance`);
        const url = await upsertMarkedComment(
          github,
          this.#repo,
          issue,
          botLogin,
          marker,
          renderNotices(marker, repo, shown, statusUrl),
        );
        log("advance-notices", { runId, issue, url, notices, asks: shown });
        return url;
      });
      // A result recorded before the step returned its URL keeps nothing, so it minimizes none.
      if (typeof url === "string") await this.#minimizeAsks(step, runId, issue, ["notices"], url);
    } else if (shown.length === 0) {
      // Nothing is asked any more (the last ready pull request merged, the board is done): no
      // notice stays up.
      await this.#minimizeAsks(step, runId, issue, ["notices"], null);
    }
    // The issue closes when the board is done, unless its last pull request's merge did. Only on
    // the move into done, so an issue a person reopens is never closed again, and a re-plan that
    // carries every task merged (done with no notice) closes nothing.
    const done = advanced.actions.some(
      (action) => action.kind === "notify" && action.notice.kind === "done",
    );
    if (done) {
      await step.do("advance-close", GITHUB_RETRY, async () => {
        const { github, botLogin } = await connectApp(this.#creds, this.#repo);
        const { data: current } = await github.rest.issues.get({
          ...this.#repo,
          issue_number: issue,
        });
        // The board's last pull request closed it: the comment still lists the tasks, once
        // GitHub still names that merge as the close. Any other close, or a reopen since, is a
        // person's, and the factory leaves the issue as it is.
        const recorded = advanced.closedBy ?? null;
        const closedBy =
          current.state === "open" || recorded === null
            ? null
            : await readClosingPull(github, this.#repo, issue);
        if (
          (current.state === "open" && recorded !== null) ||
          (current.state !== "open" && (closedBy === null || closedBy !== recorded))
        ) {
          log("issue-close-skipped", { runId, issue, state: current.state });
          return;
        }
        const pulls = new Map(advanced.status.tasks.map((task) => [task.id, task.pr]));
        const url = await upsertMarkedComment(
          github,
          this.#repo,
          issue,
          botLogin,
          closingMarker(issue),
          renderClosing({
            issue,
            repo,
            tasks: advanced.board.tasks.map((task) => ({
              id: task.id,
              title: task.title,
              pr: pulls.get(task.id) ?? null,
            })),
            closedBy: current.state === "open" ? null : closedBy,
          }),
        );
        if (current.state !== "open") {
          log("issue-closed-by-board", { runId, issue, pr: closedBy, url });
          return;
        }
        await github.rest.issues.update({
          ...this.#repo,
          issue_number: issue,
          state: "closed",
          state_reason: "completed",
        });
        log("issue-closed", { runId, issue, url });
      });
    }
    await step.do("advance-end", async () => {
      log("run-end", {
        runId,
        status: "advanced",
        tip: advanced.tip,
        state: advanced.status.state,
      });
    });
    return { status: "advanced", tip: advanced.tip, actions: advanced.actions.length };
  }
}
