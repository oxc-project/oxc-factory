/**
 * What the plan agent posts on the direction issue. Rendered from the board every time, never
 * parsed back. Agent text reaches GitHub only through `src/markdown.ts`.
 */
import { fence, inlineCode, neutralize } from "../markdown.ts";
import { questionLine, revisionMarker } from "./answers.ts";
import { BOARD_FILE, type Board, type BoardAnswer } from "./board.ts";
import { PLAN_LABELS, statusMarker } from "./webhook.ts";

export { statusMarker };

/** Marks a run's own short comment, so a retried step updates it instead of posting again. */
export function runMarker(runId: string): string {
  return `<!-- oxc-factory:plan run=${runId} -->`;
}

/** An approval, as the factory recorded it: the login comes from the issue's events. */
export interface RecordedApproval {
  by: string;
  sha: string;
  /** The approval commit on the board branch. */
  commit: string;
  /** When `plan: approved` was added. */
  at: string;
}

/**
 * `<` as an entity, so agent text cannot open or close the HTML around it (`</details>`,
 * `<summary>`) and restructure the comment. A `<` in inline code shows as `&lt;`.
 */
function noHtml(text: string): string {
  return text.replaceAll("<", "&lt;");
}

/** Agent text in a table cell: one line, neutralized, its pipes and `<` escaped. */
function cell(text: string): string {
  return noHtml(neutralize(text.replaceAll(/\s+/g, " ").trim()).replaceAll("|", "\\|"));
}

/**
 * Agent prose on its own lines, in a comment. Prose with a fence-like line is shown as a code
 * block it cannot close, since an unclosed fence would turn the factory's own lines below it,
 * the board's SHA and how to approve it included, into code.
 */
function prose(text: string): string {
  const trimmed = text.trim();
  if (/^[ \t]*(```|~~~)/m.test(trimmed)) return fence(trimmed);
  return noHtml(neutralize(trimmed, { comment: true, startsLine: true }));
}

/** Agent text after a list marker or a label on the same line, its `<` escaped. */
function inline(text: string): string {
  return noHtml(neutralize(text.replaceAll(/\s+/g, " ").trim(), { comment: true }));
}

function commitLink(repo: string, sha: string): string {
  return `[\`${sha.slice(0, 12)}\`](https://github.com/${repo}/commit/${sha})`;
}

/** Who gave an answer, for the ticked box's line. */
function answeredBy(answer: BoardAnswer): string {
  if (answer.by === null) return "";
  return ` (answered by ${inlineCode(answer.by)}${answer.at ? ` at ${answer.at}` : ""})`;
}

/**
 * The questions, each as a `Question qN:` line a quote-reply can quote, then one task-list box
 * per option and one for Other, the recorded answer's ticked (`answers.ts` parses them back).
 */
function questionLines(board: Board): string[] {
  const lines: string[] = [];
  for (const [index, question] of board.questions.entries()) {
    const answer = board.answers[index];
    lines.push(`${questionLine(question.id)} ${inline(question.text)}`, "");
    for (const [letter, option] of Object.entries(question.options)) {
      const ticked = answer?.kind !== "other" && answer?.option === letter;
      const recommended = letter === question.recommended ? " (recommended)" : "";
      const by = ticked && answer ? answeredBy(answer) : "";
      lines.push(
        `- [${ticked ? "x" : " "}] **${question.id} ${letter}.** ${inline(option)}${recommended}${by}`,
      );
    }
    if (answer?.kind === "other" && answer.text !== null) {
      lines.push(
        `- [x] **${question.id} other.** Other${answeredBy(answer)}: ${inline(answer.text)}`,
      );
    } else {
      lines.push(
        `- [ ] **${question.id} other.** Other: quote-reply the line \`${questionLine(question.id)}\` and write the answer below the quote`,
      );
    }
    lines.push("");
  }
  return lines;
}

/**
 * The status comment: the board at `sha`, with how to approve it, or the approval.
 * `repo` and `sha` come from the factory, not the agent.
 */
export function renderStatus(input: {
  repo: string;
  board: Board;
  sha: string;
  branch: string;
  approval: RecordedApproval | null;
}): string {
  const { repo, board, sha, branch, approval } = input;
  const lines = [
    statusMarker(board.issue),
    revisionMarker(sha),
    "### Plan",
    "",
    prose(board.summary),
    "",
  ];
  lines.push(
    "| Task | Title | Depends on | Size | Build | Merge |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  for (const task of board.tasks) {
    const deps = task.depends_on.length > 0 ? task.depends_on.map(cell).join(", ") : "-";
    lines.push(
      `| ${cell(task.id)} | ${cell(task.title)} | ${deps} | ${task.size} | ${task.build} | ${task.merge} |`,
    );
  }
  lines.push("");
  for (const task of board.tasks) {
    lines.push(
      "<details>",
      `<summary>${cell(task.id)}: ${cell(task.title)}</summary>`,
      "",
      `**Files:** ${task.files.map((file) => inlineCode(file, { comment: true })).join(", ")}`,
      "",
      prose(task.brief),
      "",
      "**Done when:**",
      "",
      ...task.done.map((done) => `- ${inline(done)}`),
      "",
      "</details>",
      "",
    );
  }
  if (board.questions.length > 0) {
    lines.push("#### Questions", "", ...questionLines(board));
    if (board.replan) {
      lines.push(
        "Answers were recorded after these tasks were planned; the factory is planning again.",
        "",
      );
    } else if (!approval) {
      lines.push(
        `Each question starts with the planner's recommendation ticked. To answer, someone who can push ticks another box, or, for Other, quote-replies the line \`Question qN:\` and writes the answer below the quote (several questions can be answered in one comment); the factory records the answer and plans again. Ticks by anyone else are undone. \`${PLAN_LABELS.approved.name}\` approves the ticked answers with the tasks once each is recorded.`,
        "",
      );
    }
  }
  if (board.out_of_scope.length > 0) {
    lines.push(
      "#### Out of scope",
      "",
      ...board.out_of_scope.map((item) => `- ${inline(item)}`),
      "",
    );
  }
  const boardLink = `[\`${BOARD_FILE}\`](https://github.com/${repo}/blob/${sha}/${BOARD_FILE})`;
  lines.push(`Board: ${boardLink} at ${commitLink(repo, sha)} on \`${branch}\`.`, "");
  if (approval) {
    lines.push(
      `**Approved** by ${inlineCode(approval.by)} at ${commitLink(repo, approval.sha)} (\`${PLAN_LABELS.approved.name}\` added ${approval.at}, recorded in ${commitLink(repo, approval.commit)}). Nothing is built yet: a later version of the factory builds approved plans.`,
    );
  } else {
    lines.push(
      `Board revision: \`${sha}\`.`,
      "",
      `To approve this revision, someone who can push adds the \`${PLAN_LABELS.approved.name}\` label. It approves the latest revision committed before the label was added, and is refused if a newer one exists or a plan run is in progress.`,
      "",
      `To change it, comment what should change, then add \`${PLAN_LABELS.run.name}\`. Nothing is built yet.`,
    );
  }
  return lines.join("\n");
}

/** The status comment of a run that failed. */
export function renderStatusFailed(issue: number, runId: string): string {
  return [
    statusMarker(issue),
    "### Plan",
    "",
    `The last plan run failed: see the run log (\`${runId}\`). Add \`${PLAN_LABELS.run.name}\` to try again.`,
  ].join("\n");
}

/** The short comment of a run that published a board. */
export function renderPlanReady(runId: string, repo: string, sha: string, statusUrl: string) {
  return [
    runMarker(runId),
    `Plan ready: ${commitLink(repo, sha)}. See [the plan](${statusUrl}) to review and approve it.`,
  ].join("\n");
}

/**
 * The comment of a run whose plan failed `validatePlan()` twice. The errors quote the agent's
 * plan, so they go in a code block, where nothing notifies or closes.
 */
export function renderPlanInvalid(runId: string, errors: readonly string[]): string {
  return [
    runMarker(runId),
    "The planner's plan failed the factory's checks twice, so nothing was published:",
    "",
    fence(errors.join("\n")),
    "",
    `Comment what should change, then add \`${PLAN_LABELS.run.name}\` to try again.`,
  ].join("\n");
}

/**
 * The comment of a run that refused to plan or to approve. `reason` is the factory's own text;
 * `details` may quote the board, so they go in a code block.
 */
export function renderRefused(input: {
  runId: string;
  what: string;
  reason: string;
  details?: readonly string[];
  statusUrl?: string | null;
}): string {
  const link = input.statusUrl ? ` See [the plan](${input.statusUrl}).` : "";
  const lines = [runMarker(input.runId), `${input.what} refused: ${input.reason}.${link}`];
  if (input.details && input.details.length > 0) lines.push("", fence(input.details.join("\n")));
  return lines.join("\n");
}

/** The comment of an approval the factory recorded. */
export function renderApproved(
  runId: string,
  repo: string,
  by: string,
  sha: string,
  statusUrl: string,
) {
  return [
    runMarker(runId),
    `Approved by ${inlineCode(by)}: ${commitLink(repo, sha)}. See [the plan](${statusUrl}).`,
  ].join("\n");
}

/**
 * The comment of an answer run that ignored answers. The notes name questions, comment ids and
 * logins, and quote nothing a person wrote; they go in a list, neutralized all the same.
 */
export function renderAnswerNotes(marker: string, notes: readonly string[]): string {
  return [
    marker,
    "Some answers were not recorded:",
    "",
    ...notes.map((note) => `- ${inline(note)}`),
  ].join("\n");
}
