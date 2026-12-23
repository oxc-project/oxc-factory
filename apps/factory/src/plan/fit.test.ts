import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY } from "../policy.ts";
import {
  BOARD_FILE,
  MAX_ANSWER_CHARS,
  MAX_BOARD_COMMENTS,
  MAX_COMMENT_REASON_CHARS,
  MAX_PICK_FOLLOWS_CHARS,
  MAX_PICK_REASON_CHARS,
  MAX_PICK_VALUE_CHARS,
  MAX_QUESTIONS,
  MAX_SETTLED,
  MAX_TASKS,
  TASK_CHANGE_FIELDS,
  checkBoard,
  planFields,
  validatePlan,
  type Board,
  type BoardAnswer,
  type BoardChanges,
  type BoardComment,
  type BoardFeedback,
  type BoardQuestion,
  type PlanOutput,
  type PlanPick,
  type QuestionsOutput,
  type ReadComment,
  type SettledEntry,
} from "./board.ts";
import { MAX_CARRY_REASON_CHARS, checkCarry, mergeCarry } from "./carry.ts";
import { recommendedAnswers } from "./answers.ts";
import {
  MAX_COMMENT_CHARS,
  MAX_STATUS_BYTES,
  STATUS_BUDGET,
  checkPlan,
  checkQuestions,
  worstHeldTask,
  worstLinks,
  worstQuestionsBytes,
  worstStatusBytes,
  type CommentHistory,
} from "./fit.ts";
import {
  MAX_AMEND_IDS,
  MAX_CHANGED_ROWS,
  MAX_SHOWN_AMENDS,
  MAX_SHOWN_COMMENTS,
  MAX_SHOWN_UNREAD,
  SHOWN_TEXT_CHARS,
  renderStatus,
} from "./report.ts";
import { BOARD_BUDGET_MS } from "./schedule.ts";
import { initialStatus } from "./status.ts";

const SHA = "f".repeat(40);

/** A board for `valid`, as the status comment reads it. */
function boardOf(valid: Extract<ReturnType<typeof checkPlan>, { ok: true }>["plan"]): Board {
  return {
    version: 1,
    repo: "o/r",
    issue: 999_999_999,
    direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
    base_sha: SHA,
    plan_run: "plan-1-x",
    planned_at: "2026-12-04T00:00:00Z",
    summary: valid.summary,
    questions: [],
    out_of_scope: valid.out_of_scope,
    answers: [],
    replan: false,
    answers_read_through: 0,
    tasks: valid.tasks,
  };
}

type Task = PlanOutput["tasks"][number];

function task(id: string, brief: string): Task {
  return {
    id,
    title: `Task ${id}`,
    depends_on: [],
    files: [`${id}/`],
    brief,
    done: ["it works"],
    size: "S",
  };
}

function plan(briefs: string[], extra: Partial<PlanOutput> = {}): PlanOutput {
  const tasks = briefs.map((brief, i) => task(`t${String(i + 1).padStart(2, "0")}`, brief));
  return { summary: "A plan.", tasks, questions: [], out_of_scope: [], ...extra };
}

describe("checkPlan", () => {
  it("accepts a brief far over the old 4,000-character cap, which the status comment does not show", () => {
    const long = checkPlan(plan(["x".repeat(60_000)]), NO_POLICY);
    const short = checkPlan(plan(["x"]), NO_POLICY);
    expect(long.ok && short.ok).toBe(true);
    if (!long.ok || !short.ok) return;
    expect(worstStatusBytes(long.plan)).toBe(worstStatusBytes(short.plan));
  });

  it("refuses a plan whose status comment would not fit, naming its longest parts", () => {
    const questions = Array.from({ length: 5 }, (_, i) => ({
      id: `q${i + 1}`,
      text: "q".repeat(1_000),
      options: ["o".repeat(300), "p".repeat(300), "r".repeat(300), "s".repeat(300)],
      recommended: "a" as const,
    }));
    const result = checkPlan(
      plan(["a", "b"], {
        summary: "s".repeat(2_000),
        questions,
        out_of_scope: Array.from({ length: 10 }, () => "x".repeat(300)),
      }),
      NO_POLICY,
    );
    expect(result.ok).toBe(false);
    const [error] = result.ok ? [] : result.errors;
    expect(error).toMatch(
      /^the plan is too long for its status comment, which shows the summary, the task titles, the done items, the questions, the settled answers, the picks, the out-of-scope list and a re-plan's what-changed list \(not the briefs\): it could reach [\d,]+ bytes of UTF-8, and the factory allows 28,672, so people can still tick its boxes\. Cut at least [\d,]+ bytes, most of them from the longest parts: the out-of-scope list is 3,000 bytes; q1 and its options are 2,200 bytes; q2 and its options are 2,200 bytes$/,
    );
  });

  it("counts what the approved board shows later: state cells and Other answers", () => {
    const questions = Array.from({ length: 5 }, (_, i) => ({
      id: `q${i + 1}`,
      text: "Which?",
      options: ["a", "b"],
      recommended: "a" as const,
    }));
    const tasks = Array.from({ length: 12 }, () => "brief");
    const checked = checkPlan(plan(tasks, { questions }), NO_POLICY);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    // Five 2,000-character answers and twelve 500-character reasons.
    expect(worstStatusBytes(checked.plan)).toBeGreaterThan(5 * 2_000 + 12 * 500);
  });

  it("counts the done item lines, and a board at the caps still fits the budget", () => {
    const atCaps = plan([], {
      tasks: Array.from({ length: 12 }, (_, index) => ({
        ...task(`t${String(index + 1).padStart(2, "0")}`, "brief"),
        title: "T".repeat(100),
        done: Array.from({ length: 8 }, () => "x".repeat(300)),
      })),
    });
    const checked = checkPlan(atCaps, NO_POLICY);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(worstStatusBytes(checked.plan)).toBeLessThanOrEqual(STATUS_BUDGET);
    // The lines are counted: the cut fills the room they leave, and short items use less of it.
    const short = checkPlan(
      { ...atCaps, tasks: atCaps.tasks.map((item) => ({ ...item, done: ["x"] })) },
      NO_POLICY,
    );
    expect(short.ok).toBe(true);
    if (!short.ok) return;
    expect(worstStatusBytes(checked.plan)).toBeGreaterThan(worstStatusBytes(short.plan));
  });

  it("counts the what-changed list a re-plan stores, and caps its rows", () => {
    const checked = checkPlan(plan(["brief", "brief"]), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const valid = checked.plan;
    /** A stored list as long as a re-plan can make it, with `added` tasks added. */
    const record = (added: number): BoardChanges => ({
      previous_sha: SHA,
      summary: true,
      tasks: valid.tasks.map((task) => ({ id: task.id, fields: [...TASK_CHANGE_FIELDS] })),
      added: Array.from({ length: added }, (_, index) => ({
        id: `t${index + 1}`,
        title: "T".repeat(100),
      })),
      dropped: Array.from({ length: MAX_TASKS }, (_, index) => ({
        id: `t${index + 1}`,
        title: "T".repeat(100),
      })),
      questions: Array.from({ length: MAX_QUESTIONS }, (_, index) => ({
        id: `q${index + 1}`,
        removed: ["t01"],
      })),
      follow_ons: valid.tasks.map((task) => ({
        id: task.id,
        reason: "r".repeat(MAX_CARRY_REASON_CHARS),
      })),
    });
    const render = (changes: BoardChanges) =>
      renderStatus({
        repo: "o/r",
        board: { ...boardOf(valid), what_changed: changes },
        sha: SHA,
        branch: "factory/plan-1",
        approval: null,
      });
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    // The longest list a re-plan can store is shown, and inside the bound `worstStatusBytes()` counts.
    const worst = render(record(MAX_TASKS));
    expect(bytes(worst)).toBeGreaterThan(bytes(render({ ...record(0), dropped: [] })));
    expect(bytes(worst)).toBeLessThanOrEqual(worstStatusBytes(valid));
    // The rows are capped: a longer list, which no factory check writes, renders the cap's rows.
    expect(bytes(render(record(MAX_CHANGED_ROWS + 100)))).toBe(
      bytes(render(record(MAX_CHANGED_ROWS + 200))),
    );
  });

  it("counts the longest amends section an approved board can show", () => {
    const checked = checkPlan(plan(["brief", "brief"]), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const valid = checked.plan;
    const ids = Array.from(
      { length: MAX_TASKS },
      (_, index) => `t${String(index + 1).padStart(2, "0")}`,
    );
    /** `count` amends, each by the longest login, naming every id in every kind. */
    const amends = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        comment: 999_999_999_000 + index,
        by: "u".repeat(39),
        run: "r".repeat(100),
        record: {
          named: ids,
          follow_ons: ids.map((id) => ({ id, reason: "r" })),
          adds: ids.map((id) => ({ id, reason: "r" })),
          drops: ids.map((id) => ({ id, reason: "r" })),
        },
      }));
    const render = (count: number) =>
      renderStatus({
        repo: "o/r",
        board: { ...boardOf(valid), amend: amends(count), plans_read_through: 999_999_999_999 },
        sha: SHA,
        branch: "factory/plan-1",
        approval: { by: "u", sha: SHA, commit: SHA, at: "2026-12-04T00:00:00Z" },
        links: { website: `https://${"w".repeat(192)}`, progress: new Map() },
      });
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    // The section is shown, and inside the bound `worstStatusBytes()` counts.
    expect(bytes(render(MAX_SHOWN_AMENDS + 1))).toBeGreaterThan(bytes(render(0)));
    expect(bytes(render(MAX_SHOWN_AMENDS + 1))).toBeLessThanOrEqual(worstStatusBytes(valid));
    // However long the record grows, the comment shows the same number of lines.
    const lines = (count: number) => render(count).split("\n").length;
    expect(lines(MAX_SHOWN_AMENDS + 1000)).toBe(lines(MAX_SHOWN_AMENDS + 1));
    expect(MAX_AMEND_IDS).toBeLessThan(MAX_TASKS);
  });

  it("counts the writer comments' outcome lines and the counting line, and a full record fits", () => {
    const checked = checkPlan(plan(["brief", "brief"]), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const valid = checked.plan;
    /** `count` records, each by the longest login, with a reason at its cap escaped to `&lt;`s. */
    const records = (count: number): BoardComment[] =>
      Array.from({ length: count }, (_, index) => ({
        id: 999_999_999_000 + index,
        by: "u".repeat(39),
        sha256: "0".repeat(64),
        outcome: { kind: "declined", reason: "<".repeat(MAX_COMMENT_REASON_CHARS) },
      }));
    const unread = Array.from({ length: MAX_SHOWN_UNREAD + 1 }, (_, index) => ({
      id: 999_999_999_900 + index,
      by: "u".repeat(39),
    }));
    const render = (comments: BoardComment[]) =>
      renderStatus({
        repo: "o/r",
        board: { ...boardOf(valid), comments, comments_read_through: 999_999_999_999 },
        sha: SHA,
        branch: "factory/plan-1",
        approval: null,
        links: { website: `https://${"w".repeat(192)}`, progress: new Map() },
        unread,
      });
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    const full = render(records(MAX_BOARD_COMMENTS));
    // The newest lines are shown, each with a link, and the line after them counts the earlier ones.
    expect(full.split("\n").filter((line) => line.startsWith("- [Comment]("))).toHaveLength(
      MAX_SHOWN_COMMENTS + MAX_SHOWN_UNREAD,
    );
    expect(full).toContain(
      `- ${MAX_BOARD_COMMENTS - MAX_SHOWN_COMMENTS} more comments are in \`${BOARD_FILE}\`.`,
    );
    // The bound counts them, and the longest record a board can hold stays inside the budget.
    expect(bytes(full)).toBeLessThanOrEqual(worstStatusBytes(valid));
    expect(bytes(full)).toBeLessThanOrEqual(STATUS_BUDGET);
    // A board at the planner's caps keeps its comment inside the budget too: the lines take the
    // room the rest of the comment leaves, and the count lines say what it does not hold.
    const atCaps = checkPlan(
      plan([], {
        tasks: Array.from({ length: MAX_TASKS }, (_, index) => ({
          ...task(`t${String(index + 1).padStart(2, "0")}`, "brief"),
          title: "T".repeat(100),
          done: Array.from({ length: 8 }, () => "x".repeat(300)),
        })),
      }),
      NO_POLICY,
    );
    expect(atCaps.ok).toBe(true);
    if (!atCaps.ok) return;
    const capped = renderStatus({
      repo: "o/r",
      board: { ...boardOf(atCaps.plan), comments: records(MAX_BOARD_COMMENTS) },
      sha: SHA,
      branch: "factory/plan-1",
      approval: null,
      links: { website: `https://${"w".repeat(192)}`, progress: new Map() },
      unread,
    });
    expect(bytes(capped)).toBeLessThanOrEqual(STATUS_BUDGET);
    expect(worstStatusBytes(atCaps.plan)).toBeLessThanOrEqual(STATUS_BUDGET);
  });

  it("counts the lines of the tasks a writer's comment holds, beside a full comment record", () => {
    const atCaps = checkPlan(
      plan([], {
        tasks: Array.from({ length: MAX_TASKS }, (_, index) => ({
          ...task(`t${String(index + 1).padStart(2, "0")}`, "brief"),
          title: "T".repeat(100),
          done: Array.from({ length: 8 }, () => "x".repeat(300)),
        })),
      }),
      NO_POLICY,
    );
    expect(atCaps.ok).toBe(true);
    if (!atCaps.ok) return;
    const valid = atCaps.plan;
    // The longest writer comment record a board can hold, beside every task held.
    const comments: BoardComment[] = Array.from({ length: MAX_BOARD_COMMENTS }, (_, index) => ({
      id: 999_999_999_000 + index,
      by: "u".repeat(39),
      sha256: "0".repeat(64),
      outcome: { kind: "declined", reason: "<".repeat(MAX_COMMENT_REASON_CHARS) },
    }));
    const full: Board = { ...boardOf(valid), comments, comments_read_through: 999_999_999_999 };
    const waiting = initialStatus(full, SHA, BOARD_BUDGET_MS);
    const render = (tasks: typeof waiting.tasks) =>
      renderStatus({
        repo: "o/r",
        board: full,
        sha: SHA,
        branch: "factory/plan-1",
        approval: { by: "u", sha: SHA, commit: SHA, at: "2026-12-04T00:00:00Z" },
        build: { status: { ...waiting, tasks }, tip: SHA },
        links: { website: `https://${"w".repeat(192)}`, progress: new Map() },
      });
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    const held = render(valid.tasks.map((item) => worstHeldTask(item.id)));
    // Every held task shows its hold, with a link to the comment that holds it: the lines count.
    expect(held.split("\n").filter((line) => line.includes(" is applied"))).toHaveLength(MAX_TASKS);
    expect(bytes(held)).toBeGreaterThan(bytes(render(waiting.tasks)));
    // The bound counts them, and the two line kinds fit together in the budget.
    expect(bytes(held)).toBeLessThanOrEqual(worstStatusBytes(valid));
    expect(bytes(held)).toBeLessThanOrEqual(STATUS_BUDGET);
  });

  it("counts the longest task feedback a re-plan can show", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    expect(checked.ok && worstStatusBytes(checked.plan)).toBeGreaterThan(20 * 300);
  });

  it("counts bytes, so a plan in a script of several bytes a character is bounded too", () => {
    const questions = (char: string) =>
      Array.from({ length: 5 }, (_, i) => ({
        id: `q${i + 1}`,
        text: char.repeat(500),
        options: [char.repeat(150), char.repeat(150)],
        recommended: "a" as const,
      }));
    const wide = plan(["a"], { summary: "漢".repeat(1_000), questions: questions("字") });
    const narrow = plan(["a"], { summary: "x".repeat(1_000), questions: questions("y") });
    // The same number of characters: within the budget in ASCII, over it in UTF-8 bytes.
    expect(checkPlan(narrow, NO_POLICY).ok).toBe(true);
    expect(checkPlan(wide, NO_POLICY).ok).toBe(false);
  });

  it("passes the tree through, so a task's change outside its area is refused", () => {
    const input = plan(["brief"]);
    input.tasks[0]!.changes = ["src/board.ts"];
    // `t01/src/board.ts` lies in the task's area, and `other/src/board.ts` does not.
    const paths = ["t01/src/board.ts", "other/src/board.ts"];
    expect(checkPlan(input, NO_POLICY).ok).toBe(true);
    const checked = checkPlan(input, NO_POLICY, undefined, undefined, paths);
    expect(checked.ok ? [] : checked.errors).toEqual([
      expect.stringContaining("t01: its changes name other/src/board.ts"),
    ]);
  });

  it("counts a drafted task as no longer than the worst state cell it renders", () => {
    const checked = checkPlan(plan(Array.from({ length: 12 }, () => "b".repeat(100))), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const valid = checked.plan;
    const status = initialStatus(boardOf(valid), SHA, BOARD_BUDGET_MS);
    for (const t of status.tasks) Object.assign(t, { state: "drafted", attempt: 999_999_999 });
    const drafted = renderStatus({
      repo: "o".repeat(39) + "/" + "r".repeat(100),
      board: boardOf(valid),
      sha: SHA,
      branch: "factory/plan-999999999",
      approval: { by: "l".repeat(39), at: "2026-12-04T00:00:00Z", sha: SHA, commit: SHA },
      build: { status, tip: SHA },
      links: worstLinks(valid),
    });
    expect(new TextEncoder().encode(drafted).length).toBeLessThan(worstStatusBytes(valid));
  });

  it("counts a board whose tasks all wait for a writer's confirm", () => {
    const checked = checkPlan(plan(Array.from({ length: 12 }, () => "b".repeat(100))), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const valid = checked.plan;
    const status = initialStatus(boardOf(valid), SHA, BOARD_BUDGET_MS);
    for (const t of status.tasks) Object.assign(t, { state: "needs-confirm" });
    const confirming = renderStatus({
      repo: "o".repeat(39) + "/" + "r".repeat(100),
      board: boardOf(valid),
      sha: SHA,
      branch: "factory/plan-999999999",
      approval: { by: "l".repeat(39), at: "2026-12-04T00:00:00Z", sha: SHA, commit: SHA },
      build: { status, tip: SHA },
      links: worstLinks(valid),
    });
    // The cell names the command a writer comments to start each task.
    expect(confirming).toContain("/plan confirm t01");
    expect(new TextEncoder().encode(confirming).length).toBeLessThanOrEqual(
      worstStatusBytes(valid),
    );
  });

  it("stays well under GitHub's limit and the size whose ticks GitHub did not save", () => {
    expect(MAX_STATUS_BYTES).toBeLessThan(MAX_COMMENT_CHARS);
    expect(MAX_STATUS_BYTES).toBeLessThan(33_000);
    expect(STATUS_BUDGET).toBeLessThan(MAX_STATUS_BYTES);
  });
});

describe("checkPlan with a carry re-plan", () => {
  const SHA = "b".repeat(40);
  const NEXT = "d".repeat(40);
  const feedback: BoardFeedback = {
    task: "t01",
    text: "Its brief is wrong.",
    by: "alice",
    at: "2026-12-05T00:00:00Z",
    comment: 7,
    revision: SHA,
  };

  /** A task as the plan's tasks carry it, before `validatePlan()` sets build and merge. */
  function taskOf(
    id: string,
    files: string[],
    depends_on: string[] = [],
  ): PlanOutput["tasks"][number] {
    return {
      id,
      title: `Task ${id}`,
      depends_on,
      files,
      brief: `Do ${id}.`,
      done: ["it works"],
      size: "S",
    };
  }

  /** The previous board: q1 is a detail question that names t01, and t02 waits on it. */
  function previous(): Board {
    const checked = validatePlan(
      {
        summary: "The old summary.",
        tasks: [
          { ...taskOf("t01", ["apps/website/"]), changes: ["apps/website/src/index.ts"] },
          taskOf("t02", ["docs/"], ["t01"]),
        ],
        questions: [
          {
            id: "q1",
            text: "Which pages?",
            options: ["all", "some"],
            recommended: "a",
            kind: "detail",
            tasks: ["t01"],
          },
        ],
        out_of_scope: ["Not this"],
      },
      NO_POLICY,
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    return {
      version: 1,
      repo: "oxc-project/oxc-factory",
      issue: 42,
      direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
      base_sha: SHA,
      plan_run: "plan-42-x",
      planned_at: "2026-12-04T00:00:00Z",
      ...checked.plan,
      answers: recommendedAnswers(checked.plan.questions, "2026-12-04T00:00:00Z"),
      replan: true,
      answers_read_through: 11,
      feedback: [feedback],
    };
  }

  /** t01 as a carry output returns it, with its title changed. */
  function changed(before: Board) {
    const { build: _build, merge: _merge, ...fields } = before.tasks[0]!;
    return { ...fields, title: "Task t01, fixed", by: "feedback" };
  }

  /** The board the feedback's re-plan merges into `before`. */
  function merged(before: Board): Board {
    const checked = checkCarry({ tasks: [changed(before)], adds: [], drops: [] }, before, [
      feedback,
    ]);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    return mergeCarry({
      previous: before,
      feedback: [feedback],
      carry: checked.carry,
      policy: NO_POLICY,
      run: {
        plan_run: "plan-43-y",
        planned_at: "2026-12-06T00:00:00Z",
        base_sha: NEXT,
        direction: before.direction,
      },
    });
  }

  /** The merged board's plan fields, as the carry path hands them to `checkPlan()`. */
  function fields(before: Board): ReturnType<typeof planFields> {
    return planFields(merged(before));
  }

  it("passes a merged board that has a question, through the conversion checkBoard() uses", () => {
    const before = previous();
    const after = merged(before);
    expect(after.questions[0]!.options).toEqual({ a: "all", b: "some" });
    expect(checkPlan(fields(before), NO_POLICY)).toMatchObject({ ok: true });
    expect(
      checkBoard(JSON.stringify(after), { repo: "oxc-project/oxc-factory", issue: 42 }, NO_POLICY),
    ).toMatchObject({ ok: true });
  });

  it("accepts the merged board with the previous board, its feedback and the carry record", () => {
    const before = previous();
    const after = merged(before);
    expect(
      checkPlan(fields(before), NO_POLICY, undefined, undefined, undefined, {
        previous: before,
        feedback: [feedback],
        record: after.carry!,
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses a task changed that no feedback names and no follow-on lists", () => {
    const before = previous();
    const after = merged(before);
    const plan = fields(before);
    const tasks = plan.tasks as { id: string; title: string }[];
    const mutated = {
      ...plan,
      tasks: tasks.map((item) =>
        item.id === "t02" ? { ...item, title: "Task t02, changed" } : item,
      ),
    };
    const checked = checkPlan(mutated, NO_POLICY, undefined, undefined, undefined, {
      previous: before,
      feedback: [feedback],
      record: after.carry!,
    });
    expect(checked.ok).toBe(false);
    expect(checked.ok ? [] : checked.errors).toEqual([
      expect.stringContaining(
        "t02: changes, but no task feedback on the previous board names it and the carry record lists no follow-on for it; a re-plan driven by feedback changes only a task its feedback names or one hop from one, and a broader change needs plan: run",
      ),
    ]);
  });

  it("accepts a merged board that drops a named task its question names", () => {
    const before = previous();
    const t02 = before.tasks[1]!;
    const checked = checkCarry(
      {
        tasks: [
          {
            id: t02.id,
            title: t02.title,
            depends_on: [],
            files: t02.files,
            brief: t02.brief,
            done: t02.done,
            size: t02.size,
            by: "follow-on",
            reason: "t01 is gone, so it starts on its own",
          },
        ],
        adds: [],
        drops: [{ id: "t01", reason: "The feedback says it goes" }],
      },
      before,
      [feedback],
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const after = mergeCarry({
      previous: before,
      feedback: [feedback],
      carry: checked.carry,
      policy: NO_POLICY,
      run: {
        plan_run: "plan-43-y",
        planned_at: "2026-12-06T00:00:00Z",
        base_sha: NEXT,
        direction: before.direction,
      },
    });
    // The merge takes the dropped task's id out of the question that named it, so the question
    // still validates, and the carry check allows exactly that.
    expect(after.questions[0]!.tasks).toEqual([]);
    expect(after.tasks.map((item) => item.id)).toEqual(["t02"]);
    expect(
      checkPlan(planFields(after), NO_POLICY, undefined, undefined, undefined, {
        previous: before,
        feedback: [feedback],
        record: after.carry!,
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses a task dropped that no feedback names", () => {
    const before = previous();
    const after = merged(before);
    const plan = fields(before);
    const tasks = plan.tasks as { id: string }[];
    const checked = checkPlan(
      { ...plan, tasks: tasks.filter((item) => item.id !== "t02") },
      NO_POLICY,
      undefined,
      undefined,
      undefined,
      { previous: before, feedback: [feedback], record: after.carry! },
    );
    expect(checked.ok).toBe(false);
    expect(checked.ok ? [] : checked.errors).toEqual([
      expect.stringContaining(
        "t02: is dropped, but no task feedback on the previous board names it; a re-plan driven by feedback drops only a task the feedback names",
      ),
    ]);
  });

  it("refuses a dropped answered question", () => {
    const before = previous();
    const after = merged(before);
    const checked = checkPlan(
      { ...fields(before), questions: [] },
      NO_POLICY,
      undefined,
      undefined,
      undefined,
      { previous: before, feedback: [feedback], record: after.carry! },
    );
    expect(checked.ok).toBe(false);
    expect(checked.ok ? [] : checked.errors).toEqual([
      expect.stringContaining(
        "q1: is a question on the previous board, but the re-plan drops it; a re-plan driven by feedback keeps the questions and answers it had, so an answered question is never lost",
      ),
    ]);
  });

  it("checks no carry rule for a plan run, which passes no previous board", () => {
    const before = previous();
    const plan = fields(before);
    const tasks = plan.tasks as { id: string; title: string }[];
    expect(
      checkPlan(
        {
          ...plan,
          tasks: tasks.map((item) => ({ ...item, title: "Task, changed" })),
        },
        NO_POLICY,
      ),
    ).toMatchObject({ ok: true });
  });
});

/**
 * A settled question at its longest: a 1,000-character text, four 300-character options, and an
 * Other answer of `MAX_ANSWER_CHARS` with the comment that gave it.
 */
function settledEntry(id: string): SettledEntry {
  return {
    id,
    text: "q".repeat(1_000),
    options: { a: "o".repeat(300), b: "p".repeat(300), c: "r".repeat(300), d: "s".repeat(300) },
    recommended: "a",
    answer: {
      question: id,
      asked_at: "2026-12-04T00:00:00Z",
      kind: "other",
      option: null,
      text: "x".repeat(MAX_ANSWER_CHARS),
      by: "u".repeat(39),
      at: "2026-12-04T00:00:00Z",
      comment: 999_999_999_999,
    },
  };
}

/** `count` settled questions at their longest, `q1` first. */
function settledList(count: number): SettledEntry[] {
  return Array.from({ length: count }, (_, index) => settledEntry(`q${index + 1}`));
}

/** A pick as the plan returns one: `value`, `follows` and `reason` each at their cap. */
type PickOut = NonNullable<PlanOutput["picks"]>[number];

function pickOutput(id: string, task = "t01", fields: Partial<PickOut> = {}): PickOut {
  return {
    id,
    task,
    value: "v".repeat(MAX_PICK_VALUE_CHARS),
    follows: "f".repeat(MAX_PICK_FOLLOWS_CHARS),
    reason: "r".repeat(MAX_PICK_REASON_CHARS),
    ...fields,
  };
}

/** A pick a writer answered, as a board holds it: the plan's fields, when it was asked, its answer. */
function answeredPick(id: string, task = "t01"): PlanPick {
  return {
    ...pickOutput(id, task),
    asked_at: "2026-12-04T00:00:00Z",
    answer: {
      text: "x".repeat(MAX_ANSWER_CHARS),
      by: "u".repeat(39),
      at: "2026-12-05T00:00:00Z",
      comment: 999_999_999_999,
    },
  };
}

/** A plan's question as the plan output asks it. */
function askedQuestion(id: string, text = "Which way?"): PlanOutput["questions"][number] {
  return { id, text, options: ["this", "that"], recommended: "a" };
}

/** The answer a writer gave `id`: a tick on option a, at `2026-12-05T00:00:00Z`. */
function writerAnswer(id: string): BoardAnswer {
  return {
    question: id,
    asked_at: "2026-12-04T00:00:00Z",
    kind: "option",
    option: "a",
    text: null,
    by: "alice",
    at: "2026-12-05T00:00:00Z",
    comment: null,
  };
}

describe("the picks in the status comment", () => {
  it("counts an open pick whole, each field at its cap", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const plain = worstStatusBytes(checked.plan);
    const one = worstStatusBytes({ ...checked.plan, picks: [pickOutput("p1")] });
    // The line `Pick p1: <task> — <value> (from <follows>): <reason>` is shown whole.
    expect(one).toBeGreaterThan(
      plain + MAX_PICK_VALUE_CHARS + MAX_PICK_FOLLOWS_CHARS + MAX_PICK_REASON_CHARS,
    );
    // No count cap: every open pick the plan holds adds its own line to the bound.
    const three = worstStatusBytes({
      ...checked.plan,
      picks: ["p1", "p2", "p3"].map((id) => pickOutput(id)),
    });
    expect(three - plain).toBeGreaterThan(2 * (one - plain));
  });

  it("refuses a plan whose picks would not fit, naming them among the parts", () => {
    const picks = Array.from({ length: 60 }, (_, index) => pickOutput(`p${index + 1}`));
    const checked = checkPlan(plan(["brief"], { picks }), NO_POLICY);
    expect(checked.ok).toBe(false);
    const [error] = checked.ok ? [] : checked.errors;
    // The refusal names the picks the comment shows, and the pick that costs the most.
    expect(error).toContain("the settled answers, the picks, the out-of-scope list");
    expect(error).toMatch(/the pick p\d+ is [\d,]+ bytes/);
  });

  it("counts the answered picks a re-plan carries at their floor, so a direction that gathered many plans again", () => {
    const roomy = checkPlan(plan(["brief"]), NO_POLICY);
    if (!roomy.ok) throw new Error(roomy.errors.join("; "));
    const bare = worstStatusBytes(roomy.plan);
    const many = Array.from({ length: 40 }, (_, index) => answeredPick(`p${index + 1}`));
    const lots = Array.from({ length: 160 }, (_, index) => answeredPick(`p${index + 1}`));
    // The answered picks render in the room the rest of the comment leaves, as the settled answers
    // do: they count at the section's floor, its heading and one count line, never each one whole,
    // so four times as many cost about one more line and the bound stays inside the budget.
    const carried = worstStatusBytes({ ...roomy.plan, picks: many });
    const lotsCarried = worstStatusBytes({ ...roomy.plan, picks: lots });
    expect(carried).toBeGreaterThan(bare);
    expect(carried).toBeLessThanOrEqual(STATUS_BUDGET);
    expect(lotsCarried).toBeLessThanOrEqual(STATUS_BUDGET);
    expect(lotsCarried - carried).toBeLessThan(SHOWN_TEXT_CHARS * 4);
    // A re-plan that carries them is planned again, never refused: the answered picks are not the
    // planner's own, so no fix round could cut them.
    const checked = checkPlan(
      plan(["brief"]),
      NO_POLICY,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        previous: { questions: [], answers: [], picks: lots },
        comments: [],
      },
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const body = renderStatus({
      repo: "o/r",
      board: { ...boardOf(checked.plan), picks: lots },
      sha: SHA,
      branch: "factory/plan-1",
      approval: null,
      links: worstLinks(checked.plan),
    });
    // The newest answered picks show, and one line counts the rest and links the board page.
    expect([...body.matchAll(/^- Pick p\d+: /gmu)].length).toBeGreaterThan(0);
    expect(body).toMatch(/\d+ more answered picks, with their answers, are on the \[board page\]/u);
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(STATUS_BUDGET);
  });

  it("counts an open pick's line and the section's note, so a real render never outgrows the bound", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const picks = [pickOutput("p1")];
    const body = renderStatus({
      repo: "o/r",
      board: { ...boardOf(checked.plan), picks },
      sha: SHA,
      branch: "factory/plan-1",
      approval: null,
      links: worstLinks(checked.plan),
    });
    expect(body).toContain("#### Picks");
    expect(body).toContain("Values the planner picked");
    // The note an open pick adds counts in the bound too, so it covers the longest real render.
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(
      worstStatusBytes({ ...checked.plan, picks }),
    );
  });

  it("bounds a pick by its own text, escaped, so < and CJK never render past it", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const bytes = (text: string): number => new TextEncoder().encode(text).length;
    const render = (picks: PlanPick[]): string =>
      renderStatus({
        repo: "o/r",
        board: { ...boardOf(checked.plan), picks },
        sha: SHA,
        branch: "factory/plan-1",
        approval: null,
        links: worstLinks(checked.plan),
      });
    // A field at its cap of ASCII, the bound the old filler measured.
    const ascii = ["p1", "p2", "p3"].map((id) => pickOutput(id));
    const asciiBound = worstStatusBytes({ ...checked.plan, picks: ascii });
    const filled = (filler: string): PickOut[] =>
      ["p1", "p2", "p3"].map((id) =>
        pickOutput(id, "t01", {
          value: filler.repeat(MAX_PICK_VALUE_CHARS),
          follows: filler.repeat(MAX_PICK_FOLLOWS_CHARS),
          reason: filler.repeat(MAX_PICK_REASON_CHARS),
        }),
      );
    // A `<` escapes to `&lt;` and a CJK character takes three bytes: both render larger than
    // ASCII, and the bound follows each pick's own text instead of ASCII filler.
    for (const filler of ["<", "字"]) {
      const picks = filled(filler);
      const bound = worstStatusBytes({ ...checked.plan, picks });
      expect(bound).toBeGreaterThan(asciiBound);
      // The longest real render of these picks stays within the bound, and under GitHub's limit.
      expect(bytes(render(picks))).toBeLessThanOrEqual(bound);
      expect(bytes(render(picks))).toBeLessThanOrEqual(MAX_STATUS_BYTES);
      // Escaped text costs its escaped bytes, so three such picks still fit the budget and are
      // planned, never refused.
      expect(bound).toBeLessThanOrEqual(STATUS_BUDGET);
      expect(checkPlan(plan(["brief"], { picks }), NO_POLICY).ok).toBe(true);
    }
    // Escaping never makes a character shorter, so any text within the caps fits the bound: code
    // spans, links, closing keywords, mentions, HTML and newlines included.
    const tricky = ["`a<b`", "[x](y)", "fixes #7 @name", "<!--", "line\nbreak", "😀".repeat(2)];
    for (const text of tricky) {
      const picks = [pickOutput("p1", "t01", { value: text, follows: text, reason: text })];
      expect(bytes(render(picks))).toBeLessThanOrEqual(
        worstStatusBytes({ ...checked.plan, picks }),
      );
    }
    // Sixteen `<` picks render past `MAX_STATUS_BYTES`, so the bound refuses the plan before it is
    // published, and names the escaped bytes each pick costs: 4 bytes a character, 500 a pick.
    const sixteen = Array.from({ length: 16 }, (_, index) =>
      pickOutput(`p${index + 1}`, "t01", {
        value: "<".repeat(MAX_PICK_VALUE_CHARS),
        follows: "<".repeat(MAX_PICK_FOLLOWS_CHARS),
        reason: "<".repeat(MAX_PICK_REASON_CHARS),
      }),
    );
    const refused = checkPlan(plan(["brief"], { picks: sixteen }), NO_POLICY);
    expect(refused.ok).toBe(false);
    const [error] = refused.ok ? [] : refused.errors;
    expect(error).toMatch(/the pick p\d+ is 2,000 bytes/);
  });

  it("shows every answered pick a checked plan carries that the room holds", () => {
    const few = Array.from({ length: 4 }, (_, index) => answeredPick(`p${index + 1}`));
    const checked = checkPlan(
      plan(["brief"]),
      NO_POLICY,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        previous: { questions: [], answers: [], picks: few },
        comments: [],
      },
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const body = renderStatus({
      repo: "o/r",
      board: { ...boardOf(checked.plan), picks: few },
      sha: SHA,
      branch: "factory/plan-1",
      approval: null,
      links: worstLinks(checked.plan),
    });
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(STATUS_BUDGET);
    // Four answered picks fit whole, and no line counts the rest.
    expect([...body.matchAll(/^- Pick p\d+: /gmu)]).toHaveLength(few.length);
    expect(body).not.toContain("with their answers, are on");
  });

  it("refuses a pick that reuses an id of the previous board's picks, naming the next free one", () => {
    const previous = {
      questions: [],
      answers: [],
      picks: [answeredPick("p1"), answeredPick("p2")],
    };
    const reused = plan(["brief"], { picks: [pickOutput("p2", "t01")] });
    // A plan run on a direction with no board checks none of this.
    expect(checkPlan(reused, NO_POLICY)).toMatchObject({ ok: true });
    const checked = checkPlan(reused, NO_POLICY, undefined, undefined, undefined, undefined, {
      previous,
      comments: [],
    });
    expect(checked.ok).toBe(false);
    const errors = checked.ok ? [] : checked.errors;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("p2: is a pick on the previous board, so the plan reuses its id");
    expect(errors[0]).toContain("take the next free id as p3");
  });

  it("counts the answered picks a questions revision carries at their floor, so many of them fit", () => {
    // A round at the planner's caps.
    const atCaps = {
      summary: "s".repeat(2_000),
      outline: Array.from({ length: 12 }, () => "o".repeat(300)),
      questions_round: 1 as const,
      questions: Array.from({ length: 3 }, (_, index) => ({
        id: `q${index + 1}`,
        text: "q".repeat(1_000),
        options: ["o".repeat(300), "p".repeat(300), "r".repeat(300), "s".repeat(300)],
        recommended: "a" as const,
      })),
    };
    const checked = checkQuestions(atCaps);
    if (!checked.ok || checked.revision === null) {
      throw new Error(checked.ok ? "no revision" : checked.errors.join("; "));
    }
    const bare = worstQuestionsBytes(checked.revision);
    const many = Array.from({ length: 40 }, (_, index) => answeredPick(`p${index + 1}`));
    const lots = Array.from({ length: 160 }, (_, index) => answeredPick(`p${index + 1}`));
    // The answered picks the revision carries render in the room the rest of the comment leaves,
    // so they count at the section's floor: four times as many cost about one more line, and a
    // revision that carries many still fits.
    const carried = worstQuestionsBytes(checked.revision, [], many);
    const lotsCarried = worstQuestionsBytes(checked.revision, [], lots);
    expect(carried).toBeGreaterThan(bare);
    expect(carried).toBeLessThanOrEqual(STATUS_BUDGET);
    expect(lotsCarried).toBeLessThanOrEqual(STATUS_BUDGET);
    expect(lotsCarried - carried).toBeLessThan(SHOWN_TEXT_CHARS * 4);
    // A questions round that carries them is checked, never refused.
    const carriedOn = checkQuestions(atCaps, null, null, {
      previous: { questions: [], answers: [], picks: lots },
      comments: [],
    });
    expect(carriedOn.ok).toBe(true);
  });
});

describe("worstStatusBytes of a shortcut board", () => {
  it("bounds a bump board as one approved as it is written, never the re-plan case", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const implement = worstStatusBytes({ ...checked.plan, source: "implement" });
    expect(worstStatusBytes({ ...checked.plan, source: "bump" })).toBe(implement);
    // A bug board can wait for a writer's approval, so its bound counts the feedback render.
    expect(worstStatusBytes({ ...checked.plan, source: "bug" })).toBeGreaterThan(implement);
  });
});

describe("checkPlan with a previous board", () => {
  /** q1 as the previous board asked it, and the answer a writer gave it. */
  const q1: BoardQuestion = {
    id: "q1",
    text: "Which way?",
    options: { a: "this", b: "that" },
    recommended: "a",
  };
  const previous = { questions: [q1], answers: [writerAnswer("q1")] };
  const reworded = plan(["brief"], { questions: [askedQuestion("q1", "Which way, then?")] });

  it("counts the settled list the board carries, each entry at its longest", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const plain = worstStatusBytes(checked.plan);
    // Each entry's line is counted: its text and answer cut to a short bound, with who gave it and
    // the comment it came from.
    expect(worstStatusBytes({ ...checked.plan, settled: settledList(2) })).toBeGreaterThan(
      plain + 2 * 400,
    );
    // A board that carries no settled list counts none, as `fits()` in `implement.ts` passes it.
    expect(worstStatusBytes({ ...checked.plan, settled: [] })).toBe(plain);
  });

  it("fits MAX_SETTLED settled entries beside a plan at its caps, linking the ones cut", () => {
    const atCaps = plan([], {
      tasks: Array.from({ length: 12 }, (_, index) => ({
        ...task(`t${String(index + 1).padStart(2, "0")}`, "brief"),
        title: "T".repeat(100),
        done: Array.from({ length: 8 }, () => "x".repeat(300)),
      })),
    });
    const settled = settledList(MAX_SETTLED);
    const history = { previous: { questions: [], answers: [], settled }, comments: [] };
    const checked = checkPlan(
      atCaps,
      NO_POLICY,
      undefined,
      undefined,
      undefined,
      undefined,
      history,
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    // The settled section takes only the room the rest leaves, so the bound counts its floor alone.
    expect(worstStatusBytes({ ...checked.plan, settled })).toBeLessThanOrEqual(STATUS_BUDGET);
    const links = worstLinks(checked.plan);
    const body = renderStatus({
      repo: "o/r",
      board: { ...boardOf(checked.plan), settled },
      sha: SHA,
      branch: "factory/plan-1",
      approval: null,
      links,
    });
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(STATUS_BUDGET);
    // The done items fill the room first, so every settled answer is left to the board page.
    expect(body).toContain("#### Settled");
    expect(body).toContain(
      `The ${MAX_SETTLED} settled questions, with their answers, are on the [board page](${links.website}/plans/${boardOf(checked.plan).issue}).`,
    );
    expect(body).not.toMatch(/^Question q\d+: /mu);
  });

  it("shows every settled entry, newest first, when the comment has room for them", () => {
    const checked = checkPlan(plan(["brief"]), NO_POLICY);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const settled = settledList(MAX_SETTLED);
    const body = renderStatus({
      repo: "o/r",
      board: { ...boardOf(checked.plan), settled },
      sha: SHA,
      branch: "factory/plan-1",
      approval: null,
      links: worstLinks(checked.plan),
    });
    const ids = [...body.matchAll(/^Question (q\d+): /gmu)].map((match) => match[1]);
    expect(ids).toEqual(settled.map((entry) => entry.id).reverse());
    expect(body).not.toContain("more settled question");
    expect(body).not.toContain("settled questions, with their answers");
  });

  it("cuts the oldest settled entries first, ending with a line that links the board page", () => {
    // Done items long enough to leave room for some settled lines but not all of them.
    const checked = checkPlan(
      plan([], {
        tasks: Array.from({ length: 12 }, (_, index) => ({
          ...task(`t${String(index + 1).padStart(2, "0")}`, "brief"),
          title: "T".repeat(100),
          done: Array.from({ length: 8 }, () => "x".repeat(180)),
        })),
      }),
      NO_POLICY,
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    const settled = settledList(MAX_SETTLED);
    const links = worstLinks(checked.plan);
    const body = renderStatus({
      repo: "o/r",
      board: { ...boardOf(checked.plan), settled },
      sha: SHA,
      branch: "factory/plan-1",
      approval: null,
      links,
    });
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(STATUS_BUDGET);
    const ids = [...body.matchAll(/^Question (q\d+): /gmu)].map((match) => match[1]);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(MAX_SETTLED);
    // The newest entries are kept, whole, and the line after them counts the rest.
    expect(ids).toEqual(
      settled
        .map((entry) => entry.id)
        .reverse()
        .slice(0, ids.length),
    );
    expect(body).toContain(
      `${MAX_SETTLED - ids.length} more settled questions, with their answers, are on the [board page](${links.website}/plans/${boardOf(checked.plan).issue}).`,
    );
    // The done items are never cut for a settled line: the same board without settled answers
    // shows the same done item lines.
    const plain = renderStatus({
      repo: "o/r",
      board: boardOf(checked.plan),
      sha: SHA,
      branch: "factory/plan-1",
      approval: null,
      links,
    });
    const doneLines = (text: string) => text.split("\n").filter((line) => / done \d+:/u.test(line));
    expect(doneLines(body)).toEqual(doneLines(plain));
  });

  it("refuses a plan that asks an answered question in other words, naming the next free id", () => {
    // A caller that passes no previous board checks none of this, as a plan run on a new
    // direction does.
    expect(checkPlan(reworded, NO_POLICY)).toMatchObject({ ok: true });
    const checked = checkPlan(reworded, NO_POLICY, undefined, undefined, undefined, undefined, {
      previous,
      comments: [],
    });
    expect(checked.ok).toBe(false);
    const errors = checked.ok ? [] : checked.errors;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "q1: is answered, but the re-plan asks it in other words, so its answer would go",
    );
    expect(errors[0]).toContain("ask the new question as q2");
  });

  it("lets a writer reopen an answered question by naming it after the answer", () => {
    const checked = checkPlan(reworded, NO_POLICY, undefined, undefined, undefined, undefined, {
      previous,
      comments: [
        {
          body: "> Question q1: Which way?\n\nNeither of them",
          createdAt: "2026-12-06T00:00:00Z",
        },
      ],
    });
    expect(checked).toMatchObject({ ok: true });
  });

  it("refuses a plan whose carried settled list plus its questions pass MAX_SETTLED", () => {
    const settled = settledList(MAX_SETTLED - 1);
    const asking = plan(["brief"], { questions: [askedQuestion("q16"), askedQuestion("q17")] });
    // At the cap: 14 settled questions and 2 open ones are 16.
    expect(
      checkPlan(asking, NO_POLICY, undefined, undefined, undefined, undefined, {
        previous: { questions: [], answers: [], settled: settled.slice(0, MAX_SETTLED - 2) },
        comments: [],
      }),
    ).toMatchObject({ ok: true });
    const checked = checkPlan(asking, NO_POLICY, undefined, undefined, undefined, undefined, {
      previous: { questions: [], answers: [], settled },
      comments: [],
    });
    expect(checked.ok).toBe(false);
    expect(checked.ok ? [] : checked.errors).toEqual([
      expect.stringContaining(
        "settled holds 15 of 16; ask at most 1 question and plan the rest on recommendations",
      ),
    ]);
  });
});

describe("comment outcomes", () => {
  const HASH = "a".repeat(64);
  const read: ReadComment[] = [
    { id: 12, by: "alice", sha256: HASH },
    { id: 14, by: "bob", sha256: "b".repeat(64) },
  ];
  const recorded: BoardComment = {
    id: 9,
    by: "alice",
    sha256: "c".repeat(64),
    outcome: { kind: "declined", reason: "The plan keeps it" },
  };
  /** The previous board's comment record: comment 9 was read, and the mark sits on it. */
  const previous = { comments: [recorded], comments_read_through: 9 };
  const history = (comments: readonly ReadComment[] = read): CommentHistory => ({
    previous,
    comments,
  });
  /** `input` checked against the previous board's comments and the comments this run read. */
  function checked(input: PlanOutput, comments: CommentHistory = history()) {
    return checkPlan(
      input,
      NO_POLICY,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      comments,
    );
  }

  it("refuses a plan that leaves a comment the run read after the mark without an outcome", () => {
    const result = checked(plan(["brief"]));
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringContaining("comment 12: the plan gives it no outcome"),
      expect.stringContaining("comment 14: the plan gives it no outcome"),
    ]);
    // One outcome is enough for one comment; the other still has none.
    const partly = checked(
      plan(["brief"], {
        comments: [{ comment: 12, outcome: "applied", tasks: ["t01"], direction: false }],
      }),
    );
    expect(partly.ok).toBe(false);
    expect(partly.ok ? [] : partly.errors).toEqual([
      expect.stringContaining("comment 14: the plan gives it no outcome"),
    ]);
  });

  it("accepts an outcome for every comment, of any kind", () => {
    expect(
      checked(
        plan(["brief"], {
          comments: [
            { comment: 12, outcome: "applied", tasks: ["t01"], direction: false },
            { comment: 14, outcome: "declined", reason: "The plan does not need it" },
          ],
        }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      checked(
        plan(["brief"], {
          comments: [
            { comment: 12, outcome: "not read", reason: "It quotes the whole status comment" },
            { comment: 14, outcome: "applied", direction: true },
          ],
        }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("asks for no outcome for a comment the board recorded, until the comment is edited", () => {
    // The run read comment 9 again, and the board already says what it did with it.
    expect(checked(plan(["brief"]), history([recorded]))).toMatchObject({ ok: true });
    // An edited comment, whose body hash no longer matches, counts as new again.
    const edited = { ...recorded, sha256: "d".repeat(64) };
    const result = checked(plan(["brief"]), history([edited]));
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringContaining("comment 9: it changed since the previous board recorded it"),
    ]);
    expect(
      checked(
        plan(["brief"], {
          comments: [{ comment: 9, outcome: "declined", reason: "It asks for something else now" }],
        }),
        history([edited]),
      ),
    ).toMatchObject({ ok: true });
  });

  it("asks for no outcome for a comment below the mark the board holds no record of", () => {
    // A board from before the record existed: its mark says comment 11 was read.
    const old = { comments_read_through: 11 };
    expect(
      checked(plan(["brief"]), {
        previous: old,
        comments: [{ id: 11, by: "alice", sha256: HASH }],
      }),
    ).toMatchObject({ ok: true });
    // One above the mark still needs its outcome.
    expect(
      checked(plan(["brief"]), {
        previous: old,
        comments: [
          { id: 11, by: "alice", sha256: HASH },
          { id: 12, by: "alice", sha256: HASH },
        ],
      }).ok,
    ).toBe(false);
  });

  it("asks the next re-plan for a plain comment's outcome when a later quote-reply was recorded", () => {
    // An answer run read a plain comment (12) and a quote-reply (14), recorded only the
    // quote-reply, and kept the mark just below the plain comment.
    const reply: BoardComment = {
      ...read[1]!,
      outcome: { kind: "applied", tasks: ["t01"], direction: false },
    };
    const answered = { previous: { comments: [reply], comments_read_through: 11 }, comments: read };
    const result = checked(plan(["brief"]), answered);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringContaining("comment 12: the plan gives it no outcome"),
    ]);
    expect(
      checked(
        plan(["brief"], {
          comments: [{ comment: 12, outcome: "declined", reason: "The plan keeps it" }],
        }),
        answered,
      ),
    ).toMatchObject({ ok: true });
  });

  it("refuses an outcome that does not hold together, or two for one comment", () => {
    const result = checked(
      plan(["brief"], {
        comments: [
          { comment: 12, outcome: "declined" },
          { comment: 12, outcome: "declined", reason: "No" },
          { comment: 14, outcome: "declined", reason: "x".repeat(201) },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringContaining("comment 12: a declined outcome gives the reason"),
      expect.stringContaining("comment 12: the plan gives it more than one outcome"),
      expect.stringContaining("comment 14: its reason is 201 characters"),
    ]);
  });

  it("checks no comment when the run passes none, as every caller did before", () => {
    expect(checkPlan(plan(["brief"]), NO_POLICY)).toMatchObject({ ok: true });
  });

  it("refuses the same in a questions round, which reads the comments too", () => {
    const asked = {
      summary: "A plan, once one decision is made.",
      questions: [
        {
          id: "q1",
          text: "Which agent owns it?",
          options: ["build", "review"],
          recommended: "a" as const,
        },
      ],
      outline: ["Add the agent"],
    };
    const result = checkQuestions(asked, 1, null, null, history());
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringContaining("comment 12: the plan gives it no outcome"),
      expect.stringContaining("comment 14: the plan gives it no outcome"),
    ]);
    expect(
      checkQuestions(
        {
          ...asked,
          comments: [
            { comment: 12, outcome: "applied", direction: false, tasks: [] },
            { comment: 14, outcome: "declined", reason: "The question stays as it is" },
          ],
        },
        1,
        null,
        null,
        history(),
      ),
    ).toMatchObject({ ok: true });
  });
});

describe("checkQuestions", () => {
  describe("questions the previous board settled", () => {
    const q1 = { id: "q1", text: "Which agent owns it?", options: ["build", "review"] };
    const asked = (extra: { id: string; text: string; options: string[] }[] = []) => ({
      summary: "A plan, once one decision is made.",
      questions: [q1, ...extra].map((question) => ({ ...question, recommended: "a" })),
      outline: ["Add the agent"],
    });
    const previous = (
      kind: "option" | "recommended",
    ): { questions: BoardQuestion[]; answers: BoardAnswer[] } => ({
      questions: [
        {
          id: "q1",
          text: q1.text,
          options: { a: "build", b: "review" },
          recommended: "a",
          kind: "design",
        },
      ],
      answers: [
        {
          question: "q1",
          asked_at: "2026-12-11T09:33:22.044Z",
          kind,
          option: "a",
          text: null,
          by: kind === "option" ? "writer" : null,
          at: kind === "option" ? "2026-12-11T09:44:19Z" : null,
          comment: null,
        },
      ],
    });

    it("asks nothing when every question has a writer's answer in the same words, past the cap too", () => {
      // #176: the planner asked the answered q1 again; the run plans the tasks.
      expect(checkQuestions(asked(), 1, previous("option"))).toEqual({ ok: true, revision: null });
      expect(checkQuestions(asked(), 2, previous("option"))).toEqual({ ok: true, revision: null });
    });

    it("asks again a question no writer answered, or one asked in other words", () => {
      expect(checkQuestions(asked(), 1, previous("recommended"))).toMatchObject({
        ok: true,
        revision: { questions_round: 2 },
      });
      const reworded = {
        ...asked(),
        questions: [{ ...q1, text: "Who owns it?", recommended: "a" }],
      };
      expect(checkQuestions(reworded, 1, previous("option"))).toMatchObject({
        ok: true,
        revision: { questions_round: 2 },
      });
    });

    it("asks again a question the previous board asked as a detail question", () => {
      const detail = previous("option");
      detail.questions[0] = { ...detail.questions[0]!, kind: "detail", tasks: ["t01"] };
      expect(checkQuestions(asked(), 1, detail)).toMatchObject({ ok: true, revision: {} });
    });

    it("publishes a round with a new question beside a settled one, under the round cap", () => {
      const q2 = { id: "q2", text: "Which model?", options: ["primary", "fallback"] };
      expect(checkQuestions(asked([q2]), 1, previous("option"))).toMatchObject({
        ok: true,
        revision: { questions: [{ id: "q1" }, { id: "q2" }], questions_round: 2 },
      });
      expect(checkQuestions(asked([q2]), 2, previous("option")).ok).toBe(false);
    });
  });

  /**
   * A questions round at the planner's caps: a 2,000-character summary, 12 outline lines of 300
   * characters and 3 questions of a 1,000-character text and four 300-character options, which is
   * the most a questions revision can publish.
   */
  function roundAtCaps(char = "x"): QuestionsOutput {
    return {
      summary: char.repeat(2_000),
      outline: Array.from({ length: 12 }, () => char.repeat(300)),
      questions: Array.from({ length: 3 }, (_, index) => ({
        id: `q${index + 1}`,
        text: char.repeat(1_000),
        options: [char.repeat(300), char.repeat(300), char.repeat(300), char.repeat(300)],
        recommended: "a" as const,
      })),
    };
  }

  it("accepts a questions round at its caps, whose longest comment fits the budget", () => {
    const checked = checkQuestions(roundAtCaps());
    expect(checked.ok).toBe(true);
    if (!checked.ok || checked.revision === null) return;
    const bytes = worstQuestionsBytes(checked.revision);
    expect(bytes).toBeLessThanOrEqual(STATUS_BUDGET);
    // The whole summary, outline and questions show: the comment is near the caps' own size.
    expect(bytes).toBeGreaterThan(12_000);
  });

  it("refuses a questions round whose comment would not fit, naming what to cut", () => {
    // The same caps in a script of three bytes a character: the comment outgrows the budget.
    const checked = checkQuestions(roundAtCaps("漢"));
    expect(checked.ok).toBe(false);
    const [error] = checked.ok ? [] : checked.errors;
    expect(error).toMatch(
      /^the questions revision is too long for its status comment, which shows the summary, the outline, the questions, the settled answers and the picks: it could reach [\d,]+ bytes of UTF-8, and the factory allows 28,672, so people can still tick its boxes\. Cut at least [\d,]+ bytes, most of them from the longest parts: the outline is 10,800 bytes; q1 and its options are 6,600 bytes; q2 and its options are 6,600 bytes$/,
    );
  });

  it("refuses a round that asks an answered question in other words, naming the next free id", () => {
    const q1: BoardQuestion = {
      id: "q1",
      text: "Which way?",
      options: { a: "this", b: "that" },
      recommended: "a",
      kind: "design",
    };
    const previous = { questions: [q1], answers: [writerAnswer("q1")] };
    const reworded = {
      summary: "A plan, once one decision is made.",
      questions: [askedQuestion("q1", "Which way, then?")],
      outline: ["Add the agent"],
    };
    // A round with no previous board checks none of this.
    expect(checkQuestions(reworded, 1)).toMatchObject({ ok: true });
    const checked = checkQuestions(reworded, 1, previous, { previous, comments: [] });
    expect(checked.ok).toBe(false);
    const errors = checked.ok ? [] : checked.errors;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "q1: is answered, but the re-plan asks it in other words, so its answer would go",
    );
    expect(errors[0]).toContain("ask the new question as q2");
    // A caller that passes only the previous board reads the same-words check from it.
    expect(checkQuestions(reworded, 1, null, { previous, comments: [] })).toMatchObject({
      ok: false,
    });
  });

  it("checks no size for a round that plans the tasks in the same run", () => {
    // No design question: no questions revision is published, so the round's size decides nothing.
    const checked = checkQuestions({ summary: "s".repeat(2_000), questions: [], outline: [] });
    expect(checked).toEqual({ ok: true, revision: null });
  });
});
