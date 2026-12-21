/**
 * A guard on the reference in `commands.ts`: a prompt or a skill of this repository may name only
 * the commands and labels the reference holds, every command and label a route module exports
 * must be in it, and no prompt may hard-code a text that has a constant. The drift it catches: a
 * prompt that invents `/rerun`, a label nobody holds, a new route constant the reference leaves
 * out, or a copy of `plan: run` typed into a prompt instead of rendered from its constant.
 *
 * The repo's TypeScript 7 package has no `createSourceFile()`, so the scanner below is
 * hand-written. It walks a `?raw` source and extracts each string and template literal's content
 * on its own, leaving comments out. Unescaping a whole file cannot tell an escaped backtick from a
 * template delimiter, so a literal's end is found on the source before its content is unescaped;
 * inside the content, each `${…}` becomes `PLACEHOLDER`, its braces matched as they nest.
 *
 * A target repository's own skills are read at run time, from its default branch, so they stay
 * unchecked: only this repository's prompts and skills are read here.
 */
import { describe, expect, it } from "vite-plus/test";
import BUILD_PROMPT from "./build/prompt.ts?raw";
import BUMP_DEPS_PROMPT from "./bump-deps/prompt.ts?raw";
import * as captainWebhook from "./captain/webhook.ts";
import CAPTAIN_PROMPT from "./captain/prompt.ts?raw";
import { FACTORY_SET_LABELS, PERSON_TEXTS } from "./commands.ts";
import { PLAN_BOX_TEXT } from "./plan/answers.ts";
import PLAN_PROMPT from "./plan/prompt.ts?raw";
import * as planWebhook from "./plan/webhook.ts";
import REBASE_PROMPT from "./rebase/prompt.ts?raw";
import * as rebaseWebhook from "./rebase/webhook.ts";
import REVIEW_PROMPT from "./review/prompt.ts?raw";
import * as reviewWebhook from "./review/webhook.ts";
import * as triageLabels from "./triage/labels.ts";
import TRIAGE_PROMPT from "./triage/prompt.ts?raw";
import * as triageWebhook from "./triage/webhook.ts";
import BUILD_SKILL from "../../../.agents/skills/build/SKILL.md?raw";
import BUMP_DEPS_SKILL from "../../../.agents/skills/bump-deps/SKILL.md?raw";
import CAPTAIN_SKILL from "../../../.agents/skills/captain/answer/SKILL.md?raw";
import PLAN_SKILL from "../../../.agents/skills/plan/SKILL.md?raw";
import REBASE_SKILL from "../../../.agents/skills/rebase/SKILL.md?raw";
import REVIEW_SKILL from "../../../.agents/skills/review/SKILL.md?raw";
import TRIAGE_SKILL from "../../../.agents/skills/triage/SKILL.md?raw";

/** The character a `${…}` becomes: it is no text, so no rule reads it as a command or a label. */
const PLACEHOLDER = "\u0000";

/** The prefix of every label the factory owns: a code span that starts with one names a label. */
const LABEL_PREFIX = /^(?:plan|implement|merge|review|rebase|triage|factory):/;

/** A code span that is exactly a prefix (`plan:`, `implement:`) names the family, not one text. */
const LABEL_FAMILY = /^(?:plan|implement|merge|review|rebase|triage|factory):$/;

/** A code span that names a slash command, with the text a writer puts after it. */
const COMMAND_SPAN = /^\/[a-z-]+( .*)?$/;

/** The one slash path a prompt names that is no command: the sandbox's checkout. */
const WORKSPACE = "/workspace";

/** The reference, as the rules read it. */
interface Reference {
  /** Every text the reference holds: each person-written text, and each label the factory sets. */
  texts: ReadonlySet<string>;
  /** The labels among them. */
  labels: ReadonlySet<string>;
  /** The slash commands among them. */
  commands: ReadonlySet<string>;
  /** The texts rule 3 looks for: the commands, the labels, and the plan box. */
  hard: readonly string[];
}

const TEXTS = [
  ...PERSON_TEXTS.map((entry) => entry.text),
  ...FACTORY_SET_LABELS.map((label) => label.name),
];
const LABELS = TEXTS.filter((text) => LABEL_PREFIX.test(text));
/**
 * The slash commands, each by its first word: an entry may show a command's whole shape, as
 * `/plan drop tNN` shows `/plan`'s, and the command a route exports and a span names is that word.
 */
const COMMANDS = [
  ...new Set(TEXTS.filter((text) => text.startsWith("/")).map((text) => text.split(" ")[0]!)),
];

const REFERENCE: Reference = {
  texts: new Set([...TEXTS, ...COMMANDS]),
  labels: new Set(LABELS),
  commands: new Set(COMMANDS),
  hard: [...COMMANDS, ...LABELS, PLAN_BOX_TEXT],
};

/** The route modules `relay.test.ts` collects its labels and commands from. */
const ROUTE_MODULES: readonly Record<string, unknown>[] = [
  captainWebhook,
  planWebhook,
  rebaseWebhook,
  reviewWebhook,
  triageLabels,
  triageWebhook,
];

/** Every label and command the route modules export, as `relay.test.ts` collects them. */
const EXPORTED = [
  ...exportedNames(ROUTE_MODULES, /_LABELS?$/),
  ...exportedNames(ROUTE_MODULES, /_COMMAND$/),
];

/** The seven prompts, whose sources rules 1 and 3 read. */
const PROMPTS = [
  { agent: "build", source: BUILD_PROMPT },
  { agent: "bump-deps", source: BUMP_DEPS_PROMPT },
  { agent: "captain", source: CAPTAIN_PROMPT },
  { agent: "plan", source: PLAN_PROMPT },
  { agent: "rebase", source: REBASE_PROMPT },
  { agent: "review", source: REVIEW_PROMPT },
  { agent: "triage", source: TRIAGE_PROMPT },
];

/** This repository's own skills; a target repository's skills are read at run time, unchecked. */
const SKILLS = [
  { agent: "build", source: BUILD_SKILL },
  { agent: "bump-deps", source: BUMP_DEPS_SKILL },
  { agent: "captain", source: CAPTAIN_SKILL },
  { agent: "plan", source: PLAN_SKILL },
  { agent: "rebase", source: REBASE_SKILL },
  { agent: "review", source: REVIEW_SKILL },
  { agent: "triage", source: TRIAGE_SKILL },
];

// --- Rule 1: a name the reference does not hold -------------------------------------------------

/**
 * Rule 1: the code spans in `texts` that name a label or a command the reference does not hold.
 * A label is a span starting with a factory prefix, and a span that is exactly the prefix names
 * the family, so it passes. A command is a span matching `COMMAND_SPAN`, `WORKSPACE` aside, and a
 * span counts when its first word is no command of the reference: a span counted only when it
 * named one would never flag an invented `/rerun`. A span may extend a command with text, as the
 * build skill's `/fix <text>` extends `/fix`.
 */
function unknownNames(texts: readonly string[], reference: Reference): string[] {
  const found: string[] = [];
  for (const text of texts) {
    for (const span of codeSpans(text)) {
      if (COMMAND_SPAN.test(span)) {
        const word = span.split(" ")[0] ?? span;
        if (word !== WORKSPACE && !reference.commands.has(word)) found.push(span);
        continue;
      }
      if (LABEL_PREFIX.test(span) && !LABEL_FAMILY.test(span) && !reference.labels.has(span)) {
        found.push(span);
      }
    }
  }
  return found;
}

/** Each Markdown code span's text, as a prompt's literal or a skill holds it. */
function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`\n]*)`/g)].map((match) => match[1] ?? "");
}

/**
 * A Markdown skill as rule 1 reads it: a skill has no literal to delimit, so the whole file is
 * read at once, its escaped backticks unescaped and each `${…}` replaced by `PLACEHOLDER`.
 */
function skillText(source: string): string {
  return unescape(replaceInterpolations(source));
}

// --- Rule 2: a constant the reference leaves out ------------------------------------------------

/**
 * Rule 2's names, collected as `relay.test.ts`'s `exported()` collects them: for each module, the
 * keys matching `suffix` (`_LABEL`, `_LABELS` and `_COMMAND`), read as a plain string or as an
 * object's `name`. A non-string export such as `MAX_CLASSIFICATION_LABELS` is skipped.
 * `fix-command.ts` is no route module, so `FIX_COMMAND` is reached through the re-export in
 * `review/webhook.ts`.
 */
function exportedNames(modules: readonly Record<string, unknown>[], suffix: RegExp): string[] {
  const names: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === "string") names.push(value);
    else if (typeof value === "object" && value !== null) {
      const name = (value as { name?: unknown }).name;
      if (typeof name === "string") names.push(name);
      else for (const item of Object.values(value)) add(item);
    }
  };
  for (const module of modules) {
    for (const [key, value] of Object.entries(module)) if (suffix.test(key)) add(value);
  }
  return [...new Set(names)];
}

/** Rule 2: the exported names the reference leaves out. */
function leftOut(names: readonly string[], reference: Reference): string[] {
  return names.filter((name) => !reference.texts.has(name));
}

// --- Rule 3: a text the reference holds, typed into a prompt ------------------------------------

/**
 * Rule 3: the reference texts a prompt's literals hard-code. Every literal is scanned, an
 * `export const`'s value included, since every `SYSTEM_PROMPT` is one and the drift sits inside
 * them; the one string left out is an `import … from` or `export … from` module path, which is no
 * text an agent writes.
 */
function hardCoded(source: string, reference: Reference): string[] {
  const found = new Set<string>();
  for (const literal of literals(source)) {
    if (literal.modulePath) continue;
    for (const text of reference.hard) if (namesText(literal.content, text)) found.add(text);
  }
  return [...found];
}

/**
 * Whether `content` names `text`. A label matches as a whole code span or as a word-bounded
 * match. A command matches only as a whole code span, or with whitespace, a line end or a
 * backtick on both sides: a word-bounded match, with only `/` as a word character, flags the
 * `</review>` tag and the module path `../fix-command.ts`.
 */
function namesText(content: string, text: string): boolean {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (text.startsWith("/")) {
    return new RegExp("(?:^|[\\s`])" + escaped + "(?=[\\s`]|$)", "m").test(content);
  }
  return new RegExp("(?<![A-Za-z0-9_])" + escaped + "(?![A-Za-z0-9_])").test(content);
}

// --- The scanner --------------------------------------------------------------------------------

/** One string or template literal the scanner found. */
interface Literal {
  /** Its content, unescaped, with each `${…}` replaced by `PLACEHOLDER`. */
  content: string;
  /** Whether it is the module path of an `import … from` or an `export … from`. */
  modulePath: boolean;
}

/**
 * Every string and template literal in `source`, each read on its own: comments are left out, and
 * a literal's end is found on the source before its content is unescaped, so an escaped backtick
 * inside a one-line template is no delimiter.
 */
function literals(source: string): Literal[] {
  const modulePaths = modulePathsIn(source);
  const found: Literal[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      index = end < 0 ? source.length : end;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      const end = char === "`" ? endOfTemplate(source, index) : endOfQuoted(source, index);
      const raw = source.slice(index + 1, end);
      found.push({
        content: unescape(replaceInterpolations(raw)),
        modulePath: modulePaths.has(index),
      });
      index = end + 1;
      continue;
    }
    index++;
  }
  return found;
}

/**
 * Where each `import … from` or `export … from` module path's opening quote is. A path is the one
 * string a prompt may hold that rule 3 does not read.
 */
function modulePathsIn(source: string): ReadonlySet<number> {
  const starts = new Set<number>();
  for (const match of source.matchAll(/(?:import|export)\b[^;'"]*?\bfrom\s*(['"])([^'"\n]*)\1/g)) {
    const path = match[2] ?? "";
    starts.add(match.index + match[0].length - path.length - 2);
  }
  return starts;
}

/** The index of the quote that ends the string at `index`, or of the line end that breaks it. */
function endOfQuoted(source: string, index: number): number {
  const quote = source[index];
  let at = index + 1;
  while (at < source.length) {
    const char = source[at];
    if (char === "\\") {
      at += 2;
      continue;
    }
    if (char === quote || char === "\n") return at;
    at++;
  }
  return at;
}

/** The index of the backtick that ends the template at `index`, or the source's end. */
function endOfTemplate(source: string, index: number): number {
  let at = index + 1;
  while (at < source.length) {
    const char = source[at];
    if (char === "\\") {
      at += 2;
      continue;
    }
    if (char === "`") return at;
    if (char === "$" && source[at + 1] === "{") {
      at = afterInterpolation(source, at + 2);
      continue;
    }
    at++;
  }
  return at;
}

/** The index just past the `}` that closes the interpolation whose code starts at `index`. */
function afterInterpolation(source: string, index: number): number {
  let depth = 1;
  let at = index;
  while (at < source.length) {
    const char = source[at];
    if (char === "\\") {
      at += 2;
      continue;
    }
    if (char === '"' || char === "'") {
      at = endOfQuoted(source, at) + 1;
      continue;
    }
    if (char === "`") {
      at = endOfTemplate(source, at) + 1;
      continue;
    }
    if (char === "/" && source[at + 1] === "/") {
      const end = source.indexOf("\n", at);
      at = end < 0 ? source.length : end;
      continue;
    }
    if (char === "/" && source[at + 1] === "*") {
      const end = source.indexOf("*/", at + 2);
      at = end < 0 ? source.length : end + 2;
      continue;
    }
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return at + 1;
    }
    at++;
  }
  return at;
}

/**
 * `raw` with each `${…}` replaced by `PLACEHOLDER`, its braces matched as they nest. An escaped
 * `$` starts no interpolation, so `\${` stays text.
 */
function replaceInterpolations(raw: string): string {
  let out = "";
  let at = 0;
  while (at < raw.length) {
    const char = raw[at];
    if (char === "\\") {
      out += raw.slice(at, at + 2);
      at += 2;
      continue;
    }
    if (char === "$" && raw[at + 1] === "{") {
      out += PLACEHOLDER;
      at = afterInterpolation(raw, at + 2);
      continue;
    }
    out += char;
    at++;
  }
  return out;
}

/** The characters an escape stands for, where it stands for more than itself. */
const UNESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r" };

/** `raw` with each escape read: `\n` a line end, `\`` a backtick, `\\` a backslash. */
function unescape(raw: string): string {
  return raw.replace(/\\([\s\S])/g, (_, char: string) => UNESCAPES[char] ?? char);
}

// --- The checks ---------------------------------------------------------------------------------

describe("rule 2", () => {
  it("holds every label and command the route modules export", () => {
    expect(EXPORTED.length).toBeGreaterThan(0);
    expect(leftOut(EXPORTED, REFERENCE)).toEqual([]);
  });

  it("flags a string export it leaves out, and skips a non-string one", () => {
    const modules = [
      {
        MERGE_LABEL: "merge: run",
        MAX_CLASSIFICATION_LABELS: 5,
        PLAN_LABELS: { run: { name: "plan: run" } },
      },
    ];
    const names = [...exportedNames(modules, /_LABELS?$/), ...exportedNames(modules, /_COMMAND$/)];
    expect(names).toEqual(["merge: run", "plan: run"]);
    const withoutMerge: Reference = {
      ...REFERENCE,
      texts: new Set(TEXTS.filter((text) => text !== "merge: run")),
    };
    expect(leftOut(names, withoutMerge)).toEqual(["merge: run"]);
  });
});

/** The literal contents rule 1 reads in one source, as the scanner extracts them. */
function spansOf(source: string): string[] {
  return literals(source).map((literal) => literal.content);
}

describe("rule 1", () => {
  it("flags a command the reference does not hold", () => {
    const source = 'const line = "Run `/rerun` when done.";';
    expect(unknownNames(spansOf(source), REFERENCE)).toEqual(["/rerun"]);
  });

  it("flags one inside a one-line template, whose span's backticks are escaped", () => {
    const source = "const line = `Comment \\`/rerun\\` on ${issue}`;";
    expect(unknownNames(spansOf(source), REFERENCE)).toEqual(["/rerun"]);
  });

  it("flags a label the reference does not hold", () => {
    const source = 'const line = "A writer adds `plan: retry`.";';
    expect(unknownNames(spansOf(source), REFERENCE)).toEqual(["plan: retry"]);
  });

  it("flags a skill's text too, read whole", () => {
    const skill = "Add the `implement: later` label, or ask with `/rerun`.";
    expect(unknownNames([skillText(skill)], REFERENCE)).toEqual(["implement: later", "/rerun"]);
  });

  it("passes a label family, a text that only starts with one, and the sandbox path", () => {
    const source = [
      'const a = "Never choose a `plan:` or `implement:` label.";',
      'const b = "The answer is `implemented: false`.";',
      'const c = "The repository is cloned at `/workspace`.";',
      'const d = "A writer writes `/fix <text>` to ask for a round.";',
      'const e = "A writer writes `/review` to review again.";',
    ].join("\n");
    expect(unknownNames(spansOf(source), REFERENCE)).toEqual([]);
  });

  it("reads past an interpolation that holds a backtick or a template", () => {
    // An empty or nested interpolation must not shift the code spans after it.
    const nested = 'const a = `A ${f("a`b")} then \\`/rerun\\``;';
    expect(unknownNames(spansOf(nested), REFERENCE)).toEqual(["/rerun"]);
    const empty = 'const b = `${a ? `b${c}` : ""} and \\`plan: retry\\``;';
    expect(unknownNames(spansOf(empty), REFERENCE)).toEqual(["plan: retry"]);
  });

  it("leaves comments out of the scan", () => {
    expect(unknownNames(spansOf("// Run `/rerun` when done.\nconst a = 1;"), REFERENCE)).toEqual(
      [],
    );
    expect(unknownNames(spansOf("/**\n * Run `/rerun`.\n */\nconst a = 1;"), REFERENCE)).toEqual(
      [],
    );
  });
});

describe("rule 3", () => {
  it("flags a template literal that holds a label, in a code span or in prose", () => {
    expect(hardCoded("export const X = `Add \\`plan: run\\` to the issue`;", REFERENCE)).toEqual([
      "plan: run",
    ]);
    expect(hardCoded("const y = `The label plan: run is set by a writer.`;", REFERENCE)).toEqual([
      "plan: run",
    ]);
  });

  it("flags a command and the plan box", () => {
    expect(
      hardCoded("const z = `Write \\`/fix\\` with the request after it.`;", REFERENCE),
    ).toEqual(["/fix"]);
    expect(
      hardCoded("const box = `Tick **Plan the tasks with these answers.**`;", REFERENCE),
    ).toEqual([PLAN_BOX_TEXT]);
  });

  it("passes a text a `${…}` renders, a tag, and a skill path", () => {
    expect(
      hardCoded("const a = `Add \\`${PLAN_LABELS.run.name}\\` to the issue`;", REFERENCE),
    ).toEqual([]);
    // A word-bounded match, with only `/` as a word character, flagged both of these on main.
    const source = 'const tag = "</review>";\nimport { FIX_COMMAND } from "../fix-command.ts";';
    expect(hardCoded(source, REFERENCE)).toEqual([]);
    expect(hardCoded('const SKILL_PATH = ".agents/skills/review/SKILL.md";', REFERENCE)).toEqual(
      [],
    );
  });

  it("skips only an import's or an export's module path", () => {
    expect(hardCoded('import { a } from "./plan: run.ts";', REFERENCE)).toEqual([]);
    expect(hardCoded('export { a } from "./plan: run.ts";', REFERENCE)).toEqual([]);
    expect(hardCoded('const a = "./plan: run.ts";', REFERENCE)).toEqual(["plan: run"]);
  });

  it("reads the plan prompt's limits from their modules, never a typed number", () => {
    expect(PLAN_PROMPT).toContain('from "./board.ts"');
    expect(PLAN_PROMPT).toContain('from "../build/budget.ts"');
    expect(PLAN_PROMPT).toContain("${MAX_TASKS}");
    expect(PLAN_PROMPT).toContain("${MAX_QUESTIONS}");
    expect(PLAN_PROMPT).toContain("${STEP_BUDGETS.S}");
    expect(PLAN_PROMPT).toContain("${STEP_BUDGETS.M}");
    expect(PLAN_PROMPT).toContain("${STEP_BUDGETS.L}");
  });
});

describe("this repository's prompts and skills", () => {
  it("names only a command or a label the reference holds", () => {
    const found: string[] = [];
    for (const { agent, source } of PROMPTS) {
      for (const span of unknownNames(spansOf(source), REFERENCE)) {
        found.push(`${agent}/prompt.ts: ${span}`);
      }
    }
    for (const { agent, source } of SKILLS) {
      for (const span of unknownNames([skillText(source)], REFERENCE)) {
        found.push(`${agent} skill: ${span}`);
      }
    }
    expect(found).toEqual([]);
  });

  it("hard-codes no text the reference holds", () => {
    const found: string[] = [];
    for (const { agent, source } of PROMPTS) {
      for (const text of hardCoded(source, REFERENCE)) found.push(`${agent}/prompt.ts: ${text}`);
    }
    expect(found).toEqual([]);
  });

  it("reads every prompt and skill, so no empty source passes", () => {
    for (const { agent, source } of PROMPTS) {
      expect(spansOf(source).length, `${agent}/prompt.ts`).toBeGreaterThan(0);
    }
    const spans = SKILLS.flatMap(({ source }) => codeSpans(skillText(source)));
    expect(spans).toEqual(
      expect.arrayContaining([
        "implement: run",
        "plan: run",
        "plan: approved",
        "/fix",
        "/fix <text>",
        "merge: run",
      ]),
    );
  });
});
