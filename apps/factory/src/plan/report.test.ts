import { describe, expect, it } from "vite-plus/test";
import type { Board } from "./board.ts";
import {
  renderApproved,
  renderPlanInvalid,
  renderPlanReady,
  renderRefused,
  renderStatus,
  renderStatusFailed,
  runMarker,
  statusMarker,
} from "./report.ts";

const REPO = "oxc-project/oxc-factory";
const SHA = "0123456789abcdef0123456789abcdef01234567";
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
    expect(body).toContain("| t02 | Then this | t01 | S | person | person |");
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
    // One marker only: the agent's `<!--` is defused.
    expect(body.split("<!--").length).toBe(2);
    // A pipe in a title cannot add a table cell.
    expect(body).toContain("Add a \\| b");
    expect(body).toContain("``a`b``");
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
    expect(body).toContain("&lt;details>&lt;summary>x");
    expect(body).toContain("- &lt;/details>");
    // The summary's fence is inside a longer one, so the board's SHA stays outside any code block.
    expect(body).toContain("````\nEnds with an open fence\n```\n````");
    expect(body).toMatch(new RegExp(`\n\nBoard revision: \`${SHA}\`\\.\n`));
    expect(body.split("</details>").length).toBe(base.tasks.length + 1);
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

describe("the run comments", () => {
  it("carry the run's marker", () => {
    expect(renderPlanReady("run-1", REPO, SHA, "https://s")).toContain(runMarker("run-1"));
    expect(renderApproved("run-1", REPO, "carol", SHA, "https://s")).toContain("`carol`");
    expect(renderStatusFailed(42, "run-1")).toContain(statusMarker(42));
  });

  it("put the plan's errors in a code block", () => {
    const body = renderPlanInvalid("run-1", ['t01: the pattern "@x" is bad', "``` <!-- y"]);
    expect(body).toContain("````\n");
    expect(body.split("<!--").length).toBe(2);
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
