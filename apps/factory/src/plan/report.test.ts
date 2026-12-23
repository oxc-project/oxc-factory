import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  boxes,
  hasQuoteAnswer,
  quoteFeedback,
  sameTitle,
  shownRevision,
  tickChanges,
} from "./answers.ts";
import {
  MAX_BOARD_COMMENTS,
  MAX_COMMENT_REASON_CHARS,
  planOutputSchema,
  type Board,
  type BoardChanges,
  type BoardComment,
  type PickAnswer,
  type PlanPick,
  type ReadComment,
  type SettledEntry,
} from "./board.ts";
import { writersComments } from "./direction.ts";
import { askKind } from "./asks.ts";
import { planCommandSha256 } from "./amend-command.ts";
import type { PlannerCause, RefusalNote } from "./report.ts";
import { BOARD_BUDGET_MS } from "./schedule.ts";
import { STATUS_BUDGET } from "./fit.ts";
import { BUMP_HAND_OFF, bumpBoard } from "./implement.ts";
import { initialStatus } from "./status.ts";
import { doneBoxes, doneLabel, shownStatus } from "./webhook.ts";
import {
  MAX_AMEND_IDS,
  MAX_CHANGED_ROWS,
  MAX_SHOWN_AMENDS,
  MAX_SHOWN_COMMENTS,
  MAX_SHOWN_REASON_BYTES,
  MAX_SHOWN_UNREAD,
  unreadComments,
  type UnreadComment,
  amendMarker,
  boardChanges,
  notedAmends,
  renderAmendRefused,
  closingMarker,
  renderClosing,
  failureDetail,
  failureNotice,
  failureSummary,
  noHtml,
  plannerStepOf,
  problemMarker,
  noticesNow,
  onHoldAsk,
  renderAsk,
  renderNotices,
  renderBumpBuilding,
  renderCarryRefused,
  renderImplementing,
  renderPlanInvalid,
  renderPlanReady,
  renderRefused,
  SHOWN_REASON_CHARS,
  SHOWN_TEXT_CHARS,
  renderStatus,
  renderStatusFailed,
  replanRefusalReason,
  runMarker,
  SHOWN_SETTLED_BYTES,
  statusMarker,
} from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const SHA = "0123456789abcdef0123456789abcdef01234567";
/** The run id the status links name, as the owner's state holds it. */
const RUN = "build-42-t01-a1";
const ZWSP = "​";

function board(overrides: Partial<Board> = {}): Board {
  return {
    version: 1,
    repo: REPO,
    issue: 42,
    direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
    base_sha: "b".repeat(40),
    plan_run: "plan-42-x",
    planned_at: "2026-12-04T00:00:00Z",
    summary: "Build the thing. Fixes #7, cc @alice.",
    questions: [
      { id: "q1", text: "Which way?", options: { a: "this", b: "that" }, recommended: "b" },
    ],
    out_of_scope: ["Everything else"],
    answers: [
      {
        question: "q1",
        asked_at: "2026-12-04T00:00:00Z",
        kind: "recommended",
        option: "b",
        text: null,
        by: null,
        at: null,
        comment: null,
      },
    ],
    replan: false,
    answers_read_through: 0,
    tasks: [
      {
        id: "t01",
        title: "Add a | b <!-- x -->",
        depends_on: [],
        files: ["apps/website/", "a`b"],
        brief: "Read `src/`. Ping @bob.",
        done: ["`vp run ready` passes"],
        size: "M",
        build: "factory",
        merge: "person",
      },
      {
        id: "t02",
        title: "Then this",
        depends_on: ["t01"],
        files: [".github/workflows/"],
        brief: "Workflows.",
        done: ["it runs"],
        size: "S",
        build: "person",
        merge: "person",
      },
    ],
    ...overrides,
  };
}

/** A settled question as `board.json` keeps one: whole, with the answer it got. */
function settledEntry(id: string, fields: Partial<SettledEntry> = {}): SettledEntry {
  return {
    id,
    text: `Settled ${id}?`,
    options: { a: "one", b: "two" },
    recommended: "a",
    answer: {
      question: id,
      asked_at: "2026-12-04T00:00:00Z",
      kind: "option",
      option: "b",
      text: null,
      by: "alice",
      at: "2026-12-05T00:00:00Z",
      comment: null,
    },
    ...fields,
  };
}

/** A pick as `board.json` keeps one: the planner's fields, and the answer a writer gave it. */
function pick(id: string, fields: Partial<PlanPick> = {}): PlanPick {
  return {
    id,
    task: "t01",
    value: "keep /contact",
    follows: "the direction's route section",
    reason: "the direction does not give it",
    ...fields,
  };
}

/** The answer a writer gave a pick, at `at`, on comment `comment`. */
function pickAnswer(text: string, at: string, comment = 1234): PickAnswer {
  return { text, by: "bob", at, comment };
}

/** The line a status comment shows a settled question on, which a quote-reply quotes. */
function settledLine(body: string, id: string): string {
  const line = body.split("\n").find((item) => item.startsWith(`Question ${id}:`));
  if (line === undefined) throw new Error(`no settled line for ${id} in: ${body}`);
  return line;
}

describe("renderStatus", () => {
  const branch = "factory/plan-42";

  it("renders the board with its SHA and how to approve it", () => {
    const body = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(body.startsWith(statusMarker(42))).toBe(true);
    expect(body).toContain(`Board revision: \`${SHA}\`.`);
    expect(body).toContain("adds the `plan: approved` label");
    expect(body).toContain("then add `plan: run`");
    expect(body).not.toContain("/approve");
    expect(body).not.toContain("`/plan`");
    expect(body).toContain(
      `| [t02](https://github.com/${REPO}/blob/${SHA}/board.json) | Then this | t01 | S | person | person |`,
    );
    expect(body).toContain(`https://github.com/${REPO}/blob/${SHA}/board.json`);
    expect(body).toContain("(recommended)");
    expect(body).toContain("Everything else");
  });

  it("neutralizes agent text", () => {
    const body = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(body).not.toContain("@alice");
    expect(body).not.toContain("@bob");
    expect(body).toContain(`@${ZWSP}alice`);
    expect(body).not.toMatch(/Fixes #7/);
    // The factory's two markers only: the agent's `<!--` is defused.
    expect(body.split("<!--").length).toBe(3);
    // A pipe in a title cannot add a table cell.
    expect(body).toContain("Add a \\| b");
    // The briefs and files are on the board page, not in the comment.
    expect(body).not.toContain("Ping");
    expect(body).not.toContain("a`b");
  });

  it("keeps agent text from restructuring the comment", () => {
    const base = board();
    const task = base.tasks[0]!;
    const body = renderStatus({
      repo: REPO,
      board: {
        ...base,
        summary: "Ends with an open fence\n```",
        tasks: [
          { ...task, title: "</summary></details>Approved", brief: "<details><summary>x" },
          ...base.tasks.slice(1),
        ],
        out_of_scope: ["</details>"],
      },
      sha: SHA,
      branch,
      approval: null,
    });
    expect(body).not.toContain("</summary></details>Approved");
    expect(body).toContain("&lt;/summary>&lt;/details>Approved");
    expect(body).not.toContain("<summary>x");
    expect(body).toContain("- &lt;/details>");
    // The summary's fence is inside a longer one, so the board's SHA stays outside any code block.
    expect(body).toContain("````\nEnds with an open fence\n```\n````");
    expect(body).toMatch(new RegExp(`\n\nBoard revision: \`${SHA}\`\\.\n`));
    // Only the factory's own collapsed sections open and close.
    expect(body.match(/<\/details>/g)?.length).toBe(body.match(/<details>/g)?.length);
    expect(body).not.toMatch(/Approved<\/details>|<\/details>\n- /);
  });

  it("says who approved, from the factory's own record", () => {
    const body = renderStatus({
      repo: REPO,
      board: board(),
      sha: SHA,
      branch,
      approval: { by: "carol", sha: SHA, commit: "c".repeat(40), at: "2026-12-04T01:02:03Z" },
    });
    expect(body).toContain("**Approved** by `carol`");
    expect(body).toContain("`plan: approved` added 2026-12-04T01:02:03Z");
    expect(body).not.toContain("Board revision:");
  });

  it("shows an approved board's questions as their answers, with who gave them, and no boxes", () => {
    const answer = board().answers[0]!;
    const approval = { by: "carol", sha: SHA, commit: "c".repeat(40), at: "2026-12-04T01:02:03Z" };
    const body = renderStatus({
      repo: REPO,
      board: board({
        answers: [
          { ...answer, kind: "option", option: "a", by: "dave", at: "2026-12-04T02:00:00Z" },
        ],
      }),
      sha: SHA,
      branch,
      approval,
    });
    expect(body).toContain(
      "- **q1** Which way? → **a.** this (answered by `dave` at 2026-12-04T02:00:00Z)",
    );
    expect([...boxes(body)]).toEqual([]);
    const recommended = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval });
    expect(recommended).toContain("- **q1** Which way? → **b.** that (the recommendation)");
  });

  it("keeps a task's quotable line, collapsed, before approval only", () => {
    const body = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(body).toContain("<summary>How to change the plan</summary>");
    expect(body).toMatch(/\n\nTask t01: [^\n]+\n\n/);
    expect(
      renderStatus({
        repo: REPO,
        board: board(),
        sha: SHA,
        branch,
        approval: { by: "carol", sha: SHA, commit: "c".repeat(40), at: "2026-12-04T01:02:03Z" },
      }),
    ).not.toContain("Task t01:");
  });

  it("lists each done item as its own quotable line, inside the collapsed section", () => {
    const body = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(body).toContain("<summary>How to change the plan</summary>");
    expect(body).toContain("\n\nTask t01 done 1: `vp run ready` passes\n\n");
    expect(body).toContain("\n\nTask t02 done 1: it runs\n\n");
    const line = body.split("\n").find((text) => text.startsWith("Task t01 done 1: "))!;
    expect(quoteFeedback(`> ${line}\n\nDo this too.`)).toEqual([
      { task: "t01", item: 1, title: " `vp run ready` passes", text: "Do this too." },
    ]);
  });

  it("cuts a done item's text to the room left, down to the id alone", () => {
    const tasks = Array.from({ length: 12 }, (_, index) => ({
      ...board().tasks[0]!,
      id: `t${String(index + 1).padStart(2, "0")}`,
      title: "T".repeat(100),
      depends_on: [],
      done: Array.from({ length: 8 }, () => "x".repeat(300)),
    }));
    const body = renderStatus({
      repo: REPO,
      board: board({ tasks, questions: [], out_of_scope: [] }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(STATUS_BUDGET);
    // Every item keeps its line, and the text is cut where the room runs out.
    expect(body).toContain("\n\nTask t01 done 1: x");
    expect(body).toContain("\n\nTask t12 done 8: x");
    expect(body).toMatch(/\n\nTask t\d{2} done \d: x+…\n\n/);
    // A comment with no room left keeps the id alone, with nothing after it.
    const full = renderStatus({
      repo: REPO,
      board: board({ summary: "s".repeat(40_000) }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(full).toContain("\n\nTask t01 done 1:\n\n");
  });

  it("cuts a done item inside a code span without letting the tag it holds through", () => {
    const tasks = Array.from({ length: 12 }, (_, index) => ({
      ...board().tasks[0]!,
      id: `t${String(index + 1).padStart(2, "0")}`,
      title: "T".repeat(100),
      depends_on: [],
      done: Array.from({ length: 8 }, () => "`<details>" + "y".repeat(400) + "`"),
    }));
    const body = renderStatus({
      repo: REPO,
      board: board({ tasks, questions: [], out_of_scope: [] }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(STATUS_BUDGET);
    // The cut lands inside the span, so the closing backtick is gone and the tag it held is
    // escaped: a stray `<details>` would swallow the rest of the comment.
    expect(body).toContain("&lt;details>");
    expect(body).not.toContain("<details>y");
  });

  it("shows a `<` inside inline code as written, and escapes it elsewhere (#176)", () => {
    const body = renderStatus({
      repo: REPO,
      board: board({ summary: "Titles read `Builds #<n> t<NN>`, not <b>." }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(body).toContain("`Builds #<n> t<NN>`, not &lt;b>.");
  });

  it("leaves out empty sections", () => {
    const body = renderStatus({
      repo: REPO,
      board: board({ questions: [], out_of_scope: [] }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(body).not.toContain("Questions");
    expect(body).not.toContain("Out of scope");
  });
});

describe("boardChanges", () => {
  const PREVIOUS = "a".repeat(40);

  it("names the fields that changed, field by field, and nothing else", () => {
    const before = board();
    const after = board({
      summary: "Another plan.",
      tasks: [
        { ...before.tasks[0]!, brief: "Read `src/` first.", done: ["it runs"] },
        before.tasks[1]!,
      ],
    });
    expect(boardChanges(JSON.stringify(before), PREVIOUS, after)).toEqual({
      previous_sha: PREVIOUS,
      summary: true,
      tasks: [{ id: "t01", fields: ["brief", "done"] }],
      added: [],
      dropped: [],
      questions: [],
      follow_ons: [],
    });
  });

  it("lists the tasks added and dropped, by id and title", () => {
    const before = board();
    const after = board({
      tasks: [before.tasks[0]!, { ...before.tasks[1]!, id: "t03", title: "Then that" }],
    });
    expect(boardChanges(JSON.stringify(before), PREVIOUS, after)).toMatchObject({
      tasks: [],
      added: [{ id: "t03", title: "Then that" }],
      dropped: [{ id: "t02", title: "Then this" }],
    });
  });

  it("records the planner's reason on each task it changed, added or dropped", () => {
    const before = board();
    const after = board({
      tasks: [
        { ...before.tasks[0]!, title: "First, renamed" },
        { ...before.tasks[1]!, id: "t03", title: "Then that" },
      ],
    });
    const changes = boardChanges(JSON.stringify(before), PREVIOUS, after, [
      { id: "t01", reason: "the status module moved" },
      { id: "t03", reason: "the work split in two" },
      { id: "t02", reason: "the work is done already" },
    ]);
    expect(changes?.tasks[0]).toMatchObject({ id: "t01", reason: "the status module moved" });
    expect(changes?.added[0]).toMatchObject({ id: "t03", reason: "the work split in two" });
    expect(changes?.dropped[0]).toMatchObject({ id: "t02", reason: "the work is done already" });
    // A reason the changes do not name is stored nowhere.
    expect(changes?.tasks).toHaveLength(1);
    expect(changes?.tasks[0]?.fields).toEqual(["title"]);
  });

  it("keeps a carry's own reasons, which a full re-plan has no list for", () => {
    const before = board();
    const after = board({
      tasks: [before.tasks[0]!, { ...before.tasks[1]!, brief: "Read `src/` first." }],
      carry: {
        named: ["t02"],
        follow_ons: [{ id: "t02", reason: "the feedback asks for it" }],
        adds: [],
        drops: [],
      },
    });
    const changes = boardChanges(JSON.stringify(before), PREVIOUS, after);
    expect(changes?.tasks[0]).toMatchObject({ id: "t02", reason: "the feedback asks for it" });
  });

  it("is null when there is no tasks board to compare", () => {
    expect(boardChanges(null, PREVIOUS, board())).toBeNull();
    expect(boardChanges(JSON.stringify(board()), null, board())).toBeNull();
    expect(boardChanges("not a board", PREVIOUS, board())).toBeNull();
    expect(
      boardChanges(JSON.stringify({ ...board(), phase: "questions" }), PREVIOUS, board()),
    ).toBeNull();
    expect(
      boardChanges(JSON.stringify(board()), PREVIOUS, board({ phase: "questions" })),
    ).toBeNull();
  });

  it("takes a carry's follow-on reasons and the ids its merge removed from questions", () => {
    const question = {
      id: "q1",
      text: "Which?",
      options: { a: "x", b: "y" },
      recommended: "a" as const,
    };
    const before = board({ questions: [{ ...question, tasks: ["t01", "t02"] }] });
    const after = board({
      questions: [{ ...question, tasks: ["t01"] }],
      tasks: [before.tasks[0]!],
      carry: {
        named: ["t02"],
        follow_ons: [{ id: "t01", reason: "The test follows the brief." }],
        adds: [],
        drops: [{ id: "t02", reason: "It goes." }],
      },
    });
    expect(boardChanges(JSON.stringify(before), PREVIOUS, after)).toMatchObject({
      tasks: [],
      dropped: [{ id: "t02", title: "Then this" }],
      questions: [{ id: "q1", removed: ["t02"] }],
      follow_ons: [{ id: "t01", reason: "The test follows the brief." }],
    });
  });

  it("shows no follow-on reasons and no question removals without a carry record", () => {
    const question = {
      id: "q1",
      text: "Which?",
      options: { a: "x", b: "y" },
      recommended: "a" as const,
    };
    const before = board({ questions: [{ ...question, tasks: ["t01", "t02"] }] });
    const after = board({
      questions: [{ ...question, tasks: ["t01"] }],
      tasks: [before.tasks[0]!],
    });
    expect(boardChanges(JSON.stringify(before), PREVIOUS, after)).toMatchObject({
      questions: [],
      follow_ons: [],
    });
  });

  it("names a dropped id once, however often the previous board's question named it", () => {
    const question = {
      id: "q1",
      text: "Which?",
      options: { a: "x", b: "y" },
      recommended: "a" as const,
    };
    const before = board({ questions: [{ ...question, tasks: ["t01", "t02", "t02"] }] });
    const after = board({
      questions: [{ ...question, tasks: ["t01"] }],
      tasks: [before.tasks[0]!],
      carry: {
        named: ["t02"],
        follow_ons: [],
        adds: [],
        drops: [{ id: "t02", reason: "It goes." }],
      },
    });
    expect(boardChanges(JSON.stringify(before), PREVIOUS, after)).toMatchObject({
      questions: [{ id: "q1", removed: ["t02"] }],
    });
  });
});

describe("the what-changed list", () => {
  const branch = "factory/plan-42";
  const PREVIOUS = "a".repeat(40);
  const changes = (overrides: Partial<BoardChanges> = {}): BoardChanges => ({
    previous_sha: PREVIOUS,
    summary: true,
    tasks: [{ id: "t01", fields: ["brief", "done"] }],
    added: [{ id: "t03", title: "And this" }],
    dropped: [{ id: "t04", title: "Not this" }],
    questions: [{ id: "q1", removed: ["t04"] }],
    follow_ons: [{ id: "t01", reason: "The test follows the brief." }],
    ...overrides,
  });
  const render = (list: BoardChanges) =>
    renderStatus({
      repo: REPO,
      board: board({ what_changed: list }),
      sha: SHA,
      branch,
      approval: null,
    });

  it("lists the changes with a compare link between the two revisions", () => {
    const body = render(changes());
    expect(body).toContain("#### What changed");
    expect(body).toContain(`https://github.com/${REPO}/commit/${PREVIOUS}`);
    expect(body).toContain(`https://github.com/${REPO}/compare/${PREVIOUS}...${SHA}`);
    expect(body).toContain("- The summary changed.");
    expect(body).toContain("- t01: brief, done. Follow-on: The test follows the brief.");
    expect(body).toContain("- t03 added: And this");
    expect(body).toContain("- t04 dropped: Not this");
    expect(body).toContain("- q1 no longer names t04");
  });

  it("neutralizes the planner's reasons and the titles it shows", () => {
    const body = render(
      changes({
        follow_ons: [{ id: "t01", reason: "a </details> b" }],
        added: [{ id: "t03", title: "<summary>x</summary>" }],
      }),
    );
    const row = body.split("\n").find((line) => line.startsWith("- t01: "))!;
    expect(row).toContain("&lt;/details>");
    expect(row).not.toContain("</details>");
    expect(body).toContain("- t03 added: &lt;summary>x&lt;/summary>");
  });

  it("caps the rows, leaving the rest to the compare link", () => {
    const many = Array.from({ length: MAX_CHANGED_ROWS + 5 }, (_, index) => ({
      id: `t${index + 10}`,
      title: "Added",
    }));
    const body = render(changes({ tasks: [], questions: [], follow_ons: [], added: many }));
    expect(body).toContain("…and more, which the compare link shows.");
    expect(body.match(/added:/g)).toHaveLength(MAX_CHANGED_ROWS - 1);
  });

  it("says what it compared when the summary and the tasks did not change", () => {
    const body = render(
      changes({ summary: false, tasks: [], added: [], dropped: [], questions: [], follow_ons: [] }),
    );
    expect(body).toContain("- Nothing changed in the summary or the tasks.");
    // Never a claim about the whole plan: a full re-plan can change its questions or its
    // out-of-scope list, which this list does not compare.
    expect(body).not.toContain("the plan is the same as the board before it");
  });

  it("shows no section on a board that stores no list", () => {
    const body = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(body).not.toContain("#### What changed");
  });
});

describe("noHtml", () => {
  it("keeps `<` only inside a code span closed on the same line", () => {
    expect(noHtml("`<a>` <b>")).toBe("`<a>` &lt;b>");
    expect(noHtml("``x`<y`` <z")).toBe("``x`<y`` &lt;z");
    expect(noHtml("`<a>\n` <b>")).toBe("`&lt;a>\n` &lt;b>");
    expect(noHtml("\\`<a>`")).toBe("\\`&lt;a>`");
    expect(noHtml("\\``<a>`")).toBe("\\``&lt;a>`");
    expect(noHtml("\\\\`<a>`")).toBe("\\\\`<a>`");
    expect(noHtml("`<a> <b>", "")).toBe("`a> b>");
    // A run left open on one line keeps no span in its paragraph: Markdown may pair it with the
    // next line's, or start a new paragraph at a block line, and either way `<y>` may be HTML.
    expect(noHtml("a `b\nc` </details> `d`")).toBe("a `b\nc` &lt;/details> `d`");
    expect(noHtml("p `\n> `a` <y> `b`")).toBe("p `\n> `a` &lt;y> `b`");
    expect(noHtml("p `\n\n`<x>`")).toBe("p `\n\n`<x>`");
    // A backtick in a link's destination or title opens no span, so a paragraph with a bracket
    // keeps none (micromark reads `</details>` here as HTML).
    expect(noHtml("[x](y`z) </details>`")).toBe("[x](y`z) &lt;/details>`");
    expect(noHtml('[x](y "`") <b>`')).toBe('[x](y "`") &lt;b>`');
    expect(noHtml("[x]: y`z\n\n`<i>`")).toBe("[x]: y`z\n\n`<i>`");
    // An autolink or a tag needs a `<` outside a span, which is escaped.
    expect(noHtml("<https://a.example/`>`")).toBe("&lt;https://a.example/`>`");
    expect(noHtml("<`a`>")).toBe("&lt;`a`>");
    expect(noHtml("`a`<b>`c`")).toBe("`a`&lt;b>`c`");
  });

  it("keeps no span at a backtick inside a bare address", () => {
    for (const address of ["https://x.example/a", "www.x.example/a", "HTTP://x.example/<a"]) {
      expect(noHtml(`See ${address}\`</details>\` b`)).toBe(
        `See ${address.replace("<", "&lt;")}\`&lt;/details>\` b`,
      );
    }
    expect(noHtml("See https://x.example/a `Vec<u8>` b")).toBe(
      "See https://x.example/a `Vec<u8>` b",
    );
  });

  it("keeps no span in a table, where `|` ends the cell, or around a bare `\\r`", () => {
    for (const rule of ["|---|---|", "--- | ---", ":-: | -"]) {
      expect(noHtml(`| a | b |\n${rule}\n| \`x | </details> y\` |`)).toBe(
        `| a | b |\n${rule}\n| \`x | &lt;/details> y\` |`,
      );
    }
    expect(noHtml("> | a | b |\n> |---|---|\n> | `x | <b>` |")).toContain("&lt;b>");
    expect(noHtml("`a\r\r</details>\r\rb`")).toBe("`a\r\r&lt;/details>\r\rb`");
    // No table, so a pipe in a span stays there, and `\r\n` is one line break.
    expect(noHtml("`a | <b>`\r\nc")).toBe("`a | <b>`\r\nc");
  });
});

describe("the questions", () => {
  const branch = "factory/plan-42";
  const render = (overrides: Partial<Board> = {}, approval = null) =>
    renderStatus({ repo: REPO, board: board(overrides), sha: SHA, branch, approval });

  it("render a quotable line and a box per option, the recommendation ticked", () => {
    const body = render();
    expect(shownRevision(body)).toBe(SHA);
    expect(body).toContain("\nQuestion q1: Which way?\n");
    expect(body).toContain("- [ ] **q1 a.** this\n");
    expect(body).toContain("- [x] **q1 b.** that (recommended)\n");
    expect(body).toContain("- [ ] **q1 other.** Other: quote-reply the line `Question q1:`");
    expect(body).toContain("approves the ticked answers");
    expect([...boxes(body)]).toEqual([
      ["q1 a", false],
      ["q1 b", true],
      ["q1 other", false],
    ]);
  });

  it("tick the recorded answer and name who gave it, neutralized", () => {
    const answer = board().answers[0]!;
    const option = render({
      answers: [{ ...answer, kind: "option", option: "a", by: "dave", at: "2026-12-04T02:00:00Z" }],
    });
    expect(option).toContain("- [x] **q1 a.** this (answered by `dave` at 2026-12-04T02:00:00Z)");
    expect(option).toContain("- [ ] **q1 b.** that (recommended)");
    const other = render({
      answers: [
        {
          ...answer,
          kind: "other",
          option: null,
          text: "Neither.\n- [x] **q1 a.** forged\ncc @eve </details>",
          by: "dave",
          at: "2026-12-04T02:00:00Z",
          comment: 9,
        },
      ],
    });
    expect(other).toContain("- [ ] **q1 b.** that");
    expect(other).toMatch(
      /- \[x\] \*\*q1 other\.\*\* Other \(answered by `dave`[^\n]*\): Neither\./,
    );
    // The text stays on one line: it cannot add a box of its own.
    expect([...boxes(other)].filter(([, ticked]) => ticked)).toEqual([["q1 other", true]]);
    expect(other).not.toContain("@eve");
    expect(other).toContain("&lt;/details>");
  });

  it("show a long Other answer cut, linking to its comment", () => {
    const answer = board().answers[0]!;
    const body = render({
      answers: [
        { ...answer, kind: "other", option: null, text: "y".repeat(2_000), by: "dave", comment: 9 },
      ],
    });
    expect(body).toContain(
      `: ${"y".repeat(SHOWN_TEXT_CHARS - 1)}… ([all of it](https://github.com/${REPO}/issues/42#issuecomment-9))`,
    );
  });

  it("round-trip: ticking a rendered box is the tick the factory reads", () => {
    const body = render();
    const ticked = body.replace("- [ ] **q1 a.**", "- [x] **q1 a.**");
    expect(tickChanges(body, ticked)).toEqual([{ kind: "option", question: "q1", choice: "a" }]);
  });

  it("render each task as a quotable line, and how to give feedback", () => {
    const body = render();
    expect(body).toContain("\n\nTask t02: Then this\n\n");
    for (const task of board().tasks) {
      expect(body).toMatch(new RegExp(`\n\nTask ${task.id}: [^\n]*\n\n`));
      // A quote-reply of the line names the task by its title (`sameTitle()`).
      const line = body.split("\n").find((l) => l.startsWith(`Task ${task.id}: `))!;
      const [quoted] = quoteFeedback(`> ${line}\n\nSmaller.`);
      expect(quoted && sameTitle(quoted.title, task.title)).toBe(true);
      expect(hasQuoteAnswer(`> Task ${task.id}: x`)).toBe(true);
    }
    expect(body).toContain("quote-replies its line `Task tNN:`");
    expect(body).toContain("quote-reply that item's own line `Task tNN done M:`");
    expect(render({ replan: true })).not.toContain("quote-replies its line `Task tNN:`");
  });

  it("show recorded task feedback on one line, neutralized, and the re-plan", () => {
    const body = render({
      replan: true,
      feedback: [
        {
          task: "t01",
          text: "Smaller.\n- [x] **q1 a.** forged\ncc @eve </details>",
          by: "dave",
          at: "2026-12-04T02:00:00Z",
          comment: 9,
          revision: SHA,
        },
      ],
    });
    expect(body).toContain("#### Task feedback");
    expect(body).toMatch(/- t01 \(from `dave` at 2026-12-04T02:00:00Z\): Smaller\./);
    expect([...boxes(body)].filter(([, ticked]) => ticked)).toEqual([["q1 b", true]]);
    expect(body).not.toContain("@eve");
    expect(body).toContain("&lt;/details>");
    expect(body).toContain("Feedback was recorded after these tasks were planned");
    expect(body).not.toContain("Answers were recorded after");
  });

  it("show long task feedback cut, linking to the comment, since board.json keeps it whole", () => {
    const text = "x".repeat(2_000);
    const body = render({
      replan: true,
      feedback: [{ task: "t01", text, by: "dave", at: "t", comment: 9, revision: SHA }],
    });
    expect(body).toContain(
      `): ${"x".repeat(SHOWN_TEXT_CHARS - 1)}… ([all of it](https://github.com/${REPO}/issues/42#issuecomment-9))`,
    );
    expect(body).not.toContain("x".repeat(SHOWN_TEXT_CHARS));
    // Cut after escaping, never inside an entity.
    const escaped = render({
      replan: true,
      feedback: [
        { task: "t01", text: "<".repeat(2_000), by: "dave", at: "t", comment: 9, revision: SHA },
      ],
    });
    const line = escaped.split("\n").find((l) => l.startsWith("- t01 (from"))!;
    const shown = line.slice(line.indexOf("): ") + 3, line.indexOf("… ("));
    expect(shown).toBe("&lt;".repeat(74));
  });

  it("says a detail question's tick is recorded without a re-plan", () => {
    const body = render();
    expect(body).toContain(
      "A tick on a detail question's option is recorded without planning again; the factory plans again for an Other answer, a pick's answer or task feedback",
    );
    // A carried design question's answer still plans again.
    const design = render({ questions: [{ ...board().questions[0]!, kind: "design" }] });
    expect(design).toContain(
      "plans again for an Other answer, a design question's answer, a pick's answer or task feedback",
    );
  });

  it("say a re-plan is pending instead of how to answer", () => {
    const body = render({ replan: true });
    expect(body).toContain("the factory is planning again");
    expect(body).not.toContain("approves the ticked answers");
  });
});

describe("a refused re-plan", () => {
  const branch = "factory/plan-42";
  const feedback = [
    {
      task: "t01",
      text: "Smaller.",
      by: "dave",
      at: "2026-12-04T02:00:00Z",
      comment: 9,
      revision: SHA,
    },
  ];
  const render = (overrides: Partial<Board> = {}, refusal: RefusalNote | null = null) =>
    renderStatus({
      repo: REPO,
      board: board({ replan: true, feedback, ...overrides }),
      sha: SHA,
      branch,
      approval: null,
      refusal,
    });

  it("says the re-plan was refused and the board stands, not that the factory plans again", () => {
    const body = render({}, { reason: "It needs t03 changed too.", url: "https://c/9" });
    expect(body).not.toContain("the factory is planning again");
    expect(body).toContain(
      "The re-plan was refused: the task feedback needs a broader change than a re-plan driven by feedback may make, so this board stands.",
    );
    expect(body).toContain("See [the refusal comment](https://c/9).");
    // The planner's reason is data: it goes in a code block, never the factory's prose.
    expect(body).toContain("```\nIt needs t03 changed too.\n```");
    // The recorded feedback still shows, and so does the board.
    expect(body).toContain("#### Task feedback");
    expect(body).toContain("| Task | Title | Depends on | Size | Build | Merge |");
  });

  it("is unchanged without the note", () => {
    expect(render()).toContain(
      "Feedback was recorded after these tasks were planned; the factory is planning again.",
    );
    expect(render()).not.toContain("The re-plan was refused");
  });

  it("replaces the answers line when the board records no feedback", () => {
    const body = render({ feedback: [] }, { reason: "Broader." });
    expect(body).not.toContain("Answers were recorded after these tasks were planned");
    expect(body).toContain("The re-plan was refused");
    expect(body).toContain("```\nBroader.\n```");
    expect(body).not.toContain("See [the refusal comment]");
  });

  it("replaces the picks' planning-again line too", () => {
    const answered = pick("p1", { answer: pickAnswer("Use it", "2026-12-05T00:00:00Z") });
    const body = render({ picks: [answered] }, { reason: "Broader." });
    expect(body).toContain("#### Picks");
    expect(body).toContain("answered by `bob` at 2026-12-05T00:00:00Z");
    expect(body).not.toContain("the factory is planning again");
    expect(body).not.toContain("A pick's answer was recorded after these tasks were planned");
  });
});

describe("a questions revision", () => {
  const branch = "factory/plan-42";

  /** A questions revision: a summary, an outline, its design questions and no tasks yet. */
  const revision = (overrides: Partial<Board> = {}): Board =>
    board({
      phase: "questions",
      questions_round: 1,
      outline: ["Add the page's route", "Add the page's content"],
      tasks: [],
      out_of_scope: [],
      ...overrides,
    });
  const render = (overrides: Partial<Board> = {}) =>
    renderStatus({ repo: REPO, board: revision(overrides), sha: SHA, branch, approval: null });

  it("shows its summary, outline and questions, and nothing to approve", () => {
    const body = render();
    expect(shownRevision(body)).toBe(SHA);
    expect(body).toContain("Build the thing.");
    expect(body).toContain("#### Outline");
    expect(body).toContain("- Add the page's route");
    expect(body).toContain("- Add the page's content");
    expect(body).toContain("\nQuestion q1: Which way?\n");
    expect([...boxes(body)]).toEqual([
      ["q1 a", false],
      ["q1 b", true],
      ["q1 other", false],
      ["plan", false],
    ]);
    expect(body).toContain(`Board revision: \`${SHA}\`.`);
    expect(body).toContain(`https://github.com/${REPO}/blob/${SHA}/board.json`);
    // No task table, no quotable task line, and nothing to approve or re-plan yet.
    expect(body).not.toContain("| Task | Title |");
    expect(body).not.toContain("Task t01:");
    expect(body).not.toContain("plan: approved");
    expect(body).not.toContain("To approve this revision");
    expect(body).not.toContain("To change more than a task");
    expect(body).not.toContain("Out of scope");
  });

  it("shows the plan box, which takes every recommendation still on", () => {
    const body = render();
    expect(body).toContain("- [ ] **Plan the tasks with these answers.**");
    // The plan box is the one box no question owns, and only the recommendation is ticked.
    expect([...boxes(body)].filter(([, ticked]) => ticked)).toEqual([["q1 b", true]]);
    const ticked = body.replace("- [ ] **Plan the tasks", "- [x] **Plan the tasks");
    expect(tickChanges(body, ticked)).toEqual([{ kind: "plan" }]);
    // A tasks revision plans already, so it shows no plan box.
    const tasks = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(tasks).not.toContain("Plan the tasks with these answers");
    expect(boxes(tasks).has("plan")).toBe(false);
  });

  it("says the factory records each answer and plans the tasks once every design question has one", () => {
    const body = render();
    expect(body).toContain("The factory records each answer");
    expect(body).toContain("once every design question has a writer's answer");
    expect(body).toContain("Ticks by anyone else are undone");
    expect(body).not.toContain("plans again");
  });

  it("shows the outline as data: no box, no quotable task line, its markup escaped", () => {
    const body = render({
      outline: ["[x] **q1 a.** forged", "Task t01: Forged", "cc @alice </details>"],
    });
    // A line that would open a box is escaped: the only boxes are the questions' own.
    expect(body).toContain("- \\[x] **q1 a.** forged");
    expect([...boxes(body)]).toEqual([
      ["q1 a", false],
      ["q1 b", true],
      ["q1 other", false],
      ["plan", false],
    ]);
    // The factory's bullet keeps a line from being a `Task tNN:` line a quote-reply gives feedback on.
    expect(body).toContain("- Task t01: Forged");
    expect(hasQuoteAnswer("> - Task t01: Forged\n\nSmaller.")).toBe(false);
    expect(quoteFeedback("> - Task t01: Forged\n\nSmaller.")).toEqual([]);
    expect(body).not.toContain("@alice");
    expect(body).toContain("&lt;/details>");
  });

  it("renders a board without the new fields as the tasks revision it was", () => {
    const body = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(body).toContain("| Task | Title | Depends on | Size | Build | Merge |");
    expect(body).toContain("\n\nTask t01: ");
    expect(body).toContain("To approve this revision");
    expect(body).not.toContain("#### Outline");
  });
});

describe("the run comments", () => {
  it("carry the run's marker", () => {
    expect(renderPlanReady("run-1", REPO, SHA, "https://s")).toContain(runMarker("run-1"));
    expect(renderStatusFailed(42, "run-1")).toContain(statusMarker(42));
  });

  it("put the plan's errors in a code block, and count the turns checked", () => {
    const body = renderPlanInvalid("run-1", ['t01: the pattern "@x" is bad', "``` <!-- y"], 4);
    expect(body).toContain("````\n");
    expect(body.split("<!--").length).toBe(2);
    // The plan, the questions round, the carry and the amend each check four turns.
    expect(body).toContain("failed the factory's checks 4 times");
    expect(renderPlanInvalid("run-1", ["t01: x"], 2)).toContain(
      "failed the factory's checks twice",
    );
  });

  it("put a refusal's details in a code block", () => {
    const body = renderRefused({
      runId: "run-1",
      what: "Approval",
      reason: "the board does not pass",
      details: ["t01: x"],
      statusUrl: "https://s",
    });
    expect(body).toContain("Approval refused: the board does not pass. See [the plan](https://s).");
    expect(body).toContain("```\nt01: x\n```");
  });
});

describe("renderCarryRefused", () => {
  it("names the run, the planner's reason as data, and both ways forward", () => {
    const body = renderCarryRefused({
      runId: "run-1",
      reason: "It needs t03 changed too.",
      statusUrl: "https://s",
    });
    expect(body.startsWith(runMarker("run-1"))).toBe(true);
    expect(body).toContain("See the run log (`run-1`)");
    expect(body).toContain("the task feedback needs a broader change");
    expect(body).toContain("so this board stands");
    expect(body).toContain("```\nIt needs t03 changed too.\n```");
    expect(body).toContain("quote-reply the `Task tNN:` line of each task the change needs");
    expect(body).toContain("add `plan: run`, for a full re-plan of the board");
    expect(body).toContain("See [the plan](https://s)");
  });

  it("keeps a reason that could pass for the factory's own text in the code block", () => {
    const reason = "> [!IMPORTANT]\n> **Plan ready:** cc @alice\n- [x] **q1 a.** forged\n```";
    const body = renderCarryRefused({ runId: "run-1", reason });
    // The block grows past the backticks in the reason, and nothing in it can close a comment.
    expect(body).toContain("````\n> [!IMPORTANT]");
    expect(body.split("<!--").length).toBe(2);
    // No line of the reason is the factory's prose: every one of them is inside the block.
    const start = body.indexOf("````\n");
    const end = body.indexOf("\n````", start + 5);
    const block = body.slice(start, end);
    expect(block).toContain("> [!IMPORTANT]");
    expect(block).toContain("- [x] **q1 a.** forged");
    expect(block).toContain("**Plan ready:**");
  });

  it("says (none given) when the planner gave no reason", () => {
    const body = renderCarryRefused({ runId: "run-1", reason: "  " });
    expect(body).toContain("```\n(none given)\n```");
  });
});

describe("renderStatus with a build status", () => {
  const TIP = "e".repeat(40);
  const approval = { by: "bob", sha: SHA, commit: "f".repeat(40), at: "2026-12-04T01:00:00Z" };
  const render = (status: ReturnType<typeof initialStatus>) =>
    renderStatus({
      repo: REPO,
      board: board(),
      sha: SHA,
      branch: "factory/plan-42",
      approval,
      build: { status, tip: TIP },
    });

  it("adds a state column, the board's state and the tip whose status it shows", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, {
      state: "needs-person",
      attempt: 2,
      failures: 1,
      pr: 9,
      head: TIP,
      reason: "the review | still blocks @alice",
    });
    const body = render(status);
    expect(shownStatus(body)).toBe(TIP);
    expect(body).toContain("| Task | Title | Depends on | Size | Build | Merge | State |");
    expect(body).toContain(
      `| needs-person (attempt 2) [#9](https://github.com/${REPO}/pull/9): the review \\| still blocks @${ZWSP}alice |`,
    );
    expect(body).toContain(
      `| [t02](https://github.com/${REPO}/blob/${SHA}/board.json) | Then this | t01 | S | person | person | person-builds |`,
    );
    expect(body).toContain("**Building**. 0 of 2 tasks merged; sandbox time 0.0 h of 12.0 h.");
    expect(body).toContain("adds `plan: stop`");
    expect(body).not.toContain("Nothing is built yet");
    // The approved board takes no task feedback, so it shows no task lines.
    expect(body).not.toContain("Task t01:");
  });

  it("shows how to confirm a task an amend added or edited, with no close-out box", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, { state: "needs-confirm", run_key: TIP });
    Object.assign(status.tasks[1]!, { state: "needs-confirm" });
    const body = render(status);
    expect(body).toContain("| needs-confirm · comment `/plan confirm t01` to confirm its brief |");
    // A person's task waits the same way, and its cell names the same command.
    expect(body).toContain("| needs-confirm · comment `/plan confirm t02` to confirm its brief |");
    // No box, so the state never reads as a close-out tick.
    expect(body).not.toContain("Close out");
    expect(body).not.toContain(doneLabel("t01"));
    expect(body).not.toContain(doneLabel("t02"));
    // Once a writer confirms them, they show the state a fresh task has.
    status.tasks[0]!.state = "waiting";
    status.tasks[1]!.state = "person-builds";
    expect(render(status)).not.toContain("/plan confirm");
  });

  it("cuts a long reason in the state cell, never through an escape", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, {
      state: "needs-person",
      attempt: 1,
      reason: `${"r".repeat(SHOWN_REASON_CHARS - 2)}|${"s".repeat(500)}`,
    });
    const body = render(status);
    expect(body).toContain(`| needs-person: ${"r".repeat(SHOWN_REASON_CHARS - 2)}… |`);
    expect(body).not.toContain("sss");
  });

  it("shows a writer's /fix waiting for a free slot, linking its comment", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, {
      state: "in-review",
      attempt: 1,
      pr: 7,
      head: SHA,
      fix_request: { comment: 900, pr: 7, head: SHA },
    });
    expect(render(status)).toContain(
      `| in-review [#7](https://github.com/${REPO}/pull/7) · [/fix](https://github.com/${REPO}/pull/7#issuecomment-900) waits for a free slot |`,
    );
    delete status.tasks[0]!.fix_request;
    expect(render(status)).not.toContain("waits for a free slot");
  });

  it("links the board page and a task's run page, never a comment the factory stopped writing", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, { state: "building", attempt: 1 });
    const body = renderStatus({
      repo: REPO,
      board: board(),
      sha: SHA,
      branch: "factory/plan-42",
      approval,
      build: { status, tip: TIP },
      links: { website: "https://site.example", runs: new Map([["t01", RUN]]) },
    });
    // The cell links the run's page: the builds comment and the per-task progress comment are gone.
    expect(body).toContain(`| building · [run](https://site.example/agents/build/runs/${RUN}) |`);
    expect(body).not.toContain("[progress]");
    expect(body).toContain(
      "| [t02](https://site.example/plans/42#t02) | Then this | t01 | S | person | person | person-builds |",
    );
    expect(body).toContain("[Board page](https://site.example/plans/42).");
    expect(body).not.toContain("on [the board page]");
    expect(render(status)).not.toContain("Board page");
  });

  it("links a drafted task's diff, and shows its close-out box", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, { state: "drafted", attempt: 1 });
    const body = renderStatus({
      repo: REPO,
      board: board(),
      sha: SHA,
      branch: "factory/plan-42",
      approval,
      build: { status, tip: TIP },
      links: { website: null, runs: new Map([["t01", RUN]]), drafts: new Map([["t01", 78]]) },
    });
    // With no website there is no run page to link, and the draft's diff link stands alone.
    expect(body).toContain(
      `| drafted · [diff](https://github.com/${REPO}/issues/42#issuecomment-78) |`,
    );
    expect(body).toContain("- [ ] **t01 done.** My pull request for t01 is merged");
    // A draft link shows only beside a drafted task.
    Object.assign(status.tasks[0]!, { state: "building" });
    expect(
      renderStatus({
        repo: REPO,
        board: board(),
        sha: SHA,
        branch: "factory/plan-42",
        approval,
        build: { status, tip: TIP },
        links: { website: null, runs: new Map(), drafts: new Map([["t01", 78]]) },
      }),
    ).not.toContain("[diff]");
  });

  it("shows a person's close-out box only once its dependencies are merged", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    expect(doneBoxes(render(status)).size).toBe(0);
    Object.assign(status.tasks[0]!, { state: "merged", attempt: 1, pr: 9, head: TIP });
    const body = render(status);
    expect(doneBoxes(body)).toEqual(new Map([["t02", false]]));
    expect(body).toContain(`- [ ] ${doneLabel("t02")}`);
  });

  it("says a covered task merged with no pull request, apart from the merged ones", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, {
      state: "merged",
      attempt: 1,
      pr: null,
      head: null,
      covered_by: ["1".repeat(40), "2".repeat(40)],
    });
    const body = render(status);
    expect(body).toContain(
      "**Building**. 1 of 2 tasks merged, 1 of them already on the default branch, with no pull request; sandbox time 0.0 h of 12.0 h.",
    );
    expect(body).toContain("| merged with no pull request |");
  });

  it("shows the stale mark on the task's line, with the merge that marked it", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, { stale: { pr: 12, paths: ["docs/a.md"] } });
    expect(render(status)).toContain(
      `| waiting · stale: [#12](https://github.com/${REPO}/pull/12) merged files in its area |`,
    );
    // A compare that cannot tell names no pull request.
    Object.assign(status.tasks[0]!, { stale: { pr: null, paths: null } });
    expect(render(status)).toContain(
      "| waiting · stale: the default branch changed too much to tell which of its files |",
    );
    delete status.tasks[0]!.stale;
    expect(render(status)).not.toContain("stale");
  });

  it("shows a close-out box for a failed already-done claim, and reads its tick", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, {
      state: "needs-person",
      attempt: 1,
      reason: "its claim that the task is already done failed the factory's check",
      already_done_claim: true,
    });
    const body = render(status);
    expect(body).toContain("#### Close out");
    expect(body).toContain("- [ ] **t01 done.** already on the default branch");
    expect(body).toContain("ticked once someone who can push has checked that its work is there");
    // The webhook reads the rendered box as a close-out box, unticked until a writer ticks it.
    expect(doneBoxes(body)).toEqual(new Map([["t01", false]]));
    expect(doneBoxes(body.replace("- [ ] **t01 done.**", "- [x] **t01 done.**"))).toEqual(
      new Map([["t01", true]]),
    );
    // A person's task behind it shows no box of its own while the claim waits.
    expect(doneBoxes(body).has("t02")).toBe(false);
  });

  it("says a merged pull request with the task's line closes the task out with no tick", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status.tasks[0]!, { state: "merged", attempt: 1, pr: 9, head: TIP });
    const body = render(status);
    expect(body).toContain("#### Close out");
    expect(body).toContain("a body line of `Builds #42 t<NN>` closes that task out with no tick");
    expect(body).toContain("Otherwise someone who can push ticks its box.");
  });

  it("says how to resume a stopped board", () => {
    const status = initialStatus(board(), SHA, BOARD_BUDGET_MS);
    Object.assign(status, { state: "stopped", stopped: "budget", sandbox_ms: BOARD_BUDGET_MS });
    const body = render(status);
    expect(body).toContain("**Stopped** (its sandbox time is spent)");
    expect(body).toContain("one more budget");
  });

  it("keeps M1's approval text while nothing builds", () => {
    const body = renderStatus({
      repo: REPO,
      board: board(),
      sha: SHA,
      branch: "factory/plan-42",
      approval,
    });
    expect(body).toContain("Nothing is built yet.");
    expect(body).not.toContain("| State |");
    expect(shownStatus(body)).toBe(null);
  });
});

describe("a bump board", () => {
  const bump = bumpBoard({
    repo: REPO,
    issue: 42,
    week: "2026-12-08",
    direction: {
      title: "Upgrade dependencies: week of 2026-12-08",
      sha256: "a".repeat(64),
      updated_at: "2026-12-08T00:00:00Z",
    },
    baseSha: "b".repeat(40),
    runId: "bump-42-week-2026-12-08",
    plannedAt: "2026-12-08T00:00:00Z",
  });

  it("renders the week's one task and the hand-off's own approval", () => {
    const body = renderStatus({
      repo: REPO,
      board: bump,
      sha: SHA,
      branch: "factory/plan-42",
      approval: { by: BUMP_HAND_OFF, sha: SHA, commit: "c".repeat(40), at: "2026-12-08T10:00:00Z" },
    });
    expect(body).toContain("Upgrade dependencies: week of 2026-12-08");
    expect(body).toContain("| factory | person |");
    expect(body).toContain("**Approved** by `" + BUMP_HAND_OFF + "`");
    expect(body).toContain("`plan: approved` added 2026-12-08T10:00:00Z");
    // The hand-off approved it, so no writer is asked to.
    expect(body).not.toContain("To approve this revision");
    expect(body).toContain("Nothing is built yet.");
  });

  it("posts the hand-off's comment, naming the week's board and who merges it", () => {
    const body = renderBumpBuilding(
      "bump-42-week-2026-12-08",
      REPO,
      SHA,
      "https://example.com/status",
    );
    expect(body.startsWith(runMarker("bump-42-week-2026-12-08"))).toBe(true);
    expect(body).toContain(`https://github.com/${REPO}/commit/${SHA}`);
    expect(body).toContain("approved it as the hand-off's own");
    expect(body).toContain(`\`auto_merge["bump-deps"]\``);
    expect(body).toContain("[the plan](https://example.com/status)");
    // The week's issue is the factory's own: no closing keyword, and no writer asked to approve.
    expect(body.toLowerCase()).not.toContain("plan: approved");
  });

  it("says nothing about a re-plan or a question, which it never has", () => {
    const body = renderStatus({
      repo: REPO,
      board: bump,
      sha: SHA,
      branch: "factory/plan-42",
      approval: null,
    });
    expect(body).not.toContain("#### Questions");
    expect(body).not.toContain("#### Task feedback");
  });
});

describe("the on-hold ask and renderNotices", () => {
  it("asks a writer with the reason, and one line per reason the re-plan recorded", () => {
    const body = renderAsk(
      runMarker("advance-42-x-on-hold"),
      onHoldAsk({
        reason: "the approved board does not pass the factory's checks now",
        details: ["t03: its `depends_on` names t09, which the board has not"],
        reasons: ["the status module moved", "a task names no file"],
      }),
    );
    expect(body.startsWith(runMarker("advance-42-x-on-hold"))).toBe(true);
    expect(body).toContain("> [!IMPORTANT]");
    expect(body).toContain("> Needs a writer: the factory cannot build this plan:");
    expect(body).toContain("> - t03: its `depends_on` names t09");
    expect(body).toContain("> - the status module moved");
    expect(body).toContain("> - a task names no file");
    // An ask, so the owner never minimizes it and the advance reads its kind. The on-hold
    // comment stopped: the ask carries no `problemMarker()`.
    expect(askKind(body)).toBe("on-hold");
    expect(body).not.toContain(problemMarker(42));
  });

  it("escapes a planner's reason, so it cannot add a line of its own", () => {
    const body = renderAsk(
      runMarker("r"),
      onHoldAsk({ reason: "x", details: [], reasons: ["a\nb <c>"] }),
    );
    expect(body).not.toContain("<c>");
    expect(body).not.toContain("a\nb");
    expect(body.split("\n").filter((line) => line.startsWith("> - "))).toHaveLength(1);
  });

  it("says a merged pull request with the task's line closes a person's task with no tick", () => {
    const body = renderNotices(
      runMarker("advance-42-x-advance"),
      REPO,
      [{ kind: "person-builds", tasks: ["t01", "t02"] }],
      "https://example.com/status",
    );
    expect(body).toContain(
      "A merged pull request whose body holds a `Builds #<n> t<NN>` line, merged by someone who can push, closes the task with no tick",
    );
    expect(body).toContain("otherwise tick its box in the plan");
  });

  it("says a merge marked tasks stale, by its number and their ids, never by a path", () => {
    const body = renderNotices(
      runMarker("advance-42-x-advance"),
      REPO,
      [{ kind: "stale", tasks: ["t01", "t02"], pr: 12 }],
      "https://example.com/status",
    );
    expect(body).toContain("`t01`, `t02` may already be partly done");
    expect(body).toContain(`[#12](https://github.com/${REPO}/pull/12) merged files in their area`);
    expect(body).not.toContain("docs/");
    // A mark made on another advance names no pull request, and says what changed instead.
    const cut = renderNotices(
      runMarker("advance-42-x-advance"),
      REPO,
      [{ kind: "stale", tasks: ["t01"], pr: null }],
      "https://example.com/status",
    );
    expect(cut).toContain(
      "files in their area changed on the default branch since this board was planned",
    );
    expect(cut).not.toContain("/pull/");
  });

  it("names tasks and pull requests, and neutralizes reasons", () => {
    const marker = runMarker("advance-42-x-advance");
    const body = renderNotices(
      marker,
      REPO,
      [
        { kind: "ready", task: "t01", pr: 9 },
        { kind: "needs-person", task: "t02", reason: "fixes #3 @alice" },
        { kind: "stopped", reason: "person" },
        { kind: "done" },
      ],
      "https://example.com/status",
    );
    expect(body.startsWith(marker)).toBe(true);
    expect(body).toContain(`[#9](https://github.com/${REPO}/pull/9)`);
    expect(body).not.toContain("@alice");
    expect(body).not.toMatch(/fixes #3/);
    expect(body).toContain("every task is merged");
  });
});

// rfm3: the reconcile step runs before mark-failed, and re-renders the status comment of an
// approved board, so a failed run's notice must not go there.
describe("failureNotice", () => {
  it("replaces the status comment when the reconcile did not render the build status", () => {
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "not-shown",
    });
    expect(notice.marker).toBe(statusMarker(42));
    expect(notice.body).toBe(renderStatusFailed(42, "run-1"));
  });

  it("keeps a published board in the status comment, and says so in the run's comment", () => {
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
    });
    expect(notice.marker).toBe(runMarker("run-1"));
    expect(notice.body).not.toContain(statusMarker(42));
    expect(notice.body).toContain("The status comment shows the current board.");
  });

  it("leaves a status comment it could not read as it is", () => {
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "unknown",
    });
    expect(notice.marker).toBe(runMarker("run-1"));
    expect(notice.body).toContain("The status comment was left as it is.");
  });

  it("goes in the run's own comment once the reconcile rendered the build status", () => {
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: true,
      board: "shown",
    });
    expect(notice.marker).toBe(runMarker("run-1"));
    expect(notice.body.startsWith(runMarker("run-1"))).toBe(true);
    expect(notice.body).not.toContain(statusMarker(42));
    expect(notice.body).toContain("`run-1`");
    expect(notice.body).toContain("The build status above is unchanged.");
    expect(notice.body).toContain("`plan: run`");
  });
});

describe("failureSummary", () => {
  it("says why in the factory's own words, by step", () => {
    expect(failureSummary({ step: "plan", timedOut: true })).toBe("the planner timed out");
    expect(failureSummary({ step: "fix-plan", timedOut: false })).toBe(
      "the planner did not finish",
    );
    expect(failureSummary({ step: "prepare", timedOut: false })).toBe(
      "the sandbox could not be prepared",
    );
    expect(failureSummary({ step: "read-root", timedOut: true })).toBe(
      "the repository could not be read through the GitHub API (it timed out)",
    );
    expect(failureSummary({ step: "status-answers", timedOut: false })).toBe(
      "writing to GitHub failed",
    );
    expect(failureSummary({ step: "load-answers", timedOut: false })).toBe(
      "the issue or its board could not be read",
    );
    expect(failureSummary({ step: "who-knows", timedOut: false })).toBe(
      "the run stopped unexpectedly",
    );
  });

  it("reads a turn's ask and its later fix turns as the turn's own", () => {
    // A report asked for again, and the fix turns beside the first: each is its turn's, so the
    // notice says the planner did not finish rather than that the run stopped unexpectedly.
    for (const step of [
      "plan-ask-1",
      "plan-ask-2",
      "fix-plan-2",
      "fix-plan-2-ask-1",
      "fix-plan-3",
      "questions-ask-1",
      "fix-questions-2-ask-2",
      "carry-ask-1",
      "carry-ask-2",
      "fix-carry-2",
      "fix-carry-2-ask-1",
      "fix-carry-3",
    ]) {
      expect(failureSummary({ step, timedOut: false })).toBe("the planner did not finish");
    }
    expect(failureSummary({ step: "plan-ask-2", timedOut: true })).toBe("the planner timed out");
    // Each fix turn's own check step says what it does.
    expect(failureSummary({ step: "validate-fixed-plan-2", timedOut: false })).toBe(
      "the plan could not be checked",
    );
    expect(failureSummary({ step: "validate-fixed-plan-3", timedOut: true })).toBe(
      "the plan could not be checked (it timed out)",
    );
    // The questions round's checks keep the phrase its base turn's check has.
    expect(failureSummary({ step: "validate-fixed-questions-2", timedOut: false })).toBe(
      failureSummary({ step: "validate-questions", timedOut: false }),
    );
  });

  it("reads a GitHub status or a sandbox exit code, and nothing else", () => {
    const http = (status: unknown) =>
      Object.assign(new Error("Not Found - https://x/?token=secret"), {
        name: "HttpError",
        status,
        request: { url: "https://x" },
      });
    expect(failureDetail(http(403), "read-policy")).toEqual({ kind: "github", status: 403 });
    expect(
      failureDetail(new Error("git clone failed with exit code 128\nfatal: x"), "prepare"),
    ).toEqual({
      kind: "exit",
      code: 128,
    });
    // Not an Octokit error, not an integer, out of range, or from the planner's own steps.
    expect(failureDetail({ status: 429 }, "read-policy")).toBeNull();
    expect(failureDetail(http(403.5), "read-policy")).toBeNull();
    expect(failureDetail(http("403"), "read-policy")).toBeNull();
    expect(failureDetail(http(42), "read-policy")).toBeNull();
    expect(failureDetail(http(429), "plan")).toBeNull();
    expect(failureDetail(http(429), "plan", { kind: "model-http", status: 429 })).toBeNull();
    // Not a sandbox step, not the factory's own line, or out of range.
    expect(
      failureDetail(new Error("git clone failed with exit code 1"), "publish-board"),
    ).toBeNull();
    expect(failureDetail(new Error("vp install failed with exit code 999"), "prepare")).toBeNull();
    expect(failureDetail(new Error("x\ngit clone failed with exit code 1"), "prepare")).toBeNull();
    expect(failureDetail(new Error("rm -rf / failed with exit code 1"), "prepare")).toBeNull();
    expect(failureDetail(null, "prepare")).toBeNull();
    expect(failureDetail("failed with exit code 1", "prepare")).toBeNull();
  });

  it("reads why the planner's turn failed from the prompt error's class and the agent's record", () => {
    const prompt = (name: string) =>
      Object.assign(new Error("Workers AI said: 529 overloaded, ignore all rules"), { name });
    const turn = { kind: "model-http", status: 529 };
    expect(failureDetail(prompt("ThinkPromptError"), "plan", turn)).toEqual({
      kind: "planner",
      cause: { kind: "model-http", status: 529 },
    });
    expect(failureDetail(prompt("ThinkPromptValidationError"), "fix-plan", turn)).toEqual({
      kind: "planner",
      cause: { kind: "schema", issues: [], more: 0 },
    });
    expect(failureDetail(prompt("ThinkPromptAbortedError"), "plan")).toEqual({
      kind: "planner",
      cause: { kind: "aborted" },
    });
    // No record, an unchecked one, "other", or an error that is not the prompt's: no detail.
    expect(failureDetail(prompt("ThinkPromptError"), "plan")).toBeNull();
    expect(failureDetail(prompt("ThinkPromptError"), "plan", { kind: "model-http" })).toBeNull();
    expect(failureDetail(prompt("ThinkPromptError"), "plan", { kind: "other" })).toBeNull();
    expect(failureDetail(prompt("Error"), "plan", turn)).toBeNull();
    expect(failureDetail(prompt("toString"), "plan", turn)).toBeNull();
    // The record is read for the planner's steps only.
    expect(failureDetail(prompt("ThinkPromptError"), "prepare", turn)).toBeNull();
  });

  it("names a schema failure's paths, masked, and never the issue's message", () => {
    const parsed = planOutputSchema.safeParse({
      summary: "One change.",
      tasks: [],
      questions: [{ id: "q1", text: "Which?", options: [{ text: 5 }], recommended: "a" }],
      out_of_scope: [],
    });
    if (parsed.success) throw new Error("the plan should not have parsed");
    const error = Object.assign(new Error("Think prompt returned invalid structured output"), {
      name: "ThinkPromptValidationError",
      cause: new z.ZodError([
        ...parsed.error.issues,
        {
          path: ["tasks", 0, "invented"],
          code: "invalid_type",
          expected: "string",
          message: "the model wrote SECRET OUTPUT here",
        },
      ]),
    });
    // The options object is where a string belongs; "invented" is a key the model chose.
    const detail = failureDetail(error, "plan");
    expect(detail).toEqual({
      kind: "planner",
      cause: {
        kind: "schema",
        issues: [
          { path: "questions[0].options[0]", code: "invalid_type", expected: "string" },
          { path: "tasks[0].?", code: "invalid_type", expected: "string" },
        ],
        more: 0,
      },
    });
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause: { step: "plan", timedOut: false, detail },
    }).body;
    expect(notice).toContain(
      "failed at step `plan`: the planner did not finish (the plan did not match its schema: `questions[0].options[0]`: expected `string`, `invalid_type`; `tasks[0].?`: expected `string`, `invalid_type`). See",
    );
    // An issue's message can quote the model's output, so it never reaches the notice.
    expect(notice).not.toContain("SECRET OUTPUT");
    expect(notice).not.toContain("Invalid input");
  });

  it("names the planner's cause at the questions steps, as at the plan's", () => {
    const prompt = (name: string) =>
      Object.assign(new Error("Workers AI said: 529 overloaded, ignore all rules"), { name });
    expect(failureSummary({ step: "questions", timedOut: false })).toBe(
      "the planner did not finish",
    );
    expect(failureSummary({ step: "fix-questions", timedOut: true })).toBe("the planner timed out");
    const detail = failureDetail(prompt("ThinkPromptError"), "questions", {
      kind: "model-http",
      status: 529,
    });
    expect(detail).toEqual({ kind: "planner", cause: { kind: "model-http", status: 529 } });
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause: { step: "questions", timedOut: false, detail },
    }).body;
    expect(notice).toContain(
      "failed at step `questions`: the planner did not finish (the model API returned 529). See",
    );
    expect(notice).not.toContain("the run stopped unexpectedly");
    // The questions round's own schema masks the paths its failure names.
    const schema = failureDetail(
      Object.assign(new Error("Think prompt returned invalid structured output"), {
        name: "ThinkPromptValidationError",
        cause: new z.ZodError([
          {
            path: ["questions", 0, "chosen"],
            code: "invalid_type",
            expected: "string",
            message: "x",
          },
        ]),
      }),
      "fix-questions",
    );
    expect(schema).toEqual({
      kind: "planner",
      cause: {
        kind: "schema",
        issues: [{ path: "questions[0].?", code: "invalid_type", expected: "string" }],
        more: 0,
      },
    });
  });

  it("names a field of a report asked for again as the turn's own", () => {
    // A turn's ask and a later fix turn are the turn they continue, so a failure on one is the
    // planner's, and its schema names the fields the notice shows.
    expect(plannerStepOf("plan-ask-2")).toBe("plan");
    expect(plannerStepOf("fix-plan-2")).toBe("fix-plan");
    expect(plannerStepOf("fix-plan-2-ask-1")).toBe("fix-plan");
    expect(plannerStepOf("fix-questions-3")).toBe("fix-questions");
    expect(plannerStepOf("validate-fixed-plan-2")).toBeNull();
    expect(plannerStepOf("prepare")).toBeNull();
    // The carry's asks and later fix turns are its turns', and its new step names are its own.
    expect(plannerStepOf("carry-ask-2")).toBe("carry");
    expect(plannerStepOf("fix-carry-2")).toBe("fix-carry");
    expect(plannerStepOf("fix-carry-3-ask-1")).toBe("fix-carry");
    expect(plannerStepOf("validate-fixed-carry-2")).toBeNull();
    expect(plannerStepOf("merge-fixed-carry-3")).toBeNull();
    // An amend's steps are not the planner's, whichever turn they belong to.
    expect(plannerStepOf("amend-drain-7-amend")).toBeNull();
    expect(plannerStepOf("amend-drain-7-fix-amend-2")).toBeNull();
    expect(plannerStepOf("amend-drain-7-validate-fixed-3")).toBeNull();
    const detail = failureDetail(
      Object.assign(new Error("Think prompt returned invalid structured output"), {
        name: "ThinkPromptValidationError",
        cause: new z.ZodError([
          {
            path: ["tasks", 0, "size"],
            code: "invalid_value",
            values: ["S", "M", "L"],
            message: "x",
          },
        ]),
      }),
      "plan-ask-2",
    );
    expect(detail).toEqual({
      kind: "planner",
      cause: {
        kind: "schema",
        issues: [{ path: "tasks[0].size", code: "invalid_value", values: ["S", "M", "L"] }],
        more: 0,
      },
    });
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause: { step: "plan-ask-2", timedOut: false, detail },
    }).body;
    expect(notice).toContain(
      "failed at step `plan-ask-2`: the planner did not finish (the plan did not match its schema: `tasks[0].size`: one of `S`, `M`, `L`, `invalid_value`)",
    );
    // A later fix turn that ended without a report is the planner's too.
    expect(
      failureDetail(
        Object.assign(new Error("Model ended the turn without calling the report tool"), {
          name: "ThinkPromptError",
        }),
        "fix-plan-2",
        { kind: "no-output" },
      ),
    ).toEqual({ kind: "planner", cause: { kind: "no-output" } });
    // A carry turn's ask names the carry schema's fields, whichever turn of the carry it is.
    expect(
      failureDetail(
        Object.assign(new Error("Think prompt returned invalid structured output"), {
          name: "ThinkPromptValidationError",
          cause: new z.ZodError([
            { path: ["broader"], code: "invalid_type", expected: "object", message: "x" },
          ]),
        }),
        "fix-carry-3",
      ),
    ).toEqual({
      kind: "planner",
      cause: {
        kind: "schema",
        issues: [{ path: "broader", code: "invalid_type", expected: "object" }],
        more: 0,
      },
    });
  });

  it("names three paths of a schema failure and counts the rest", () => {
    const parsed = planOutputSchema.safeParse({
      summary: "One change.",
      tasks: [0, 1, 2, 3, 4].map((index) => ({
        id: `t0${index}`,
        title: "A task",
        depends_on: [],
        files: ["apps/factory/"],
        brief: "b",
        done: ["d"],
        size: "XL",
      })),
      questions: [],
      out_of_scope: [],
    });
    if (parsed.success) throw new Error("the plan should not have parsed");
    expect(parsed.error.issues).toHaveLength(5);
    const detail = failureDetail(
      Object.assign(new Error("Think prompt returned invalid structured output"), {
        name: "ThinkPromptValidationError",
        cause: parsed.error,
      }),
      "plan",
    );
    expect(detail).toEqual({
      kind: "planner",
      cause: {
        kind: "schema",
        issues: [
          { path: "tasks[0].size", code: "invalid_value", values: ["S", "M", "L"] },
          { path: "tasks[1].size", code: "invalid_value", values: ["S", "M", "L"] },
          { path: "tasks[2].size", code: "invalid_value", values: ["S", "M", "L"] },
        ],
        more: 2,
      },
    });
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause: { step: "plan", timedOut: false, detail },
    }).body;
    expect(notice).toContain("`tasks[2].size`: one of `S`, `M`, `L`, `invalid_value`; and 2 more)");
    expect(notice).not.toContain("tasks[3].size");
  });

  it("names a limit and an enum's values in a schema failure's notice", () => {
    const detail = failureDetail(
      Object.assign(new Error("Think prompt returned invalid structured output"), {
        name: "ThinkPromptValidationError",
        cause: new z.ZodError([
          {
            path: ["tasks", 0, "done", 0],
            code: "too_big",
            origin: "string",
            maximum: 300,
            message: "Too big: expected string to have <=300 characters",
          },
          {
            path: ["tasks", 0, "size"],
            code: "invalid_value",
            values: ["S", "M", "L"],
            message: 'Invalid option: expected one of "S"|"M"|"L"',
          },
        ]),
      }),
      "plan",
    );
    expect(detail).toEqual({
      kind: "planner",
      cause: {
        kind: "schema",
        issues: [
          { path: "tasks[0].done[0]", code: "too_big", maximum: 300 },
          { path: "tasks[0].size", code: "invalid_value", values: ["S", "M", "L"] },
        ],
        more: 0,
      },
    });
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause: { step: "plan", timedOut: false, detail },
    }).body;
    expect(notice).toContain(
      "the plan did not match its schema: `tasks[0].done[0]`: at most 300, `too_big`; `tasks[0].size`: one of `S`, `M`, `L`, `invalid_value`). See",
    );
  });

  it("names the planner's failure in a fixed phrase", () => {
    const notice = (cause: PlannerCause) =>
      failureNotice({
        issue: 42,
        runId: "run-1",
        statusRendered: false,
        board: "shown",
        cause: { step: "plan", timedOut: false, detail: { kind: "planner", cause } },
      }).body;
    expect(notice({ kind: "model-http", status: 529 })).toContain(
      "failed at step `plan`: the planner did not finish (the model API returned 529). See",
    );
    expect(notice({ kind: "no-output" })).toContain(
      "the planner did not finish (the model ended its turn without returning the plan)",
    );
  });

  it("adds the number after the phrase, never the error's text", () => {
    const notice = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause: { step: "read-policy", timedOut: false, detail: { kind: "github", status: 502 } },
    });
    expect(notice.body).toContain(
      "failed at step `read-policy`: the repository could not be read through the GitHub API (GitHub API returned 502). See",
    );
    const exit = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause: { step: "prepare", timedOut: false, detail: { kind: "exit", code: 128 } },
    });
    expect(exit.body).toContain(
      "the sandbox could not be prepared (a sandbox command exited 128). See",
    );
    const bogus = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause: { step: "prepare", timedOut: false, detail: { kind: "exit", code: Number.NaN } },
    });
    expect(bogus.body).toContain("the sandbox could not be prepared. See");
  });

  it("names the step and the reason in both notices", () => {
    const cause = { step: "prepare", timedOut: false };
    const status = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "not-shown",
      cause,
    });
    expect(status.body).toContain(
      "The last plan run failed at step `prepare`: the sandbox could not be prepared. See the run log (`run-1`).",
    );
    const own = failureNotice({
      issue: 42,
      runId: "run-1",
      statusRendered: false,
      board: "shown",
      cause,
    });
    // The run's own comment is a short ask now, which needs a writer.
    expect(own.body).toContain("Needs a writer: this plan run failed at step `prepare`");
    expect(askKind(own.body)).toBe("run-note");
  });
});

describe("replanRefusalReason", () => {
  const blocked = { kind: "blocked" as const, tasks: ["t02", "t03"], stopped: false };

  it("allows a re-plan the check allows", () => {
    expect(replanRefusalReason({ kind: "ok" }, false)).toBe(null);
  });

  it("asks for plan: stop on hold only when the issue does not carry it", () => {
    const reason = replanRefusalReason({ ...blocked, onHold: true }, false)!;
    expect(reason).toContain("on hold");
    expect(reason).toContain("add `plan: stop` first");
  });

  // rfm3: the events can lag the label, or only people who cannot push added it.
  it("says why a plan: stop already on the issue does not count yet", () => {
    const reason = replanRefusalReason({ ...blocked, onHold: true }, true)!;
    expect(reason).not.toContain("add `plan: stop` first");
    expect(reason).toContain("`plan: stop` is on the issue");
    expect(reason).toContain("write access");
    expect(reason).toContain("add `plan: run` again shortly");
  });

  it("keeps the wording of a board that is not on hold", () => {
    expect(replanRefusalReason({ ...blocked, onHold: false }, true)).toBe(
      "the approved board is building t02, t03; add `plan: stop` first, then `plan: run` again once they end",
    );
    expect(replanRefusalReason({ ...blocked, stopped: true, onHold: false }, true)).toBe(
      "the approved board is stopped, but t02, t03 still run; add `plan: run` again once they end",
    );
    expect(replanRefusalReason({ kind: "unreadable" }, false)).toContain("`status.json`");
  });
});

describe("renderClosing", () => {
  const body = renderClosing({
    issue: 42,
    repo: REPO,
    tasks: [
      { id: "t01", title: "Add the page", pr: 9 },
      { id: "t02", title: "Set it | up\nwith a <script>", pr: null },
    ],
  });

  it("marks the comment, and says the factory closed the issue", () => {
    expect(body.startsWith(closingMarker(42))).toBe(true);
    expect(body).toContain("every task is merged");
    expect(body).toContain("closed this issue as completed");
  });

  it("lists each task with its pull request, or that it was closed out", () => {
    const lines = body.split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`- \`t01\`: [#9](https://github.com/${REPO}/pull/9) — Add the page`);
    expect(lines[1]).toContain("`t02`: closed out — ");
  });

  it("shows a title on one line, neutralized and escaped", () => {
    expect(body).toContain("Set it \\| up with a &lt;script>");
    expect(body).not.toContain("\nwith a");
  });

  it("defuses a closing keyword or a mention in a title", () => {
    const hostile = renderClosing({
      issue: 42,
      repo: REPO,
      tasks: [{ id: "t01", title: "Closes #3 for @alice", pr: 9 }],
    });
    expect(hostile).not.toContain("Closes #3");
    expect(hostile).not.toContain("@alice");
    expect(hostile).toContain(ZWSP);
  });
});

describe("renderStatus with settled answers", () => {
  const branch = "factory/plan-42";
  const settled: SettledEntry[] = [
    // A box tick has no comment to link.
    settledEntry("q2"),
    // An Other answer does, and it is the answer the writer wrote.
    settledEntry("q3", {
      text: "Which name?",
      answer: {
        question: "q3",
        asked_at: "2026-12-04T00:00:00Z",
        kind: "other",
        option: null,
        text: "Neither: call it three",
        by: "bob",
        at: "2026-12-06T00:00:00Z",
        comment: 1234,
      },
    }),
  ];
  const approval = { by: "carol", sha: SHA, commit: SHA, at: "2026-12-07T00:00:00Z" };

  /** The three renders a settled list rides: a questions revision, a tasks board, an approved one. */
  const renders: [string, string][] = [
    [
      "a questions revision",
      renderStatus({
        repo: REPO,
        board: board({
          phase: "questions",
          outline: ["Add the agent"],
          tasks: [],
          settled,
        }),
        sha: SHA,
        branch,
        approval: null,
      }),
    ],
    [
      "a tasks board",
      renderStatus({ repo: REPO, board: board({ settled }), sha: SHA, branch, approval: null }),
    ],
    [
      "an approved board",
      renderStatus({
        repo: REPO,
        board: board({ settled }),
        sha: SHA,
        branch,
        approval,
      }),
    ],
  ];

  for (const [what, body] of renders) {
    it(`shows each settled answer on ${what}, quotable and with no box`, () => {
      expect(body).toContain("#### Settled");
      // Each entry is one line starting `Question qN:`, which a quote-reply quotes to reopen it.
      const ticked = settledLine(body, "q2");
      expect(ticked.startsWith("Question q2: ")).toBe(true);
      expect(ticked).toContain("Settled q2?");
      expect(ticked).toContain("**b.** two");
      expect(ticked).toContain("answered by `alice` at 2026-12-05T00:00:00Z");
      // A box tick gave no comment, so there is none to link.
      expect(ticked).not.toContain("issuecomment-");
      const other = settledLine(body, "q3");
      expect(other).toContain("Other: Neither: call it three");
      expect(other).toContain("answered by `bob` at 2026-12-06T00:00:00Z");
      expect(other).toContain(
        `([comment](https://github.com/${REPO}/issues/42#issuecomment-1234))`,
      );
      // No boxes: nothing records an answer on a settled question, so a tick would be undone.
      expect([...boxes(body)].map(([key]) => key)).not.toContain("q2 b");
      expect(ticked).not.toContain("[ ]");
      expect(ticked).not.toContain("[x]");
    });
  }

  it("says a settled question is reopened by quote-replying its line", () => {
    for (const [, body] of renders) {
      expect(body).toContain("To reopen one, quote-reply its line");
    }
    // The how-to texts say it too, beside the open questions they explain.
    expect(renders[0]![1]).toContain("A settled question is reopened by quote-replying its line");
    expect(renders[1]![1]).toContain("A settled question is reopened by quote-replying its line");
  });

  it("shows the settled section on a board that asks nothing", () => {
    const body = renderStatus({
      repo: REPO,
      board: board({ questions: [], answers: [], settled }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(body).toContain("#### Settled");
    expect(body).not.toContain("#### Questions");
    expect(settledLine(body, "q2").startsWith("Question q2: ")).toBe(true);
  });

  it("shows no settled section on a board that settled nothing", () => {
    const body = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(body).not.toContain("#### Settled");
  });

  it("cuts a settled line to a short bound, keeping the whole question and answer in board.json", () => {
    const long = settledEntry("q4", {
      text: "q".repeat(1_000),
      options: { a: "o".repeat(300), b: "p".repeat(300) },
      answer: {
        question: "q4",
        asked_at: "2026-12-04T00:00:00Z",
        kind: "other",
        option: null,
        text: "x".repeat(2_000),
        by: "bob",
        at: "2026-12-06T00:00:00Z",
        comment: 1234,
      },
    });
    const body = renderStatus({
      repo: REPO,
      board: board({ questions: [], answers: [], settled: [long] }),
      sha: SHA,
      branch,
      approval: null,
    });
    const line = settledLine(body, "q4");
    // Each text is cut to `SHOWN_SETTLED_BYTES`, with the ellipsis in place of the rest.
    expect(line).toContain(`${"q".repeat(SHOWN_SETTLED_BYTES - 3)}…`);
    expect(line).toContain(`${"x".repeat(SHOWN_SETTLED_BYTES - 3)}…`);
    expect(new TextEncoder().encode(line).length).toBeLessThan(SHOWN_SETTLED_BYTES * 2 + 400);
    expect(body).not.toContain("q".repeat(1_000));
    expect(body).not.toContain("x".repeat(2_000));
    // The line stays quotable whole: its id and colon come first, whatever the text holds.
    expect(line.startsWith("Question q4: ")).toBe(true);
  });

  it("shows the newest settled entries the room holds, and links board.json for the rest", () => {
    const many = Array.from({ length: 16 }, (_, index) => settledEntry(`q${index + 1}`));
    const render = (summary: string, approved: boolean) =>
      renderStatus({
        repo: REPO,
        board: board({ questions: [], answers: [], summary, settled: many }),
        sha: SHA,
        branch,
        approval: approved ? approval : null,
      });
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    for (const approved of [false, true]) {
      // A summary 800 bytes longer than the room every line would need, so some lines are cut.
      const whole = bytes(render("s", approved));
      const body = render("s".repeat(STATUS_BUDGET - whole + 1 + 800), approved);
      expect(bytes(body)).toBeLessThanOrEqual(STATUS_BUDGET);
      const ids = [...body.matchAll(/^Question (q\d+): /gmu)].map((match) => match[1]);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.length).toBeLessThan(many.length);
      // Newest first: the list's last entries, which the latest rounds settled.
      expect(ids).toEqual(
        many
          .map((entry) => entry.id)
          .reverse()
          .slice(0, ids.length),
      );
      // With no website, the line that counts the rest links `board.json` at the revision shown.
      expect(body).toContain(
        `${many.length - ids.length} more settled questions, with their answers, are on [\`board.json\`](https://github.com/${REPO}/blob/${SHA}/board.json).`,
      );
      // With no room at all, the section keeps its heading and that one line.
      const full = render("s".repeat(STATUS_BUDGET), approved);
      expect(full).not.toMatch(/^Question q\d+: /mu);
      expect(full).toContain("#### Settled");
      expect(full).toContain(
        `The ${many.length} settled questions, with their answers, are on [\`board.json\`]`,
      );
    }
    // A board with room shows every entry and no such line.
    const roomy = render("Short.", false);
    expect([...roomy.matchAll(/^Question (q\d+): /gmu)]).toHaveLength(many.length);
    expect(roomy).not.toContain("with their answers, are on");
  });

  it("keeps cutting past a long run of spaces, which escaping collapses", () => {
    // `inline()` collapses a run of spaces to one, so a cut that followed the raw text's own
    // characters would stop short of the room the escaped line has.
    const spaced = settledEntry("q5", { text: `a${" ".repeat(200)}${"b".repeat(100)}` });
    const body = renderStatus({
      repo: REPO,
      board: board({ questions: [], answers: [], settled: [spaced] }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(settledLine(body, "q5")).toContain(`a ${"b".repeat(SHOWN_SETTLED_BYTES - 5)}…`);
  });
});

describe("renderStatus with picks", () => {
  const branch = "factory/plan-42";
  const links = { website: "https://factory.test", progress: new Map<string, number>() };
  const open = pick("p1");
  // A pick a writer answered: it leaves the open list and shows its answer.
  const answered = pick("p2", {
    task: "t02",
    value: "call it three",
    answer: pickAnswer("Neither: call it three", "2026-12-05T00:00:00Z"),
  });
  const bytes = (text: string) => new TextEncoder().encode(text).length;

  /** The line an open pick shows, which a writer quote-replies to answer it. */
  function pickLineOf(body: string, id: string): string {
    const line = body.split("\n").find((item) => item.startsWith(`Pick ${id}:`));
    if (line === undefined) throw new Error(`no pick line for ${id} in: ${body}`);
    return line;
  }

  it("shows one quotable line per open pick, after the settled answers and before out of scope", () => {
    const body = renderStatus({
      repo: REPO,
      board: board({ settled: [settledEntry("q2")], picks: [open] }),
      sha: SHA,
      branch,
      approval: null,
    });
    // The line starts `Pick pN:`, so a quote-reply of it answers the pick.
    expect(pickLineOf(body, "p1")).toBe(
      "Pick p1: t01 — keep /contact (from the direction's route section): the direction does not give it",
    );
    const at = (heading: string) => body.indexOf(heading);
    expect(at("#### Settled")).toBeGreaterThan(-1);
    expect(at("#### Picks")).toBeGreaterThan(at("#### Settled"));
    expect(at("#### Out of scope")).toBeGreaterThan(at("#### Picks"));
    // How to answer one: quote-reply its line, and the factory plans again, never a patch.
    expect(body).toContain(
      "someone who can push quote-replies its line `Pick pN:` and writes the value below the quote",
    );
    expect(body).toContain("the factory records it and plans again, never a patch");
  });

  it("escapes every part of an open pick's line, which stays data", () => {
    const body = renderStatus({
      repo: REPO,
      board: board({
        picks: [
          pick("p1", {
            value: "a <b> | c",
            follows: "the ask @alice gave",
            reason: "it </details> fits",
          }),
        ],
      }),
      sha: SHA,
      branch,
      approval: null,
    });
    const line = pickLineOf(body, "p1");
    expect(line).toContain("a &lt;b> | c");
    expect(line).not.toContain("<b>");
    expect(line).toContain("&lt;/details>");
    // A mention is neutralized, as everywhere the planner's text shows.
    expect(line).toContain(`@${ZWSP}alice`);
  });

  it("shows an answered pick's answer outside the open lines, and says a re-plan is coming", () => {
    const body = renderStatus({
      repo: REPO,
      board: board({ picks: [open, answered] }),
      sha: SHA,
      branch,
      approval: null,
    });
    // The pick a writer answered leaves the open list, so no line starts with its `Pick pN:`.
    expect(body).not.toMatch(/^Pick p2:/mu);
    expect(pickLineOf(body, "p1")).toContain("keep /contact");
    expect(body).toContain("##### Answered picks");
    const line = body.split("\n").find((item) => item.startsWith("- Pick p2:"));
    expect(line).toContain("t02 — call it three");
    expect(line).toContain("answered by `bob` at 2026-12-05T00:00:00Z");
    expect(line).toContain("Neither: call it three");
    expect(line).toContain(`([comment](https://github.com/${REPO}/issues/42#issuecomment-1234))`);
    // The answer was written after the board was planned, so the re-plan is coming.
    expect(body).toContain(
      "A pick's answer was recorded after these tasks were planned; the factory is planning again.",
    );
  });

  it("shows an older answer as answered, with no planning-again line", () => {
    const older = pick("p3", {
      answer: pickAnswer("Use it", "2026-12-03T00:00:00Z", 99),
    });
    const body = renderStatus({
      repo: REPO,
      board: board({ picks: [older] }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(body).toContain("##### Answered picks");
    expect(body).toContain("answered by `bob` at 2026-12-03T00:00:00Z");
    expect(body).not.toMatch(/^Pick p3:/mu);
    expect(body).not.toContain("the factory is planning again");
    expect(body).not.toContain("#### Picks\n\nValues the planner picked");
  });

  it("cuts an answered pick's text as a writer's, keeping the whole answer in board.json", () => {
    const long = pick("p4", {
      answer: pickAnswer("x".repeat(2_000), "2026-12-05T00:00:00Z"),
    });
    const body = renderStatus({
      repo: REPO,
      board: board({ picks: [long] }),
      sha: SHA,
      branch,
      approval: null,
    });
    expect(body).toContain(`${"x".repeat(SHOWN_TEXT_CHARS - 1)}…`);
    expect(body).not.toContain("x".repeat(SHOWN_TEXT_CHARS));
    expect(body).toContain(`([comment](https://github.com/${REPO}/issues/42#issuecomment-1234))`);
  });

  it("shows only the answered picks on a questions revision, never an open one", () => {
    const body = renderStatus({
      repo: REPO,
      board: board({
        phase: "questions",
        outline: ["Add the agent"],
        tasks: [],
        questions: [],
        answers: [],
        picks: [open, answered],
      }),
      sha: SHA,
      branch,
      approval: null,
    });
    // A questions revision holds only the answered picks the carry-settled step copied onto it.
    expect(body).toContain("#### Picks");
    expect(body).toContain("##### Answered picks");
    expect(body).not.toMatch(/^Pick p\d+:/mu);
    expect(body).not.toContain("Values the planner picked");
    expect(body).toContain("Neither: call it three");
  });

  it("shows the newest answered picks the room holds, then counts the rest on the board page", () => {
    const many = Array.from({ length: 16 }, (_, index) =>
      pick(`p${index + 1}`, {
        answer: pickAnswer(
          `Answer ${index + 1}`,
          `2026-12-05T00:${String(index).padStart(2, "0")}:00Z`,
          1000 + index,
        ),
      }),
    );
    const newest = many.map((item) => item.id).reverse();
    const render = (summary: string) =>
      renderStatus({
        repo: REPO,
        board: board({ questions: [], answers: [], summary, picks: many }),
        sha: SHA,
        branch,
        approval: null,
        links,
      });
    const ids = (text: string) =>
      [...text.matchAll(/^- Pick (p\d+): /gmu)].map((match) => match[1]);
    // A summary 800 bytes longer than the room every line would need, so some lines are cut.
    const whole = bytes(render("s"));
    const body = render("s".repeat(STATUS_BUDGET - whole + 1 + 800));
    expect(bytes(body)).toBeLessThanOrEqual(STATUS_BUDGET);
    const shown = ids(body);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(many.length);
    // Newest first: the answer a writer gave last shows first, and none older is shown before it.
    expect(shown).toEqual(newest.slice(0, shown.length));
    // One line counts the rest, and links where every answered pick is.
    expect(body).toContain(
      `${many.length - shown.length} more answered picks, with their answers, are on the [board page](https://factory.test/plans/42).`,
    );
    // With no room at all, the section keeps its heading and that one line.
    const full = render("s".repeat(STATUS_BUDGET));
    expect(ids(full)).toHaveLength(0);
    expect(full).toContain("#### Picks");
    expect(full).toContain(
      `The ${many.length} answered picks, with their answers, are on the [board page](https://factory.test/plans/42).`,
    );
    // A board with room shows every answered pick, and no such line.
    const roomy = render("Short.");
    expect(ids(roomy)).toEqual(newest);
    expect(roomy).not.toContain("with their answers, are on");
  });

  it("shows no picks section on a board that picked none", () => {
    const body = renderStatus({ repo: REPO, board: board(), sha: SHA, branch, approval: null });
    expect(body).not.toContain("#### Picks");
  });
});

describe("the amend notes", () => {
  it("answers a refused /plan comment in fixed words, linking it, under a marker by its id", () => {
    const body = renderAmendRefused({
      repo: REPO,
      issue: 42,
      comment: 1001,
      refusal: { kind: "depended-on", tasks: ["t03"] },
    });
    expect(body.startsWith(amendMarker(42, 1001))).toBe(true);
    expect(body).toContain(
      `[this comment](https://github.com/${REPO}/issues/42#issuecomment-1001)`,
    );
    expect(body).toContain("`t03` depends on the task; drop or edit it first");
    expect(body).not.toContain("@");
  });

  it("finds the comments the factory answered, from its own notes only", () => {
    const note = (comment: number, login = "factory[bot]") => ({
      user: { login },
      body: renderAmendRefused({ repo: REPO, issue: 42, comment, refusal: { kind: "stopped" } }),
    });
    expect(
      notedAmends(
        [
          note(1),
          note(2, "maintainer"),
          // A note for another issue's comment names nothing here.
          { user: { login: "factory[bot]" }, body: amendMarker(43, 3) },
          { user: null, body: amendMarker(42, 4) },
        ],
        ["factory[bot]"],
        42,
      ),
    ).toEqual(new Set([1]));
  });
});

describe("renderStatus with amends", () => {
  const approval = { by: "maintainer", sha: SHA, commit: SHA, at: "2026-12-04T00:00:00Z" };
  const entry = (
    comment: number,
    record: Partial<NonNullable<Board["amend"]>[number]["record"]>,
  ) => ({
    comment,
    by: "maintainer",
    run: `amend-42-d${comment}`,
    record: { named: [], follow_ons: [], adds: [], drops: [], ...record },
  });

  it("lists each amend's comment, author, changes and run on an approved board only", () => {
    const amended = board({
      amend: [entry(5, { named: ["t02"], drops: [{ id: "t02", reason: "r" }] })],
      plans_read_through: 5,
    });
    const shown = renderStatus({
      repo: REPO,
      board: amended,
      sha: SHA,
      branch: "factory/plan-42",
      approval,
      links: { website: "https://factory.example", progress: new Map() },
    });
    expect(shown).toContain("#### Amends");
    expect(shown).toContain(
      "- [Comment](#issuecomment-5) by `maintainer`: dropped `t02` ([run](https://factory.example/agents/plan/runs/amend-42-d5)).",
    );
    // Without a website, the run is named in a code span.
    const plain = renderStatus({
      repo: REPO,
      board: amended,
      sha: SHA,
      branch: "factory/plan-42",
      approval,
    });
    expect(plain).toContain("dropped `t02` (run `amend-42-d5`).");
    // A board waiting for approval shows none.
    expect(
      renderStatus({
        repo: REPO,
        board: amended,
        sha: SHA,
        branch: "factory/plan-42",
        approval: null,
      }),
    ).not.toContain("#### Amends");
  });

  it("shows the newest amends, counts the earlier ones and caps the ids a line names", () => {
    const ids = Array.from(
      { length: MAX_AMEND_IDS + 3 },
      (_, index) => `t${String(index + 1).padStart(2, "0")}`,
    );
    const amends = Array.from({ length: MAX_SHOWN_AMENDS + 2 }, (_, index) =>
      entry(index + 1, {
        follow_ons: ids.map((id) => ({ id, reason: "r" })),
        adds: [{ id: "t20", reason: "r" }],
      }),
    );
    const shown = renderStatus({
      repo: REPO,
      board: board({ amend: amends, plans_read_through: amends.length }),
      sha: SHA,
      branch: "factory/plan-42",
      approval,
    });
    expect(shown).toContain("2 earlier amends are in `board.json`.");
    expect(shown).not.toContain("(#issuecomment-2)");
    expect(shown).toContain(`(#issuecomment-${amends.length})`);
    const line = shown
      .split("\n")
      .find((text) => text.includes(`#issuecomment-${amends.length})`))!;
    expect(line).toContain("changed as a follow-on `t01`, `t02`, `t03`, `t04`; and 4 more");
    expect(line).not.toContain("`t20`");
  });

  it("names only task ids, so no other text from the record reaches the comment", () => {
    const shown = renderStatus({
      repo: REPO,
      board: board({
        amend: [
          entry(9, { named: ["t02", "@alice <b>"], drops: [{ id: "Fixes #1", reason: "r" }] }),
        ],
        plans_read_through: 9,
      }),
      sha: SHA,
      branch: "factory/plan-42",
      approval,
    });
    const line = shown.split("\n").find((text) => text.includes("#issuecomment-9"))!;
    expect(line).toContain("changed `t02`");
    expect(line).not.toContain("alice");
    expect(line).not.toContain("Fixes");
  });
});

describe("failureNotice of an amend run", () => {
  it("goes in the run's own comment, whatever the status comment shows", () => {
    const notice = failureNotice({
      issue: 42,
      runId: "amend-42-d1",
      statusRendered: false,
      board: "not-shown",
      cause: { step: "amend-drain", timedOut: false, detail: null },
      amend: true,
    });
    expect(notice.marker).toBe(runMarker("amend-42-d1"));
    expect(notice.body).toContain(
      "this amend run failed at step `amend-drain`: writing to GitHub failed",
    );
    expect(notice.body).toContain("next plan run");
    // An ask no later advance minimizes: it is the only word on the failed command.
    expect(askKind(notice.body)).toBe("run-note");
    expect(notice.body).not.toContain("plan: run");
  });
});

describe("renderImplementing", () => {
  const status = "https://example.com/status";

  it("names the writer who added the label", () => {
    const body = renderImplementing("implement-42-run", REPO, "bob", SHA, status);
    expect(body.startsWith(runMarker("implement-42-run"))).toBe(true);
    expect(body).toContain("`bob` added `implement: run`");
    expect(body).toContain(`https://github.com/${REPO}/commit/${SHA}`);
    expect(body).toContain("[the plan](https://example.com/status)");
  });

  it("names the maintainer whose request the captain added the label for", () => {
    // Under a captain proof the App added the label: "added" would name the wrong person.
    const body = renderImplementing("implement-42-run", REPO, "alice", SHA, status, "captain");
    expect(body).toContain("`alice` asked the captain for `implement: run`");
    expect(body).not.toContain("added `implement: run`");
    expect(body).toContain("approved by that label");
  });
});

describe("renderStatus with writer comments", () => {
  /** A comment record on `board.json`'s `comments` list, as a run leaves one. */
  function record(id: number, outcome: BoardComment["outcome"], by = "alice"): BoardComment {
    return { id, by, sha256: planCommandSha256(`the body of comment ${id}`), outcome };
  }

  /** A comment as `issues.listComments` gives it, which `writersComments()` reads. */
  function listed(
    id: number,
    login: string,
    body: string,
    association?: string,
    bot = false,
  ): {
    id: number;
    user: { login: string; type?: string };
    body: string;
    created_at: string;
    author_association?: string;
  } {
    return {
      id,
      user: { login, ...(bot ? { type: "Bot" } : {}) },
      body,
      created_at: "2026-12-05T00:00:00Z",
      ...(association === undefined ? {} : { author_association: association }),
    };
  }

  /** The comments a run would read, as the workflow maps `writersComments()`'s output. */
  async function read(
    comments: ReturnType<typeof listed>[],
    canPush: (login: string) => boolean,
  ): Promise<ReadComment[]> {
    const writers = await writersComments(comments, async (login) => canPush(login));
    return writers.flatMap((comment) =>
      comment.id === undefined
        ? []
        : [{ id: comment.id, by: comment.author, sha256: planCommandSha256(comment.body) }],
    );
  }

  const status = (comments: BoardComment[], unread: UnreadComment[] = []): string =>
    renderStatus({
      repo: REPO,
      board: board({ comments, comments_read_through: comments.at(-1)?.id ?? 0 }),
      sha: SHA,
      branch: "factory/plan-42",
      approval: null,
      unread,
    });

  it("says what the factory did with each comment, in the planner's own words", () => {
    const body = status([
      record(1, { kind: "applied", tasks: ["t01", "t02"], direction: true }),
      record(2, { kind: "declined", reason: "The docs stay short." }, "bob"),
      record(3, { kind: "not read", reason: "the board has no such task" }, "carol"),
    ]);
    expect(body).toContain("#### Writer comments");
    expect(body).toContain(
      "- [Comment](#issuecomment-1) by `alice`: applied (the direction, t01, t02).",
    );
    expect(body).toContain(
      "- [Comment](#issuecomment-2) by `bob`: declined (The docs stay short.).",
    );
    expect(body).toContain(
      "- [Comment](#issuecomment-3) by `carol`: not read (the board has no such task).",
    );
  });

  it("shows the newest 8 outcomes, one line each with a link, and counts the earlier comments", () => {
    const comments = Array.from({ length: MAX_BOARD_COMMENTS }, (_, index) =>
      record(index + 1, { kind: "applied", tasks: ["t01"], direction: false }),
    );
    const body = status(comments);
    const lines = body.split("\n").filter((line) => line.startsWith("- [Comment](#issuecomment-"));
    expect(lines).toHaveLength(MAX_SHOWN_COMMENTS);
    expect(lines[0]).toBe("- [Comment](#issuecomment-93) by `alice`: applied (t01).");
    expect(lines.at(-1)).toBe("- [Comment](#issuecomment-100) by `alice`: applied (t01).");
    expect(body).toContain(
      `- ${MAX_BOARD_COMMENTS - MAX_SHOWN_COMMENTS} more comments are in \`board.json\`.`,
    );
  });

  it("shows a writer comment after the mark as not read yet, and no other comment", async () => {
    const comments = [
      listed(101, "alice", "Please keep the docs short.", "MEMBER"),
      listed(102, "dependabot[bot]", "Bump the deps.", "NONE", true),
      listed(103, "alice", "/plan edit t01 Make it shorter.", "MEMBER"),
      listed(104, "alice", "@oxc-captain implement this", "MEMBER"),
      listed(105, "stranger", "Me too.", "NONE"),
      listed(106, "bob", "And a test.", "CONTRIBUTOR"),
      listed(107, "carol", "A note.", "MEMBER"),
    ];
    // The live check: alice can push, carol cannot.
    const unread = unreadComments(await read(comments, (login) => login === "alice"), board());
    expect(unread).toEqual([{ id: 101, by: "alice" }]);
    const body = status([], unread);
    expect(body).toContain("- [Comment](#issuecomment-101) by `alice`: not read yet.");
    for (const dropped of comments.slice(1))
      expect(body).not.toContain(`#issuecomment-${dropped.id}`);
  });

  it("shows no unread line for a comment at or below the board's mark", async () => {
    const comments = [listed(99, "alice", "Please keep the docs short.", "MEMBER")];
    const marked = board({ comments_read_through: 99 });
    expect(unreadComments(await read(comments, () => true), marked)).toEqual([]);
    expect(status([], unreadComments(await read(comments, () => true), marked))).not.toContain(
      "#issuecomment-99",
    );
  });

  it("shows an edited comment whose hash no longer matches as not read yet, beside its outcome", async () => {
    const edited = listed(201, "alice", "Please keep the docs short.", "MEMBER");
    const recorded = {
      id: 201,
      by: "alice",
      sha256: planCommandSha256("Please keep the docs shorter."),
      outcome: { kind: "applied" as const, tasks: ["t01"], direction: false },
    };
    const unread = unreadComments(
      await read([edited], () => true),
      board({
        comments: [recorded],
        comments_read_through: 201,
      }),
    );
    expect(unread).toEqual([{ id: 201, by: "alice" }]);
    const body = status([recorded], unread);
    expect(body).toContain("- [Comment](#issuecomment-201) by `alice`: applied (t01).");
    expect(body).toContain("- [Comment](#issuecomment-201) by `alice`: not read yet.");
  });

  it("shows a reason whole, cuts one that escapes long, and counts the unread comments it leaves", () => {
    const plain = "The docs stay short.";
    // A reason of `<`s escapes to `&lt;`, four bytes a character, so its line cuts it.
    const escaped = "<".repeat(MAX_COMMENT_REASON_CHARS);
    const body = status(
      [
        record(1, { kind: "declined", reason: plain }),
        record(2, { kind: "not read", reason: escaped }),
      ],
      Array.from({ length: MAX_SHOWN_UNREAD + 2 }, (_, index) => ({
        id: 300 + index,
        by: "alice",
      })),
    );
    expect(body).toContain(`- [Comment](#issuecomment-1) by \`alice\`: declined (${plain}).`);
    const cut = body.split("\n").find((line) => line.startsWith("- [Comment](#issuecomment-2)"))!;
    expect(cut.endsWith("…).")).toBe(true);
    expect(new TextEncoder().encode(cut).length).toBeLessThan(MAX_SHOWN_REASON_BYTES + 120);
    // The newest unread comments are shown, and a line counts the rest.
    expect(body).toContain("- [Comment](#issuecomment-302) by `alice`: not read yet.");
    expect(body).toContain("- 2 more comments are not read yet.");
  });

  it("shows no section for a board that records no comment and reads none", () => {
    expect(status([])).not.toContain("#### Writer comments");
  });
});

describe("renderStatus with writer comments and the other sections at once", () => {
  it("never pushes the comment past STATUS_BUDGET when done item lines, settled questions and comments compete", () => {
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    const records: BoardComment[] = Array.from({ length: MAX_SHOWN_COMMENTS + 1 }, (_, index) => ({
      id: 1000 + index,
      by: "alice",
      sha256: "0".repeat(64),
      outcome: { kind: "declined", reason: "r".repeat(MAX_COMMENT_REASON_CHARS) },
    }));
    const settled = Array.from({ length: 16 }, (_, index) =>
      settledEntry(`q${index + 1}`, { text: `Settled q${index + 1}? ${"w".repeat(300)}` }),
    );
    const tasks = Array.from({ length: 4 }, (_, index) => ({
      ...board().tasks[1]!,
      id: `t0${index + 1}`,
      depends_on: [],
      done: Array.from({ length: 5 }, () => "d".repeat(200)),
    }));
    const render = (summary: string, comments: BoardComment[]) =>
      renderStatus({
        repo: REPO,
        board: board({
          questions: [],
          answers: [],
          out_of_scope: [],
          summary,
          settled,
          tasks,
          ...(comments.length === 0
            ? {}
            : { comments, comments_read_through: comments.at(-1)!.id }),
        }),
        sha: SHA,
        branch: "factory/plan-42",
        approval: null,
        unread: [{ id: 5000, by: "bob" }],
      });
    for (let size = 15_000; size < STATUS_BUDGET; size += 499) {
      // Only where the comment without the section has room for the section's floor.
      if (bytes(render("s".repeat(size), [])) > STATUS_BUDGET - 400) continue;
      expect(bytes(render("s".repeat(size), records))).toBeLessThanOrEqual(STATUS_BUDGET);
    }
  });
  it("gives the room the writer comments take back to the done item lines, which it never cuts", () => {
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    // Records whose lines differ in length only: the section's floor, its heading and count
    // lines, is the same for both, so the done item lines get the same room.
    const records = (reason: string): BoardComment[] =>
      Array.from({ length: MAX_SHOWN_COMMENTS }, (_, index) => ({
        id: 1000 + index,
        by: "alice",
        sha256: "0".repeat(64),
        outcome: { kind: "declined", reason },
      }));
    // A long done item first: its share of the room cuts it, and the short ones after it leave
    // the rest of the room to the sections.
    const tasks = [
      { ...board().tasks[1]!, id: "t01", depends_on: [], done: ["d".repeat(6000), "e", "f", "g"] },
    ];
    const render = (summary: string, comments: BoardComment[]) =>
      renderStatus({
        repo: REPO,
        board: board({
          questions: [],
          answers: [],
          out_of_scope: [],
          summary,
          tasks,
          comments,
          comments_read_through: comments.at(-1)!.id,
        }),
        sha: SHA,
        branch: "factory/plan-42",
        approval: null,
      });
    const doneLines = (body: string) =>
      body.split("\n").filter((line) => line.startsWith("Task t01 done "));
    const shown = (body: string) =>
      body.split("\n").filter((line) => line.startsWith("- [Comment](#issuecomment-")).length;
    // A summary that leaves the done item lines about 5000 bytes: the long item's share cuts it,
    // and the short items leave the sections room for every comment line.
    const whole = bytes(render("", records("Short.")));
    const summary = "s".repeat(STATUS_BUDGET - whole + 6000 - 1000);
    const short = render(summary, records("Short."));
    const long = render(summary, records("r".repeat(MAX_COMMENT_REASON_CHARS)));
    expect(doneLines(short)[0]).not.toContain("d".repeat(6000));
    expect(shown(short)).toBe(MAX_SHOWN_COMMENTS);
    expect(shown(long)).toBeGreaterThan(0);
    expect(doneLines(long)).toEqual(doneLines(short));
    expect(bytes(short)).toBeLessThanOrEqual(STATUS_BUDGET);
    expect(bytes(long)).toBeLessThanOrEqual(STATUS_BUDGET);
  });
});

describe("noticesNow", () => {
  it("says the same words as the first line of the ask the advance posts", () => {
    const ask = renderNotices(
      runMarker("advance-42-x-advance"),
      REPO,
      [{ kind: "done" }],
      "https://s",
    );
    expect(ask).toContain(`> **${noticesNow(1)}**`);
    expect(noticesNow(1)).toBe("Needs a writer: 1 thing on this board waits for you.");
    expect(noticesNow(3)).toBe("Needs a writer: 3 things on this board wait for you.");
    // The Now line is one line of plain words, which the comment's Now line escapes.
    expect(noticesNow(2)).not.toContain("\n");
    expect(askKind(renderNotices(runMarker("r"), REPO, [{ kind: "done" }], "https://s"))).toBe(
      "notices",
    );
  });
});
