/**
 * The owner's sections of the status comment, and the whole comment they make of the board's own:
 * the Now line and one count line always show, and the rest — each task's latest run, then the
 * newest history — shows only in the room the board comment and the two always-shown lines leave.
 * Every line is the factory's own: fixed phrases, links, ids, counts and titles through
 * `neutralize()`, and never a box, a revision or status marker, or a `Task tNN:` line. Pure, so it
 * is unit-tested, and bounded so no render passes `MAX_STATUS_BYTES` (`composeStatusComment()`).
 */
import { inlineCode, neutralize } from "../markdown.ts";
import type { BoardChanges } from "../plan/board.ts";
import { inline, MAX_STATUS_BYTES, renderStatus, type StatusInput } from "../plan/report.ts";
import {
  REVIEW_QUEUED,
  WAITING_FOR_CHECKS,
  fixRoundOf,
  latestRuns,
  nowRun,
  planningRuns,
  type StatusBoundary,
  type StatusFix,
  type StatusRun,
  type StatusState,
} from "./events.ts";
import {
  boardUrl,
  briefPath,
  revisionLink,
  runPath,
  websiteLink,
  type StatusOwnerRef,
} from "./links.ts";

/** The most lines one of the owner's sections shows; the rest are counted in its own line. */
export const MAX_SHOWN_SECTION_LINES = 5;

/**
 * The most the Now line and the count line take together. They always show, and are charged to
 * `COMMENT_MARGIN`: the board comment fits `STATUS_BUDGET`, which is `MAX_STATUS_BYTES` less that
 * margin, so the two lines and every section stay inside it.
 */
export const ALWAYS_LINES_MAX_BYTES = 600;

/** The longest the count line may be, which is the room the Now line leaves it. */
export const COUNT_LINE_MAX_BYTES = 320;

/** The bytes the lines around the sections take: the blank lines between them, and their joins. */
const LINES_OVERHEAD = 5;

/** What the comment's Now line says, and the run it links. */
export interface StatusNow {
  /** A factory phrase, or a writer's ask text: neutralized before it is shown. */
  text: string;
  /** The run the Now line links, when there is one. */
  run?: { agent: string; runId: string } | null;
}

/** What the owner's sections are rendered from. */
export interface StatusSectionInput {
  owner: StatusOwnerRef;
  /** The owner's event state: the runs section, the history and the Now line show it. */
  state: StatusState;
  /** The website's base URL (`websiteUrl()`), or null when the deployment sets none. */
  website: string | null;
  /** The board revision the board comment shows, for the count line's fallback link. */
  sha: string | null;
  /** What the Now line says, when the owner was told; else the state's newest run says it. */
  now?: StatusNow | null;
  /**
   * What the board's last re-plan changed, with the planner's reason on each task (`what_changed`
   * in `board.json`): the Plan changes section's lines. A pull request's owner has no board, and
   * passes none.
   */
  changes?: BoardChanges | null;
}

/** What the whole status comment is rendered from: the board's own comment, and the sections'. */
export interface StatusCommentInput extends StatusSectionInput {
  /** The board at the revision the comment shows, as `renderStatus()` takes it. */
  status: StatusInput;
}

/** One of the owner's sections: its heading, the noun its count line uses, and its lines. */
interface StatusSection {
  heading: string;
  noun: string;
  lines: readonly string[];
}

/** The section lines a room holds, and how many of the sections' own lines they are. */
interface SectionFit {
  lines: string[];
  count: number;
}

/** `text` in UTF-8 bytes, as `MAX_STATUS_BYTES` counts a comment. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** `text` cut to `max` UTF-8 bytes at a code point, with `…` when it was cut. */
function cutBytes(text: string, max: number): string {
  if (utf8Bytes(text) <= max) return text;
  const ellipsis = "…";
  let cut = "";
  for (const character of text) {
    if (utf8Bytes(cut + character) + utf8Bytes(ellipsis) > max) break;
    cut += character;
  }
  return `${cut}${ellipsis}`;
}

/** An ISO time as a line shows it: `2026-12-04 09:03 UTC`. */
function clock(at: string): string {
  return `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Where a run is, as its line says it: the phase and when it started, with the turn it reached and
 * the phase's limit when the run names them — `implementing since 09:23 UTC (turn 2 of 3); limit
 * 11:23 UTC`. The board's and the pull request's Now line both say it this way, so a long phase
 * never reads as stuck on either. The phase's start (`phaseAt`) stays put across a turn event, so
 * the `since` time and the stuck-run limit never restart on each turn.
 */
export function phaseText(run: StatusRun): string {
  const since = clock(run.phaseAt ?? run.at);
  const turn =
    run.turn === null || run.turn === undefined
      ? ""
      : ` (turn ${run.turn} of ${run.turns ?? run.turn})`;
  const limit =
    run.limitAt === null || run.limitAt === undefined ? "" : `; limit ${clock(run.limitAt)}`;
  return `${run.phase} since ${since}${turn}${limit}`;
}

/**
 * What the Now line says when the owner was told no `now`: the newest run that has not ended, with
 * the phase it is in, or the factory's fixed phrase when nothing runs. The run's own fields are
 * data the owner recorded, so each goes through `neutralize()` in the line (`nowLine()`).
 */
export function nowFromState(state: StatusState): StatusNow {
  const run = nowRun(state);
  if (run === null) return { text: "Nothing is running." };
  const what = run.task === null ? `The ${run.agent} run` : `The ${run.agent} run for ${run.task}`;
  const where = { agent: run.agent, runId: run.runId };
  if (run.phase === "started") return { text: `${what} is going.`, run: where };
  // A build run says where it is and how long its phase may take (`phaseText()`), so a long phase
  // never reads as stuck.
  if (run.agent === "build" && run.task !== null) {
    return { text: `${what}: ${phaseText(run)}.`, run: where };
  }
  return { text: `${what} is in ${run.phase}.`, run: where };
}

/**
 * The Now line of a pull request's comment, from the owner's state: the factory's fixed phrases for
 * the states a pull request shows — a review waiting for its slot, a review going, a fix round
 * running, a merge waiting for its checks, and a merge — and the state's own words for anything
 * else. The run it names is the one its line links.
 */
export function pullNow(state: StatusState): StatusNow {
  // First: a merge is final, and nothing writes the comment after it, so a review that still waits
  // behind the run that merged must not be what the comment says for good.
  const merged = state.runs.findLast((one) => one.agent === "review" && one.merge === "merged");
  if (merged !== undefined) {
    return { text: "Merged.", run: { agent: merged.agent, runId: merged.runId } };
  }
  const run = nowRun(state);
  if (run !== null) {
    const where = { agent: run.agent, runId: run.runId };
    if (run.agent === "review") {
      if (run.phase === REVIEW_QUEUED) return { text: "Review queued.", run: where };
      if (run.phase === WAITING_FOR_CHECKS) {
        return { text: "Waiting for checks to merge.", run: where };
      }
      return { text: "In review.", run: where };
    }
    const round = run.round ?? fixRoundOf(run.phase);
    if (run.agent === "build" && round !== null) {
      // The phase names the round until the round's first stage: then the round is the news, and
      // the stage says where it is in the same words the board's Now line uses.
      const stage = fixRoundOf(run.phase) === null ? `: ${phaseText(run)}` : "";
      return { text: `Fix round ${round} running${stage}.`, run: where };
    }
  }
  return nowFromState(state);
}

/**
 * The Now line, at most `limit` bytes: the run link gives way first, then the text is cut, so the
 * Now line and the count line never take more than `ALWAYS_LINES_MAX_BYTES` together.
 */
function nowLine(input: StatusSectionInput, limit: number): string {
  const now =
    input.now ??
    (input.owner.kind === "pull-request" ? pullNow(input.state) : nowFromState(input.state));
  // A writer's ask may be several lines, and the Now line is one: its text is collapsed first.
  const text = neutralize(now.text.replaceAll(/\s+/g, " ").trim(), { comment: true });
  const url =
    now.run === undefined || now.run === null
      ? null
      : websiteLink(input.website, runPath(now.run.agent, now.run.runId));
  const prefix = "**Now:** ";
  const line = (link: string | null): string => {
    const room = Math.max(0, limit - utf8Bytes(prefix) - utf8Bytes(link ?? "") - 1);
    return `${prefix}${cutBytes(text, room)}${link ?? ""}`;
  };
  const linked = url === null ? null : ` ([run](${url}))`;
  // A link leaves too little room for the words: the words matter more than the link, which the
  // runs section shows anyway.
  const withLink = linked !== null && limit - utf8Bytes(prefix) - utf8Bytes(linked) >= 40;
  const plain = line(withLink ? linked : null);
  return utf8Bytes(plain) <= limit ? plain : cutBytes(plain, limit);
}

/** A task id as the board writes it: `tNN`, which a brief link may name. */
const TASK_ID = /^t\d{2,3}$/;

/**
 * One run's line in the runs section: what runs, on which task, and where it is now. A task's id
 * links its brief on the board page, so the line names both the task and its run.
 */
function runLine(run: StatusRun, input: StatusSectionInput): string {
  const url = websiteLink(input.website, runPath(run.agent, run.runId));
  const who =
    url === null ? `${neutralize(run.agent)} run` : `[${neutralize(run.agent)} run](${url})`;
  const brief =
    input.owner.kind !== "issue" ||
    input.website === null ||
    run.task === null ||
    !TASK_ID.test(run.task)
      ? null
      : websiteLink(input.website, briefPath(input.owner.repo, input.owner.number, run.task));
  const id = run.task === null ? null : inlineCode(run.task);
  const task = id === null ? "" : `${brief === null ? id : `[${id}](${brief})`} `;
  const state = run.ended
    ? `ended ${clock(run.at)}`
    : run.phase === "started"
      ? `started ${clock(run.startedAt)}`
      : neutralize(phaseText(run));
  return `- ${task}${who} ${state}.`;
}

/** One boundary's line in the history: what a run did, when, and where its page is. */
function historyLine(boundary: StatusBoundary, website: string | null): string {
  const url = websiteLink(website, runPath(boundary.agent, boundary.runId));
  const agent = neutralize(boundary.agent);
  const who = url === null ? `${agent} run` : `[${agent} run](${url})`;
  const task = boundary.task === null ? "" : `${inlineCode(boundary.task)} `;
  const what =
    boundary.kind === "started"
      ? "started"
      : boundary.kind === "ended"
        ? "ended"
        : `moved to ${inlineCode(boundary.phase)}`;
  return `- ${clock(boundary.at)} ${task}${who} ${what}.`;
}

/**
 * One plan run's line in the Planning section: its run page, the board revision it wrote and what
 * it did. The result is the run's own recorded words, so it goes through `neutralize()`; the
 * revision is a short commit link, never a `Board revision:` line, so the comment's shown revision
 * is still the board's own.
 */
function planningLine(run: StatusRun, input: StatusSectionInput): string {
  const url = websiteLink(input.website, runPath(run.agent, run.runId));
  const who =
    url === null ? `${neutralize(run.agent)} run` : `[${neutralize(run.agent)} run](${url})`;
  const did = neutralize(run.result ?? "", { comment: true });
  const wrote = run.revision === null ? null : revisionLink(input.owner.repo, run.revision);
  return wrote === null ? `- ${who}: ${did}` : `- ${who} wrote ${wrote}: ${did}`;
}

/** A re-plan's reason, on a Plan changes line: the planner's words, escaped, on the one line. */
function changeReason(reason: string | undefined): string {
  return reason === undefined ? "" : `: ${inline(reason)}`;
}

/**
 * The Plan changes section's lines: what the board's last re-plan changed, each added, dropped or
 * changed task with the planner's reason for it. A changed task names the fields that differ; the
 * board comment shows the same list without the reasons, which are the planner's own words.
 */
function changeSectionLines(changes: BoardChanges): string[] {
  const lines: string[] = [];
  if (changes.summary) lines.push("- the summary changed");
  for (const task of changes.tasks) {
    lines.push(
      `- ${inlineCode(task.id)} changed (${task.fields.map((field) => neutralize(field)).join(", ")})${changeReason(task.reason)}`,
    );
  }
  for (const task of changes.added) {
    lines.push(`- ${inlineCode(task.id)} added: ${inline(task.title)}${changeReason(task.reason)}`);
  }
  for (const task of changes.dropped) {
    lines.push(
      `- ${inlineCode(task.id)} dropped: ${inline(task.title)}${changeReason(task.reason)}`,
    );
  }
  for (const question of changes.questions) {
    lines.push(
      `- ${inlineCode(question.id)} no longer names ${question.removed.map((id) => inlineCode(id)).join(", ")}`,
    );
  }
  return lines;
}

/** A run's page as a markdown link, or the words naming it when the deployment sets no website. */
function runLink(input: StatusSectionInput, agent: string, runId: string, words: string): string {
  const url = websiteLink(input.website, runPath(agent, runId));
  const text = neutralize(words);
  return url === null ? text : `[${text}](${url})`;
}

/** A URL a run recorded as its page, when it is an `https` one: never another scheme. */
function pageLink(url: string | null): string | null {
  return url !== null && url.startsWith("https://") ? url : null;
}

/**
 * The newest build run that named the issue and task it built: the pull request's Built from run,
 * never a fix round of the same task. Null until a build run records them (t04), since no other run
 * knows the board a pull request belongs to.
 */
function builtFromRun(state: StatusState): StatusRun | null {
  return (
    state.runs.findLast(
      (run) =>
        run.agent === "build" && run.issue !== null && run.task !== null && run.round === null,
    ) ?? null
  );
}

/**
 * The Built from section's line: the issue and task the pull request was built from, the task's
 * brief on that repository's board page, and the build run's page. No line until a build run
 * recorded the issue and the task.
 */
function builtFromLines(input: StatusSectionInput): string[] {
  const run = builtFromRun(input.state);
  if (run === null || run.issue === null || run.task === null) return [];
  const brief = websiteLink(input.website, briefPath(input.owner.repo, run.issue, run.task));
  const task = brief === null ? inlineCode(run.task) : `[${inlineCode(run.task)}](${brief})`;
  return [
    `- Built from #${run.issue} ${task}, ${runLink(input, "build", run.runId, "build run")}.`,
  ];
}

/**
 * The Reviews section's lines, newest first: one per review run that posted a verdict, with its run
 * page, the verdict, and the pull request review it posted — which stays a review, its findings
 * inline.
 */
function reviewLines(input: StatusSectionInput): string[] {
  return input.state.runs
    .filter((run) => run.agent === "review" && run.verdict !== null)
    .toReversed()
    .map((run) => {
      const page = pageLink(run.review);
      const review = page === null ? "" : ` ([review](${page}))`;
      const verdict = neutralize(run.verdict ?? "", { comment: true });
      return `- ${runLink(input, "review", run.runId, "review run")}: ${verdict}${review}.`;
    });
}

/**
 * The Rebuilds section's lines, newest first: one per fix round, naming the round's build run and
 * why the round ran, as the issue's Rebuilds line does. The run keeps its round and its why
 * (`StatusRun.round`), so a round that ended is still a round the pull request was rebuilt by.
 */
function rebuildLines(input: StatusSectionInput): string[] {
  return input.state.runs
    .filter((run) => run.agent === "build" && run.round !== null)
    .toReversed()
    .map((run) => {
      const link = runLink(input, "build", run.runId, `Fix round ${run.round}`);
      return `- ${link}${rebuildWhy(input.owner.repo, run)}.`;
    });
}

/**
 * Why a fix round ran, after the line's link: the factory's own words for a review's findings, a
 * conflict or a retry (`StatusEvent.why`), and, for a writer's round, the `/fix` comment the
 * round answers, linking it and its author through `inlineCode()` (`StatusEvent.fix`). Both go
 * through `neutralize()` where they are data.
 */
function rebuildWhy(repo: string, run: StatusRun): string {
  const fix = run.fix ?? null;
  if (fix !== null) {
    const url = `https://github.com/${repo}/pull/${fix.pr}#issuecomment-${fix.comment}`;
    return `: a writer's \`/fix\` by [${inlineCode(fix.by)}](${url})`;
  }
  return run.why === null ? "" : `: ${neutralize(run.why, { comment: true })}`;
}

/**
 * The Rebase and merge section's lines, newest first: one per rebase run, with its page and its
 * result, and one per merge step a review run made, with its page and what GitHub reported.
 */
function rebaseLines(input: StatusSectionInput): string[] {
  const lines: string[] = [];
  for (const run of input.state.runs.toReversed()) {
    if (run.agent === "rebase") {
      const result = run.result === null ? null : neutralize(run.result, { comment: true });
      const link = runLink(input, "rebase", run.runId, "rebase run");
      lines.push(result === null ? `- ${link}.` : `- ${link}: ${result}.`);
    } else if (run.agent === "review" && run.merge !== null) {
      const link = runLink(input, "review", run.runId, "review run");
      lines.push(`- Merge (${link}): ${neutralize(run.merge, { comment: true })}.`);
    }
  }
  return lines;
}

/**
 * The owner's sections, in the order the room is given to them. An issue's comment shows the
 * Planning section (what each plan, answer or tasks run did), the Plan changes the board's last
 * re-plan made, each task's latest run, then the newest history; a pull request's shows what it
 * was built from, its reviews, its fix rounds and its rebase and merge runs, and no board. Each
 * section holds at most `MAX_SHOWN_SECTION_LINES` of its lines (`fitSections()`), and counts the
 * rest in a line of its own.
 */
function statusSections(input: StatusSectionInput): StatusSection[] {
  if (input.owner.kind === "pull-request") {
    return [
      { heading: "#### Built from", noun: "lines", lines: builtFromLines(input) },
      { heading: "#### Reviews", noun: "reviews", lines: reviewLines(input) },
      { heading: "#### Rebuilds", noun: "rebuilds", lines: rebuildLines(input) },
      { heading: "#### Rebase and merge", noun: "lines", lines: rebaseLines(input) },
    ];
  }
  const changes = input.changes ?? null;
  return [
    {
      heading: "#### Planning",
      noun: "plan runs",
      lines: planningRuns(input.state).map((run) => planningLine(run, input)),
    },
    {
      heading: "#### Plan changes",
      noun: "changes",
      lines: changes === null ? [] : changeSectionLines(changes),
    },
    {
      heading: "#### Runs",
      noun: "runs",
      lines: latestRuns(input.state).map((run) => runLine(run, input)),
    },
    // The fix rounds of the issue's tasks, as the builds comment showed them: one line per round,
    // with why it ran.
    { heading: "#### Rebuilds", noun: "rebuilds", lines: rebuildLines(input) },
    {
      heading: "#### History",
      noun: "boundaries",
      lines: input.state.history
        .toReversed()
        .map((boundary) => historyLine(boundary, input.website)),
    },
  ];
}

/**
 * The sections' lines that `room` UTF-8 bytes hold, in their order: a section shows its heading,
 * then as many of its lines as fit, at most `MAX_SHOWN_SECTION_LINES`, then a line counting the
 * rest; a section that holds none of its lines gives way whole. The room is charged each line's own
 * bytes plus the newline that follows it, so the lines join the comment without growing it.
 */
function fitSections(sections: readonly StatusSection[], room: number): SectionFit {
  const lines: string[] = [];
  let count = 0;
  let used = 0;
  for (const section of sections) {
    if (section.lines.length === 0) continue;
    const head = lines.length === 0 ? [section.heading, ""] : ["", section.heading, ""];
    const most = Math.min(MAX_SHOWN_SECTION_LINES, section.lines.length);
    // A section shows nothing rather than a heading alone: its lines are counted by the count line.
    for (let shown = most; shown >= 1; shown--) {
      const more = section.lines.length - shown;
      const block = [
        ...head,
        ...section.lines.slice(0, shown),
        ...(more === 0 ? [] : [`- ${more} more ${section.noun}.`]),
      ];
      const bytes = block.reduce((sum, line) => sum + utf8Bytes(line) + 1, 0);
      if (used + bytes > room) continue;
      lines.push(...block);
      used += bytes;
      count += shown;
      break;
    }
  }
  return { lines, count };
}

/**
 * The count line, which always shows: how many of the owner's lines the comment left out, and the
 * page to look at instead. Fixed words but for the count and the link; a page URL too long for
 * `COUNT_LINE_MAX_BYTES` is named without a link, so the line never grows past it.
 */
function countLine(left: number, input: StatusSectionInput): string {
  const where = boardUrl(input.owner, input.website, input.sha);
  const words = (place: string): string => {
    if (left === 0) return `- Nothing is left out${place}.`;
    const noun = left === 1 ? "line is" : "lines are";
    return `- ${left} ${noun} left out${place}.`;
  };
  if (where === null) return words("");
  const line = words(`; see the ${where.link}`);
  return utf8Bytes(line) <= COUNT_LINE_MAX_BYTES ? line : words("");
}

/** The whole comment: the two always-shown lines around the sections, above the board's own. */
function joinComment(
  now: string,
  sections: readonly string[],
  count: string,
  board: string,
): string {
  return [now, "", ...sections, "", count, "", board].join("\n");
}

/**
 * The board's own comment (`renderStatus()`) with the owner's sections above it. The sections take
 * the room the board comment leaves inside `MAX_STATUS_BYTES`, so the board never gives way to
 * them, and the two always-shown lines take at most `ALWAYS_LINES_MAX_BYTES` of it.
 */
export function renderStatusComment(input: StatusCommentInput): string {
  return composeStatusComment(
    { ...input, changes: input.status.board.what_changed ?? null },
    renderStatus(input.status),
  );
}

/**
 * `board`, the board's own comment, with the owner's sections above it. The count line's number
 * depends on the room, and the room on the line's length, so the sections are fitted again until
 * the line that counted them is the line they were fitted with. A board comment over its own
 * budget leaves no room, and then only the two always-shown lines stay.
 */
export function composeStatusComment(input: StatusSectionInput, board: string): string {
  const sections = statusSections(input);
  const total = sections.reduce((sum, section) => sum + section.lines.length, 0);
  let count = countLine(total, input);
  let body = "";
  for (let pass = 0; pass < 3; pass++) {
    const now = nowLine(input, ALWAYS_LINES_MAX_BYTES - utf8Bytes(count));
    const room = Math.max(
      0,
      MAX_STATUS_BYTES - utf8Bytes(board) - utf8Bytes(now) - utf8Bytes(count) - LINES_OVERHEAD,
    );
    const fit = fitSections(sections, room);
    const next = countLine(total - fit.count, input);
    body = joinComment(now, fit.lines, next, board);
    if (next === count) return body;
    count = next;
  }
  if (utf8Bytes(body) <= MAX_STATUS_BYTES) return body;
  // Only a board comment past `STATUS_BUDGET`, which `renderStatus()` never makes, gets here: every
  // section gives way, so the render is the two always-shown lines and the board.
  const floor = countLine(total, input);
  return joinComment(nowLine(input, ALWAYS_LINES_MAX_BYTES - utf8Bytes(floor)), [], floor, board);
}
