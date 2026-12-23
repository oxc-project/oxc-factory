import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY, type RepoPolicy } from "../policy.ts";
import {
  MAX_ANSWER_CHARS,
  MAX_CHANGE_REASON_CHARS,
  MAX_BOARD_COMMENTS,
  MAX_COMMENT_REASON_CHARS,
  MAX_DESIGN_QUESTIONS,
  MAX_PICK_FOLLOWS_CHARS,
  MAX_PICK_REASON_CHARS,
  MAX_PICK_VALUE_CHARS,
  MAX_PLAN_BYTES,
  MAX_QUESTION_ROUNDS,
  MAX_SETTLED,
  MAX_TASK_FILES,
  MAX_TASK_PATTERNS,
  answerErrors,
  areaTouches,
  buildBy,
  checkApprovedBoard,
  checkBoard,
  commentOutcomeProblem,
  commentReadMark,
  commentRecords,
  mergeComments,
  mayOverlap,
  nearRootName,
  optionText,
  parseApproval,
  planOutputSchema,
  questionsOutputSchema,
  settledAnswerErrors,
  shortcutBoardErrors,
  thousands,
  carriedQuestionsRound,
  plannedFor,
  questionsRoundOf,
  rootError,
  validatePlan,
  validateQuestions,
  type Board,
  type BoardComment,
  type BoardFeedback,
  type BoardQuestion,
  type PlanOutput,
  type ReadComment,
} from "./board.ts";
import { checkCarry, mergeCarry } from "./carry.ts";
import { bugBoard, bumpBoard, implementBoard, type BugBoardInput } from "./implement.ts";
import { recommendedAnswers } from "./answers.ts";
import { STATUS_CAPS } from "./schedule.ts";
import { initialStatus } from "./status.ts";

type Task = PlanOutput["tasks"][number];

function task(id: string, files: string[], depends_on: string[] = []): Task {
  return {
    id,
    title: `Task ${id}`,
    depends_on,
    files,
    brief: "Do it.",
    done: ["it works"],
    size: "S",
  };
}

function plan(tasks: Task[], extra: Partial<PlanOutput> = {}): PlanOutput {
  return { summary: "A plan.", tasks, questions: [], out_of_scope: [], ...extra };
}

function errors(input: unknown, policy: RepoPolicy = NO_POLICY): string[] {
  const result = validatePlan(input, policy);
  return result.ok ? [] : result.errors;
}

describe("mayOverlap", () => {
  it("compares literal prefixes up to the first wildcard", () => {
    expect(mayOverlap("apps/website/", "apps/factory/")).toBe(false);
    expect(mayOverlap("apps/", "apps/website/src/")).toBe(true);
    expect(mayOverlap("Apps/Website/", "apps/website/x.ts")).toBe(true);
    expect(mayOverlap("apps/*/src/", "apps/website/")).toBe(true);
    expect(mayOverlap("docs/", "docs-old/")).toBe(false);
    // Text, not segments: over-approximates.
    expect(mayOverlap("docs", "docs-old/")).toBe(true);
    // A leading wildcard overlaps everything.
    expect(mayOverlap("**/*.test.ts", "apps/website/")).toBe(true);
    expect(mayOverlap("*.md", "README.md")).toBe(true);
  });
});

describe("areaTouches and buildBy", () => {
  it("gives a person every task that may touch the floor or triage_forbidden", () => {
    expect(buildBy(["apps/website/"], NO_POLICY)).toBe("factory");
    expect(buildBy(["apps/website/", ".github/workflows/"], NO_POLICY)).toBe("person");
    expect(buildBy([".vite-hooks"], NO_POLICY)).toBe("person");
    expect(buildBy(["**/*.md"], NO_POLICY)).toBe("person");
    expect(buildBy([".git*"], NO_POLICY)).toBe("person");
    const policy = { ...NO_POLICY, triage_forbidden: ["apps/factory/src/", "*/secret/"] };
    expect(buildBy(["apps/factory/"], policy)).toBe("person");
    expect(buildBy(["apps/factory/src/plan/"], policy)).toBe("person");
    expect(buildBy(["apps/website/"], policy)).toBe("person");
    expect(buildBy(["docs/"], { ...NO_POLICY, triage_forbidden: ["apps/factory/src/"] })).toBe(
      "factory",
    );
  });

  it("lets the factory build the skills, and nothing else under .agents/", () => {
    expect(buildBy([".agents/skills/plan/"], NO_POLICY)).toBe("factory");
    expect(buildBy([".agents/skills/build/SKILL.md"], NO_POLICY)).toBe("factory");
    expect(buildBy([".agents/skills/"], NO_POLICY)).toBe("factory");
    expect(buildBy([".agents/skills/**/*.md"], NO_POLICY)).toBe("factory");
    expect(buildBy(["./.agents/skills/plan/"], NO_POLICY)).toBe("factory");
    expect(buildBy([".agents/skills/plan/", "docs/"], NO_POLICY)).toBe("factory");
    for (const area of [
      ".agents/skills",
      ".agents/skills*",
      ".agents/skill?/plan/",
      ".agents/",
      ".agents/**",
      ".agents/policy.json",
      ".agents/environment.json",
      ".Agents/skills/plan/",
      ".agents/Skills/plan/",
      ".agents/*/plan/",
    ]) {
      expect(buildBy([area], NO_POLICY), area).toBe("person");
    }
    expect(buildBy([".agents/skills/plan/", ".github/workflows/"], NO_POLICY)).toBe("person");
    for (const pattern of [".agents/skills/", ".agents/"]) {
      const barred = { ...NO_POLICY, triage_forbidden: [pattern] };
      expect(buildBy([".agents/skills/plan/"], barred), pattern).toBe("person");
    }
  });

  it("drafts a task whose every area lies within .github/", () => {
    expect(buildBy([".github/workflows/ci.yml"], NO_POLICY)).toBe("draft");
    expect(buildBy([".github/workflows/", ".github/CODEOWNERS"], NO_POLICY)).toBe("draft");
    expect(buildBy([".github/**"], NO_POLICY)).toBe("draft");
    for (const files of [
      [".github/workflows/", "docs/"],
      [".github"],
      [".git*"],
      [".GitHub/workflows/"],
      [".github/../src/"],
      [".github/", ".agents/skills/plan/"],
    ]) {
      expect(buildBy(files, NO_POLICY), files.join(",")).toBe("person");
    }
    // The policy can keep the factory off drafts too.
    const barred = { ...NO_POLICY, triage_forbidden: [".github/workflows/"] };
    expect(buildBy([".github/workflows/ci.yml"], barred)).toBe("person");
    expect(buildBy([".github/CODEOWNERS"], barred)).toBe("draft");
  });

  it("counts a symbolic link at the area's literal path", () => {
    expect(areaTouches("crates/oxc", "crates/*/src/")).toBe(true);
    expect(areaTouches("docs/", "crates/*/src/")).toBe(false);
  });
});

const ROOT = [
  ".agents/",
  ".github/",
  ".npmrc",
  "apps/",
  "docs/",
  "README.md",
  "package.json",
  "scripts/",
  "vite.config.js",
];

describe("nearRootName and rootError", () => {
  it("names the existing entry a slip looks like", () => {
    expect(nearRootName("agents", ROOT, true)).toBe(".agents/");
    expect(nearRootName("Docs", ROOT, false)).toBe("docs/");
    expect(nearRootName("readme.md", ROOT, false)).toBe("README.md");
    expect(nearRootName("script", ROOT, true)).toBe("scripts/");
    expect(nearRootName("appps", ROOT, true)).toBe("apps/");
    expect(nearRootName("aps", ROOT, true)).toBeNull();
    expect(nearRootName("tools", ROOT, true)).toBeNull();
    expect(nearRootName("...", ROOT, true)).toBeNull();
    // A file one character from another is often meant.
    expect(nearRootName("vite.config.ts", ROOT, false)).toBeNull();
    expect(nearRootName(".nvmrc", ROOT, false)).toBeNull();
    expect(nearRootName("script", ROOT, false)).toBeNull();
  });

  it("refuses a near miss of a root name, and keeps new and existing paths", () => {
    expect(rootError("agents/skills/rebase/SKILL.md", ROOT)).toBe(
      "starts with agents/, which does not exist at the repository's root; did you mean .agents/? A new top-level name may not differ from an existing one only by case or a leading dot or underscore, nor a new directory from an existing one by one character",
    );
    expect(rootError("Docs", ROOT)).toContain("did you mean docs/?");
    expect(rootError("vite.config.ts", ROOT)).toBeNull();
    expect(rootError("README.md", ROOT)).toBeNull();
    expect(rootError(".agents/skills/rebase/SKILL.md", ROOT)).toBeNull();
    expect(rootError("apps/new-app/src/", ROOT)).toBeNull();
    expect(rootError("docs/new-page.md", ROOT)).toBeNull();
    expect(rootError("tools/", ROOT)).toBeNull();
    expect(rootError("CHANGELOG.md", ROOT)).toBeNull();
    expect(rootError("**/*.md", ROOT)).toBeNull();
    expect(rootError("app*/", ROOT)).toBeNull();
  });

  it("is part of validatePlan only when the root is given", () => {
    const input = plan([task("t01", ["apps/"]), task("t06", ["agents/skills/rebase/SKILL.md"])]);
    const checked = validatePlan(input, NO_POLICY, ROOT);
    expect(checked.ok ? [] : checked.errors).toEqual([
      't06: the pattern "agents/skills/rebase/SKILL.md" starts with agents/, which does not exist at the repository\'s root; did you mean .agents/? A new top-level name may not differ from an existing one only by case or a leading dot or underscore, nor a new directory from an existing one by one character',
    ]);
    expect(validatePlan(input, NO_POLICY).ok).toBe(true);
    expect(
      validatePlan(plan([task("t01", [".agents/skills/rebase/SKILL.md"])]), NO_POLICY, ROOT).ok,
    ).toBe(true);
  });
});

describe("planOutputSchema", () => {
  /** The planner's output as the model sent it, with `options` as given. */
  const sent = (options: unknown[]) => ({
    ...plan([task("t01", ["apps/website/"])]),
    questions: [{ id: "q1", text: "Which?", options, recommended: "b" }],
  });
  const options = (sentOptions: unknown[]) =>
    planOutputSchema.parse(sent(sentOptions)).questions[0]!.options;

  it("takes an option returned as an object by its text", () => {
    const output = planOutputSchema.parse(
      sent([{ letter: "a", text: "this" }, { letter: "b", option: "that" }, "other"]),
    );
    expect(output.questions[0]!.options).toEqual(["this", "that", "other"]);
    const checked = validatePlan(output, NO_POLICY);
    expect(checked.ok && checked.plan.questions[0]!.options).toEqual({
      a: "this",
      b: "that",
      c: "other",
    });
  });

  it("takes a label with its description, and an option alone", () => {
    expect(
      options([{ label: "Keep X", description: "no migration" }, { option: "Drop X" }]),
    ).toEqual(["Keep X: no migration", "Drop X"]);
  });

  it("takes an option whose text is a letter", () => {
    expect(
      options([
        { letter: "a", option: "C" },
        { letter: "B", option: "Rust" },
      ]),
    ).toEqual(["C", "Rust"]);
  });

  it("refuses an object option out of its letter's place", () => {
    const swapped = [
      { letter: "b", text: "Keep X" },
      { letter: "a", text: "Drop X" },
    ];
    expect(planOutputSchema.safeParse(sent(swapped)).success).toBe(false);
  });

  it("refuses an object option without a text", () => {
    expect(optionText({ letter: "a" }, "a")).toEqual({ letter: "a" });
    expect(planOutputSchema.safeParse(sent([{ description: "why" }, "z"])).success).toBe(false);
  });

  it("takes the planner's per-comment outcomes, and leaves them out of the plan itself", () => {
    const outcomes = [
      { comment: 12, outcome: "applied", tasks: ["t01"], direction: false },
      { comment: 14, outcome: "declined", reason: "The plan keeps it" },
      { comment: 15, outcome: "not read", reason: "It quotes the whole status comment" },
    ];
    const parsed = planOutputSchema.parse({
      ...plan([task("t01", ["apps/website/"])]),
      comments: outcomes,
    });
    expect(parsed.comments).toEqual(outcomes);
    // The field is the planner's record, not the plan's: `validatePlan()` reads the plan alone.
    expect(planOutputSchema.parse(plan([task("t01", ["apps/website/"])])).comments).toBe(undefined);
    expect(
      questionsOutputSchema.parse({
        summary: "A plan.",
        questions: [],
        outline: [],
        comments: outcomes,
      }).comments,
    ).toEqual(outcomes);
  });

  it("takes a task's changes as an optional list of paths, and caps it as it caps files", () => {
    expect(planOutputSchema.parse(plan([task("t01", ["apps/website/"])])).tasks[0]!.changes).toBe(
      undefined,
    );
    const listed = { ...task("t01", ["apps/website/"]), changes: ["apps/website/src/index.ts"] };
    expect(planOutputSchema.parse(plan([listed])).tasks[0]!.changes).toEqual([
      "apps/website/src/index.ts",
    ]);
    // The caps are `validatePlan()`'s, as `files`'s are: the output schema is loose on purpose.
    const many = {
      ...listed,
      changes: Array.from({ length: MAX_TASK_PATTERNS + 1 }, (_, i) => `apps/website/${i}.ts`),
    };
    expect(errors(plan([many]))).not.toEqual([]);
    expect(errors(plan([{ ...listed, changes: ["x".repeat(201)] }]))).not.toEqual([]);
  });
});

describe("validatePlan", () => {
  it("accepts a valid plan and sets build and merge", () => {
    const result = validatePlan(
      plan([task("t01", ["apps/website/"]), task("t02", [".github/"], ["t01"])], {
        questions: [{ id: "q1", text: "Which?", options: ["this", "that"], recommended: "b" }],
      }),
      NO_POLICY,
    );
    expect(result).toEqual({
      ok: true,
      plan: {
        summary: "A plan.",
        out_of_scope: [],
        questions: [
          { id: "q1", text: "Which?", options: { a: "this", b: "that" }, recommended: "b" },
        ],
        tasks: [
          { ...task("t01", ["apps/website/"]), build: "factory", merge: "person" },
          { ...task("t02", [".github/"], ["t01"]), build: "draft", merge: "person" },
        ],
      },
    });
  });

  it("refuses ids that repeat, and dependencies on nothing or on themselves", () => {
    expect(errors(plan([task("t01", ["a/"]), task("t01", ["b/"])]))).toEqual([
      "t01: the id is used twice",
    ]);
    expect(errors(plan([task("t01", ["a/"], ["t09"])]))).toEqual([
      "t01: depends on t09, which is not a task",
    ]);
    expect(errors(plan([task("t01", ["a/"], ["t01"])]))).toEqual(["t01: depends on itself"]);
    expect(errors(plan([task("t01", ["a/"]), task("t02", ["b/"], ["t01", "t01"])]))).toEqual([
      "t02: lists t01 twice in depends_on",
    ]);
  });

  it("refuses a cycle", () => {
    const tasks = [
      task("t01", ["a/"], ["t03"]),
      task("t02", ["b/"], ["t01"]),
      task("t03", ["c/"], ["t02"]),
    ];
    expect(errors(plan(tasks))).toEqual(["the tasks' dependencies have a cycle"]);
  });

  it("refuses patterns the policy syntax refuses", () => {
    const bad = ["/abs", "a/../b", "a/[x]", "a**/b", "a\\b", "./a"];
    const result = errors(plan([task("t01", bad)]));
    expect(result).toHaveLength(bad.length);
    expect(result[0]).toContain('"/abs"');
  });

  it("refuses overlapping areas of tasks that may run at once", () => {
    expect(errors(plan([task("t01", ["apps/"]), task("t02", ["apps/website/"])]))).toEqual([
      expect.stringContaining("t01 and t02 may run at once"),
    ]);
    // Ordered, directly or through another task: fine.
    expect(
      errors(
        plan([
          task("t01", ["apps/"]),
          task("t02", ["docs/"], ["t01"]),
          task("t03", ["apps/website/"], ["t02"]),
        ]),
      ),
    ).toEqual([]);
    expect(errors(plan([task("t01", ["docs/"]), task("t02", ["apps/"])]))).toEqual([]);
  });

  it("refuses a task whose area matches more files than the cap, when counts are passed", () => {
    const input = plan([task("t01", ["apps/"]), task("t02", ["docs/"])]);
    const at = { t01: MAX_TASK_FILES, t02: MAX_TASK_FILES + 1 };
    expect(validatePlan(input, NO_POLICY, undefined, at).ok).toBe(false);
    expect(validatePlan(input, NO_POLICY, undefined, { ...at, t01: MAX_TASK_FILES + 1 }).ok).toBe(
      false,
    );
    const over = validatePlan(input, NO_POLICY, undefined, { t01: MAX_TASK_FILES + 1 });
    expect(over.ok ? [] : over.errors).toEqual([
      `t01: its area matches ${MAX_TASK_FILES + 1} files at the commit the plan read, over the ${MAX_TASK_FILES}-file cap; split the task, or narrow its area`,
    ]);
    // A task at the cap passes, and one the counts do not name is not refused.
    expect(validatePlan(input, NO_POLICY, undefined, { t01: MAX_TASK_FILES }).ok).toBe(true);
    expect(validatePlan(input, NO_POLICY, undefined, {}).ok).toBe(true);
    // Thousands are grouped, as the plan's other sizes are.
    const many = validatePlan(input, NO_POLICY, undefined, { t01: 1_234 });
    expect(many.ok ? [] : many.errors).toEqual([
      `t01: its area matches 1,234 files at the commit the plan read, over the ${MAX_TASK_FILES}-file cap; split the task, or narrow its area`,
    ]);
  });

  it("accepts the same plan without counts: a size check is a planning one", () => {
    // `checkBoard()` passes none, so a board whose areas are broader than the cap builds as it
    // did before, held to its area (like `rootError()`); only the plan run counts.
    const input = plan([task("t01", ["apps/"]), task("t02", ["docs/"])]);
    expect(validatePlan(input, NO_POLICY).ok).toBe(true);
    expect(validatePlan(input, NO_POLICY, undefined, undefined).ok).toBe(true);
  });

  it("enforces the caps", () => {
    const many = Array.from({ length: 13 }, (_, i) =>
      task(`t${String(i + 1).padStart(2, "0")}`, [`dir${i}/`]),
    );
    expect(errors(plan(many))).toEqual([expect.stringContaining("tasks")]);
    expect(errors(plan([]))).toEqual([expect.stringContaining("tasks")]);
    const files = Array.from({ length: 21 }, (_, i) => `d${i}/`);
    expect(errors(plan([task("t01", files)]))).toEqual([expect.stringContaining("files")]);
    const questions = Array.from({ length: 6 }, (_, i) => ({
      id: `q${i + 1}`,
      text: "?",
      options: ["a", "b"],
      recommended: "a" as const,
    }));
    expect(errors(plan([task("t01", ["a/"])], { questions }))).toEqual([
      expect.stringContaining("questions"),
    ]);
    const huge = plan([
      task("t01", ["a/"]),
      { ...task("t02", ["b/"]), brief: "x".repeat(MAX_PLAN_BYTES) },
    ]);
    expect(errors(huge)).toEqual([
      expect.stringMatching(
        /^the plan is [\d,]+ bytes of JSON, over 65,536; cut at least [\d,]+ bytes, most of them from the longest briefs: t02's brief is 65,536 characters; t01's brief is 6 characters$/,
      ),
    ]);
    expect(errors(plan([{ ...task("t01", ["a/"]), title: "x".repeat(101) }]))).toHaveLength(1);
    expect(errors(plan([{ ...task("t01", ["a/"]), done: [] }]))).toHaveLength(1);
    expect(errors(plan([{ ...task("t01", ["a/"]), id: "task1" }]))).toHaveLength(1);
    expect(errors(plan([{ ...task("t01", ["a/"]), title: "   " }]))).toHaveLength(1);
  });

  it("has no cap of its own on a brief", () => {
    expect(errors(plan([{ ...task("t01", ["a/"]), brief: "x".repeat(40_000) }]))).toEqual([]);
  });

  it("names the task, the field, its length and the limit, not the schema path", () => {
    const tasks = [
      task("t01", ["a/"]),
      { ...task("t02", ["b/"]), title: "x".repeat(112), done: Array(9).fill("ok"), brief: " " },
    ];
    const q = { id: "q1", text: "x".repeat(1001), options: ["x"], recommended: "a" as const };
    expect(errors(plan(tasks, { questions: [q], out_of_scope: ["x".repeat(301)] }))).toEqual([
      "t02's title is 112 characters; the limit is 100",
      "t02's brief is empty",
      "t02's done has 9 items; the limit is 8",
      "q1's text is 1,001 characters; the limit is 1,000",
      "q1's options has 1 items; at least 2 are needed",
      "out_of_scope item 1 is 301 characters; the limit is 300",
    ]);
    expect(errors(plan([{ ...task("bad", ["a/"]), title: "x".repeat(101) }]))).toEqual([
      "task 1's id: must be t followed by two digits",
      "task 1's title is 101 characters; the limit is 100",
    ]);
  });

  it("refuses a recommendation that is not an option, and repeated question ids", () => {
    const q = { id: "q1", text: "?", options: ["x", "y"], recommended: "c" as const };
    expect(errors(plan([task("t01", ["a/"])], { questions: [q] }))).toEqual([
      "q1: recommends c, which is not an option",
    ]);
    const r = { ...q, recommended: "a" as const };
    expect(errors(plan([task("t01", ["a/"])], { questions: [r, r] }))).toEqual([
      "q1: the id is used twice",
    ]);
  });

  it("refuses what is not a plan", () => {
    expect(errors(null)).not.toEqual([]);
    expect(errors({})).not.toEqual([]);
    expect(errors(undefined)).not.toEqual([]);
  });

  it("takes question ids up to two digits, so a settled question keeps its id", () => {
    const q = (id: string) => ({ id, text: "?", options: ["x", "y"], recommended: "a" as const });
    expect(errors(plan([task("t01", ["a/"])], { questions: [q("q10")] }))).toEqual([]);
    expect(errors(plan([task("t01", ["a/"])], { questions: [q("q99")] }))).toEqual([]);
    expect(errors(plan([task("t01", ["a/"])], { questions: [q("q100")] })).join("\n")).toContain(
      "question 1's id: must be q followed by one or two digits",
    );
    expect(errors(plan([task("t01", ["a/"])], { questions: [q("q10"), q("q10")] }))).toEqual([
      "q10: the id is used twice",
    ]);
  });
});

describe("the output schemas' question ids", () => {
  it("tell the planner a new question takes an id no settled entry uses", () => {
    const says = "q1, q2, ...; a new question takes an id no settled entry uses";
    expect(planOutputSchema.shape.questions.element.shape.id.description).toBe(says);
    expect(questionsOutputSchema.shape.questions.element.shape.id.description).toBe(says);
  });
});

describe("a task's changes", () => {
  /** The files the plan run read at #124's commit, a few of them, as `count-files` lists them. */
  const PATHS = [
    "apps/factory/src/fix-command.ts",
    "apps/factory/src/fix-command.test.ts",
    "apps/factory/src/plan/board.ts",
    "apps/factory/src/plan/schedule.ts",
    "apps/factory/src/plan/workflow.ts",
    "apps/factory/src/build/trigger.ts",
    "apps/factory/src/build/builder.ts",
    "apps/factory/src/build/progress.ts",
    "apps/factory/src/build/workflow.ts",
    "apps/factory/src/build/prompt.ts",
  ];

  /**
   * #124's t02 as its first board planned it: the area was the scheduler's, the command's and
   * `build/trigger.ts`, and its build had to widen the fix cause in `build/builder.ts`,
   * `build/progress.ts` and `build/workflow.ts`, outside it.
   */
  const first = (): Task => ({
    ...task("t02", [
      "apps/factory/src/plan/",
      "apps/factory/src/build/trigger.ts",
      "apps/factory/src/fix-command.ts",
    ]),
    title: "The /fix command read live; the scheduler grants and the build runs the writer's round",
    brief: "#124's first t02, whose area left out the build's files.",
    changes: ["build/trigger.ts", "build/builder.ts", "build/progress.ts", "build/workflow.ts"],
    size: "L",
  });

  /** #124's t02 as the re-plan `f79279f` planned it: the area names the build's files too. */
  const replanned = (): Task => ({
    ...task("t02", [
      "apps/factory/src/fix-command.ts",
      "apps/factory/src/fix-command.test.ts",
      "apps/factory/src/plan/",
      "apps/factory/src/build/trigger.ts",
      "apps/factory/src/build/trigger.test.ts",
      "apps/factory/src/build/builder.ts",
      "apps/factory/src/build/builder.test.ts",
      "apps/factory/src/build/progress.ts",
      "apps/factory/src/build/progress.test.ts",
      "apps/factory/src/build/workflow.ts",
      "apps/factory/src/build/prompt.ts",
      "apps/factory/src/build/prompt.test.ts",
    ]),
    title: "The /fix command read live; the scheduler grants and the build runs the writer's round",
    brief: "#124's re-planned t02 (f79279f), its area widened to the build's files.",
    changes: [
      "apps/factory/src/fix-command.ts",
      "plan/schedule.ts",
      "plan/workflow.ts",
      "build/trigger.ts",
      "build/builder.ts",
      "build/progress.ts",
      "build/workflow.ts",
      "build/prompt.ts",
    ],
    size: "L",
  });

  const outside = (change: string, file: string, area: string[]) =>
    `t02: its changes name ${file} (written ${JSON.stringify(change)}), which matches none of its area patterns (${area.map((pattern) => JSON.stringify(pattern)).join(", ")}); add the file to its area, or drop it from its changes`;

  it("refuses #124's first t02: a change resolves to a file outside its area", () => {
    const input = plan([first()]);
    const checked = validatePlan(input, NO_POLICY, undefined, undefined, PATHS);
    expect(checked.ok ? [] : checked.errors).toEqual([
      outside("build/builder.ts", "apps/factory/src/build/builder.ts", first().files),
      outside("build/progress.ts", "apps/factory/src/build/progress.ts", first().files),
      outside("build/workflow.ts", "apps/factory/src/build/workflow.ts", first().files),
    ]);
    // The area's own file passes, by the brief's relative form: `build/trigger.ts` resolves to
    // `apps/factory/src/build/trigger.ts`, which the area names.
    const inside = { ...first(), changes: ["build/trigger.ts"] };
    expect(validatePlan(plan([inside]), NO_POLICY, undefined, undefined, PATHS).ok).toBe(true);
  });

  it("accepts #124's re-planned t02 (f79279f), whose area names the build's files", () => {
    const checked = validatePlan(plan([replanned()]), NO_POLICY, undefined, undefined, PATHS);
    expect(checked.ok ? [] : checked.errors).toEqual([]);
  });

  it("takes a change that names no file at the commit as one the task creates", () => {
    const created = {
      ...task("t01", ["apps/factory/src/plan/"]),
      changes: ["apps/factory/src/plan/new.ts", "plan/other-new.ts"],
    };
    expect(validatePlan(plan([created]), NO_POLICY, undefined, undefined, PATHS).ok).toBe(true);
  });

  it("does not refuse a task that names none", () => {
    const none = task("t01", ["apps/factory/src/plan/"]);
    expect("changes" in none).toBe(false);
    expect(validatePlan(plan([none]), NO_POLICY, undefined, undefined, PATHS).ok).toBe(true);
    expect(
      validatePlan(plan([{ ...none, changes: [] }]), NO_POLICY, undefined, undefined, PATHS).ok,
    ).toBe(true);
  });

  it("resolves nothing without the tree, as a board check has none", () => {
    // Like the file count, this is the plan run's check: `checkBoard()` passes no tree, and the
    // build is held to the area either way.
    expect(validatePlan(plan([first()]), NO_POLICY).ok).toBe(true);
  });
});

describe("question kinds and tasks", () => {
  const detail = { id: "q1", text: "Which name?", options: ["x", "y"], recommended: "a" as const };

  it("leaves a question without kind or tasks as every older plan had it", () => {
    const checked = validatePlan(plan([task("t01", ["a/"])], { questions: [detail] }), NO_POLICY);
    expect(checked.ok && checked.plan.questions).toEqual([
      { id: "q1", text: "Which name?", options: { a: "x", b: "y" }, recommended: "a" },
    ]);
  });

  it("keeps a detail question's kind and tasks, in the plan and in the planner's output", () => {
    const input = plan([task("t01", ["a/"])], {
      questions: [{ ...detail, kind: "detail" as const, tasks: ["t01"] }],
    });
    const checked = validatePlan(input, NO_POLICY);
    expect(checked.ok && checked.plan.questions).toEqual([
      {
        id: "q1",
        text: "Which name?",
        options: { a: "x", b: "y" },
        recommended: "a",
        kind: "detail",
        tasks: ["t01"],
      },
    ]);
    expect(planOutputSchema.parse(input).questions[0]).toMatchObject({
      kind: "detail",
      tasks: ["t01"],
    });
  });

  it("refuses a detail question that names a task the board does not have", () => {
    const input = plan([task("t01", ["a/"])], { questions: [{ ...detail, tasks: ["t02"] }] });
    expect(errors(input)).toEqual(["q1: names t02 in tasks, which is not a task"]);
  });

  it("refuses a design question that names tasks, and takes one that names none", () => {
    const names = plan([task("t01", ["a/"])], {
      questions: [{ ...detail, kind: "design" as const, tasks: ["t01"] }],
    });
    expect(errors(names)).toEqual(["q1: is a design question, so it names no tasks"]);
    const bare = plan([task("t01", ["a/"])], {
      questions: [{ ...detail, kind: "design" as const }],
    });
    expect(errors(bare)).toEqual([]);
  });
});

describe("a plan's picks", () => {
  type PickOutput = NonNullable<PlanOutput["picks"]>[number];

  /** One value the planner picked for an open ask it could not ask about, as it returns it. */
  function pick(id: string, change: Partial<PickOutput> = {}): PickOutput {
    return {
      id,
      task: "t01",
      value: "8 retries",
      follows: "How many retries does a build get?",
      reason: "The brief asked for a cap and named none.",
      ...change,
    };
  }

  const tasks = () => [task("t01", ["apps/website/"])];

  it("accepts a pick that names a task of the plan, and keeps it on the plan", () => {
    const result = validatePlan(plan(tasks(), { picks: [pick("p1")] }), NO_POLICY);
    expect(result).toEqual({
      ok: true,
      plan: {
        summary: "A plan.",
        out_of_scope: [],
        questions: [],
        picks: [pick("p1")],
        tasks: [{ ...task("t01", ["apps/website/"]), build: "factory", merge: "person" }],
      },
    });
  });

  it("refuses a value, a follows and a reason over their caps, and passes one at the cap", () => {
    const over = (change: Partial<PickOutput>) =>
      errors(plan(tasks(), { picks: [pick("p1", change)] }));
    expect(over({ value: "x".repeat(MAX_PICK_VALUE_CHARS + 1) })).toEqual([
      `p1's value is ${MAX_PICK_VALUE_CHARS + 1} characters; the limit is ${MAX_PICK_VALUE_CHARS}`,
    ]);
    expect(over({ follows: "x".repeat(MAX_PICK_FOLLOWS_CHARS + 1) })).toEqual([
      `p1's follows is ${MAX_PICK_FOLLOWS_CHARS + 1} characters; the limit is ${MAX_PICK_FOLLOWS_CHARS}`,
    ]);
    expect(over({ reason: "x".repeat(MAX_PICK_REASON_CHARS + 1) })).toEqual([
      `p1's reason is ${MAX_PICK_REASON_CHARS + 1} characters; the limit is ${MAX_PICK_REASON_CHARS}`,
    ]);
    expect(over({ value: "x".repeat(MAX_PICK_VALUE_CHARS) })).toEqual([]);
  });

  it("refuses a repeated id, a pick that names no task, and a pick that carries an answer", () => {
    expect(
      errors(plan(tasks(), { picks: [pick("p1"), pick("p2"), pick("p1", { task: "t01" })] })),
    ).toEqual(["p1: the id is used twice"]);
    expect(errors(plan(tasks(), { picks: [pick("p1", { task: "t09" })] }))).toEqual([
      "p1: names t09, which is not a task",
    ]);
    // A pick's answer is a writer's: the plan fills none.
    const answered = {
      ...plan(tasks()),
      picks: [
        {
          ...pick("p1"),
          answer: { text: "8", by: "alice", at: "2026-12-04T01:00:00Z", comment: 12 },
        },
      ],
    };
    expect(errors(answered)).toEqual([
      "p1: carries an answer, but a pick is answered by a writer, not by the plan",
    ]);
  });

  it("holds as many picks as the plan fits, with no count cap of its own", () => {
    const many = Array.from({ length: 40 }, (_, index) => pick(`p${index + 1}`));
    expect(errors(plan(tasks(), { picks: many }))).toEqual([]);
    // The plan's byte cap is the only bound: the picks share it.
    const long = Array.from({ length: 130 }, (_, index) =>
      pick(`p${index + 1}`, {
        value: "v".repeat(MAX_PICK_VALUE_CHARS),
        follows: "f".repeat(MAX_PICK_FOLLOWS_CHARS),
        reason: "r".repeat(MAX_PICK_REASON_CHARS),
      }),
    );
    const result = validatePlan(plan(tasks(), { picks: long }), NO_POLICY);
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringContaining(`bytes of JSON, over ${thousands(MAX_PLAN_BYTES)}`),
    ]);
  });

  it("carries each cap in the planner's schema, so the planner reads it", () => {
    const fields = planOutputSchema.shape.picks.unwrap().element;
    expect(fields.shape.value.description).toContain(String(MAX_PICK_VALUE_CHARS));
    expect(fields.shape.follows.description).toContain(String(MAX_PICK_FOLLOWS_CHARS));
    expect(fields.shape.reason.description).toContain(String(MAX_PICK_REASON_CHARS));
    expect(fields.shape.id.description).toContain("p1");
  });
});

describe("plannedFor", () => {
  it("names the direction a board was planned for", () => {
    const board = JSON.stringify({ direction: { sha256: "abc" } });
    expect(plannedFor(board, "abc")).toBe(true);
    expect(plannedFor(board, "def")).toBe(false);
    expect(plannedFor(null, "abc")).toBe(false);
    expect(plannedFor("not json", "abc")).toBe(false);
  });
});

describe("validateQuestions", () => {
  const round = (extra: Record<string, unknown> = {}) => ({
    summary: "A plan, once one decision is made.",
    questions: [
      { id: "q1", text: "Which agent owns it?", options: ["build", "review"], recommended: "a" },
    ],
    outline: ["Add the agent"],
    ...extra,
  });

  const errors = (input: unknown, previousRound: number | null = null): string[] => {
    const checked = validateQuestions(input, previousRound);
    return checked.ok ? [] : checked.errors;
  };

  it("sets a round's revision: lettered options, kind design, and the round", () => {
    expect(validateQuestions(round())).toEqual({
      ok: true,
      revision: {
        summary: "A plan, once one decision is made.",
        questions: [
          {
            id: "q1",
            text: "Which agent owns it?",
            options: { a: "build", b: "review" },
            recommended: "a",
            kind: "design",
          },
        ],
        outline: ["Add the agent"],
        questions_round: 1,
      },
    });
    // The previous board's round plus one, up to `MAX_QUESTION_ROUNDS`.
    expect(validateQuestions(round(), 1)).toMatchObject({
      ok: true,
      revision: { questions_round: 2 },
    });
  });

  it("asks nothing when the planner returns no design question", () => {
    expect(validateQuestions({ summary: "A plan.", questions: [], outline: [] }, 1)).toEqual({
      ok: true,
      revision: null,
    });
  });

  it("refuses more design questions than a round asks", () => {
    const questions = [1, 2, 3, 4].map((n) => ({
      id: `q${n}`,
      text: "Which?",
      options: ["x", "y"],
      recommended: "a",
    }));
    expect(errors(round({ questions }))).toEqual([
      `questions has 4 items; the limit is ${MAX_DESIGN_QUESTIONS}`,
    ]);
  });

  it("refuses a malformed question", () => {
    const question = { id: "q1", text: "Which?", options: ["x", "y"], recommended: "a" };
    expect(errors(round({ questions: [{ ...question, recommended: "c" }] }))).toEqual([
      "q1: recommends c, which is not an option",
    ]);
    expect(errors(round({ questions: [question, question] }))).toEqual([
      "q1: the id is used twice",
    ]);
    expect(errors(round({ questions: [{ ...question, options: ["x"] }] })).join("\n")).toContain(
      "q1's options",
    );
    expect(errors(round({ questions: [{ ...question, text: "  " }] }))).toEqual([
      "q1's text is empty",
    ]);
    expect(errors(round({ questions: [{ ...question, id: "design-1" }] })).join("\n")).toContain(
      "question 1's id: must be q followed by one or two digits",
    );
  });

  it("takes a design question id up to two digits", () => {
    const checked = validateQuestions(
      round({ questions: [{ id: "q10", text: "Which?", options: ["x", "y"], recommended: "a" }] }),
    );
    expect(checked).toMatchObject({ ok: true, revision: { questions: [{ id: "q10" }] } });
  });

  it("refuses a round that asks a design question without its outline", () => {
    expect(errors(round({ outline: [] }))).toEqual([
      "the outline is empty; name the tasks you expect to plan, one line each",
    ]);
  });

  it("refuses a third round, and says to recommend and plan instead", () => {
    const refused = errors(round(), MAX_QUESTION_ROUNDS);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain(`its ${MAX_QUESTION_ROUNDS} rounds of design questions`);
    expect(refused[0]).toContain("return no design questions");
  });
});

describe("questionsRoundOf", () => {
  it("reads the round a previous board recorded, and nothing else", () => {
    expect(questionsRoundOf(null)).toBeNull();
    expect(questionsRoundOf("not json")).toBeNull();
    expect(questionsRoundOf("[1]")).toBeNull();
    expect(questionsRoundOf(JSON.stringify({ phase: "questions", questions_round: 2 }))).toBe(2);
    expect(questionsRoundOf(JSON.stringify({ summary: "A plan.", questions: [] }))).toBeNull();
    expect(questionsRoundOf(JSON.stringify({ questions_round: "2" }))).toBeNull();
    expect(questionsRoundOf(JSON.stringify({ questions_round: 0 }))).toBeNull();
  });
});

describe("carriedQuestionsRound", () => {
  const same = { sha256: "a".repeat(64) };
  it("carries the direction's rounds across a tasks revision, so a re-plan is still capped", () => {
    expect(carriedQuestionsRound(null, same.sha256)).toEqual({});
    expect(carriedQuestionsRound(JSON.stringify({ summary: "A plan." }), same.sha256)).toEqual({});
    const second = JSON.stringify({ direction: same, phase: "questions", questions_round: 2 });
    const tasks = JSON.stringify({
      direction: same,
      summary: "A plan.",
      ...carriedQuestionsRound(second, same.sha256),
    });
    expect(questionsRoundOf(tasks, same.sha256)).toBe(2);
    // The re-plan after that tasks revision asks no third round.
    const question = { id: "q1", text: "Which?", options: ["x", "y"], recommended: "a" };
    const round = { summary: "S.", questions: [question], outline: ["t01: x"] };
    expect(validateQuestions(round, questionsRoundOf(tasks, same.sha256)).ok).toBe(false);
  });

  it("counts no rounds of another title and body: a rewritten issue may ask again", () => {
    const second = JSON.stringify({ direction: same, phase: "questions", questions_round: 2 });
    const other = "b".repeat(64);
    expect(questionsRoundOf(second, other)).toBeNull();
    expect(carriedQuestionsRound(second, other)).toEqual({});
    expect(questionsRoundOf(JSON.stringify({ questions_round: 2 }), other)).toBeNull();
  });
});

describe("answerErrors", () => {
  const question: BoardQuestion = {
    id: "q1",
    text: "Which?",
    options: { a: "x", b: "y" },
    recommended: "a",
  };
  const accepted = {
    question: "q1",
    asked_at: "2026-12-04T00:00:00Z",
    kind: "accepted" as const,
    option: "a" as const,
    text: null,
    by: "alice",
    at: "2026-12-04T01:00:00Z",
    comment: null,
  };

  it("accepts an accepted answer: an offered option, its writer, and nothing else", () => {
    expect(answerErrors([question], [accepted])).toEqual([]);
    // Like an option answer, any letter the question offers.
    expect(answerErrors([question], [{ ...accepted, option: "b" }])).toEqual([]);
  });

  it("refuses an accepted answer without a writer, with text, a comment, or no option", () => {
    for (const wrong of [
      { ...accepted, option: null },
      { ...accepted, option: "c" as const },
      { ...accepted, text: "Do x" },
      { ...accepted, comment: 5 },
      { ...accepted, by: null },
      { ...accepted, at: null },
    ]) {
      expect(answerErrors([question], [wrong])).toEqual([
        "board.json: answers.0: not a well-formed accepted answer to q1",
      ]);
    }
  });
});

describe("the comment record", () => {
  const HASH = "a".repeat(64);
  function comment(id: number, extra: Partial<BoardComment> = {}): BoardComment {
    return {
      id,
      by: "writer",
      sha256: HASH,
      outcome: { kind: "applied", tasks: ["t01"], direction: false },
      ...extra,
    };
  }

  it("caps the record at MAX_BOARD_COMMENTS, dropping the oldest first", () => {
    expect(MAX_BOARD_COMMENTS).toBe(100);
    const many = Array.from({ length: MAX_BOARD_COMMENTS + 3 }, (_, index) => comment(index + 1));
    const merged = mergeComments(undefined, many);
    expect(merged).toHaveLength(MAX_BOARD_COMMENTS);
    expect(merged[0]!.id).toBe(4);
    expect(merged.at(-1)!.id).toBe(MAX_BOARD_COMMENTS + 3);
    // A new comment never loses its own outcome, which is the one that costs the oldest.
    const fresh = comment(MAX_BOARD_COMMENTS + 4, {
      outcome: { kind: "declined", reason: "Not this" },
    });
    const next = mergeComments(merged, [fresh]);
    expect(next.at(-1)).toEqual(fresh);
    expect(next.map((entry) => entry.id)).not.toContain(4);
  });

  it("moves the mark only over the comments a run gave an outcome", () => {
    const read: ReadComment[] = [8, 10, 11, 13].map((id) => ({ id, by: "writer", sha256: HASH }));
    // Every comment above the previous mark has an outcome: the mark moves as far as the run read.
    expect(
      commentReadMark({
        previous: 8,
        through: 13,
        read,
        records: [comment(10), comment(11), comment(13)],
      }),
    ).toBe(13);
    // A plain comment (10) before a recorded quote-reply (11): the mark stops just below the plain
    // comment, and the quote-reply's record sits above it.
    expect(
      commentReadMark({ previous: 8, through: 13, read, records: [comment(11), comment(13)] }),
    ).toBe(9);
    // The lowest comment with no outcome wins, whatever order the run read them in.
    expect(
      commentReadMark({ previous: 8, through: 13, read: [...read].reverse(), records: [] }),
    ).toBe(9);
    // A comment at or below the previous mark never pulls it back.
    expect(commentReadMark({ previous: 10, through: 13, read, records: [comment(11)] })).toBe(12);
    // No previous mark: a plain first comment keeps the mark just below it.
    expect(commentReadMark({ previous: undefined, through: 13, read, records: [] })).toBe(7);
    // A run that read nothing keeps the previous mark, and leaves none where there was none.
    expect(commentReadMark({ previous: 8, through: undefined, read: [], records: [] })).toBe(8);
    expect(
      commentReadMark({ previous: undefined, through: undefined, read: [], records: [] }),
    ).toBeUndefined();
  });

  it("keeps every outcome of more than 8 comments, which the status comment shows only the newest of", () => {
    const twelve = Array.from({ length: 12 }, (_, index) => comment(index + 1));
    expect(mergeComments(undefined, twelve)).toEqual(twelve);
  });

  it("merges a run's new outcomes over the previous board's records, the newer one winning", () => {
    const before = [
      comment(3),
      comment(5, { outcome: { kind: "declined", reason: "The plan keeps it" } }),
    ];
    const edited = comment(5, {
      sha256: "b".repeat(64),
      outcome: { kind: "applied", tasks: [], direction: true },
    });
    const after = mergeComments(before, [comment(7), edited]);
    expect(after.map((entry) => entry.id)).toEqual([3, 5, 7]);
    expect(after[1]).toEqual(edited);
    expect(after[0]).toEqual(before[0]);
  });

  it("builds records from the comments a run read and the planner's outcomes", () => {
    const read: ReadComment[] = [
      { id: 4, by: "alice", sha256: "c".repeat(64) },
      { id: 6, by: "bob", sha256: "d".repeat(64) },
    ];
    expect(
      commentRecords(read, [
        { comment: 6, outcome: "not read", reason: "It quotes the whole status comment" },
      ]),
    ).toEqual([
      {
        id: 6,
        by: "bob",
        sha256: "d".repeat(64),
        outcome: { kind: "not read", reason: "It quotes the whole status comment" },
      },
    ]);
    // A comment with no outcome records nothing here: the plan's check refuses it first.
    expect(commentRecords(read, [])).toEqual([]);
    expect(
      commentRecords(read, [{ comment: 4, outcome: "applied", tasks: ["t02"], direction: true }]),
    ).toEqual([
      {
        id: 4,
        by: "alice",
        sha256: "c".repeat(64),
        outcome: { kind: "applied", tasks: ["t02"], direction: true },
      },
    ]);
    // Applied with no task and no direction: the plan changed in its words.
    expect(commentRecords(read, [{ comment: 4, outcome: "applied" }])[0]!.outcome).toEqual({
      kind: "applied",
      tasks: [],
      direction: false,
    });
    expect(
      commentRecords(read, [{ comment: 4, outcome: "declined", reason: "  Not this  " }])[0]!
        .outcome,
    ).toEqual({ kind: "declined", reason: "Not this" });
  });

  it("refuses an outcome that does not hold together", () => {
    expect(commentOutcomeProblem({ comment: 4, outcome: "declined" })).toContain(
      "gives the reason",
    );
    expect(
      commentOutcomeProblem({
        comment: 4,
        outcome: "declined",
        reason: "x".repeat(MAX_COMMENT_REASON_CHARS + 1),
      }),
    ).toContain(`over the ${MAX_COMMENT_REASON_CHARS}-character cap`);
    expect(commentOutcomeProblem({ comment: 4, outcome: "applied", reason: "Because" })).toContain(
      "gives no reason",
    );
    expect(
      commentOutcomeProblem({ comment: 4, outcome: "applied", tasks: ["q1"], direction: true }),
    ).toContain("not a task id");
    expect(
      commentOutcomeProblem({ comment: 4, outcome: "not read", tasks: ["t01"], reason: "x" }),
    ).toContain("names no tasks");
    expect(
      commentOutcomeProblem({ comment: 4, outcome: "applied", tasks: ["t01"], direction: true }),
    ).toBeNull();
    expect(
      commentOutcomeProblem({ comment: 4, outcome: "declined", reason: "Not this" }),
    ).toBeNull();
    expect(
      commentOutcomeProblem({ comment: 4, outcome: "not read", reason: "No time" }),
    ).toBeNull();
  });
});

describe("checkBoard", () => {
  const expected = { repo: "oxc-project/oxc-factory", issue: 42 };
  function board(policy: RepoPolicy = NO_POLICY) {
    const result = validatePlan(
      plan([task("t01", ["apps/website/"]), task("t02", ["docs/"])], {
        questions: [{ id: "q1", text: "Which?", options: ["x", "y"], recommended: "a" }],
      }),
      policy,
    );
    if (!result.ok) throw new Error(result.errors.join("; "));
    return {
      version: 1,
      ...expected,
      direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
      base_sha: "b".repeat(40),
      plan_run: "plan-42-x",
      planned_at: "2026-12-04T00:00:00Z",
      ...result.plan,
      answers: recommendedAnswers(result.plan.questions, "2026-12-04T00:00:00Z"),
      replan: false,
      answers_read_through: 0,
    };
  }

  /** One pick, as the plan run stamps it when it publishes the board. */
  function pickOf(id: string, change: Record<string, unknown> = {}) {
    return {
      id,
      task: "t01",
      value: "8 retries",
      follows: "How many retries does a build get?",
      reason: "The brief asked for a cap and named none.",
      asked_at: "2026-12-04T00:00:00Z",
      ...change,
    };
  }

  /** The answer a writer gave a pick, as the answer run fills it. */
  function answerOf(change: Record<string, unknown> = {}) {
    return {
      text: "8",
      by: "alice",
      at: "2026-12-04T01:00:00Z",
      comment: 12,
      ...change,
    };
  }

  it("accepts the board validatePlan made, as it is", () => {
    const committed = board();
    expect(checkBoard(JSON.stringify(committed, null, 2), expected, NO_POLICY)).toEqual({
      ok: true,
      board: committed,
    });
  });

  it("keeps the questions round a tasks revision carries, and refuses one out of range", () => {
    const first = { ...board(), questions_round: 1 as const };
    expect(checkBoard(JSON.stringify(first), expected, NO_POLICY)).toEqual({
      ok: true,
      board: first,
    });
    const second = { ...board(), questions_round: 2 as const };
    expect(checkBoard(JSON.stringify(second), expected, NO_POLICY)).toEqual({
      ok: true,
      board: second,
    });
    const past = { ...board(), questions_round: 3 };
    expect(checkBoard(JSON.stringify(past), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: [`board.json: questions_round is 3, not 1 or ${MAX_QUESTION_ROUNDS}`],
    });
    const text = { ...board(), questions_round: "1" };
    expect(checkBoard(JSON.stringify(text), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: [`board.json: questions_round is "1", not 1 or ${MAX_QUESTION_ROUNDS}`],
    });
  });

  it("keeps the what-changed list a re-plan stored, and refuses one that is not its shape", () => {
    const changes = {
      previous_sha: "c".repeat(40),
      summary: true,
      tasks: [{ id: "t01", fields: ["brief", "done"] }],
      added: [{ id: "t03", title: "And this" }],
      dropped: [{ id: "t04", title: "Not this" }],
      questions: [{ id: "q1", removed: ["t04"] }],
      follow_ons: [{ id: "t02", reason: "It follows." }],
    };
    const kept = { ...board(), what_changed: changes };
    expect(checkBoard(JSON.stringify(kept), expected, NO_POLICY)).toEqual({
      ok: true,
      board: kept,
    });
    // A re-plan's reasons ride the same rows, and a board written without them still passes.
    const reasons = {
      ...changes,
      tasks: [{ id: "t01", fields: ["brief", "done"], reason: "The module moved." }],
      added: [{ id: "t03", title: "And this", reason: "The work split." }],
      dropped: [{ id: "t04", title: "Not this", reason: "The work is done." }],
    };
    expect(
      checkBoard(JSON.stringify({ ...board(), what_changed: reasons }), expected, NO_POLICY),
    ).toEqual({ ok: true, board: { ...board(), what_changed: reasons } });
    // A field the list does not name, and a key it does not hold, are both refused.
    const field = { ...changes, tasks: [{ id: "t01", fields: ["build"] }] };
    expect(
      checkBoard(JSON.stringify({ ...board(), what_changed: field }), expected, NO_POLICY).ok,
    ).toBe(false);
    const extra = { ...changes, note: "x" };
    expect(
      checkBoard(JSON.stringify({ ...board(), what_changed: extra }), expected, NO_POLICY).ok,
    ).toBe(false);
  });

  it("keeps task feedback on a board that waits for its re-plan, and refuses it elsewhere", () => {
    const item = {
      task: "t02",
      text: "Split it.",
      by: "dave",
      at: "2026-12-04T02:00:00Z",
      comment: 9,
      revision: "c".repeat(40),
    };
    const waiting = { ...board(), replan: true, feedback: [item] };
    expect(checkBoard(JSON.stringify(waiting), expected, NO_POLICY)).toEqual({
      ok: true,
      board: waiting,
    });
    expect(checkBoard(JSON.stringify({ ...waiting, replan: false }), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: ["board.json: task feedback on a board that waits for no re-plan"],
    });
    const unknown = { ...waiting, feedback: [{ ...item, task: "t09" }] };
    expect(checkBoard(JSON.stringify(unknown), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: ["board.json: feedback.0 is about t09, which is not a task"],
    });
    const extra = { ...waiting, feedback: [{ ...item, note: "x" }] };
    expect(checkBoard(JSON.stringify(extra), expected, NO_POLICY).ok).toBe(false);
    // A done item the task has, and one past its `done` list.
    const first = { ...item, item: 1 };
    expect(
      checkBoard(JSON.stringify({ ...waiting, feedback: [first] }), expected, NO_POLICY),
    ).toEqual({ ok: true, board: { ...waiting, feedback: [first] } });
    const missing = { ...item, item: 2 };
    expect(
      checkBoard(JSON.stringify({ ...waiting, feedback: [missing] }), expected, NO_POLICY),
    ).toEqual({
      ok: false,
      errors: ["board.json: feedback.0 is about t02 done item 2, which the task does not have"],
    });
  });

  it("keeps the amend record and its /plan mark, and refuses a record that does not hold", () => {
    const entry = (comment: number, id: string) => ({
      comment,
      by: "alice",
      run: `amend-42-${comment}`,
      record: { named: [id], follow_ons: [], adds: [], drops: [] },
    });
    const amended = { ...board(), amend: [entry(10, "t01")], plans_read_through: 10 };
    expect(checkBoard(JSON.stringify(amended), expected, NO_POLICY)).toEqual({
      ok: true,
      board: amended,
    });
    const second = {
      ...amended,
      amend: [entry(10, "t01"), entry(11, "t02")],
      plans_read_through: 12,
    };
    expect(checkBoard(JSON.stringify(second), expected, NO_POLICY)).toEqual({
      ok: true,
      board: second,
    });
    // The record is cumulative, oldest first, each comment once.
    const reordered = {
      ...amended,
      amend: [entry(11, "t01"), entry(10, "t02")],
      plans_read_through: 11,
    };
    expect(checkBoard(JSON.stringify(reordered), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: [expect.stringContaining("amend.1 records comment 10, after amend.0's 11")],
    });
    // A recorded amend's comment is one an amend run has handled.
    expect(
      checkBoard(JSON.stringify({ ...amended, plans_read_through: 9 }), expected, NO_POLICY),
    ).toEqual({
      ok: false,
      errors: [expect.stringContaining("plans_read_through is 9")],
    });
    const unmarked = { ...board(), amend: [entry(10, "t01")] };
    expect(checkBoard(JSON.stringify(unmarked), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: [expect.stringContaining("plans_read_through is absent")],
    });
    // Every id it names is a task's.
    const bad = {
      ...amended,
      amend: [
        { ...entry(10, "t01"), record: { named: ["x1"], follow_ons: [], adds: [], drops: [] } },
      ],
    };
    expect(checkBoard(JSON.stringify(bad), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: [expect.stringContaining("amend.0 names x1, not a task id")],
    });
  });

  it("keeps the comment record and its mark, and refuses one that does not hold", () => {
    const first = {
      id: 4,
      by: "alice",
      sha256: "d".repeat(64),
      outcome: { kind: "applied", tasks: ["t01"], direction: false },
    };
    const second = {
      id: 6,
      by: "bob",
      sha256: "e".repeat(64),
      outcome: { kind: "declined", reason: "The plan keeps it" },
    };
    const kept = { ...board(), comments: [first, second], comments_read_through: 6 };
    expect(checkBoard(JSON.stringify(kept), expected, NO_POLICY)).toEqual({
      ok: true,
      board: kept,
    });
    // The mark on its own is fine: a run may have dropped every record it read at the cap.
    const marked = { ...board(), comments_read_through: 9 };
    expect(checkBoard(JSON.stringify(marked), expected, NO_POLICY)).toEqual({
      ok: true,
      board: marked,
    });
    // The list is oldest first, each comment once.
    expect(
      checkBoard(JSON.stringify({ ...kept, comments: [second, first] }), expected, NO_POLICY),
    ).toEqual({
      ok: false,
      errors: [expect.stringContaining("the list is oldest first, each comment once")],
    });
    // A record is a comment the run read: the board holds its mark.
    expect(
      checkBoard(JSON.stringify({ ...board(), comments: [first] }), expected, NO_POLICY),
    ).toEqual({ ok: false, errors: [expect.stringContaining("comments_read_through is absent")] });
    // A record may sit above the mark: a run that gave comment 6 its outcome while comment 5 waits
    // for one keeps the mark below comment 5 (`commentReadMark()`).
    const waiting = { ...kept, comments_read_through: 4 };
    expect(checkBoard(JSON.stringify(waiting), expected, NO_POLICY)).toEqual({
      ok: true,
      board: waiting,
    });
    // Each entry is its shape: the author, the body hash, and an outcome that holds together.
    const long = {
      ...kept,
      comments: [
        first,
        {
          ...second,
          outcome: { kind: "declined", reason: "x".repeat(MAX_COMMENT_REASON_CHARS + 1) },
        },
      ],
    };
    expect(checkBoard(JSON.stringify(long), expected, NO_POLICY).ok).toBe(false);
    const hash = { ...kept, comments: [{ ...first, sha256: "nope" }, second] };
    expect(checkBoard(JSON.stringify(hash), expected, NO_POLICY).ok).toBe(false);
    const extra = { ...kept, comments: [{ ...first, note: "x" }, second] };
    expect(checkBoard(JSON.stringify(extra), expected, NO_POLICY).ok).toBe(false);
    const unknown = {
      ...kept,
      comments: [
        { ...first, outcome: { kind: "applied", tasks: ["t01"], direction: false, why: "x" } },
      ],
    };
    expect(checkBoard(JSON.stringify(unknown), expected, NO_POLICY).ok).toBe(false);
    // The cap, oldest dropped first.
    const over = {
      ...kept,
      comments: Array.from({ length: MAX_BOARD_COMMENTS + 1 }, (_, index) => ({
        ...first,
        id: index + 1,
      })),
      comments_read_through: MAX_BOARD_COMMENTS + 1,
    };
    expect(checkBoard(JSON.stringify(over), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: [expect.stringContaining("has 101 items; the limit is 100")],
    });
  });

  it("refuses a board the policy has since changed", () => {
    const text = JSON.stringify(board());
    const policy = { ...NO_POLICY, triage_forbidden: ["docs/"] };
    expect(checkBoard(text, expected, policy)).toEqual({
      ok: false,
      errors: [expect.stringContaining("t02: the board says build factory")],
    });
  });

  it("refuses another issue, bad JSON, or a board that fails validation", () => {
    const text = JSON.stringify(board());
    expect(checkBoard(text, { ...expected, issue: 43 }, NO_POLICY).ok).toBe(false);
    expect(checkBoard(text, { ...expected, repo: "a/b" }, NO_POLICY).ok).toBe(false);
    expect(checkBoard("{", expected, NO_POLICY).ok).toBe(false);
    const broken = board();
    broken.tasks[1]!.files = ["apps/"];
    expect(checkBoard(JSON.stringify(broken), expected, NO_POLICY).ok).toBe(false);
    const lettered = JSON.parse(text);
    lettered.questions[0].options = { b: "x", a: "y" };
    expect(checkBoard(JSON.stringify(lettered), expected, NO_POLICY).ok).toBe(false);
    const forged = JSON.parse(text);
    forged.tasks[0].merge = "factory";
    expect(checkBoard(JSON.stringify(forged), expected, NO_POLICY).ok).toBe(false);
  });

  it("refuses a board whose answers do not fit its questions", () => {
    const text = JSON.stringify(board());
    const mutate = (change: (json: any) => void) => {
      const json = JSON.parse(text);
      change(json);
      return checkBoard(JSON.stringify(json), expected, NO_POLICY).ok;
    };
    expect(mutate(() => {})).toBe(true);
    expect(mutate((json) => (json.answers = []))).toBe(false);
    expect(mutate((json) => delete json.answers)).toBe(false);
    expect(mutate((json) => delete json.replan)).toBe(false);
    // A recommendation the planner did not make, or one credited to a person.
    expect(mutate((json) => (json.answers[0].option = "b"))).toBe(false);
    expect(mutate((json) => (json.answers[0].by = "alice"))).toBe(false);
    // An option the question does not offer.
    expect(
      mutate((json) =>
        Object.assign(json.answers[0], {
          kind: "option",
          option: "c",
          by: "a",
          at: "2026-12-04T01:00:00Z",
        }),
      ),
    ).toBe(false);
    expect(
      mutate((json) =>
        Object.assign(json.answers[0], {
          kind: "option",
          option: "b",
          by: "a",
          at: "2026-12-04T01:00:00Z",
        }),
      ),
    ).toBe(true);
    // Other needs text, a writer and the comment.
    const other = { kind: "other", option: null, by: "a", at: "2026-12-04T01:00:00Z", comment: 5 };
    expect(mutate((json) => Object.assign(json.answers[0], other, { text: "Do x" }))).toBe(true);
    expect(mutate((json) => Object.assign(json.answers[0], other, { text: " " }))).toBe(false);
    expect(
      mutate((json) => Object.assign(json.answers[0], other, { text: "x".repeat(2001) })),
    ).toBe(false);
    expect(mutate((json) => (json.answers[0].question = "q2"))).toBe(false);
    // An answer without a time.
    expect(
      mutate((json) =>
        Object.assign(json.answers[0], { kind: "option", option: "b", by: "a", at: "" }),
      ),
    ).toBe(false);
  });

  describe("a settled list", () => {
    /** One answered question, as an answer run moves it onto the list: the question and its answer. */
    const settled = (id: string, change: Record<string, unknown> = {}) => ({
      id,
      text: `Which? ${id}`,
      options: { a: "x", b: "y" },
      recommended: "a" as const,
      answer: {
        question: id,
        asked_at: "2026-12-04T00:00:00Z",
        kind: "option" as const,
        option: "b" as const,
        text: null,
        by: "alice",
        at: "2026-12-04T01:00:00Z",
        comment: null,
      },
      ...change,
    });
    const checked = (committed: unknown) =>
      checkBoard(JSON.stringify(committed), expected, NO_POLICY);

    it("keeps a settled list on a tasks revision, beside the open questions", () => {
      const committed = { ...board(), settled: [settled("q2"), settled("q3", { kind: "detail" })] };
      expect(checked(committed)).toEqual({ ok: true, board: committed });
    });

    it("keeps a settled list on a questions revision, detail questions included", () => {
      const committed = {
        ...questionsRevision(),
        settled: [settled("q2", { kind: "detail" })],
      };
      expect(checked(committed)).toEqual({ ok: true, board: committed });
    });

    it("passes a board with no settled list, as every board did before the list", () => {
      const committed = board();
      expect(JSON.parse(JSON.stringify(committed)).settled).toBeUndefined();
      expect(checked(committed)).toEqual({ ok: true, board: committed });
    });

    it("refuses more settled entries than the cap, and a repeated settled id", () => {
      const many = Array.from({ length: MAX_SETTLED + 1 }, (_, index) => settled(`q${index + 10}`));
      expect(checked({ ...board(), settled: many })).toEqual({
        ok: false,
        errors: [`board.json: settled has ${MAX_SETTLED + 1} items; the limit is ${MAX_SETTLED}`],
      });
      expect(checked({ ...board(), settled: [settled("q2"), settled("q2")] })).toEqual({
        ok: false,
        errors: ["board.json: settled.1: the id q2 is used twice"],
      });
    });

    it("refuses a settled entry that names tasks, since its answer is for every task", () => {
      expect(checked({ ...board(), settled: [settled("q2", { tasks: ["t01"] })] })).toEqual({
        ok: false,
        errors: ["board.json: settled.0 names tasks, but a settled question names none"],
      });
    });

    it("refuses an id that is both a question and a settled entry", () => {
      expect(checked({ ...board(), settled: [settled("q1")] })).toEqual({
        ok: false,
        errors: [
          "board.json: settled.0: q1 is also a question on this board, and a settled question is not asked again",
        ],
      });
    });

    it("refuses a settled answer that is not well-formed for its question", () => {
      const answer = settled("q2").answer;
      expect(
        checked({
          ...board(),
          settled: [settled("q2", { answer: { ...answer, option: "c" } })],
        }),
      ).toEqual({
        ok: false,
        errors: ["board.json: settled.0: not a well-formed option answer to q2"],
      });
      expect(
        checked({
          ...board(),
          settled: [settled("q2", { answer: { ...answer, question: "q3" } })],
        }),
      ).toEqual({ ok: false, errors: ["board.json: settled.0: answers q3, not q2"] });
      // The same check, on its own, for the plan step that moves a question onto the list.
      expect(settledAnswerErrors([settled("q2", { answer: { ...answer, option: "c" } })])).toEqual([
        "board.json: settled.0: not a well-formed option answer to q2",
      ]);
    });

    it("refuses a settled entry that recommends an option it does not offer", () => {
      expect(checked({ ...board(), settled: [settled("q2", { recommended: "d" })] })).toEqual({
        ok: false,
        errors: ["board.json: settled.0: q2 recommends d, which is not an option"],
      });
    });

    it("refuses a settled entry that is not a whole question with an answer", () => {
      expect(checked({ ...board(), settled: [settled("q2", { id: "design-1" })] })).toEqual({
        ok: false,
        errors: ["board.json: settled question 1's id: must be q followed by one or two digits"],
      });
      expect(checked({ ...board(), settled: [{ id: "q2" }] })).toEqual({
        ok: false,
        errors: expect.arrayContaining([expect.stringContaining("q2's")]),
      });
    });
  });

  describe("a picks list", () => {
    const checked = (committed: unknown) =>
      checkBoard(JSON.stringify(committed), expected, NO_POLICY);

    it("keeps a board's picks, each with when it was asked", () => {
      const committed = { ...board(), picks: [pickOf("p1"), pickOf("p2", { task: "t02" })] };
      expect(checked(committed)).toEqual({ ok: true, board: committed });
    });

    it("passes a board with no picks, as every board did before the list", () => {
      const committed = board();
      expect(JSON.parse(JSON.stringify(committed)).picks).toBeUndefined();
      expect(checked(committed)).toEqual({ ok: true, board: committed });
    });

    it("keeps a plan's picks as the plan run publishes them, before it stamps asked_at", () => {
      // The plan run publishes the plan's own picks as they are, so a board takes one before the
      // run stamps its asked_at.
      const pick = {
        id: "p1",
        task: "t01",
        value: "8 retries",
        follows: "How many retries does a build get?",
        reason: "The brief asked for a cap and named none.",
      };
      const committed = { ...board(), picks: [pick] };
      expect(checked(committed)).toEqual({ ok: true, board: committed });
    });

    it("keeps an answered pick whose task the board no longer holds", () => {
      const committed = {
        ...board(),
        picks: [pickOf("p1", { task: "t09", answer: answerOf() })],
      };
      expect(checked(committed)).toEqual({ ok: true, board: committed });
    });

    it("refuses an unanswered pick that names no task of the board", () => {
      expect(checked({ ...board(), picks: [pickOf("p1", { task: "t09" })] })).toEqual({
        ok: false,
        errors: ["p1: names t09, which is not a task"],
      });
    });

    it("refuses a pick over a cap, and an id used twice", () => {
      const over = pickOf("p1", {
        task: "t09",
        answer: answerOf(),
        value: "x".repeat(MAX_PICK_VALUE_CHARS + 1),
      });
      expect(checked({ ...board(), picks: [over] })).toEqual({
        ok: false,
        errors: [
          `board.json: p1's value is ${MAX_PICK_VALUE_CHARS + 1} characters; the limit is ${MAX_PICK_VALUE_CHARS}`,
        ],
      });
      const twice = [
        pickOf("p1", { task: "t09", answer: answerOf() }),
        pickOf("p1", { task: "t09", answer: answerOf() }),
      ];
      expect(checked({ ...board(), picks: twice })).toEqual({
        ok: false,
        errors: ["board.json: picks.1: the id p1 is used twice"],
      });
    });

    it("refuses a pick whose asked_at is not a time, or with an answer that is not its shape", () => {
      const wrongTime = pickOf("p1", { task: "t09", answer: answerOf(), asked_at: "not a time" });
      expect(checked({ ...board(), picks: [wrongTime] })).toEqual({
        ok: false,
        errors: [expect.stringContaining("p1's asked_at")],
      });
      const long = pickOf("p1", {
        task: "t09",
        answer: answerOf({ text: "x".repeat(MAX_ANSWER_CHARS + 1) }),
      });
      expect(checked({ ...board(), picks: [long] })).toEqual({
        ok: false,
        errors: [
          `board.json: p1's answer.text is ${thousands(MAX_ANSWER_CHARS + 1)} characters; the limit is ${thousands(MAX_ANSWER_CHARS)}`,
        ],
      });
    });
  });

  describe("checkApprovedBoard", () => {
    const approvedSha = "c".repeat(40);
    const approved = { ...expected, approvedSha };
    const record = {
      approved_sha: approvedSha,
      by: "alice",
      event_id: 7,
      at: "2026-12-04T01:00:00Z",
    };
    const approval = JSON.stringify(record);

    it("accepts an approved board, with or without its status", () => {
      const committed = board();
      const text = JSON.stringify(committed);
      expect(
        checkApprovedBoard(
          { board: text, approval, status: null },
          approved,
          NO_POLICY,
          STATUS_CAPS,
        ),
      ).toEqual({ ok: true, board: committed, approval: record, status: null });
      const status = initialStatus(committed as never, approvedSha, 1000);
      expect(
        checkApprovedBoard(
          { board: text, approval, status: JSON.stringify(status) },
          approved,
          NO_POLICY,
          STATUS_CAPS,
        ),
      ).toEqual({ ok: true, board: committed, approval: record, status });
    });

    it("refuses an approval of another commit, a malformed one, or a board waiting to re-plan", () => {
      const text = JSON.stringify(board());
      const check = (files: { board?: string; approval?: string; status?: string | null }) =>
        checkApprovedBoard(
          { board: text, approval, status: null, ...files },
          approved,
          NO_POLICY,
          STATUS_CAPS,
        );
      expect(
        check({ approval: JSON.stringify({ ...record, approved_sha: "d".repeat(40) }) }),
      ).toEqual({ ok: false, errors: [expect.stringContaining("approval.json approves")] });
      expect(check({ approval: JSON.stringify({ ...record, extra: 1 }) }).ok).toBe(false);
      expect(check({ approval: "{" }).ok).toBe(false);
      expect(check({ board: JSON.stringify({ ...board(), replan: true }) })).toEqual({
        ok: false,
        errors: ["board.json waits for a re-plan"],
      });
      // checkBoard() still runs: a board the policy has since changed is not built.
      expect(
        checkApprovedBoard(
          { board: text, approval, status: null },
          approved,
          { ...NO_POLICY, triage_forbidden: ["docs/"] },
          STATUS_CAPS,
        ).ok,
      ).toBe(false);
    });

    it("refuses a status for another revision, or one that does not fit the board", () => {
      const committed = board();
      const text = JSON.stringify(committed);
      const check = (status: unknown) =>
        checkApprovedBoard(
          { board: text, approval, status: JSON.stringify(status) },
          approved,
          NO_POLICY,
          STATUS_CAPS,
        );
      const status = initialStatus(committed as never, approvedSha, 1000);
      expect(check({ ...status, board_sha: "d".repeat(40) }).ok).toBe(false);
      expect(check({ ...status, tasks: status.tasks.slice(1) }).ok).toBe(false);
      expect(check({ ...status, version: 2 }).ok).toBe(false);
    });
  });

  function questionsRevision() {
    const questions = [
      {
        id: "q1",
        text: "Which store holds the cache?",
        options: { a: "R2", b: "KV" },
        recommended: "a" as const,
        kind: "design" as const,
      },
    ];
    return {
      version: 1,
      ...expected,
      direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
      base_sha: "b".repeat(40),
      plan_run: "plan-42-x",
      planned_at: "2026-12-04T00:00:00Z",
      phase: "questions",
      questions_round: 1,
      summary: "A plan, once one question is settled.",
      outline: ["Settle which store the cache uses.", "Then plan the tasks."],
      questions,
      out_of_scope: [],
      tasks: [],
      answers: recommendedAnswers(questions, "2026-12-04T00:00:00Z"),
      replan: false,
      answers_read_through: 0,
    };
  }

  describe("a questions revision", () => {
    const check = (change: (json: any) => void = () => {}) => {
      const json = JSON.parse(JSON.stringify(questionsRevision()));
      change(json);
      return checkBoard(JSON.stringify(json), expected, NO_POLICY);
    };

    it("accepts the questions revision, with no tasks, an outline and a round", () => {
      expect(check()).toEqual({ ok: true, board: questionsRevision() });
      expect(check((json) => (json.questions_round = 2)).ok).toBe(true);
    });

    it("refuses a questions revision that plans tasks, or holds task feedback", () => {
      expect(check((json) => (json.tasks = [{ build: "factory", merge: "person" }]))).toEqual({
        ok: false,
        errors: ["board.json: a questions revision has no tasks, but this one has 1"],
      });
      expect(
        check(
          (json) =>
            (json.feedback = [
              {
                task: "t01",
                text: "Split it.",
                by: "dave",
                at: "2026-12-04T02:00:00Z",
                comment: 9,
                revision: "c".repeat(40),
              },
            ]),
        ),
      ).toEqual({ ok: false, errors: ["board.json: a questions revision holds no task feedback"] });
    });

    it("keeps the comment record a questions round wrote, as a tasks revision does", () => {
      const comments = [
        {
          id: 4,
          by: "alice",
          sha256: "d".repeat(64),
          outcome: { kind: "not read", reason: "It quotes the whole status comment" },
        },
      ];
      expect(
        check((json) => {
          json.comments = comments;
          json.comments_read_through = 4;
        }),
      ).toEqual({
        ok: true,
        board: { ...questionsRevision(), comments, comments_read_through: 4 },
      });
    });

    it("keeps the answered picks the carry-settled step copies onto it, and no unanswered one", () => {
      const answered = pickOf("p1", { task: "t09", answer: answerOf() });
      expect(check((json) => (json.picks = [answered]))).toEqual({
        ok: true,
        board: { ...questionsRevision(), picks: [answered] },
      });
      expect(check((json) => (json.picks = [pickOf("p1")]))).toEqual({
        ok: false,
        errors: [
          "board.json: picks.0: a questions revision holds only the answered picks the carry-settled step copies onto it",
        ],
      });
    });

    it("refuses a questions round out of range, or none", () => {
      expect(check((json) => (json.questions_round = 3))).toEqual({
        ok: false,
        errors: [`board.json: questions_round is 3, not 1 or ${MAX_QUESTION_ROUNDS}`],
      });
      expect(check((json) => (json.questions_round = 0))).toEqual({
        ok: false,
        errors: [`board.json: questions_round is 0, not 1 or ${MAX_QUESTION_ROUNDS}`],
      });
      expect(check((json) => (json.questions_round = 1.5)).ok).toBe(false);
      expect(check((json) => delete json.questions_round).ok).toBe(false);
    });

    it("refuses an outline that is missing, empty, too long, or more than one line", () => {
      expect(check((json) => delete json.outline).ok).toBe(false);
      expect(check((json) => (json.outline = []))).toEqual({
        ok: false,
        errors: ["board.json: outline has 0 items; at least 1 are needed"],
      });
      expect(check((json) => (json.outline = Array(13).fill("A line.")))).toEqual({
        ok: false,
        errors: ["board.json: outline has 13 items; the limit is 12"],
      });
      expect(check((json) => (json.outline = ["x".repeat(301)]))).toEqual({
        ok: false,
        errors: ["board.json: outline item 1 is 301 characters; the limit is 300"],
      });
      expect(check((json) => (json.outline = ["One line.\nAnd a second."]))).toEqual({
        ok: false,
        errors: ["board.json: outline item 1: must be one line"],
      });
    });

    it("refuses no design question, more than the cap, or one that is not design", () => {
      const question = (id: string) => ({
        id,
        text: "Which?",
        options: { a: "x", b: "y" },
        recommended: "a",
        kind: "design",
      });
      expect(
        check((json) => {
          json.questions = [];
          json.answers = [];
        }),
      ).toEqual({
        ok: false,
        errors: ["board.json: questions has 0 items; at least 1 are needed"],
      });
      const four = [question("q1"), question("q2"), question("q3"), question("q4")];
      expect(check((json) => (json.questions = four))).toEqual({
        ok: false,
        errors: [`board.json: questions has 4 items; the limit is ${MAX_DESIGN_QUESTIONS}`],
      });
      expect(check((json) => (json.questions[0].kind = "detail"))).toEqual({
        ok: false,
        errors: [expect.stringContaining("q1's kind")],
      });
      expect(check((json) => delete json.questions[0].kind).ok).toBe(false);
    });

    it("refuses a design question that names tasks, or a recommendation it does not offer", () => {
      expect(check((json) => (json.questions[0].tasks = ["t01"]))).toEqual({
        ok: false,
        errors: ["board.json: q1 is a design question, so it names no tasks"],
      });
      const empty = questionsRevision();
      Object.assign(empty.questions[0]!, { tasks: [] });
      expect(checkBoard(JSON.stringify(empty), expected, NO_POLICY)).toEqual({
        ok: true,
        board: empty,
      });
      expect(check((json) => (json.questions[0].recommended = "c"))).toEqual({
        ok: false,
        errors: [
          "board.json: q1 recommends c, which is not an option",
          // The answer still names the recommendation the planner made, which is now another.
          "board.json: answers.0: not a well-formed recommended answer to q1",
        ],
      });
      expect(check((json) => (json.questions[0].options = { b: "x", a: "y" }))).toEqual({
        ok: false,
        errors: ["board.json: question options must be lettered a, b, ..."],
      });
    });

    it("refuses answers that do not fit its questions", () => {
      expect(check((json) => (json.answers = []))).toEqual({
        ok: false,
        errors: ["board.json: 0 answers for 1 questions"],
      });
      expect(check((json) => (json.answers[0].by = "alice"))).toEqual({
        ok: false,
        errors: ["board.json: answers.0: not a well-formed recommended answer to q1"],
      });
    });

    it("is never approvable: the factory plans the tasks once its questions are answered", () => {
      const approvedSha = "c".repeat(40);
      const approval = JSON.stringify({
        approved_sha: approvedSha,
        by: "alice",
        event_id: 7,
        at: "2026-12-04T01:00:00Z",
      });
      expect(
        checkApprovedBoard(
          { board: JSON.stringify(questionsRevision()), approval, status: null },
          { ...expected, approvedSha },
          NO_POLICY,
          STATUS_CAPS,
        ),
      ).toEqual({
        ok: false,
        errors: ["board.json: answer the questions; the factory plans the tasks next"],
      });
    });
  });

  it("keeps an accepted answer: the recommendation a writer took with the plan box", () => {
    const accepted = {
      question: "q1",
      asked_at: "2026-12-04T00:00:00Z",
      kind: "accepted",
      option: "a",
      text: null,
      by: "alice",
      at: "2026-12-04T01:00:00Z",
      comment: null,
    };
    const ticked = { ...board(), answers: [accepted] };
    expect(checkBoard(JSON.stringify(ticked), expected, NO_POLICY)).toEqual({
      ok: true,
      board: ticked,
    });
    const forged = { ...ticked, answers: [{ ...accepted, text: "Do x" }] };
    expect(checkBoard(JSON.stringify(forged), expected, NO_POLICY)).toEqual({
      ok: false,
      errors: ["board.json: answers.0: not a well-formed accepted answer to q1"],
    });
  });

  it("still parses a board planned before questions had a kind or a phase", () => {
    const old = board();
    const json = JSON.parse(JSON.stringify(old));
    expect(json.phase).toBeUndefined();
    expect(json.outline).toBeUndefined();
    expect(json.questions_round).toBeUndefined();
    expect(json.questions[0].kind).toBeUndefined();
    expect(json.questions[0].tasks).toBeUndefined();
    expect(checkBoard(JSON.stringify(json), expected, NO_POLICY)).toEqual({ ok: true, board: old });
  });

  it("still parses implementBoard()'s and bugBoard()'s boards, which carry no changes", () => {
    const input = {
      repo: expected.repo,
      issue: expected.issue,
      url: `https://github.com/${expected.repo}/issues/${expected.issue}`,
      title: "Add a --dry-run flag",
      body: "The script should take `--dry-run`.",
      direction: {
        title: "Add a --dry-run flag",
        sha256: "a".repeat(64),
        updated_at: "2026-12-04T00:00:00Z",
      },
      baseSha: "b".repeat(40),
      runId: "implement-42-x",
      plannedAt: "2026-12-04T00:00:00Z",
    };
    const implement = implementBoard(input);
    expect(implement.phase).toBeUndefined();
    expect(implement.tasks[0]!.changes).toBeUndefined();
    expect(checkBoard(JSON.stringify(implement), expected, NO_POLICY)).toEqual({
      ok: true,
      board: implement,
    });
    const bugInput: BugBoardInput = {
      ...input,
      runId: "bug-42-triage-42",
      bug: {
        summary: "The logs script crashes on a dry run.",
        steps: "node scripts/logs.js --dry-run",
        evidence: "TypeError: Cannot read properties of undefined",
        rootCause: "The flag is read before it is parsed, in scripts/logs.ts:42.",
        files: ["scripts/logs.ts"],
        approved: true,
      },
    };
    const bug = bugBoard(bugInput);
    expect(bug.tasks[0]!.changes).toBeUndefined();
    expect(checkBoard(JSON.stringify(bug), expected, NO_POLICY)).toEqual({ ok: true, board: bug });
  });

  it("keeps a task's changes without resolving them, since it reads no tree", () => {
    const listed = board();
    listed.tasks[0]!.changes = ["apps/website/src/index.ts", "apps/website/src/new.ts"];
    expect(checkBoard(JSON.stringify(listed), expected, NO_POLICY)).toEqual({
      ok: true,
      board: listed,
    });
  });
});

describe("a bump board", () => {
  const expected = { repo: "oxc-project/oxc-factory", issue: 42 };
  const bump = bumpBoard({
    repo: expected.repo,
    issue: expected.issue,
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

  /** A board as `checkBoard()` hands it to the checks: the JSON it parsed. */
  const plain = (board: Board): Parameters<typeof shortcutBoardErrors>[1] =>
    JSON.parse(JSON.stringify(board)) as Parameters<typeof shortcutBoardErrors>[1];

  it("passes shortcutBoardErrors and checkBoard, which keeps its source", () => {
    expect(shortcutBoardErrors("bump", plain(bump))).toEqual([]);
    expect(checkBoard(JSON.stringify(bump, null, 2), expected, NO_POLICY)).toEqual({
      ok: true,
      board: bump,
    });
  });

  it("is named as a bump board in the checks' messages", () => {
    const [task] = bump.tasks;
    expect(
      shortcutBoardErrors("bump", plain({ ...bump, tasks: [task!, { ...task!, id: "t02" }] })),
    ).toEqual(["board.json: a bump board has exactly one task, t01"]);
    expect(shortcutBoardErrors("bump", plain({ ...bump, replan: true }))).toContain(
      "board.json: a bump board is never re-planned",
    );
    expect(
      shortcutBoardErrors("bump", plain({ ...bump, tasks: [{ ...task!, files: ["src/"] }] })),
    ).toContain(`board.json: t01 of a bump board has the area ["**"]`);
  });

  it("widens the source: checkBoard takes every shortcut kind and refuses another name", () => {
    for (const source of ["implement", "bug", "bump"] as const) {
      const kind = { ...bump, source };
      expect(checkBoard(JSON.stringify(kind), expected, NO_POLICY)).toEqual({
        ok: true,
        board: kind,
      });
    }
    expect(checkBoard(JSON.stringify({ ...bump, source: "planned" }), expected, NO_POLICY)).toEqual(
      {
        ok: false,
        errors: [expect.stringContaining("board.json: source")],
      },
    );
  });
});

describe("mergeCarry", () => {
  const expected = { repo: "oxc-project/oxc-factory", issue: 42 };
  const SHA = "b".repeat(40);
  const NEXT = "d".repeat(40);
  const NEXT_DIRECTION = {
    title: "Do it, again",
    sha256: "e".repeat(64),
    updated_at: "2026-12-06T00:00:00Z",
  };

  function feedback(id: string, comment = 7): BoardFeedback {
    return {
      task: id,
      text: "Its brief is wrong.",
      by: "alice",
      at: "2026-12-05T00:00:00Z",
      comment,
      revision: SHA,
    };
  }

  /** The previous board: q1 is a detail question that names both tasks, and t02 waits on t01. */
  function previous(): Board {
    const checked = validatePlan(
      plan(
        [
          { ...task("t01", ["apps/website/"]), changes: ["apps/website/src/index.ts"] },
          task("t02", ["docs/"], ["t01"]),
        ],
        {
          summary: "The old summary.",
          out_of_scope: ["Not this"],
          questions: [
            {
              id: "q1",
              text: "Which pages?",
              options: ["all", "some"],
              recommended: "a",
              kind: "detail",
              tasks: ["t01", "t02"],
            },
          ],
        },
      ),
      NO_POLICY,
    );
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    return {
      version: 1,
      ...expected,
      direction: { title: "Do it", sha256: "a".repeat(64), updated_at: "2026-12-04T00:00:00Z" },
      base_sha: SHA,
      plan_run: "plan-42-x",
      planned_at: "2026-12-04T00:00:00Z",
      ...checked.plan,
      answers: recommendedAnswers(checked.plan.questions, "2026-12-04T00:00:00Z"),
      replan: true,
      answers_read_through: 11,
      questions_round: 1,
      feedback: [feedback("t01")],
    };
  }

  /** `id`'s task as a carry output returns it, with `extra` on top. */
  function changed(before: Board, id: string, extra: Record<string, unknown> = {}) {
    const {
      build: _build,
      merge: _merge,
      ...fields
    } = before.tasks.find((item) => item.id === id)!;
    return { ...fields, by: "feedback", ...extra };
  }

  /** The board that `output`, checked against `before`, merges into. */
  function merged(
    before: Board,
    output: Record<string, unknown>,
    items: BoardFeedback[] = [feedback("t01")],
  ): Board {
    const checked = checkCarry({ tasks: [], adds: [], drops: [], ...output }, before, items);
    if (!checked.ok) throw new Error(checked.errors.join("; "));
    return mergeCarry({
      previous: before,
      feedback: items,
      carry: checked.carry,
      policy: NO_POLICY,
      run: {
        plan_run: "plan-43-y",
        planned_at: "2026-12-06T00:00:00Z",
        base_sha: NEXT,
        direction: NEXT_DIRECTION,
      },
    });
  }

  it("keeps the tasks, questions, answers and out-of-scope list it does not touch, and the summary", () => {
    const before = previous();
    const after = merged(before, {
      tasks: [changed(before, "t01", { title: "Task t01, fixed" })],
    });
    expect(after.tasks[0]!.title).toBe("Task t01, fixed");
    expect(JSON.stringify(after.tasks.slice(1))).toBe(JSON.stringify(before.tasks.slice(1)));
    expect(JSON.stringify(after.questions)).toBe(JSON.stringify(before.questions));
    expect(JSON.stringify(after.answers)).toBe(JSON.stringify(before.answers));
    expect(after.out_of_scope).toEqual(["Not this"]);
    expect(after.summary).toBe("The old summary.");
  });

  it("takes the output's summary when it returned one", () => {
    const before = previous();
    const after = merged(before, {
      summary: "A new summary.",
      tasks: [changed(before, "t01")],
    });
    expect(after.summary).toBe("A new summary.");
  });

  it("takes the new run's mark and pin, and the previous board's answers mark and questions round", () => {
    const before = previous();
    const after = merged(before, { tasks: [changed(before, "t01")] });
    expect(after).toMatchObject({
      repo: expected.repo,
      issue: expected.issue,
      direction: NEXT_DIRECTION,
      base_sha: NEXT,
      plan_run: "plan-43-y",
      planned_at: "2026-12-06T00:00:00Z",
      answers_read_through: 11,
      questions_round: 1,
      replan: false,
    });
    expect(after.feedback).toBeUndefined();
    expect(after.carry).toEqual({ named: ["t01"], follow_ons: [], adds: [], drops: [] });
  });

  it("gives every changed and added task its build and merge from buildBy()", () => {
    const before = previous();
    const after = merged(before, {
      tasks: [
        changed(before, "t01", { files: [".github/workflows/ci.yml"] }),
        changed(before, "t02", {
          files: ["**/*.md"],
          by: "follow-on",
          reason: "It follows t01's area",
        }),
      ],
      adds: [{ ...task("t03", ["scripts/"], ["t02"]), reason: "The feedback asks for it" }],
    });
    expect(after.tasks.map((item) => [item.id, item.build, item.merge])).toEqual([
      ["t01", "draft", "person"],
      ["t02", "person", "person"],
      ["t03", "factory", "person"],
    ]);
  });

  it("removes a dropped named task's id from the carried questions' tasks", () => {
    const before = previous();
    const after = merged(before, {
      tasks: [
        changed(before, "t02", {
          depends_on: [],
          by: "follow-on",
          reason: "t01 is gone, so it starts on its own",
        }),
      ],
      drops: [{ id: "t01", reason: "The feedback says it goes" }],
    });
    expect(after.tasks.map((item) => item.id)).toEqual(["t02"]);
    expect(after.questions).toEqual([{ ...before.questions[0]!, tasks: ["t02"] }]);
    expect(after.answers).toEqual(before.answers);
    expect(after.carry).toEqual({
      named: ["t01"],
      follow_ons: [{ id: "t02", reason: "t01 is gone, so it starts on its own" }],
      adds: [],
      drops: [{ id: "t01", reason: "The feedback says it goes" }],
    });
    expect(checkBoard(JSON.stringify(after, null, 2), expected, NO_POLICY)).toEqual({
      ok: true,
      board: after,
    });
  });

  it("stores the carry record, which checkBoard() reads back", () => {
    const before = previous();
    const after = merged(before, {
      tasks: [changed(before, "t01", { title: "Task t01, fixed" })],
      adds: [{ ...task("t03", ["scripts/"]), reason: "The feedback asks for it" }],
    });
    expect(after.carry).toEqual({
      named: ["t01"],
      follow_ons: [],
      adds: [{ id: "t03", reason: "The feedback asks for it" }],
      drops: [],
    });
    expect(checkBoard(JSON.stringify(after, null, 2), expected, NO_POLICY)).toEqual({
      ok: true,
      board: after,
    });
  });
});

describe("parseApproval", () => {
  const record = {
    approved_sha: "c".repeat(40),
    by: "alice",
    event_id: 7,
    at: "2026-12-04T01:00:00Z",
  };

  it("reads the approval the factory writes", () => {
    expect(parseApproval(`${JSON.stringify(record, null, 2)}\n`)).toEqual(record);
  });

  it("refuses anything else", () => {
    expect(parseApproval("")).toBeNull();
    expect(parseApproval("[]")).toBeNull();
    expect(parseApproval(JSON.stringify({ ...record, approved_sha: "abc" }))).toBeNull();
    expect(parseApproval(JSON.stringify({ ...record, by: "" }))).toBeNull();
    expect(parseApproval(JSON.stringify({ ...record, event_id: 0 }))).toBeNull();
    expect(parseApproval(JSON.stringify({ ...record, extra: true }))).toBeNull();
  });
});

describe("a re-plan's reasons", () => {
  it("keeps the planner's reason for each task it changed, added or dropped", () => {
    const checked = validatePlan(
      plan([task("t01", ["apps/factory/src/plan/"])], {
        changes: [{ id: "t01", reason: "The status module moved." }],
      }),
      NO_POLICY,
    );
    expect(checked.ok && checked.plan.changes).toEqual([
      { id: "t01", reason: "The status module moved." },
    ]);
  });

  it("refuses a reason over its cap", () => {
    const found = errors(
      plan([task("t01", ["apps/factory/src/plan/"])], {
        changes: [{ id: "t01", reason: "r".repeat(MAX_CHANGE_REASON_CHARS + 1) }],
      }),
    );
    expect(found.join(" ")).toContain("changes");
  });

  it("accepts a plan that gives none, as every plan before them did", () => {
    expect(validatePlan(plan([task("t01", ["apps/factory/src/plan/"])]), NO_POLICY).ok).toBe(true);
  });
});
