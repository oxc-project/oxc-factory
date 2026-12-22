import { describe, expect, it } from "vite-plus/test";
import {
  MAX_KEPT_RUNS,
  MAX_PROGRESS_CHARS,
  MAX_SHOWN_PATHS,
  MAX_SHOWN_RUNS_PER_TASK,
  applyProgress,
  duration,
  MAX_REASON_CHARS,
  doneProblemPhrase,
  failurePhrase,
  implementerReason,
  pathList,
  promptCause,
  progressComments,
  progressMarker,
  buildsComment,
  buildsMarker,
  buildsTaskMarker,
  buildsTasks,
  buildsVersion,
  renderBuilds,
  runBase,
  runBaseOf,
  websiteUrl,
  type TaskProgress,
} from "./progress.ts";
import { MAX_TASKS } from "../plan/board.ts";
import type { BuildTrigger } from "./trigger.ts";

const REPO = "oxc-project/oxc-factory";
const ZWSP = "​";
const T0 = Date.UTC(2026, 11, 8, 10, 2);
const MIN = 60_000;
const SHA = "b".repeat(40);
const build: BuildTrigger = { issue: 43, task: "t01", kind: "build", attempt: 1, board: SHA };
const fix: BuildTrigger = {
  issue: 43,
  task: "t01",
  kind: "fix",
  attempt: 1,
  round: 2,
  cause: "review",
  pr: 70,
  head: "a".repeat(40),
  board: SHA,
};

function apply(
  current: TaskProgress | null,
  update: Parameters<typeof applyProgress>[1]["update"],
  options: {
    trigger?: BuildTrigger;
    runId?: string;
    now?: number;
    title?: string | null;
    approvedSha?: string | null;
  } = {},
) {
  return applyProgress(current, {
    trigger: options.trigger ?? build,
    runId: options.runId ?? "build-43-t01-a1",
    approvedSha: options.approvedSha === undefined ? SHA : options.approvedSha,
    title: options.title === undefined ? "Add the thing" : options.title,
    startedAt: T0,
    now: options.now ?? T0 + MIN,
    update,
  });
}

describe("applyProgress", () => {
  it("adds a run at its first stage and moves it through the stages", () => {
    const first = apply(null, { stage: "preparing" })!;
    expect(first.runs).toHaveLength(1);
    expect(first.runs[0]).toMatchObject({
      attempt: 1,
      round: null,
      cause: null,
      startedAt: T0,
      stage: "preparing",
      stageAt: T0 + MIN,
      end: null,
    });
    const later = apply(first, { stage: "verifying" }, { now: T0 + 20 * MIN, title: null })!;
    expect(later.title).toBe("Add the thing");
    expect(later.runs[0]).toMatchObject({ stage: "verifying", stageAt: T0 + 20 * MIN });
    const ended = apply(later, { end: { kind: "pr-opened", pr: 70 } }, { now: T0 + 30 * MIN })!;
    expect(ended.runs[0]).toMatchObject({ stage: "verifying", endedAt: T0 + 30 * MIN });
  });

  it("ignores the end of a run that never started a stage", () => {
    expect(apply(null, { end: { kind: "superseded" } })).toBeNull();
  });

  it("keeps a line per run and the comment's id", () => {
    const first = { ...apply(null, { stage: "preparing" })!, commentId: 5 };
    const second = apply(
      first,
      { stage: "implementing" },
      {
        trigger: fix,
        runId: "build-43-t01-a1-f2",
      },
    )!;
    expect(second.commentId).toBe(5);
    expect(second.runs.map((run) => [run.runId, run.round, run.cause])).toEqual([
      ["build-43-t01-a1", null, null],
      ["build-43-t01-a1-f2", 2, "review"],
    ]);
  });

  it("starts afresh for a re-planned board, keeping the comment", () => {
    const old = { ...apply(null, { stage: "preparing" })!, commentId: 5 };
    const ended = apply(old, {
      end: { kind: "failed", retry: false, why: { kind: "no-changes" } },
    })!;
    const replanned = apply(ended, { stage: "preparing" }, { approvedSha: "c".repeat(40) })!;
    expect(replanned.commentId).toBe(5);
    expect(replanned.runs).toHaveLength(1);
    expect(replanned.runs[0]!.end).toBeNull();
    // An end before load-task read the board keeps the record.
    expect(apply(ended, { end: { kind: "superseded" } }, { approvedSha: null })!.runs).toHaveLength(
      1,
    );
  });

  it("reads a stage after a run's end as a new run only from another instance", () => {
    const ended = apply(apply(null, { stage: "verifying" })!, { end: { kind: "superseded" } })!;
    // A timed-out write of the same run, landing late, changes nothing.
    expect(apply(ended, { stage: "verifying" }, { now: T0 + 90 * MIN })).toBe(ended);
    const again = applyProgress(ended, {
      trigger: build,
      runId: "build-43-t01-a1",
      approvedSha: SHA,
      title: null,
      startedAt: T0 + 80 * MIN,
      now: T0 + 90 * MIN,
      update: { stage: "preparing" },
    })!;
    expect(again.runs).toHaveLength(1);
    expect(again.runs[0]).toMatchObject({
      stage: "preparing",
      end: null,
      startedAt: T0 + 80 * MIN,
    });
  });

  it("ignores a late write of an earlier stage, and another instance's end", () => {
    const verifying = apply(apply(null, { stage: "preparing" })!, { stage: "verifying" })!;
    expect(apply(verifying, { stage: "implementing" })).toBe(verifying);
    const other = applyProgress(verifying, {
      trigger: build,
      runId: "build-43-t01-a1",
      approvedSha: null,
      title: null,
      startedAt: T0 + 80 * MIN,
      now: T0 + 90 * MIN,
      update: { end: { kind: "superseded" } },
    });
    expect(other).toBeNull();
  });

  it("keeps a record written before it knew the approved revision", () => {
    const { approvedSha: _, ...legacy } = apply(null, { stage: "preparing" })!;
    const next = apply(legacy, { stage: "preparing" }, { runId: "f", trigger: fix })!;
    expect(next.runs).toHaveLength(2);
    expect(next.approvedSha).toBe(SHA);
  });

  it("keeps at most MAX_KEPT_RUNS runs", () => {
    let progress: TaskProgress | null = null;
    for (let attempt = 1; attempt <= MAX_KEPT_RUNS + 3; attempt++) {
      progress = apply(progress, { stage: "preparing" }, { runId: `run-${attempt}` });
    }
    expect(progress!.runs).toHaveLength(MAX_KEPT_RUNS);
    expect(progress!.runs[0]!.runId).toBe("run-4");
  });
});

describe("renderBuilds", () => {
  const render = (progress: TaskProgress, website: string | null = null) =>
    renderBuilds({
      repo: REPO,
      issue: 43,
      tasks: [{ task: "t01", progress }],
      now: T0 + 15 * MIN,
      website,
    });

  it("shows the running step, its start and the time so far", () => {
    const progress = apply(
      apply(null, { stage: "preparing" })!,
      { stage: "implementing" },
      {
        now: T0 + 3 * MIN,
      },
    )!;
    const body = render(progress);
    expect(body.startsWith(buildsMarker(43))).toBe(true);
    expect(body).toContain(`${buildsTaskMarker("t01")}\n**\`t01\`** Add the thing\n`);
    expect(body).toContain(
      "- **Attempt 1**, started 2026-12-08 10:02 UTC: implementing the task since 10:05 UTC; 3 min in at 10:05 UTC.",
    );
    expect(body).toContain("<sub>Updated 2026-12-08 10:17 UTC</sub>");
    expect(body).not.toContain("The factory edits this comment");
  });

  it("links the website's run page when it has one", () => {
    const body = render(apply(null, { stage: "preparing" })!, "https://site.example");
    expect(body).toContain("([log](https://site.example/agents/build/runs/build-43-t01-a1))");
  });

  it("shows a section per task that has run, in the order given", () => {
    const one = apply(null, { stage: "preparing" })!;
    const two = apply(null, { stage: "implementing" }, { title: "Second" })!;
    const body = renderBuilds({
      repo: REPO,
      issue: 43,
      tasks: [
        { task: "t02", progress: two },
        { task: "t03", progress: { ...one, runs: [] } },
        { task: "t01", progress: one },
      ],
      now: T0,
      website: null,
    });
    expect(buildsTasks(body, 43)).toEqual(["t02", "t01"]);
    expect(buildsTasks(body, 44)).toEqual([]);
  });

  it("fits every task's longest run within the budget", () => {
    const long = Array.from({ length: 10 }, (_, index) => `${index}${"p".repeat(300)}`);
    let progress: TaskProgress | null = null;
    for (let attempt = 1; attempt <= MAX_SHOWN_RUNS_PER_TASK; attempt++) {
      const runId = `run-${attempt}`;
      progress = apply(progress, { stage: "verifying" }, { runId });
      progress = apply(
        progress,
        {
          end: {
            kind: "failed",
            retry: false,
            why: { kind: "area", outside: pathList(long), links: pathList(long) },
          },
        },
        { runId, title: "t".repeat(500) },
      );
    }
    const tasks = Array.from({ length: MAX_TASKS }, (_, index) => ({
      task: `t${String(index + 1).padStart(2, "0")}`,
      progress: progress!,
    }));
    const body = renderBuilds({ repo: REPO, issue: 43, tasks, now: T0, website: null });
    expect(body.length).toBeLessThanOrEqual(MAX_PROGRESS_CHARS);
    expect(buildsTasks(body, 43)).toHaveLength(MAX_TASKS);
    expect(body).toMatch(/^- \d+ earlier runs$/m);
  });

  it("shows a fix round's own phrases and the pull request it pushed to", () => {
    const started = apply(null, { stage: "implementing" }, { trigger: fix, runId: "f" })!;
    expect(render(started)).toContain(
      "- **Attempt 1, fix round 2 (review findings)**, started 2026-12-08 10:02 UTC: fixing the review's findings since 10:03 UTC",
    );
    const ended = apply(
      started,
      { end: { kind: "pr-opened", pr: 70 } },
      {
        trigger: fix,
        runId: "f",
        now: T0 + 65 * MIN,
      },
    )!;
    expect(render(ended)).toContain(
      `**Pushed** to [#70](https://github.com/${REPO}/pull/70) after 1 h 05 min; the review agent reviews it next.`,
    );
  });

  it("names a writer's round and what it fixes in fixed phrases", () => {
    const writer: BuildTrigger = { ...fix, cause: "writer", comment: 900 };
    const started = apply(null, { stage: "implementing" }, { trigger: writer, runId: "w" })!;
    expect(started.runs[0]!.cause).toBe("writer");
    expect(render(started)).toContain(
      "- **Attempt 1, fix round 2 (a writer's request)**, started 2026-12-08 10:02 UTC: fixing what a writer asked for since 10:03 UTC",
    );
  });

  it("links a draft's diff", () => {
    const ended = apply(apply(null, { stage: "drafting" })!, {
      end: { kind: "drafted", comment: 88 },
    })!;
    expect(render(ended)).toContain(
      `**Drafted** after 1 min: [the diff](https://github.com/${REPO}/issues/43#issuecomment-88) waits for a person to apply it`,
    );
  });

  it("ends a run whose task the default branch already covers, naming the commits", () => {
    const started = apply(null, { stage: "verifying" })!;
    const reported = apply(started, {
      end: { kind: "already-on-main", by: "reported", commits: ["a".repeat(40), "b".repeat(40)] },
    })!;
    expect(render(reported)).toContain(
      "**Already on main** after 1 min: the implementer showed the task's done conditions already hold on the default branch (commits `aaaaaaa`, `bbbbbbb`). The factory opened no pull request; the task is done.",
    );
    // An exact duplicate says what it found, and a run that named no commit shows no list.
    const body = render(
      apply(started, { end: { kind: "already-on-main", by: "exact", commits: [] } })!,
    );
    expect(body).toContain(
      "**Already on main** after 1 min: the run's own change is already on the default branch. The factory opened no pull request; the task is done.",
    );
    expect(body).not.toContain("(commits");
  });

  it("shows a person an already_done claim the factory could not check, with the claim and its paths", () => {
    const progress = apply(apply(null, { stage: "verifying" })!, {
      end: {
        kind: "failed",
        retry: false,
        why: {
          kind: "already-done-unchecked",
          problem: "sibling",
          reason: "The work is in #261.",
          paths: pathList(["docs/a.md"]),
        },
      },
    })!;
    expect(render(progress)).toContain(
      "**Failed** after 1 min: the implementer said the task is already done on the default branch, and the factory's check failed (a cited path was changed by this board's own task): `The work is in #261.`; it cited `docs/a.md`. Another attempt would fail the same way; a person decides.",
    );
  });

  it("names why a run failed, with the paths the factory checked", () => {
    const progress = apply(apply(null, { stage: "verifying" })!, {
      end: {
        kind: "failed",
        retry: false,
        why: {
          kind: "area",
          outside: pathList(["docs/x.md", "@alice`|"]),
          links: pathList([]),
        },
      },
    })!;
    const body = render(progress);
    expect(body).toContain(
      "**Failed** after 1 min: area check: it changed paths outside the task's area: `docs/x.md`, ``@alice`|``. Another attempt would fail the same way; a person decides.",
    );
  });

  it("says who acts on a failure that may change", () => {
    const why = { kind: "gate", exitCode: 1 } as const;
    const attempt = apply(apply(null, { stage: "verifying" })!, {
      end: { kind: "failed", retry: true, why },
    })!;
    expect(render(attempt)).toContain(
      "The scheduler starts another attempt if the task has one left.",
    );
    const round = apply(
      apply(null, { stage: "verifying" }, { trigger: fix, runId: "f" })!,
      { end: { kind: "failed", retry: true, why } },
      { trigger: fix, runId: "f" },
    )!;
    expect(render(round)).toContain(
      "The scheduler starts another fix round if the task has one left and still needs it; otherwise the task goes to a person.",
    );
    // A writer's round, and a failure a retry cannot change, go to a person.
    const writer = { ...fix, cause: "writer" as const, comment: 900 };
    for (const [trigger, retry] of [
      [writer, true],
      [fix, false],
    ] as const) {
      const ended = apply(
        apply(null, { stage: "verifying" }, { trigger, runId: "f" })!,
        { end: { kind: "failed", retry, why } },
        { trigger, runId: "f" },
      )!;
      expect(render(ended)).toContain("The task goes to a person.");
      expect(render(ended)).not.toContain("another fix round");
    }
  });

  it("neutralizes the task's title", () => {
    const body = render(apply(null, { stage: "preparing" }, { title: "Ping @alice\nfixes #1" })!);
    expect(body).toContain(`**\`t01\`** Ping @${ZWSP}alice f${ZWSP}ixes #1`);
  });

  it("shows only the newest MAX_SHOWN_RUNS_PER_TASK runs", () => {
    let progress: TaskProgress | null = null;
    for (let attempt = 1; attempt <= MAX_SHOWN_RUNS_PER_TASK + 2; attempt++) {
      progress = apply(progress, { stage: "preparing" }, { runId: `run-${attempt}` });
    }
    const body = render(progress!);
    expect(body).toContain("- 2 earlier runs");
    expect(body.match(/^- \*\*Attempt/gm)).toHaveLength(MAX_SHOWN_RUNS_PER_TASK);
  });

  it("changes its version when any task's newest run does", () => {
    const one = apply(null, { stage: "preparing" })!;
    const later = apply(one, { stage: "implementing" }, { now: T0 + 9 * MIN })!;
    expect(buildsVersion([{ task: "t01", progress: one }])).toBe(
      buildsVersion([{ task: "t01", progress: { ...one } }]),
    );
    expect(buildsVersion([{ task: "t01", progress: one }])).not.toBe(
      buildsVersion([{ task: "t01", progress: later }]),
    );
  });
});

describe("the builds comment's links", () => {
  const bot = { login: "oxc-factory[bot]" };
  const body = `${buildsMarker(43)}\n### Builds\n\n${buildsTaskMarker("t02")}\n**\`t02\`** x\n`;

  it("links each task its oldest builds comment shows, else a per-task progress comment", () => {
    const comments = [
      { id: 5, user: bot, body: `${progressMarker(43, "t01")}\nold` },
      { id: 6, user: bot, body: `${progressMarker(43, "t02")}\nold` },
      { id: 9, user: bot, body },
      { id: 12, user: bot, body: body.replace("t02", "t03") },
      { id: 13, user: { login: "someone" }, body },
    ];
    expect(buildsComment(comments, [bot.login], 43)?.id).toBe(9);
    expect([...progressComments(comments, [bot.login], 43)]).toEqual([
      ["t01", 5],
      ["t02", 9],
    ]);
  });
  it("after a switch of Apps, writes only the current App's and links the current one first", () => {
    const former = { login: "oxc-captain[bot]" };
    const comments = [
      { id: 9, user: former, body: body.replace("t02", "t01") + `${buildsTaskMarker("t02")}\n` },
      { id: 20, user: bot, body },
    ];
    // The writer reads the current App's alone, so it never edits the former App's comment.
    expect(buildsComment(comments.slice(0, 1), [bot.login], 43)).toBeNull();
    expect(buildsComment(comments, [bot.login], 43)?.id).toBe(20);
    // The status links read both: t02 is in the current App's, t01 only in the former App's.
    expect([...progressComments(comments, [bot.login, former.login], 43)]).toEqual([
      ["t01", 9],
      ["t02", 20],
    ]);
  });
});

describe("failurePhrase", () => {
  it("names the gate's exit code, or its timeout", () => {
    expect(failurePhrase({ kind: "gate", exitCode: 1 })).toBe(
      "`vp run ready` failed with exit code 1, and again after one round fixing it",
    );
    expect(failurePhrase({ kind: "gate", exitCode: 124 })).toBe(
      "`vp run ready` ran out of time, after one round fixing it",
    );
    expect(failurePhrase({ kind: "gate", exitCode: null })).toBe(
      "`vp run ready` failed, and again after one round fixing it",
    );
  });

  it("names the step a run failed in, and a timeout", () => {
    expect(failurePhrase({ kind: "error", step: "prepare", timeout: true })).toBe(
      "the `prepare` step timed out",
    );
    expect(failurePhrase({ kind: "error", step: "verify", timeout: false })).toBe(
      "the `verify` step failed",
    );
    expect(failurePhrase({ kind: "error", step: null, timeout: false })).toBe(
      "the run failed between steps",
    );
  });

  it("says a task whose every turn ran out of steps is likely too big", () => {
    expect(failurePhrase({ kind: "too-big", turns: 3 })).toBe(
      "ran out of steps after 3 turns; the task is likely too big for one build: split it with task feedback or build it yourself",
    );
    expect(failurePhrase({ kind: "too-big", turns: 1, outOfTime: true })).toMatch(
      /^ran out of steps after 1 turn, with too little time left for another; /,
    );
  });

  it("quotes the implementer's reason in a code span on one line, or none for an old record", () => {
    expect(failurePhrase({ kind: "not-implemented" })).toBe(
      "the implementer said the task cannot be built as approved",
    );
    const phrase = failurePhrase({
      kind: "not-implemented",
      reason: implementerReason("See ![x](https://h/p.png) `<details>`\n\n@someone"),
    });
    expect(phrase).toBe(
      "the implementer said the task cannot be built as approved: ``See ![x](https://h/p.png) `<details>` @someone``",
    );
  });

  it("names an already_done claim the factory could not check, with the claim and the paths it cited", () => {
    expect(
      failurePhrase({
        kind: "already-done-unchecked",
        problem: "unlisted",
        reason: implementerReason("It is on main.\nSee #12"),
        paths: pathList(["docs/a.md", "docs/b.md"]),
      }),
    ).toBe(
      "the implementer said the task is already done on the default branch, and the factory's check failed (a cited path is not in the list): `It is on main. See #12`; it cited `docs/a.md`, `docs/b.md`",
    );
    // A claim that says nothing, and cites nothing, still names the check it failed.
    expect(
      failurePhrase({
        kind: "already-done-unchecked",
        problem: "uncited",
        reason: "",
        paths: pathList([]),
      }),
    ).toBe(
      "the implementer said the task is already done on the default branch, and the factory's check failed (the claim cites no path)",
    );
  });

  it("names each check an already_done claim can fail", () => {
    expect(doneProblemPhrase("incomplete")).toBe(
      "the list of what changed since the board's base is not complete",
    );
    expect(doneProblemPhrase("source")).toBe(
      "the board was written by a shortcut, with no planner's file list",
    );
    expect(doneProblemPhrase("empty-changes")).toBe("the task names no changed file");
    expect(doneProblemPhrase("uncited")).toBe("the claim cites no path");
    expect(doneProblemPhrase("unlisted")).toBe("a cited path is not in the list");
    expect(doneProblemPhrase("sibling")).toBe("a cited path was changed by this board's own task");
    expect(doneProblemPhrase("uncovered")).toBe("the task's changed files are not all in the list");
  });

  it("says the model kept ending its turns without a report", () => {
    expect(failurePhrase({ kind: "no-report", turns: 3 })).toBe(
      "the model ended 3 turns in a row without returning its report",
    );
    expect(failurePhrase({ kind: "no-report", turns: 3, outOfSteps: 2 })).toBe(
      "the implementer's 3 turns fell short: 1 ended without a report and 2 ran out of steps",
    );
    expect(failurePhrase({ kind: "no-report", turns: 1, outOfTime: true })).toBe(
      "the model ended its turn without returning its report, with too little time left for another",
    );
    expect(failurePhrase({ kind: "no-report", turns: 3, refused: 3 })).toBe(
      "the implementer refused the task in each of 3 turns without enough work or a real reason",
    );
    expect(failurePhrase({ kind: "no-report", turns: 3, outOfSteps: 1, refused: 1 })).toBe(
      "the implementer's 3 turns fell short: 1 ended without a report, 1 refused the task without enough work or a real reason and 1 ran out of steps",
    );
    expect(failurePhrase({ kind: "no-report", turns: 2, outOfSteps: 1, refused: 1 })).toBe(
      "the implementer's 2 turns fell short: 1 refused the task without enough work or a real reason and 1 ran out of steps",
    );
  });

  it("names why a prompt step failed, from the error's class or the agent's record only", () => {
    const failedWith = (cause: ReturnType<typeof promptCause>) =>
      failurePhrase({
        kind: "error",
        step: "implement",
        timeout: false,
        ...(cause ? { cause } : {}),
      });
    expect(failedWith(promptCause("ThinkPromptError", { kind: "no-output" }))).toBe(
      "the `implement` step failed (the model ended its turn without returning its report)",
    );
    expect(failedWith(promptCause("ThinkPromptError", { kind: "model-http", status: 429 }))).toBe(
      "the `implement` step failed (the model API returned 429)",
    );
    expect(failedWith(promptCause("ThinkPromptValidationError", null))).toBe(
      "the `implement` step failed (the report did not match its schema)",
    );
    // No record, an unknown kind, a record that is not one, or another class: no cause.
    expect(promptCause("ThinkPromptError", null)).toBeNull();
    expect(promptCause("ThinkPromptError", { kind: "other" })).toBeNull();
    expect(promptCause("ThinkPromptError", { kind: "model-http", status: "x" })).toBeNull();
    expect(promptCause("TypeError", { kind: "no-output" })).toBeNull();
    expect(failedWith(null)).toBe("the `implement` step failed");
  });

  it("caps the implementer's reason", () => {
    const reason = implementerReason(`${"😀".repeat(MAX_REASON_CHARS)} more`);
    expect(Array.from(reason)).toHaveLength(MAX_REASON_CHARS);
    expect(reason).not.toContain("more");
    expect(implementerReason("  a\n\tb  ")).toBe("a b");
  });

  it("caps the paths it lists", () => {
    const many = Array.from({ length: MAX_SHOWN_PATHS + 4 }, (_, index) => `f${index}`);
    expect(failurePhrase({ kind: "forbidden", paths: pathList(many) })).toMatch(/`f9` and 4 more$/);
    expect(
      failurePhrase({ kind: "package-manager", paths: pathList(["pnpm-workspace.yaml"]) }),
    ).toBe(
      "it changed the package manager's settings, which a build never changes: `pnpm-workspace.yaml`",
    );
    expect(
      failurePhrase({ kind: "bump", rule: "pin", paths: pathList([".github/workflows/ci.yml"]) }),
    ).toBe(
      "it changed an action pin that is not the commit its tag names: `.github/workflows/ci.yml`",
    );
    expect(
      failurePhrase({ kind: "bump", rule: "floor", paths: pathList(["patches/zod.patch"]) }),
    ).toBe("it changed paths the factory never commits: `patches/zod.patch`");
  });

  it("names each reason the fast path stops a build", () => {
    expect(
      failurePhrase({ kind: "fast-path-paths", paths: pathList(["docs/x.md", "src/a.ts"]) }),
    ).toBe("it changed paths outside the fast path's area: `docs/x.md`, `src/a.ts`");
    expect(failurePhrase({ kind: "assigned", assignees: pathList(["alice"]) })).toBe(
      "someone assigned the issue during the build: `alice`",
    );
    expect(failurePhrase({ kind: "closing-pr", pr: 42 })).toBe("pull request #42 closes the issue");
  });

  it("names the skill a run could not read, when it is not the build skill", () => {
    expect(failurePhrase({ kind: "skill" })).toBe("the build skill is missing or invalid");
    expect(failurePhrase({ kind: "skill", path: ".agents/skills/bump-deps/SKILL.md" })).toBe(
      "the skill `.agents/skills/bump-deps/SKILL.md` is missing or invalid",
    );
  });
});

describe("duration", () => {
  it("reads in seconds, minutes, or hours and minutes", () => {
    expect(duration(45_000)).toBe("45 s");
    expect(duration(12 * MIN)).toBe("12 min");
    expect(duration(65 * MIN)).toBe("1 h 05 min");
    expect(duration(-5)).toBe("0 s");
  });
});

describe("progressComments", () => {
  it("finds the App's newest progress comment for each task of the issue", () => {
    const comments = [
      { id: 1, user: { login: "someone" }, body: progressMarker(43, "t01") },
      { id: 2, user: { login: "app[bot]" }, body: `${progressMarker(43, "t01")}\nx` },
      { id: 3, user: { login: "app[bot]" }, body: progressMarker(43, "t01") },
      { id: 4, user: { login: "app[bot]" }, body: progressMarker(44, "t02") },
      { id: 5, user: { login: "app[bot]" }, body: progressMarker(43, "t02") },
    ];
    expect([...progressComments(comments, ["app[bot]"], 43)]).toEqual([
      ["t01", 3],
      ["t02", 5],
    ]);
  });
});

describe("websiteUrl", () => {
  it("takes a plain https URL without its trailing slash", () => {
    expect(websiteUrl("https://site.example/")).toBe("https://site.example");
    expect(websiteUrl("https://site.example/app")).toBe("https://site.example/app");
  });

  it("refuses anything else", () => {
    expect(websiteUrl(undefined)).toBeNull();
    expect(websiteUrl("")).toBeNull();
    expect(websiteUrl("http://site.example")).toBeNull();
    expect(websiteUrl("https://site.example/a)b")).toBeNull();
    expect(websiteUrl("https://site.example?x=1")).toBeNull();
    expect(websiteUrl(`https://${"a".repeat(200)}`)).toBeNull();
  });
});

describe("the run's base", () => {
  /** `apply`, with the base the run recorded once prepare read it. */
  function based(baseSha: string | null) {
    return (current: TaskProgress | null, update: Parameters<typeof applyProgress>[1]["update"]) =>
      applyProgress(current, {
        trigger: build,
        runId: "build-43-t01-a1",
        approvedSha: SHA,
        title: "Add the thing",
        baseSha,
        startedAt: T0,
        now: T0 + MIN,
        update,
      });
  }

  it("records the base once prepare read it, and keeps it on every later update", () => {
    const BASE = "c".repeat(40);
    const preparing = based(BASE)(null, { stage: "preparing" })!;
    expect(preparing.runs[0]!.baseSha).toBe(BASE);
    expect(runBaseOf(preparing, "build-43-t01-a1")).toBe(BASE);
    const verifying = based(BASE)(preparing, { stage: "verifying" })!;
    expect(verifying.runs[0]!.baseSha).toBe(BASE);
    const ended = based(BASE)(verifying, {
      end: { kind: "failed", retry: true, why: { kind: "gate", exitCode: 1 } },
    })!;
    expect(runBaseOf(ended, "build-43-t01-a1")).toBe(BASE);
    // An update that names no base keeps the one the run recorded.
    const later = apply(ended, { stage: "fixing-gate" });
    expect(later!.runs[0]!.baseSha).toBe(BASE);
  });

  it("holds no base for a run that never read one, or one it does not hold", () => {
    const first = apply(null, { stage: "preparing" })!;
    expect(first.runs[0]!.baseSha).toBeUndefined();
    expect(runBaseOf(first, "build-43-t01-a1")).toBeNull();
    expect(runBaseOf(first, "build-43-t01-a9")).toBeNull();
    expect(runBaseOf(null, "build-43-t01-a1")).toBeNull();
    // A compare the run could not read records none.
    const refused = based(null)(null, { stage: "preparing" })!;
    expect(runBaseOf(refused, "build-43-t01-a1")).toBeNull();
  });
});

describe("runBase", () => {
  it("is the default branch's head for a new build or a conflict round", () => {
    expect(runBase({ onPullRequest: false, head: SHA, mergeBase: null })).toBe(SHA);
    // A conflict round rebuilds the task on the default branch's head, whatever a compare said.
    expect(runBase({ onPullRequest: false, head: SHA, mergeBase: "c".repeat(40) })).toBe(SHA);
  });

  it("is the pull request's merge base for a review's or a writer's round", () => {
    const mergeBase = "c".repeat(40);
    expect(runBase({ onPullRequest: true, head: SHA, mergeBase })).toBe(mergeBase);
    // A compare GitHub refused records no base at all, never the default branch's head.
    expect(runBase({ onPullRequest: true, head: SHA, mergeBase: null })).toBeNull();
  });
});
