import { describe, expect, it } from "vite-plus/test";
import {
  MAX_KEPT_RUNS,
  MAX_SHOWN_PATHS,
  MAX_REASON_CHARS,
  applyProgress,
  buildsMarker,
  doneProblemPhrase,
  failurePhrase,
  implementerReason,
  pathList,
  progressEvents,
  progressMarker,
  promptCause,
  runBase,
  runBaseOf,
  websiteUrl,
  type TaskProgress,
} from "./progress.ts";
import { implementStepMs, MAX_CONTINUATIONS } from "./budget.ts";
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

describe("a phase's turns", () => {
  it("records a turn of the stage the run is in, and keeps when the stage started", () => {
    const started = apply(null, { stage: "implementing" })!;
    const limitAt = T0 + implementStepMs();
    const turned = apply(
      started,
      { stage: "implementing", turn: { turn: 2, turns: MAX_CONTINUATIONS + 1, limitAt } },
      { now: T0 + 10 * MIN },
    )!;
    // The stage, and when it started, stand: the line's `since` time and its limit do not restart.
    expect(turned.runs[0]).toMatchObject({
      stage: "implementing",
      stageAt: T0 + MIN,
      turn: 2,
      turns: MAX_CONTINUATIONS + 1,
      limitAt,
      updatedAt: T0 + 10 * MIN,
    });
  });

  it("starts the turn fields afresh on another stage, and clears them without a turn", () => {
    const turned = apply(null, {
      stage: "implementing",
      turn: { turn: 2, turns: 3, limitAt: T0 + MIN },
    })!;
    const verifying = apply(turned, { stage: "verifying" }, { now: T0 + 20 * MIN })!;
    expect(verifying.runs[0]).toMatchObject({
      stage: "verifying",
      stageAt: T0 + 20 * MIN,
      turn: null,
      limitAt: null,
    });
  });

  it("adds no line for the end of a run that never reached a stage", () => {
    // A superseded or refused dispatch ends before its first stage: no line, and no comment.
    expect(apply(null, { end: { kind: "superseded" } })).toBe(null);
  });

  it("reads a record written before turns were kept", () => {
    const old: TaskProgress = {
      title: "Add the thing",
      commentId: null,
      runs: [
        {
          runId: "build-43-t01-a1",
          attempt: 1,
          round: null,
          cause: null,
          startedAt: T0,
          stage: "implementing",
          stageAt: T0,
          updatedAt: T0,
          end: null,
          endedAt: null,
        },
      ],
    };
    const turned = apply(old, {
      stage: "implementing",
      turn: { turn: 2, turns: 3, limitAt: T0 + MIN },
    })!;
    expect(turned.runs[0]).toMatchObject({ turn: 2, turns: 3 });
  });
});

describe("progressEvents", () => {
  it("names each continuation turn, with the phase's limit", () => {
    const limitAt = T0 + implementStepMs();
    const events = [1, 2].map(
      (turn) =>
        progressEvents({
          trigger: build,
          runId: "build-43-t01-a1",
          update: { stage: "implementing", turn: { turn, turns: MAX_CONTINUATIONS + 1, limitAt } },
          at: new Date(T0 + turn * MIN).toISOString(),
        })[0]!,
    );
    expect(events.map((event) => event.turn)).toEqual([1, 2]);
    expect(events.every((event) => event.turns === MAX_CONTINUATIONS + 1)).toBe(true);
    // The phase's own limit, from `implementStepMs()`: a first build's, not a fix round's.
    expect(events[0]?.limitAt).toBe(new Date(limitAt).toISOString());
    expect(events[0]).toMatchObject({
      agent: "build",
      task: "t01",
      issue: 43,
      kind: "phase",
      phase: "implementing",
    });
  });

  it("names a fix round, why it ran, and a writer's /fix comment", () => {
    const writer = { ...fix, cause: "writer" as const, comment: 900 };
    const [event] = progressEvents({
      trigger: writer,
      runId: "build-43-t01-a1-f2",
      update: { stage: "preparing" },
      at: new Date(T0).toISOString(),
      fixBy: "maintainer",
    });
    expect(event).toMatchObject({
      round: 2,
      why: "a writer's `/fix`",
      fix: { pr: 70, comment: 900, by: "maintainer" },
    });
    // A review's round says so, and a first build names neither a round nor why.
    expect(
      progressEvents({ trigger: fix, runId: "r", update: { stage: "preparing" }, at: "x" })[0]?.why,
    ).toBe("the review's findings");
    expect(
      progressEvents({ trigger: build, runId: "r", update: { stage: "preparing" }, at: "x" })[0],
    ).toMatchObject({ round: null });
  });

  it("ends a run with its end event, and says where it started", () => {
    const [event] = progressEvents({
      trigger: build,
      runId: "build-43-t01-a1",
      update: { end: { kind: "pr-opened", pr: 70 } },
      at: new Date(T0).toISOString(),
    });
    expect(event).toMatchObject({ kind: "ended", issue: 43, task: "t01" });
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
