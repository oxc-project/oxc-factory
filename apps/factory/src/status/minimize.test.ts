import { describe, expect, it } from "vite-plus/test";
import { ownLogins } from "../app-logins.ts";
import { MAX_MINIMIZED } from "../plan/asks.ts";
import {
  problemMarker,
  renderAmendRefused,
  renderPlanInvalid,
  renderRefused,
  runMarker,
} from "../plan/report.ts";
import {
  MINIMIZE_TESTS,
  minimizableComments,
  type MinimizeRequest,
  type StatusComment,
} from "./minimize.ts";

const BOT = "oxc-factory[bot]";
const FORMER = "oxc-factory-old[bot]";
const OTHER_BOT = "dependabot[bot]";
const OWN = ownLogins(BOT, [FORMER]);

/** A marker of a comment the owner stopped writing, as a later task adds one. */
const DEAD = "<!-- oxc-factory:builds issue=42 -->";

/** A per-task progress comment, which the factory stopped writing before the builds comment. */
const PROGRESS = "<!-- oxc-factory:build-progress issue=42 task=t01 -->\n**`t01`** Add the note.";

/** An ask: its body starts with the run marker and the factory's first words (`askKind()`). */
const ASK =
  "<!-- oxc-factory:plan run=plan-42-x -->\n> [!IMPORTANT]\n> Plan ready: approve the board.";

/** The scheduler's on-hold comment (`renderProblem()` wrote it, under `problemMarker()`). */
const PROBLEM = `${problemMarker(42)}\nBuilding is on hold: the branch is not a board.`;

/** An answer run's notes comment, whose run marker's id ends in `-answers`. */
const ANSWER_NOTES = `${runMarker("plan-42-x-answers")}\nSome answers were not recorded:`;

/** The answer run's tasks-not-started note. */
const TASKS_NOT_STARTED = `${runMarker("plan-42-x-tasks-not-started")}\nEvery design question has an answer.`;

/** A failure notice a run posted in its own comment, before the short ask replaced it. */
const FAILURE = `${runMarker("plan-42-x")}\nThis plan run failed at step \`plan\`: the model timed out. See the run log.`;

/** A comment as the write just read it. */
function comment(id: number, body: string, login: string | null = BOT): StatusComment {
  return { id, node_id: `node-${id}`, body, user: login === null ? null : { login } };
}

/** A dead comment of the factory's, the one a write minimizes. */
function dead(id: number, login: string | null = BOT): StatusComment {
  return comment(id, PROBLEM, login);
}

function request(overrides: Partial<MinimizeRequest> = {}): MinimizeRequest {
  return { comments: [dead(1)], own: OWN, keep: null, open: true, ...overrides };
}

describe("minimizableComments", () => {
  it("minimizes a dead comment of the factory's", () => {
    expect(minimizableComments(request())).toEqual(["node-1"]);
  });

  it("minimizes the scheduler's on-hold comment whole, for any issue", () => {
    const other = comment(2, "<!-- oxc-factory:plan scheduler issue=7 -->\nBuilding is on hold.");
    expect(minimizableComments(request({ comments: [dead(1), other] }))).toEqual([
      "node-1",
      "node-2",
    ]);
  });

  it("minimizes a run note only when its run id ends in -answers or -tasks-not-started", () => {
    const comments = [
      comment(1, ANSWER_NOTES),
      comment(2, TASKS_NOT_STARTED),
      // A plain run marker, a `/fix` refusal and a refusal carry one too: they stay.
      comment(3, `${runMarker("plan-42-x")}\nThe factory filed this week's upgrade.`),
      comment(4, `${runMarker("advance-42-x-fix-refused-3")}\nThe /fix request was refused.`),
      comment(5, renderRefused({ runId: "plan-42-x", what: "Planning", reason: "no labeler" })),
      comment(6, renderPlanInvalid("plan-42-x", ["a task names no file"], 2)),
      comment(
        7,
        renderAmendRefused({ repo: "o/r", issue: 42, comment: 9, refusal: { kind: "on-hold" } }),
      ),
    ];
    expect(minimizableComments(request({ comments }))).toEqual(["node-1", "node-2"]);
  });

  it("minimizes a failure notice, and never the short ask that replaced it", () => {
    const ask = `${runMarker("plan-42-x")}\n> [!IMPORTANT]\n> Needs a writer: this plan run failed.`;
    expect(
      minimizableComments(request({ comments: [comment(1, FAILURE), comment(2, ask)] })),
    ).toEqual(["node-1"]);
  });

  it("names the tests it ships, one per comment the factory stopped writing", () => {
    // The scheduler's on-hold comment, a run note, a failure notice, and the builds comment and
    // the per-task progress comment the build stopped writing (t04).
    expect(MINIMIZE_TESTS).toHaveLength(5);
    expect(MINIMIZE_TESTS.map((test) => test(FAILURE))).toContain(true);
    expect(
      minimizableComments(request({ tests: undefined, comments: [comment(1, FAILURE)] })),
    ).toEqual(["node-1"]);
  });

  it("minimizes the builds comment and a per-task progress comment, by their markers' prefix", () => {
    const both = request({ comments: [comment(1, DEAD), comment(2, PROGRESS)] });
    expect(minimizableComments(both)).toEqual(["node-1", "node-2"]);
    // The issue's own status comment carries a different marker, and stays.
    const status = "<!-- oxc-factory:status issue=42 -->\n**Now:** Nothing is running.";
    expect(minimizableComments(request({ comments: [comment(3, status)] }))).toEqual([]);
  });

  it("never minimizes an ask, even when a dead test matches it", () => {
    expect(minimizableComments(request({ comments: [comment(1, ASK)] }))).toEqual([]);
    // A failure notice that became an ask is an ask: `askKind()` is not null.
    const held = `${runMarker("plan-42-x")}\n> [!IMPORTANT]\n> Needs a writer: the plan is approved.`;
    expect(minimizableComments(request({ comments: [comment(1, held)] }))).toEqual([]);
  });

  it("touches only the factory's own comments", () => {
    const comments = [dead(1, "alice"), dead(2, OTHER_BOT), dead(3, FORMER), dead(4, null)];
    expect(minimizableComments(request({ comments }))).toEqual(["node-3"]);
  });

  it("keeps the comment this write just made", () => {
    expect(minimizableComments(request({ comments: [dead(1), dead(2)], keep: 2 }))).toEqual([
      "node-1",
    ]);
  });

  it("leaves a closed issue untouched", () => {
    expect(minimizableComments(request({ open: false }))).toEqual([]);
  });

  it("minimizes at most the newest 20", () => {
    const comments = Array.from({ length: MAX_MINIMIZED + 5 }, (_, index) => dead(index + 1));
    const ids = minimizableComments(request({ comments }));
    expect(ids).toHaveLength(MAX_MINIMIZED);
    expect(ids[0]).toBe(`node-${6}`);
    expect(ids.at(-1)).toBe(`node-${MAX_MINIMIZED + 5}`);
  });

  it("leaves a comment of another marker alone", () => {
    expect(
      minimizableComments(request({ comments: [comment(1, "<!-- oxc-factory:plan run=x -->")] })),
    ).toEqual([]);
  });
});
