/**
 * A guard on `turn-prompt.ts`: every agent turn of every Workflow runs through `promptTurn()`, so
 * no `step.prompt()` can cancel a live turn just because the Workflows engine put the waiting
 * instance to sleep. A direct `step.prompt()` is the drift this catches, in a new workflow or in
 * an old one.
 *
 * A Workflow's turn goes through `promptTurn()` itself, or through the helper that runs a turn and
 * asks for its report again (`promptReportAgain()`, `report-again.ts`), which goes through
 * `promptTurn()` too: a Workflow that asks for a report again calls that helper alone, so either
 * call is a turn on the helper. The second check reads every source without a list, so it covers
 * the new module as well: the helper is no place for a `step.prompt()` either.
 *
 * The sources are read as text when the test's bundle is built, through `import.meta.glob`, as
 * `factory-skills.ts` reads the bundled skills: a new file is checked without being listed here.
 * Tests, the Workers-runtime tests, the eval and `turn-prompt.ts` itself are left out — that file
 * is the one place a step's `prompt` may be called, and the others drive or stub it on purpose.
 *
 * Comments are left out of the search: several of them name `step.prompt` in prose (for instance
 * `sandbox-agent.ts`'s note on the structured-output tool), and prose is no call.
 */
import { describe, expect, it } from "vite-plus/test";

/** Every source of this folder, by its path in it, read when the test's bundle is built. */
const sources: Record<string, string> = import.meta.glob("./**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

/** The paths the check leaves out: tests, the Workers-runtime tests, the eval, and the helper. */
const SKIPPED = [/\.test\.ts$/, /^\.\/workers-test\//, /^\.\/eval\//, /^\.\/turn-prompt\.ts$/];

/** The calls that are a turn on the helper: `promptTurn()`, or the helper that runs one. */
const TURN_CALLS = ["promptTurn(", "promptReportAgain("] as const;

/** The six workflows, whose every turn must go through the helper. */
const WORKFLOWS = [
  "./build/workflow.ts",
  "./captain/workflow.ts",
  "./plan/workflow.ts",
  "./rebase/workflow.ts",
  "./review/workflow.ts",
  "./triage/workflow.ts",
] as const;

/**
 * A `.prompt(` call on a step: the receiver's name ends in `step`, as `step` and `this.#step` do,
 * so a future `model.prompt()` is no turn of a Workflow.
 */
const DIRECT_PROMPT = /\b[\w$]*step[\w$]*\s*\.\s*prompt\s*\(/gi;

/** The characters a `/` after which starts a regular expression, not a division. */
const EXPRESSION_START = "(,=:[!&|?{};+-*%<>~^";

/** The source files the check reads, by path. */
function checked(): [string, string][] {
  return Object.entries(sources).filter(([path]) => !SKIPPED.some((skip) => skip.test(path)));
}

/** Whether `source`'s turns go through the helper: a call of `promptTurn()` or of the new one. */
function usesTurnHelper(source: string): boolean {
  const text = code(source);
  return TURN_CALLS.some((call) => text.includes(call));
}

/** The step `prompt` calls `source` makes, its comments left out. */
function directPrompts(source: string): string[] {
  return [...code(source).matchAll(DIRECT_PROMPT)].map((match) => match[0]);
}

/**
 * `source` with its comments taken out: a `//` to the end of its line, and a `/* … *\/` block,
 * each kept only outside a string, a template literal or a regular expression, so a `//` in a URL
 * or in a pattern is no comment. A comment becomes a space, so no two tokens join.
 */
function code(source: string): string {
  const out: string[] = [];
  /** The last code character written: a `/` after it is a division, not a pattern's start. */
  let last = "";
  let i = 0;
  while (i < source.length) {
    const char = source[i] ?? "";
    const next = source[i + 1] ?? "";
    const start = i;
    if (char === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      out.push(" ");
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      out.push(" ");
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      i = endOfQuoted(source, i);
      out.push(source.slice(start, i));
      last = char;
      continue;
    }
    if (char === "/" && (last === "" || EXPRESSION_START.includes(last))) {
      i = endOfPattern(source, i);
      out.push(source.slice(start, i));
      last = "/";
      continue;
    }
    out.push(char);
    if (!/\s/.test(char)) last = char;
    i++;
  }
  return out.join("");
}

/** The index just past the quoted literal `source[start]` opens, its escapes kept. */
function endOfQuoted(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i + 1;
    i++;
  }
  return source.length;
}

/** The index just past the regular expression `source[start]` opens, its classes kept. */
function endOfPattern(source: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const char = source[i];
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return i + 1;
    else if (char === "\n") return i;
    i++;
  }
  return source.length;
}

describe("the turn helper's drift guard", () => {
  it("finds all six workflows, so an empty match cannot pass", () => {
    for (const path of WORKFLOWS) expect(sources[path], `${path} is read`).toBeTypeOf("string");
  });

  it("has every workflow's turns go through the helper", () => {
    for (const path of WORKFLOWS) expect(usesTurnHelper(sources[path] ?? ""), path).toBe(true);
  });

  it("accepts a workflow that calls only the report-again helper, and no direct prompt", () => {
    // A turn the new helper runs: `promptTurn()` is inside the helper, so the call is enough.
    const again =
      'const report = await promptReportAgain(step, this.agent, runId, "plan", options, asks);';
    expect(usesTurnHelper(again)).toBe(true);
    expect(directPrompts(again)).toEqual([]);
    // A turn the helper does not run, and a direct call, are still refused.
    const direct = 'const report = await step.prompt("plan", options);';
    expect(usesTurnHelper(direct)).toBe(false);
    expect(directPrompts(direct)).toEqual(["step.prompt("]);
    expect(usesTurnHelper('const report = await promptSomethingElse(step, "plan");')).toBe(false);
  });

  it("finds no step prompt call outside the helper", () => {
    const found = checked().flatMap(([path, source]) =>
      directPrompts(source).map((call) => `${path}: ${call}`),
    );
    expect(found).toEqual([]);
  });

  it("catches a sample direct call, and no prose about one", () => {
    expect(directPrompts('const report = await step.prompt("plan", { prompt });')).toEqual([
      "step.prompt(",
    ]);
    expect(directPrompts("const report = await this.#step.prompt(`turn`, options);")).toEqual([
      "step.prompt(",
    ]);
    const prose = "// Think appends its structured-output tool for step.prompt() turns.";
    expect(directPrompts(prose)).toEqual([]);
    expect(
      directPrompts("/* step.prompt() is the call the helper wraps. */\nconst a = 1;"),
    ).toEqual([]);
    // A URL in a string, and a pattern holding a slash, are no comment: what follows is read.
    expect(directPrompts('const url = "https://example.com"; await step.prompt("x", {});')).toEqual(
      ["step.prompt("],
    );
    expect(directPrompts("const ok = /a\\/b/.test(x); await step.prompt(`y`, {});")).toEqual([
      "step.prompt(",
    ]);
  });
});
