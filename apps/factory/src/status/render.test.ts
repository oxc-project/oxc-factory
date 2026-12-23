import { describe, expect, it } from "vite-plus/test";
import { neutralize } from "../markdown.ts";
import type { Board } from "../plan/board.ts";
import {
  COMMENT_MARGIN,
  MAX_STATUS_BYTES,
  STATUS_BUDGET,
  type StatusInput,
} from "../plan/report.ts";
import {
  EMPTY_STATUS,
  MAX_STATUS_HISTORY,
  applyEvent,
  type StatusEvent,
  type StatusState,
} from "./events.ts";
import type { BoardChanges } from "../plan/board.ts";
import { MAX_TASKS } from "../plan/board.ts";
import {
  ALWAYS_LINES_MAX_BYTES,
  MAX_SHOWN_SECTION_LINES,
  composeStatusComment,
  nowFromState,
  phaseText,
  pullNow,
  renderStatusComment,
  type StatusCommentInput,
  type StatusSectionInput,
} from "./render.ts";

const REPO = "oxc-project/oxc-factory";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const WEBSITE = "https://factory.example";

function board(overrides: Partial<Board> = {}): Board {
  return {
    version: 1,
    repo: REPO,
    issue: 42,
    direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
    base_sha: "b".repeat(40),
    plan_run: "plan-42-x",
    planned_at: "2026-12-04T00:00:00Z",
    summary: "Build the status module.",
    questions: [],
    answers: [],
    out_of_scope: [],
    replan: false,
    answers_read_through: 0,
    tasks: [
      {
        id: "t01",
        title: "First",
        depends_on: [],
        files: ["apps/factory/src/status/"],
        brief: "Do it.",
        done: ["`vp run ready` passes"],
        size: "S",
        build: "factory",
        merge: "person",
      },
      {
        id: "t02",
        title: "Second",
        depends_on: ["t01"],
        files: ["apps/factory/src/status/"],
        brief: "Then it.",
        done: ["it works"],
        size: "S",
        build: "factory",
        merge: "person",
      },
    ],
    ...overrides,
  };
}

function status(overrides: Partial<StatusInput> = {}): StatusInput {
  return {
    repo: REPO,
    board: board(),
    sha: SHA,
    branch: "factory/plan-42",
    approval: null,
    ...overrides,
  };
}

/** One run boundary, as an agent tells the owner about it. */
function event(overrides: Partial<StatusEvent> = {}): StatusEvent {
  return {
    runId: "build-42-t01-a1",
    agent: "build",
    kind: "started",
    task: "t01",
    at: "2026-12-04T09:03:00Z",
    ...overrides,
  };
}

/** A state with one started run per task, then `boundaries` older ones of the same task. */
function stateWithTasks(tasks: readonly string[], boundaries = 0): StatusState {
  let state = EMPTY_STATUS;
  for (const [index, task] of tasks.entries()) {
    state = applyEvent(
      state,
      event({ runId: `build-42-${task}-a1`, task, at: `2026-12-04T09:${10 + index}:00Z` }),
    );
  }
  for (let index = 0; index < boundaries; index++) {
    state = applyEvent(
      state,
      event({
        runId: `build-42-t01-a${index + 2}`,
        task: "t01",
        kind: "ended",
        at: `2026-12-04T10:${String(index).padStart(2, "0")}:00Z`,
      }),
    );
  }
  return state;
}

function sections(overrides: Partial<StatusSectionInput> = {}): StatusSectionInput {
  return {
    owner: { kind: "issue", repo: REPO, number: 42 },
    state: stateWithTasks(["t01", "t02"]),
    website: WEBSITE,
    sha: SHA,
    ...overrides,
  };
}

/** The whole comment\x27s input: the sections\x27, and the board they are rendered above. */
function commentInput(overrides: Partial<StatusCommentInput> = {}): StatusCommentInput {
  return { ...sections(), status: status(), ...overrides };
}

/** The Now line and the count line of a rendered comment, which always show. */
function alwaysLines(body: string): { now: string; count: string } {
  const lines = body.split("\n");
  const count = lines.find((line) => line.includes("left out"));
  if (count === undefined) throw new Error(`no count line in:\n${body}`);
  return { now: lines[0]!, count };
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

describe("renderStatusComment", () => {
  it("puts the owner's sections above the board's own comment, which it does not change", () => {
    const body = renderStatusComment(commentInput());
    expect(body.startsWith("**Now:** ")).toBe(true);
    expect(body).toContain("### Plan");
    expect(body).toContain(`Board revision: \`${SHA}\`.`);
  });

  it("says nothing is running when no run is", () => {
    const body = composeStatusComment(sections({ state: EMPTY_STATUS }), "board");
    expect(nowFromState(EMPTY_STATUS)).toEqual({ text: "Nothing is running." });
    expect(alwaysLines(body).now).toBe("**Now:** Nothing is running.");
    expect(alwaysLines(body).count).toBe(
      `- Nothing is left out; see the [board page](${WEBSITE}/plans/${REPO}/42).`,
    );
  });

  it("names the run that has not ended on the Now line", () => {
    const body = composeStatusComment(sections({ state: stateWithTasks(["t01"]) }), "board");
    const { now } = alwaysLines(body);
    expect(now).toBe(
      `**Now:** The build run for t01 is going. ([run](${WEBSITE}/agents/build/runs/build-42-t01-a1))`,
    );
  });

  it("says where a build run is, with its turn and its phase's limit, on the Now line and its row", () => {
    let state = applyEvent(
      EMPTY_STATUS,
      event({ kind: "phase", phase: "implementing", at: "2026-12-04T09:23:00Z" }),
    );
    // A turn event moves the line on, and keeps when the phase started.
    state = applyEvent(
      state,
      event({
        kind: "phase",
        phase: "implementing",
        turn: 2,
        turns: 3,
        limitAt: "2026-12-04T11:23:00Z",
        at: "2026-12-04T10:01:00Z",
      }),
    );
    const body = composeStatusComment(sections({ state }), "board");
    // The phase's own start, its turn and its limit: a long phase never reads as stuck.
    const line = `implementing since 2026-12-04 09:23 UTC (turn 2 of 3); limit 2026-12-04 11:23 UTC`;
    expect(alwaysLines(body).now).toBe(
      `**Now:** The build run for t01: ${line}. ([run](${WEBSITE}/agents/build/runs/build-42-t01-a1))`,
    );
    // The Building row says the same, and links the run page.
    expect(body).toContain(
      `- [\`t01\`](${WEBSITE}/plans/${REPO}/42#t01) [build run](${WEBSITE}/agents/build/runs/build-42-t01-a1) ${line}.`,
    );
    expect(phaseText(state.runs[0]!)).toBe(line);
  });

  it("shows the same phase text on a pull request's Now line as on the board's", () => {
    let state = applyEvent(
      EMPTY_STATUS,
      event({ kind: "phase", phase: "implementing", round: 1, at: "2026-12-04T09:23:00Z" }),
    );
    state = applyEvent(
      state,
      event({
        kind: "phase",
        phase: "implementing",
        round: 1,
        turn: 2,
        turns: 3,
        limitAt: "2026-12-04T11:23:00Z",
        at: "2026-12-04T10:01:00Z",
      }),
    );
    const phase = phaseText(state.runs[0]!);
    expect(phase).toBe(
      `implementing since 2026-12-04 09:23 UTC (turn 2 of 3); limit 2026-12-04 11:23 UTC`,
    );
    // The pull request's Now line and the board's say the phase in the same words.
    expect(pullNow(state).text).toBe(`Fix round 1 running: ${phase}.`);
    expect(nowFromState(state).text).toContain(phase);
  });
  it("shows a writer's /fix rebuild on the issue's comment, linking the comment and its author", () => {
    let state = applyEvent(EMPTY_STATUS, event({ kind: "started", at: "2026-12-04T08:00:00Z" }));
    state = applyEvent(
      state,
      event({
        runId: "build-42-t01-a1-f1",
        kind: "phase",
        phase: "preparing",
        round: 1,
        why: "a writer's \`/fix\`",
        fix: { pr: 7, comment: 900, by: "maintainer" },
        at: "2026-12-04T09:00:00Z",
      }),
    );
    const body = composeStatusComment(sections({ state }), "board");
    expect(body).toContain("#### Rebuilds");
    // The comment and its author, both through the factory's own escaping.
    expect(body).toContain(
      `- [${neutralize("Fix round 1")}](${WEBSITE}/agents/build/runs/build-42-t01-a1-f1): a writer's \`/fix\` by [\`maintainer\`](https://github.com/${REPO}/pull/7#issuecomment-900).`,
    );
  });
  it("shows each task's latest run first, then the newest history, five each with a count", () => {
    const body = composeStatusComment(
      sections({ state: stateWithTasks(["t01", "t02", "t03", "t04", "t05", "t06", "t07"], 8) }),
      "board",
    );
    expect(body).toContain("#### Runs");
    expect(body).toContain("#### History");
    const runs = body
      .split("\n")
      .filter((line) => line.startsWith("- ") && line.includes("/agents/build/runs/"));
    // Five run lines and five history lines at most; the counts say what is left out.
    expect(runs.length).toBe(MAX_SHOWN_SECTION_LINES * 2);
    expect(body).toContain("- 2 more runs.");
    expect(body).toContain("- 10 more boundaries.");
    // The runs come before the history.
    expect(body.indexOf("#### Runs")).toBeLessThan(body.indexOf("#### History"));
  });

  it("gives the room to the runs before the history", () => {
    const events = stateWithTasks(["t01", "t02", "t03", "t04", "t05"], 8);
    const tight = composeStatusComment(
      sections({ state: events }),
      "x".repeat(MAX_STATUS_BYTES - 1_000),
    );
    expect(tight).toContain("#### Runs");
    expect(tight).not.toContain("#### History");
    expect(alwaysLines(tight).count).toContain("left out");
  });

  it("shows only the two always lines when the board comment leaves no room", () => {
    const body = composeStatusComment(
      sections({ state: stateWithTasks(["t01", "t02", "t03"], 4) }),
      "x".repeat(MAX_STATUS_BYTES - 300),
    );
    expect(body).not.toContain("#### Runs");
    expect(body).not.toContain("#### History");
    expect(alwaysLines(body).count).toBe(
      `- 10 lines are left out; see the [board page](${WEBSITE}/plans/${REPO}/42).`,
    );
  });

  it("keeps the two always lines within 600 bytes, cutting the text and the link", () => {
    const now = {
      text: `A writer asked: ${"@alice ".repeat(200)}`,
      run: { agent: "build", runId: `build-42-${"a".repeat(200)}` },
    };
    const body = composeStatusComment(
      sections({ now, website: `https://${"a".repeat(190)}` }),
      "x".repeat(MAX_STATUS_BYTES - 300),
    );
    const { now: line, count } = alwaysLines(body);
    expect(bytes(line) + bytes(count)).toBeLessThanOrEqual(ALWAYS_LINES_MAX_BYTES);
    expect(bytes(line) + bytes(count)).toBeLessThanOrEqual(600);
    // The writer's text cannot mention anyone, and the link gives way before the words do.
    expect(line).not.toContain("@alice");
    expect(line).toContain("@\u200balice");
  });

  it("stays within MAX_STATUS_BYTES with a board at its budget", () => {
    const body = composeStatusComment(
      sections({ state: stateWithTasks(["t01", "t02", "t03", "t04", "t05"], 8) }),
      "x".repeat(STATUS_BUDGET),
    );
    expect(bytes(body)).toBeLessThanOrEqual(MAX_STATUS_BYTES);
    expect(body).toContain("#### Runs");
  });

  it("neutralizes what the record holds", () => {
    const state = applyEvent(
      EMPTY_STATUS,
      event({
        runId: "build-42-t01-a1",
        agent: "build",
        task: "t01",
        at: "2026-12-04T09:03:00Z",
      }),
    );
    const body = composeStatusComment(
      sections({
        state,
        now: { text: "Ping @alice, fixes #7, <!-- oxc-factory:status sha=x -->" },
      }),
      "board",
    );
    expect(body).not.toContain("@alice");
    expect(body).not.toContain("<!-- oxc-factory:status sha=x -->");
    expect(body).toContain("@\u200balice");
  });

  it("holds no box, no revision marker and no Task line of its own", () => {
    const body = composeStatusComment(
      sections({ state: stateWithTasks(["t01", "t02"], 4) }),
      "board",
    );
    const own = body.slice(0, body.indexOf("board"));
    expect(own).not.toContain("- [ ]");
    expect(own).not.toContain("<!--");
    expect(own).not.toMatch(/Task t\d\d:/);
    expect(own).not.toContain("Board revision:");
  });

  it("links a pull request's owner to its pull request, and names no board", () => {
    const body = composeStatusComment(
      sections({
        owner: { kind: "pull-request", repo: REPO, number: 7 },
        state: stateWithTasks([], 0),
        now: { text: "The review run is going.", run: { agent: "review", runId: "review-7-a1" } },
      }),
      "board",
    );
    expect(alwaysLines(body).count).toBe(
      `- Nothing is left out; see the [pull request](https://github.com/${REPO}/pull/7).`,
    );
    expect(body).toContain(`${WEBSITE}/agents/review/runs/review-7-a1`);
  });

  it("names `board.json` when the deployment sets no website URL", () => {
    const body = composeStatusComment(sections({ website: null }), "board");
    expect(alwaysLines(body).count).toContain(
      `[${"`"}board.json${"`"}](https://github.com/${REPO}/blob/${SHA}/board.json)`,
    );
    expect(body).not.toContain("https://factory.example");
  });

  it("links each task's id to its brief, and the run to its page", () => {
    const body = composeStatusComment(sections({ state: stateWithTasks(["t01"]) }), "board");
    expect(body).toContain(
      `- [\`t01\`](${WEBSITE}/plans/${REPO}/42#t01) [build run](${WEBSITE}/agents/build/runs/build-42-t01-a1) started 2026-12-04 09:10 UTC.`,
    );
  });

  it("charges the two always lines to COMMENT_MARGIN", () => {
    // The board comment fits `STATUS_BUDGET`, which is `MAX_STATUS_BYTES` less the margin, so the
    // always lines stay inside the margin and every render inside the limit.
    expect(ALWAYS_LINES_MAX_BYTES).toBe(600);
    expect(MAX_STATUS_BYTES - STATUS_BUDGET).toBe(COMMENT_MARGIN);
    expect(STATUS_BUDGET + ALWAYS_LINES_MAX_BYTES).toBeLessThanOrEqual(MAX_STATUS_BYTES);
  });
});

describe("the Planning and Plan changes sections", () => {
  /** A plan run that ended, with the revision it wrote and what it did. */
  function planRun(result: string, at = "2026-12-04T09:30:00Z"): StatusState {
    return applyEvent(EMPTY_STATUS, {
      runId: "plan-42-a1",
      agent: "plan",
      kind: "ended",
      revision: SHA,
      result,
      at,
    });
  }

  it("gives each plan run its page, the board revision it wrote and what it did", () => {
    const body = composeStatusComment(
      sections({ state: planRun("published the board for approval") }),
      "board",
    );
    expect(body).toContain("#### Planning");
    expect(body).toContain(
      `- [plan run](${WEBSITE}/agents/plan/runs/plan-42-a1) wrote [\`${SHA.slice(0, 7)}\`](https://github.com/${REPO}/commit/${SHA}): published the board for approval`,
    );
    // A short commit link, never a `Board revision:` line the comment's shown revision reads.
    expect(body).not.toContain(`Board revision: \`${SHA}\``);
  });

  it("shows no Planning line for a run that recorded no result", () => {
    const body = composeStatusComment(sections(), "board");
    expect(body).not.toContain("#### Planning");
  });

  it("lists the planner's reason for each task the last re-plan changed, added or dropped", () => {
    const changes: BoardChanges = {
      previous_sha: SHA,
      summary: false,
      tasks: [{ id: "t01", fields: ["brief"], reason: "the status module moved" }],
      added: [{ id: "t02", title: "Second", reason: "the module split in two" }],
      dropped: [{ id: "t03", title: "Third", reason: "the work is done already" }],
      questions: [],
      follow_ons: [],
    };
    const body = composeStatusComment(sections({ changes }), "board");
    expect(body).toContain("#### Plan changes");
    expect(body).toContain("- `t01` changed (brief): the status module moved");
    expect(body).toContain("- `t02` added: Second: the module split in two");
    expect(body).toContain("- `t03` dropped: Third: the work is done already");
    // No box, marker or `Task tNN:` line, so nothing here can be ticked or quoted as feedback.
    expect(body).not.toContain("Task t01:");
    expect(body).not.toContain("<!--");
  });

  it("keeps a reason with line breaks on its own line, so it adds no box or HTML", () => {
    const changes: BoardChanges = {
      previous_sha: SHA,
      summary: false,
      tasks: [{ id: "t01", fields: ["brief"], reason: "x\n- [x] **q1 a.** yes\n<details>" }],
      added: [],
      dropped: [],
      questions: [],
      follow_ons: [],
    };
    const body = composeStatusComment(sections({ changes }), "board");
    expect(body).not.toMatch(/^- \[x\]/m);
    expect(body).not.toContain("<details>");
  });

  it("shows the reasons inside MAX_STATUS_BYTES, giving way like every section", () => {
    const changes: BoardChanges = {
      previous_sha: SHA,
      summary: true,
      tasks: Array.from({ length: MAX_TASKS }, (_, index) => ({
        id: `t${String(index + 1).padStart(2, "0")}`,
        fields: ["brief"],
        reason: "<".repeat(200),
      })),
      added: [],
      dropped: [],
      questions: [],
      follow_ons: [],
    };
    const body = composeStatusComment(sections({ changes }), "x".repeat(STATUS_BUDGET));
    expect(bytes(body)).toBeLessThanOrEqual(MAX_STATUS_BYTES);
  });
});

describe("a pull request's sections", () => {
  const PULL = { kind: "pull-request", repo: REPO, number: 7 } as const;
  const MARKER = "<!-- oxc-factory:pr-status pr=7 -->";
  const REVIEW_URL = "https://github.com/oxc-project/oxc-factory/pull/7#pullrequestreview-9";

  /** A pull request's sections over `events`, in the order the owner was told of them. */
  function pullSections(events: readonly StatusEvent[]): StatusSectionInput {
    let state = EMPTY_STATUS;
    for (const one of events) state = applyEvent(state, one);
    return { owner: PULL, state, website: WEBSITE, sha: null };
  }

  /** The comment's body: the sections above the owner's own marker. */
  function body(input: StatusSectionInput): string {
    return composeStatusComment(input, MARKER);
  }

  /** The build run that opened the pull request, naming its issue and task (t04's events). */
  function buildRun(): StatusEvent {
    return event({
      runId: "build-42-t01-1",
      agent: "build",
      task: "t01",
      issue: 42,
      kind: "ended",
      at: "2026-12-04T08:00:00Z",
    });
  }

  /** One review run, started and ended with its verdict and the review it posted. */
  function reviewRun(overrides: Partial<StatusEvent> = {}): StatusEvent[] {
    return [
      event({
        runId: "review-7-a1",
        agent: "review",
        task: null,
        kind: "started",
        at: "2026-12-04T09:00:00Z",
      }),
      event({
        runId: "review-7-a1",
        agent: "review",
        task: null,
        kind: "ended",
        verdict: "approved",
        review: REVIEW_URL,
        merge: "merged",
        at: "2026-12-04T09:30:00Z",
        ...overrides,
      }),
    ];
  }

  it("has no board and no board sections, only its own marker", () => {
    const text = body(pullSections([buildRun(), ...reviewRun()]));
    expect(text).not.toContain("### Plan");
    expect(text).not.toContain("#### Planning");
    expect(text).not.toContain("#### Runs");
    expect(text).not.toContain("#### History");
    expect(text).toContain("#### Built from");
    expect(text).toContain("#### Reviews");
    // A section that holds none of its lines gives way whole.
    expect(text).not.toContain("#### Rebuilds");
    expect(text).toContain("#### Rebase and merge");
    expect(text.endsWith(MARKER)).toBe(true);
    // The count line links the pull request, which has no board page.
    expect(text).toContain(
      `- Nothing is left out; see the [pull request](https://github.com/${REPO}/pull/7).`,
    );
  });

  it("shows the build run a pull request was built from, with its task's brief link", () => {
    const text = body(
      pullSections([
        event({
          runId: "build-42-t01-1",
          agent: "build",
          task: "t01",
          issue: 42,
          kind: "ended",
          at: "2026-12-04T09:00:00Z",
        }),
        ...reviewRun(),
      ]),
    );
    expect(text).toContain("#### Built from");
    expect(text).toContain(
      `- Built from #42 [\`t01\`](${WEBSITE}/plans/${REPO}/42#t01), [build run](${WEBSITE}/agents/build/runs/build-42-t01-1).`,
    );
  });

  it("shows no Built from line until a build run records the issue and the task", () => {
    const text = body(
      pullSections([
        event({ runId: "build-42-t01-1", agent: "build", task: "t01" }),
        ...reviewRun(),
      ]),
    );
    expect(text).not.toContain("#### Built from");
    expect(text).not.toContain("Built from #");
  });

  it("shows a review's run page, its verdict and the review it posted", () => {
    const text = body(pullSections(reviewRun()));
    expect(text).toContain(
      `- [review run](${WEBSITE}/agents/review/runs/review-7-a1): approved ([review](${REVIEW_URL})).`,
    );
  });

  it("shows a fix round's build run and why it ran, through neutralize()", () => {
    const text = body(
      pullSections([
        ...reviewRun(),
        event({
          runId: "build-42-t01-1-fix-1",
          agent: "build",
          task: "t01",
          issue: 42,
          kind: "phase",
          phase: "fix round 1",
          why: "the review's findings, see [here](https://example.test) @maintainer",
          at: "2026-12-04T10:00:00Z",
        }),
      ]),
    );
    expect(text).toContain("#### Rebuilds");
    const why = "the review's findings, see [here](https://example.test) @maintainer";
    expect(text).toContain(
      `- [${neutralize("Fix round 1")}](${WEBSITE}/agents/build/runs/build-42-t01-1-fix-1): ${neutralize(why, { comment: true })}`,
    );
    // The why cannot mention anyone or render a link of its own.
    expect(text).not.toContain("@maintainer");
  });

  it("keeps a fix round's line after the round ended, and names the build that opened it", () => {
    const text = body(
      pullSections([
        event({
          runId: "build-42-t01-1",
          agent: "build",
          task: "t01",
          issue: 42,
          kind: "ended",
          at: "2026-12-04T08:00:00Z",
        }),
        event({
          runId: "build-42-t01-1-fix-1",
          agent: "build",
          task: "t01",
          issue: 42,
          kind: "phase",
          phase: "fix round 1",
          why: "a writer's `/fix`",
          at: "2026-12-04T09:00:00Z",
        }),
        event({
          runId: "build-42-t01-1-fix-1",
          agent: "build",
          task: "t01",
          issue: 42,
          kind: "ended",
          at: "2026-12-04T09:30:00Z",
        }),
      ]),
    );
    // Built from the build that opened the pull request, never the round that rebuilt it.
    expect(text).toContain(
      `- Built from #42 [\`t01\`](${WEBSITE}/plans/${REPO}/42#t01), [build run](${WEBSITE}/agents/build/runs/build-42-t01-1).`,
    );
    expect(text).toContain(
      `- [${neutralize("Fix round 1")}](${WEBSITE}/agents/build/runs/build-42-t01-1-fix-1): ${neutralize("a writer's `/fix`", { comment: true })}`,
    );
    // The round ended, so nothing is running.
    expect(alwaysLines(text).now).toBe("**Now:** Nothing is running.");
  });

  it("keeps the rounds and the first build after their boundaries left the history", () => {
    const events = [
      buildRun(),
      event({
        runId: "build-42-t01-1-fix-1",
        agent: "build",
        task: "t01",
        issue: 42,
        kind: "phase",
        phase: "fix round 1",
        why: "a conflict",
        at: "2026-12-04T09:00:00Z",
      }),
      event({
        runId: "build-42-t01-1-fix-1",
        agent: "build",
        task: "t01",
        issue: 42,
        kind: "ended",
        at: "2026-12-04T09:30:00Z",
      }),
    ];
    for (let n = 0; n < MAX_STATUS_HISTORY; n++) {
      events.push(event({ runId: `review-7-b${n}`, agent: "review", task: null, kind: "ended" }));
    }
    const text = body(pullSections(events));
    expect(text).toContain("/agents/build/runs/build-42-t01-1).");
    expect(text).toContain("/agents/build/runs/build-42-t01-1-fix-1): a conflict.");
  });

  it("says Merged while another review still waits, since nothing writes it again", () => {
    const text = body(
      pullSections([
        ...reviewRun(),
        event({
          runId: "review-7-a2",
          agent: "review",
          task: null,
          kind: "phase",
          phase: "Review queued",
          at: "2026-12-04T09:10:00Z",
        }),
      ]),
    );
    expect(alwaysLines(text).now).toContain("**Now:** Merged.");
  });

  it("shows each rebase run and the merge step, with their results", () => {
    const text = body(
      pullSections([
        ...reviewRun(),
        event({
          runId: "rebase-7-a1",
          agent: "rebase",
          task: null,
          kind: "ended",
          result: "rebased",
          at: "2026-12-04T10:00:00Z",
        }),
      ]),
    );
    expect(text).toContain("#### Rebase and merge");
    expect(text).toContain(`- [rebase run](${WEBSITE}/agents/rebase/runs/rebase-7-a1): rebased.`);
    expect(text).toContain(
      `- Merge ([review run](${WEBSITE}/agents/review/runs/review-7-a1)): merged.`,
    );
  });

  it("names the Now line in the factory's own phrases", () => {
    const queued = body(
      pullSections([
        event({
          runId: "review-7-a1",
          agent: "review",
          task: null,
          kind: "phase",
          phase: "Review queued",
        }),
      ]),
    );
    expect(alwaysLines(queued).now).toBe(
      `**Now:** Review queued. ([run](${WEBSITE}/agents/review/runs/review-7-a1))`,
    );

    const inReview = body(
      pullSections([event({ runId: "review-7-a1", agent: "review", task: null, kind: "started" })]),
    );
    expect(alwaysLines(inReview).now).toContain("**Now:** In review.");

    const fixing = body(
      pullSections([
        event({
          runId: "build-42-t01-1-fix-1",
          agent: "build",
          task: "t01",
          issue: 42,
          kind: "phase",
          phase: "fix round 1",
        }),
      ]),
    );
    expect(alwaysLines(fixing).now).toContain(`**Now:** ${neutralize("Fix round 1 running.")}`);

    const waiting = body(
      pullSections([
        event({
          runId: "review-7-a1",
          agent: "review",
          task: null,
          kind: "phase",
          phase: "Waiting for checks to merge",
        }),
      ]),
    );
    expect(alwaysLines(waiting).now).toContain("**Now:** Waiting for checks to merge.");

    const merged = body(pullSections(reviewRun()));
    expect(alwaysLines(merged).now).toBe(
      `**Now:** Merged. ([run](${WEBSITE}/agents/review/runs/review-7-a1))`,
    );
    expect(pullNow(EMPTY_STATUS)).toEqual({ text: "Nothing is running." });
  });

  it("names a run by its name when the deployment sets no website", () => {
    const text = body({ ...pullSections(reviewRun()), website: null });
    expect(text).toContain("- review run: approved ([review](");
    expect(text).not.toContain(`${WEBSITE}/agents/review/runs`);
  });

  it("stays within MAX_STATUS_BYTES with every section full", () => {
    const many = [...reviewRun()];
    for (let round = 1; round <= 8; round++) {
      many.push(
        event({
          runId: `build-42-t01-1-fix-${round}`,
          agent: "build",
          task: "t01",
          issue: 42,
          kind: "phase",
          phase: `fix round ${round}`,
          why: "w".repeat(120),
          at: `2026-12-04T1${round}:00:00Z`,
        }),
      );
    }
    const text = body(pullSections(many));
    expect(bytes(text)).toBeLessThanOrEqual(MAX_STATUS_BYTES);
    expect(text).toContain("more rebuilds.");
  });
});
