/**
 * One reference for every text a person can write to the factory: the commands, the labels, and
 * the boxes and lines of the board's status comment and of a person's pull request. Each entry is
 * built from the constant its route module exports, never from a copy, so a prompt that renders
 * the reference cannot drift from the code that reads the text.
 *
 * Per q3, an entry says, in the same words wherever it is rendered: the exact text, how a person
 * writes it, where it works (an issue or a pull request, anyone's or the factory's own), who may
 * use it and how that is checked live, what blocks it, and what a refusal does (a fixed-phrase
 * reply, or silence).
 *
 * Entries hold person-written texts only. The labels the factory sets itself, the self-filed one
 * included, are the second list (`FACTORY_SET_LABELS`): no person writes them, and no agent may
 * choose one.
 *
 * `renderCommands()` returns one agent's share as Markdown a prompt renders. The captain's share
 * holds every person-written entry, since a request to the captain may be about any of them. Pure,
 * no I/O, so `commands.test.ts` holds the entries and the shares in step.
 */
import { buildBranch } from "./branches.ts";
import { CAPTAIN_COMMAND } from "./captain/webhook.ts";
import { SELF_FILED_LABEL } from "./filing/labels.ts";
import { FIX_COMMAND } from "./fix-command.ts";
import { planCommandText, type PlanSubcommand } from "./plan/amend-command.ts";
import { PLAN_BOX_TEXT, questionLine, taskLine } from "./plan/answers.ts";
import { MAX_TASKS } from "./plan/board.ts";
import { IMPLEMENT_LABEL, PLAN_LABELS, doneLabel, personBuildLineText } from "./plan/webhook.ts";
import { MERGE_COMMAND, MERGE_LABEL, REBASE_SKIP_LABEL } from "./rebase/webhook.ts";
import { REVIEW_COMMAND, SKIP_LABEL as REVIEW_SKIP_LABEL } from "./review/webhook.ts";
import { SKIP_LABEL as TRIAGE_SKIP_LABEL, STATE_LABELS } from "./triage/labels.ts";
import { TRIAGE_COMMAND } from "./triage/webhook.ts";

/** The agents whose prompts render the reference. */
export const COMMAND_AGENTS = [
  "captain",
  "plan",
  "review",
  "triage",
  "build",
  "rebase",
  "bump-deps",
] as const;

export type CommandAgent = (typeof COMMAND_AGENTS)[number];

/** How a person writes a text, as the route that reads it expects it. */
export type Written =
  /** A comment whose first word is the mention. */
  | "mention"
  /** A label on an issue or a pull request. */
  | "label"
  /** A comment that is exactly the text, with nothing else in it. */
  | "whole-comment"
  /** A comment whose first word is the text, with the request after it. */
  | "comment-with-text"
  /** A comment whose first line is the text, leading whitespace allowed. */
  | "first-line"
  /** A box a writer ticks in the board's status comment. */
  | "box"
  /** A line of a pull request's body, on its own. */
  | "body-line"
  /** A comment that quote-replies the text's line, with the answer below the quote. */
  | "quote-reply"
  /** A comment by the issue's author, while the issue carries the entry's label. */
  | "author-reply";

/** One text a person can write to the factory, and everything a reader must know about it. */
export interface PersonText {
  /** A short name of the text, for a reader. */
  name: string;
  /** The exact text, from its route module's constant. */
  text: string;
  /** How a person writes it. */
  written: Written;
  /** Where it works: an issue or a pull request, anyone's or the factory's own. */
  where: string;
  /** Who may use it. */
  who: string;
  /** How the factory checks that, live from GitHub, never from the payload. */
  checked: string;
  /** What blocks it. */
  blocks: readonly string[];
  /** What a refusal does. */
  refusal: string;
  /** The agents whose prompts render it; the captain's prompt renders every entry. */
  agents: readonly CommandAgent[];
}

/**
 * The text of the issue author's reply to triage: any comment they write, so the reference names
 * no fixed words. The triage state label that must be on the issue is in the entry's `where`, and
 * on the list of labels the factory sets.
 */
export const AUTHOR_REPLY_TEXT = "<any comment>";

/**
 * One `/plan` command's entry (`plan/amend-command.ts`). The four share who may use them, how that
 * is checked, the blocks every one of them meets and what a refusal does; `blocks` adds the
 * command's own. The amend run acts on `drop` (#264 t05); `add`, `edit` and `confirm` are later
 * work (t06, t07), so their first block says the factory answers them with a note and changes
 * nothing, until each command's path lands and takes it out.
 */
function planCommandEntry(
  command: PlanSubcommand,
  name: string,
  where: string,
  blocks: readonly string[],
): PersonText {
  return {
    name,
    text: planCommandText(command),
    written: "first-line",
    where: `the first line of a comment on the direction's open issue, once a writer approved its board; ${where}`,
    who: "anyone who can push to the repository",
    checked:
      "the issue's queue calls `hasWriteAccess()` live for the comment's sender, and the amend run re-reads the comment by id, compares its body with the sha256 of the one delivered, and checks its author's write access again",
    blocks: [
      ...(command === "drop"
        ? []
        : [
            "today, every one: the amend run does not run this command yet, so it answers with a note saying so (`renderAmendNotRun()`) and changes nothing",
          ]),
      `no approved board, or one stopped (by a writer's \`${PLAN_LABELS.stop.name}\` or because its budget ran out) or on hold`,
      "a comment deleted, or edited after the factory received it",
      "an issue whose title or body changed since the board was planned: an amend keeps the direction the board was approved for",
      ...blocks,
      "a bot's comment, a closed issue, an issue with no plan label, or a pull request: the route drops it in silence",
    ],
    refusal:
      "silence for a bot or someone who cannot push, who get no reply at all; otherwise a short note on the issue in the factory's own fixed words (`amendRefusalBody()`), never the writer's, and the board stands as it was",
    agents: ["captain", "plan"],
  };
}

/** The person-written texts, in the order the reference and every prompt show them. */
export const PERSON_TEXTS: readonly PersonText[] = [
  {
    name: "ask the captain a question or a request",
    text: CAPTAIN_COMMAND,
    written: "mention",
    where:
      "the first word of a comment on an issue or a pull request, or of a reply in a review thread; never an issue's or a pull request's title or body",
    who: "a maintainer, or a member of the organization that owns the repository; write access alone is not enough",
    checked:
      "`mayAskCaptain()` reads `hasMaintainAccess()` (maintain or admin) and `isOrgMember()` live, and the run re-reads the comment and its author by id",
    blocks: [
      "a bot's comment, or one GitHub names no person for",
      "the mention anywhere but the first word of the comment",
      "a comment edited to no longer start with the mention, or one deleted after the delivery",
    ],
    refusal: "silence: a request that does not stand starts no run and gets no reply",
    agents: ["captain"],
  },
  {
    name: "review the pull request again",
    text: REVIEW_COMMAND,
    written: "whole-comment",
    where: "a comment on an open pull request in this repository",
    who: "anyone who can push to the repository",
    checked: "`loadPullRequest()` calls `hasWriteAccess()` live for a command, never the payload",
    blocks: [
      "extra text: the comment must be exactly the command",
      `a pull request labeled \`${REVIEW_SKIP_LABEL}\``,
      "a draft or closed pull request, or one that targets another branch than the default",
      "a bot's comment",
    ],
    refusal: "silence: the run logs why it does nothing and posts nothing",
    agents: ["captain", "review"],
  },
  {
    name: "ask for a fix round, with the request after the command",
    text: FIX_COMMAND,
    written: "comment-with-text",
    where: `a comment on the factory's own open build pull request (\`${buildBranch(42, "tNN")}\`, the branch \`buildBranch()\` names for issue 42's task tNN), for a task on the approved board`,
    who: "anyone who can push to the repository",
    checked:
      "the run reads the comment, its author and their write access live by id (`fixCommandProblem()`), and the plan run reads the comment again before it grants a round",
    blocks: [
      "no text after the command: there is nothing to fix",
      "a pull request that is not the factory's own open build pull request, or a comment on another pull request",
      "a comment edited to no longer be a fix request, or deleted",
      "the task's fix rounds are used, a person builds the task, a round is already running, or the board is not building",
    ],
    refusal:
      "elsewhere silence, as if the comment had never been made; on the factory's own build pull request a fixed-phrase comment (`fixRefusalBody()`), never the writer's words",
    agents: ["captain", "review", "plan", "build"],
  },
  {
    name: "rebase the pull request and hand it to review to merge",
    text: MERGE_COMMAND,
    written: "whole-comment",
    where: "a comment on an open pull request; a conflicted pull request works too",
    who: "anyone who can push to the repository",
    checked:
      "the repository's queue calls `hasWriteAccess()` live before it keeps an entry, and the run reads the comment again (`mergeCommandProblem()`)",
    blocks: [
      "extra text: the route takes only a comment that is exactly the command, and drops any other in silence",
      `a pull request labeled \`${REBASE_SKIP_LABEL}\`, or a bot's comment: the route drops the delivery in silence`,
      "a closed pull request: the route drops the comment in silence",
      "a change the run re-reads before it rebases (the comment deleted or edited, its author no longer able to push, a draft, a head outside this repository, a base other than the default branch, a build branch's or bump-deps' pull request, or the skip label added since): the run ends with a comment in the factory's own words, and the merge label comes off",
    ],
    refusal:
      "silence when the route drops the comment, with nothing posted and no label touched: a comment on the pull request in the factory's own words, and the merge label off, when a kept run refuses",
    agents: ["captain", "rebase", "review"],
  },
  {
    name: "triage the issue again",
    text: TRIAGE_COMMAND,
    written: "whole-comment",
    where: "a comment on an open issue in this repository",
    who: "anyone who can push to the repository",
    checked:
      "the issue's queue calls `hasWriteAccess()` live, and `loadIssue()` checks the commenter again",
    blocks: [
      "extra text: the comment must be exactly the command",
      `an issue labeled \`${TRIAGE_SKIP_LABEL}\`, or one with a plan or implement label, which the plan agent handles`,
      "a closed issue, a pull request, or a bot's comment",
    ],
    refusal: "silence: the run logs why it does nothing and posts nothing",
    agents: ["captain", "triage"],
  },
  {
    name: "plan the direction, or plan it again",
    text: PLAN_LABELS.run.name,
    written: "label",
    where: "the direction's open issue, never a pull request",
    who: "anyone who can push to the repository",
    checked:
      "`checkLabeler()` reads the issue's own label events and calls `hasWriteAccess()` live for whoever added the label",
    blocks: [
      "a bot's label event: the route drops it in silence, and the label stays",
      "a label added by someone who cannot push: the queue drops it in silence while another run holds the queue, and the label stays; a run that starts refuses it with a comment and takes the label off",
      "the label removed before the run reads the issue: the run stops in silence, and the label is already gone",
      "an approved board that is still building: any task building, in review or fixing refuses the re-plan",
      `a stopped board, by a writer's \`${PLAN_LABELS.stop.name}\` or because its budget ran out, while a task is still building or fixing`,
      `a board on hold: it re-plans once a writer has added \`${PLAN_LABELS.stop.name}\``,
      "an approved board whose `status.json` cannot be read, since a run may be in flight",
    ],
    refusal:
      "silence when the route or the queue drops the label, with nothing posted and the label left on, and when the label is gone: a comment on the issue in the factory's own words, with what to do next, and the label off, when a kept run refuses",
    agents: ["captain", "plan", "triage"],
  },
  {
    name: "approve the plan the factory published",
    text: PLAN_LABELS.approved.name,
    written: "label",
    where: "the direction's open issue, once the factory has published a tasks revision",
    who: "anyone who can push to the repository",
    checked: "`checkLabeler()` calls `hasWriteAccess()` live for whoever added the label",
    blocks: [
      "a bot's label event: the route drops it in silence, and the label stays",
      "a label added by someone who cannot push: the queue drops it in silence while another run holds the queue, and the label stays; a run that starts refuses it with a comment and takes the label off",
      "no board yet, a questions revision that asks first, or a board that no longer passes the factory's checks",
      "a newer board revision committed after the label was added",
      "answers or task feedback the board does not record, or an issue whose title or body changed since it was planned",
      "a plan run still in progress",
    ],
    refusal:
      "silence when the route or the queue drops the label, with nothing posted and the label left on: a comment on the issue in the factory's own words, and the label off, when a kept run refuses",
    agents: ["captain", "plan", "triage"],
  },
  {
    name: "stop building the approved plan",
    text: PLAN_LABELS.stop.name,
    written: "label",
    where: "the direction's open issue, once a board is approved",
    who: "anyone who can push to the repository",
    checked:
      "`stopFact()` reads the issue's own label events and calls `hasWriteAccess()` live for whoever added the label",
    blocks: [
      "a bot's label event, or a label added by someone who cannot push, which counts for nothing",
      "a board that is not building, which has nothing to stop",
    ],
    refusal:
      "silence: a stop by someone who cannot push is ignored, and the label stays until a writer adds it",
    agents: ["captain", "plan"],
  },
  {
    name: "build the issue as it stands, without a plan",
    text: IMPLEMENT_LABEL.name,
    written: "label",
    where:
      "an open, scoped issue with no board: the factory writes a one-task board from the issue and approves it itself",
    who: "anyone who can push to the repository",
    checked:
      "`checkLabeler()` calls `hasWriteAccess()` live for whoever added the label, and the run re-reads the issue's edits and its board branch",
    blocks: [
      "an issue that already has a board, which the plan labels handle instead",
      "an issue whose title or body changed after the label was added",
      "a bot's label event, a pull request, or a closed issue: the route drops the delivery in silence, and the label stays",
      "a label added by someone who cannot push: the queue drops it in silence while another run holds the queue, and the label stays; a run that starts refuses it with a comment and takes the label off",
    ],
    refusal:
      "silence when the route or the queue drops the label, with nothing posted and the label left on: a comment on the issue in the factory's own words, and the label off, when a kept run refuses",
    agents: ["captain", "plan", "build", "triage"],
  },
  {
    name: "rebase the pull request and merge it",
    text: MERGE_LABEL,
    written: "label",
    where: "an open pull request into the default branch; a conflicted pull request works too",
    who: "anyone who can push to the repository",
    checked:
      "the repository's queue calls `hasWriteAccess()` live for the labeler, and the run reads the pull request's own label events again",
    blocks: [
      `a draft or closed pull request, a head outside this repository, a base other than the default branch, a pull request labeled \`${REBASE_SKIP_LABEL}\`, a build branch's or bump-deps' pull request, or a bot's label event: the route drops the delivery in silence, and the label stays`,
      "a label added by someone who cannot push: the queue drops it in silence before it keeps an entry, and the label stays",
      "a change the run re-reads before it rebases (the label gone, added by someone who cannot push, a draft, a closed pull request, a head or base that changed, a build branch's or bump-deps' pull request, or the skip label added since): the run ends with a comment in the factory's own words, and the merge label comes off",
    ],
    refusal:
      "silence when the route or the queue drops the delivery, with nothing posted and the label left on: a comment on the pull request in the factory's own words, and the merge label off, when a kept run refuses",
    agents: ["captain", "rebase", "review"],
  },
  {
    name: "keep the factory off the pull request's reviews",
    text: REVIEW_SKIP_LABEL,
    written: "label",
    where: `a pull request; it blocks every review run on it, but not a ${FIX_COMMAND} request`,
    who: "a maintainer in practice: anyone who can push can add a label in GitHub, and the factory reads this one without checking who added it",
    checked:
      "no check of its own: the routes read the label as it is, and the factory never adds it",
    blocks: ["nothing else: the label is itself the block, and only a person takes it off"],
    refusal: "silence: a skipped delivery starts no run and gets no reply",
    agents: ["captain", "review", "build", "bump-deps"],
  },
  {
    name: "keep the factory off the pull request's merge queue",
    text: REBASE_SKIP_LABEL,
    written: "label",
    where: `a pull request; it keeps \`${MERGE_LABEL}\` and \`${MERGE_COMMAND}\` from queueing it`,
    who: "a maintainer in practice: anyone who can push can add a label in GitHub, and the factory reads this one without checking who added it",
    checked:
      "no check of its own: the routes and the run read the label as it is, and the factory never adds it",
    blocks: ["nothing else: the label is itself the block, and only a person takes it off"],
    refusal: "silence: a skipped delivery starts no run and gets no reply",
    agents: ["captain", "rebase", "review"],
  },
  {
    name: "keep the factory off the issue",
    text: TRIAGE_SKIP_LABEL,
    written: "label",
    where:
      "an issue; it keeps triage off every event and comment on it, and no other route reads it",
    who: "a maintainer in practice: anyone who can push can add a label in GitHub, and the factory reads this one without checking who added it",
    checked:
      "no check of its own: the triage route reads the label as it is, and the factory never adds it",
    blocks: ["nothing else: the label is itself the block, and only a person takes it off"],
    refusal: "silence: a skipped delivery starts no run and gets no reply",
    agents: ["captain", "triage"],
  },
  {
    name: "take every recommendation still on",
    text: PLAN_BOX_TEXT,
    written: "box",
    where:
      "a questions revision's status comment on the direction's issue; only that revision shows the box",
    who: "anyone who can push to the repository",
    checked:
      "the answer run calls `hasWriteAccess()` live for the edit's sender, and re-reads the status comment it edited",
    blocks: [
      "a status comment that is not the factory's own for the issue",
      "an edit that ticks no box",
      "a board that is already approved, whose answers are no longer recorded",
      "a tick by someone who cannot push, which the next render of the status comment undoes",
    ],
    refusal:
      "a notes comment in the factory's own words (`renderAnswerNotes()`), never the writer's, naming an answer it does not record; a tick that is not recorded is also undone on the next render, and a tick by someone who cannot push is undone with no note of its own",
    agents: ["captain", "plan"],
  },
  {
    name: "close out your own task once your pull request is merged",
    text: doneLabel("tNN"),
    written: "box",
    where:
      'an approved board\'s status comment, under a task a person builds (`build: "person"`) or a drafted task',
    who: "anyone who can push to the repository",
    checked:
      "the advance calls `hasWriteAccess()` live for the edit's sender, and only counts ticks made after the status revision the comment showed",
    blocks: [
      "a task the factory builds, which has no close-out box",
      "a box the status comment did not show yet: a person's task waits for its dependencies to merge, a draft for its diff",
      "a tick against another status revision, or one by someone who cannot push",
    ],
    refusal:
      "silence: an ignored tick is undone the next time the factory renders the status comment",
    agents: ["captain", "plan"],
  },
  {
    name: "name the task your pull request closes out",
    text: personBuildLineText("<n>", "t<NN>"),
    written: "body-line",
    where:
      "a line of a person's own pull request body, on its own, naming the issue and the task it builds",
    who: "the pull request's author writes the line; whoever merges it must be able to push to the repository",
    checked:
      "the advance reads the merged pull request live: its merge, its base and its merger, whose write access `hasWriteAccess()` checks",
    blocks: [
      "a pull request that is not merged, or one that does not target the default branch",
      "a body edited so the line is gone or is no longer a line of its own",
      "a task the board does not have, or one that does not wait for a person",
    ],
    refusal: "silence: nothing is closed out, and the task keeps its close-out box",
    agents: ["captain", "plan"],
  },
  {
    name: "answer a question the plan asks",
    text: questionLine("qN"),
    written: "quote-reply",
    where:
      "a question's status comment on the direction's issue: tick one of its option boxes, or quote-reply the question's line with the answer below the quote",
    who: "anyone who can push to the repository",
    checked:
      "the answer run calls `hasWriteAccess()` live for every quote-reply's author and for the edit's sender",
    blocks: [
      "a quote of the whole status comment, which names no single question",
      "a quote-reply with nothing below the quote",
      "an issue with no plan label, a closed issue, or a bot's comment",
      "a board that is already approved, whose answers are no longer recorded",
    ],
    refusal:
      "a notes comment in the factory's own words (`renderAnswerNotes()`), never the writer's, naming an answer it does not record, and the status comment keeps the recorded one; a tick that is not recorded is also undone on the next render",
    agents: ["captain", "plan"],
  },
  {
    name: "give feedback on a task of the plan",
    text: taskLine("tNN"),
    written: "quote-reply",
    where:
      "the task's line in the plan's status comment on the direction's issue, quote-replied with the feedback below the quote; feedback alone re-plans only the tasks it names, with their one-hop follow-ons and the tasks it adds or drops, and leaves the board's other tasks as they were",
    who: "anyone who can push to the repository",
    checked: "the answer run calls `hasWriteAccess()` live for every quote-reply's author",
    blocks: [
      "a quote of the whole status comment, which names no single task",
      "a quote-reply with nothing below the quote",
      "an issue with no plan label, a closed issue, or a bot's comment",
      "a board that is already approved, whose feedback is no longer recorded",
      "feedback the planner finds needs a broader change than a re-plan driven by feedback may make: the run refuses it with a comment (`renderCarryRefused()`), and the board stands as it was",
    ],
    refusal:
      "a notes comment in the factory's own words (`renderAnswerNotes()`), never the writer's, naming feedback it does not record, and the board keeps the feedback it recorded; a tick that is not recorded is also undone on the next render; feedback that needs a broader change gets a refusal comment (`renderCarryRefused()`) with the planner's reason as data, and the board stands as it was",
    agents: ["captain", "plan"],
  },
  planCommandEntry(
    "add",
    "add one task to the approved board, with what it should do after the command",
    "the lines after the first carry on the instruction, which the planner reads as data and writes the new task's brief from; the new task waits for a writer's confirm before it builds, and changes no other task",
    [
      `a board that already holds ${MAX_TASKS} tasks`,
      "a new task id that names an existing build branch or pull request",
    ],
  ),
  planCommandEntry(
    "edit",
    "change one task of the approved board, with the change after the task id",
    "the lines after the first carry on the instruction; the planner rewrites that task and the tasks that follow from it, one hop, and the changed tasks wait for a writer's confirm before they build",
    [
      "a task the board does not have",
      `a task building or fixing (wait for its run), one with a pull request or that needs a person (use \`${FIX_COMMAND}\` on its pull request), or one merged (open a new issue)`,
      "a task a person builds or applies the diff of: drop it and add a new one",
    ],
  ),
  planCommandEntry(
    "drop",
    "drop one task from the approved board",
    "nothing else on that line; the factory removes the task with no planner, and the other tasks keep their status and go on building",
    [
      "a task the board does not have",
      `a task building or fixing (wait for its run), one with a pull request or that needs a person (use \`${FIX_COMMAND}\` on its pull request), or one merged (open a new issue)`,
      "a task other tasks depend on: the refusal names them",
    ],
  ),
  planCommandEntry(
    "confirm",
    "let a task an amend added or changed start building",
    "nothing else on that line; it confirms the brief the planner wrote for the task",
    ["a task the board does not have, or one that does not wait for a confirm"],
  ),
  {
    name: "answer triage's request for more details",
    text: AUTHOR_REPLY_TEXT,
    written: "author-reply",
    where: `a comment on the issue by its author, while the issue carries \`${STATE_LABELS.needsInfo.name}\``,
    who: "the issue's author alone",
    checked:
      "the route compares the comment's author with the issue's author, and `loadIssue()` reads the label again live",
    blocks: [
      "a comment by anyone but the issue's author",
      "the label gone by the time the run reads the issue",
      `an issue labeled \`${TRIAGE_SKIP_LABEL}\`, or one with a plan or implement label, which the plan agent handles`,
      "a closed issue, a pull request, or a bot's comment",
    ],
    refusal: "silence: the comment starts no run and gets no reply",
    agents: ["captain", "triage"],
  },
];

/** One label the factory sets itself, and what it means. */
export interface FactoryLabel {
  /** The label's exact name, from its route module's constant. */
  name: string;
  /** When the factory sets it, and takes it off. */
  when: string;
}

/**
 * Labels the factory sets itself. No person writes one, so they are not entries; the guard test
 * (t04) reads them too, so every label a prompt may show is in this one reference.
 */
export const FACTORY_SET_LABELS: readonly FactoryLabel[] = [
  {
    name: PLAN_LABELS.ready.name,
    when: "the factory sets it when it publishes a board revision, and takes it off when a writer approves the board",
  },
  {
    name: PLAN_LABELS.planning.name,
    when: "the factory sets it while a plan run works, and takes it off when the run ends",
  },
  {
    name: PLAN_LABELS.building.name,
    when: "the factory sets it while an approved board builds, and takes it off when the board stops or is done",
  },
  ...Object.values(STATE_LABELS).map((label) => ({
    name: label.name,
    when: `${label.description}; an issue carries at most one triage state, which the factory sets at the start and end of every run`,
  })),
  {
    name: SELF_FILED_LABEL,
    when: "the factory sets it on an issue it files itself; a person decides what to do with the issue",
  },
];

/** How a person writes an entry, as the reference says it. */
const WRITTEN: Readonly<Record<Written, string>> = {
  mention: "a comment that starts with the mention",
  label: "a label",
  "whole-comment": "a comment that is exactly this, with nothing else in it",
  "comment-with-text": "a comment whose first word is this, with the request after it",
  "first-line": "a comment whose first line is this, leading whitespace allowed",
  box: "a box a writer ticks in the board's status comment",
  "body-line": "a line of a pull request's body, on its own",
  "quote-reply": "a comment that quote-replies this line, with the answer below the quote",
  "author-reply": "a comment by the issue's author, while the issue carries this label",
};

/** The entries an agent's prompt renders, in the reference's order. */
export function personTextsFor(agent: CommandAgent): readonly PersonText[] {
  return PERSON_TEXTS.filter((entry) => entry.agents.includes(agent));
}

/**
 * One agent's share of the reference, as Markdown a prompt renders: each of the agent's entries,
 * then the labels the factory sets itself. The captain's share holds every person-written entry,
 * since a request to the captain may be about any of them.
 */
export function renderCommands(agent: CommandAgent): string {
  return [
    "Texts a person can write to the factory, and what each one does:",
    "",
    ...personTextsFor(agent).map(renderPersonText),
    "",
    "Labels the factory sets itself (a person never adds one, and no agent may choose one):",
    "",
    ...FACTORY_SET_LABELS.map((label) => `- \`${label.name}\` — ${label.when}.`),
  ].join("\n");
}

/** One entry as a Markdown bullet, with its fields as indented lines below it. */
function renderPersonText(entry: PersonText): string {
  return [
    `- \`${entry.text}\` — ${entry.name} (${WRITTEN[entry.written]}).`,
    `  - Where: ${entry.where}.`,
    `  - Who: ${entry.who}.`,
    `  - Checked: ${entry.checked}.`,
    `  - Blocked by: ${entry.blocks.join("; ")}.`,
    `  - Refused with: ${entry.refusal}.`,
  ].join("\n");
}
