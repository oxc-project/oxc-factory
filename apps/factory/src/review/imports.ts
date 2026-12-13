/**
 * The import check: a planned task whose policy denies paths (`auto_merge_except["planned-task"]`)
 * may not add an `import` or `export … from` of a module the deny-list names. The allow list
 * decides which files may change; this check decides what those files may import, so a task that
 * may change a test cannot reach the code it tests through a new import.
 *
 * Pure: the review workflow reads each checked file's text at the reviewed head and at the base
 * commit through the contents API (`fileAt`) and passes it in (`ImportEvidence`), so this module
 * only diffs, parses and resolves. It fails closed: a dynamic `import()`, a statement it cannot
 * parse, a specifier it cannot resolve and a file it could not read all refuse the merge, and so
 * does evidence it was not given. It only ever adds a refusal: the person who merges the gate
 * still decides.
 */
import { inlineCode } from "../markdown.ts";
import type { RepoPolicy } from "../policy.ts";
import { autoMergeAllows, autoMergeExcept } from "../protected.ts";
import type { ChangedFile } from "./merge.ts";
import type { MergeDecision } from "./report.ts";

/**
 * The extensions TypeScript and Vite resolve a specifier to, `.d.ts` first so a declaration wins
 * over the `.ts` its name also ends with.
 */
const MODULE_EXTENSIONS = [
  ".d.ts",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
];

/**
 * A changed file as the import check reads it: the `ChangedFile` fields, and its text on each
 * side. `head` is null when the factory did not read the file or could not; `base` is null too
 * when the base commit has no such file, an added file, whose every line the diff adds.
 */
export interface CheckedFile extends ChangedFile {
  head: string | null;
  base: string | null;
}

/**
 * What the import check reads: every file the pull request changes, and, for the files it checks
 * (`importCheckedFiles()`), their text at the reviewed head and at the base commit. The check is
 * given null when the factory could not gather this at all, which refuses the merge while the
 * deny-list is non-empty.
 */
export interface ImportEvidence {
  changed: readonly CheckedFile[];
}

/**
 * The changed files the import check reads: the ones `auto_merge` admits (a path outside the
 * allow list is refused before imports are read) whose diff adds lines — added, modified or
 * renamed with a change, never a pure removal, which imports nothing.
 */
export function importCheckedFiles(
  policy: RepoPolicy,
  files: readonly ChangedFile[],
): ChangedFile[] {
  const allows = autoMergeAllows(policy, "planned-task");
  return files.filter((file) => file.additions > 0 && allows({ path: file.path, link: false }));
}

/**
 * Why the import check refuses a planned task's merge, or null when it allows it. `policy` is the
 * base commit's policy, which the merge gate has already found valid; `evidence` is what the
 * workflow read for the files `importCheckedFiles()` names, at the reviewed head and at the base
 * commit it merges into.
 *
 * It refuses a file it could not read (not `final`: another run may read it), a file that adds an
 * `import`/`export … from` of a specifier that resolves to a path the deny-list matches, and,
 * failing closed, a dynamic `import()`, a statement it cannot parse and a relative specifier it
 * cannot resolve (all `final`: the change itself is what the check cannot read).
 */
export function importsDenied(
  policy: RepoPolicy,
  evidence: ImportEvidence | null,
): MergeDecision | null {
  // No deny-list: nothing to check, so no file is read and nothing is refused.
  if (policy.auto_merge_except["planned-task"].length === 0) return null;
  if (evidence === null) {
    return {
      merge: false,
      reason:
        'the factory could not read the files this planned task changes, so it cannot check what they import against auto_merge_except["planned-task"]',
    };
  }
  const checked = importCheckedFiles(policy, evidence.changed);
  if (checked.length === 0) return null;
  const texts = new Map(evidence.changed.map((file) => [file.path, file] as const));
  const denies = autoMergeExcept(policy);

  const unreadable: string[] = [];
  const denied: { file: string; specifier: string; path: string }[] = [];
  const dynamic: string[] = [];
  const unparseable: { file: string; line: number }[] = [];
  const unresolvable: { file: string; specifier: string }[] = [];
  for (const file of checked) {
    const head = texts.get(file.path)?.head ?? null;
    if (head === null) {
      unreadable.push(file.path);
      continue;
    }
    const added = addedLines(texts.get(file.path)?.base ?? null, head);
    if (added.size === 0) continue;
    for (const found of statements(head)) {
      if (!addedIn(found, added)) continue;
      if (found.kind === "dynamic") {
        dynamic.push(file.path);
        continue;
      }
      if (found.kind === "unparseable") {
        unparseable.push({ file: file.path, line: found.from });
        continue;
      }
      const resolved = resolve(file.path, found.specifier);
      if (resolved.kind === "bare") continue;
      if (resolved.kind === "unresolvable") {
        unresolvable.push({ file: file.path, specifier: found.specifier });
        continue;
      }
      const match = resolved.candidates.find((path) => denies({ path, link: false }));
      if (match) denied.push({ file: file.path, specifier: found.specifier, path: match });
    }
  }

  if (unreadable.length > 0) {
    return {
      merge: false,
      reason: `the factory could not read ${listPaths(unreadable)} at the reviewed commit, so it cannot check what they import against auto_merge_except["planned-task"]`,
    };
  }
  if (denied.length > 0) {
    const files = denied.map((one) => one.file);
    const paths = denied.map((one) => one.path);
    return {
      merge: false,
      reason: `this planned task adds an import of ${listPaths(paths)} in ${listPaths(files)}, which the repository's policy lists under auto_merge_except["planned-task"], so a person must merge this pull request`,
      final: true,
    };
  }
  if (dynamic.length > 0) {
    return {
      merge: false,
      reason: `this planned task adds a dynamic ${inlineCode("import()", { comment: true })} in ${listPaths(dynamic)}, so the factory cannot tell what it imports, and a person must merge this pull request`,
      final: true,
    };
  }
  if (unparseable.length > 0) {
    const first = unparseable[0]!;
    return {
      merge: false,
      reason: `this planned task adds a statement at line ${first.line} of ${inlineCode(first.file, { comment: true })} that the factory cannot parse, so it cannot check what that statement imports, and a person must merge this pull request`,
      final: true,
    };
  }
  if (unresolvable.length > 0) {
    const first = unresolvable[0]!;
    return {
      merge: false,
      reason: `${inlineCode(first.file, { comment: true })} imports ${inlineCode(first.specifier, { comment: true })}, which the factory cannot resolve to a path in the repository, so it cannot check that import against auto_merge_except["planned-task"], and a person must merge this pull request`,
      final: true,
    };
  }
  return null;
}

/** `paths` as inline code, the first five, as `report.ts`'s `listPaths()` names a refusal's. */
function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).map((path) => inlineCode(path, { comment: true }));
  return paths.length > 5 ? `${shown.join(", ")} and ${paths.length - 5} more` : shown.join(", ");
}

/** Whether any line of the statement `found` is one the diff adds. */
function addedIn(found: Statement, added: ReadonlySet<number>): boolean {
  for (let line = found.from; line <= found.to; line++) {
    if (added.has(line)) return true;
  }
  return false;
}

/** The 1-based numbers of the lines of `head` that `base` does not have, in order. */
export function addedLines(base: string | null, head: string): Set<number> {
  const before = base === null ? [] : base.split("\n");
  const after = head.split("\n");
  const added = new Set<number>();
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const changedBefore = before.slice(start, endBefore);
  const changedAfter = after.slice(start, endAfter);
  // A change too large to diff cheaply counts as adding every line of it, which checks more
  // statements, never fewer.
  if (changedBefore.length === 0 || changedBefore.length * changedAfter.length > DIFF_CELLS) {
    for (let i = 0; i < changedAfter.length; i++) added.add(start + i + 1);
    return added;
  }
  const width = changedAfter.length + 1;
  const table = new Uint32Array((changedBefore.length + 1) * width);
  for (let i = changedBefore.length - 1; i >= 0; i--) {
    for (let j = changedAfter.length - 1; j >= 0; j--) {
      table[i * width + j] =
        changedBefore[i] === changedAfter[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < changedBefore.length && j < changedAfter.length) {
    if (changedBefore[i] === changedAfter[j]) {
      i++;
      j++;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      i++;
    } else {
      added.add(start + j + 1);
      j++;
    }
  }
  for (; j < changedAfter.length; j++) added.add(start + j + 1);
  return added;
}

/**
 * The extensions TypeScript also resolves a specifier written with another extension to: it maps
 * `./x.js` to `x.ts`, `x.tsx` and `x.d.ts`, so the code a task imports may sit in the `.ts` file
 * while the specifier names the `.js` file the build writes.
 */
const SUBSTITUTIONS: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx", ".d.ts", ".jsx"],
  ".jsx": [".tsx", ".d.ts"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"],
};

/** How many line pairs `addedLines()` diffs before it counts a change as all added. */
const DIFF_CELLS = 250_000;

/** A statement the diff adds, and what it names: a module, a dynamic import, or nothing readable. */
interface Statement {
  kind: "specifier" | "dynamic" | "unparseable";
  /** What a `specifier` statement names. */
  specifier: string;
  /** The statement's first and last line, so a diff that adds any of them adds the statement. */
  from: number;
  to: number;
}

/**
 * The `import` and `export … from` statements of `text`, whole statements rather than lines, so a
 * multi-line import is read as one. A dynamic `import()` counts wherever it appears, in a
 * statement of its own or inside an expression, but not a method that happens to be named
 * `import`: `registry.import("./x")` imports nothing.
 */
export function statements(text: string): Statement[] {
  const tokens = tokenize(text);
  const found: Statement[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== "ident") continue;
    if (token.text === "import") {
      const next = tokens[i + 1];
      // `import.meta` names no module.
      if (next?.kind === "punct" && next.text === ".") continue;
      if (next?.kind === "punct" && next.text === "(") {
        // A property access, `registry.import(…)` or `registry?.import(…)`, names no module.
        const previous = tokens[i - 1];
        if (previous?.kind === "punct" && previous.text === ".") continue;
        const close = matching(tokens, i + 1);
        found.push({ kind: "dynamic", specifier: "", from: token.line, to: tokens[close]!.line });
        continue;
      }
      if (!startsStatement(tokens, i)) continue;
      found.push(importStatement(tokens, i));
    } else if (token.text === "export" && startsStatement(tokens, i)) {
      const statement = exportStatement(tokens, i);
      if (statement) found.push(statement);
    }
  }
  return found;
}

/**
 * Whether the token at `index` can begin a statement: nothing before it, a `;` or `}`, or a line
 * break since the token before it.
 */
function startsStatement(tokens: readonly Token[], index: number): boolean {
  const previous = tokens[index - 1];
  if (!previous) return true;
  if (previous.kind === "punct" && (previous.text === ";" || previous.text === "}")) return true;
  return previous.line < tokens[index]!.line;
}

/** The index of the token that closes the bracket at `open`, or of the last token. */
function matching(tokens: readonly Token[], open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const pair = tokens[open]!;
  const close = pairs[pair.text]!;
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== "punct") continue;
    if (token.text === pair.text) depth++;
    else if (token.text === close && --depth === 0) return i;
  }
  return tokens.length - 1;
}

/** The tokens after which a line break does not end a statement. */
const CONTINUES = new Set([
  "import",
  "export",
  "from",
  "as",
  "type",
  "default",
  "{",
  "}",
  ",",
  "*",
  "(",
  "=",
  ".",
  "require",
]);

/** The index after the last token of the statement that starts at `start`. */
function statementEnd(tokens: readonly Token[], start: number): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "punct") {
      if (token.text === "{" || token.text === "(" || token.text === "[") depth++;
      else if (token.text === "}" || token.text === ")" || token.text === "]") depth--;
      else if (token.text === ";" && depth <= 0) return i;
    }
    const next = tokens[i + 1];
    if (!next) return tokens.length;
    if (depth <= 0 && next.line > token.line && !CONTINUES.has(token.text)) return i + 1;
    if (
      depth <= 0 &&
      next.kind === "ident" &&
      (next.text === "import" || next.text === "export") &&
      startsStatement(tokens, i + 1)
    ) {
      return i + 1;
    }
  }
  return tokens.length;
}

/** The `import` statement at `start`: what it imports, or why the factory cannot read it. */
function importStatement(tokens: readonly Token[], start: number): Statement {
  const line = tokens[start]!.line;
  const end = statementEnd(tokens, start);
  const last = tokens[Math.max(start, end - 1)]!.line;
  const fail: Statement = { kind: "unparseable", specifier: "", from: line, to: last };
  // `import x = require("./x")`, TypeScript's CommonJS import.
  if (tokens[start + 1]?.kind === "ident" && tokens[start + 2]?.text === "=") {
    const specifier = tokens[start + 5];
    if (
      tokens[start + 3]?.text === "require" &&
      tokens[start + 4]?.text === "(" &&
      specifier?.kind === "string" &&
      !specifier.broken &&
      tokens[start + 6]?.text === ")"
    ) {
      return { kind: "specifier", specifier: specifier.text, from: line, to: last };
    }
    return fail;
  }
  // `import "./x"`: a side-effect import, whose own string is what it names.
  const first = tokens[start + 1];
  if (first?.kind === "string") {
    return first.broken ? fail : { kind: "specifier", specifier: first.text, from: line, to: last };
  }
  const clause = fromClause(tokens, start + 1, end);
  if (clause.kind !== "specifier") return fail;
  return { kind: "specifier", specifier: clause.specifier, from: line, to: last };
}

/** `export … from` statements name a module; the others name none, and are not checked. */
function exportStatement(tokens: readonly Token[], start: number): Statement | null {
  const next = tokens[start + 1];
  // `export default`, `export const`, `export function`, … never name a module.
  if (!next || (next.kind === "ident" && NOT_FROM_EXPORT.has(next.text))) return null;
  if (next.kind === "punct" && (next.text === "=" || next.text === "(")) return null;
  const end = statementEnd(tokens, start);
  const last = tokens[Math.max(start, end - 1)]!.line;
  const clause = fromClause(tokens, start + 1, end);
  if (clause.kind === "none") return null;
  if (clause.kind === "unreadable") {
    return { kind: "unparseable", specifier: "", from: tokens[start]!.line, to: last };
  }
  return { kind: "specifier", specifier: clause.specifier, from: tokens[start]!.line, to: last };
}

/** Exports that never have a `from` clause. */
const NOT_FROM_EXPORT = new Set([
  "default",
  "const",
  "let",
  "var",
  "function",
  "class",
  "async",
  "enum",
  "namespace",
  "abstract",
  "declare",
  "interface",
]);

/** The module a statement names: what follows its `from`, none, or a `from` nothing can follow. */
type FromClause =
  | { kind: "specifier"; specifier: string }
  | { kind: "none" }
  | { kind: "unreadable" };

/**
 * The module a statement between the tokens `from` (inclusive) and `to` (exclusive) names: the
 * string after a `from` outside any brackets, `none` when it has none, or `unreadable` when
 * `from` is not followed by a string, which no JavaScript the factory could read has.
 */
function fromClause(tokens: readonly Token[], from: number, to: number): FromClause {
  let depth = 0;
  for (let i = from; i < to; i++) {
    const token = tokens[i]!;
    if (token.kind === "punct") {
      if (token.text === "{" || token.text === "(" || token.text === "[") depth++;
      else if (token.text === "}" || token.text === ")" || token.text === "]") depth--;
      continue;
    }
    if (depth !== 0 || token.kind !== "ident" || token.text !== "from") continue;
    const next = tokens[i + 1];
    return next?.kind === "string" && !next.broken
      ? { kind: "specifier", specifier: next.text }
      : { kind: "unreadable" };
  }
  return { kind: "none" };
}

/** A token of `text`: an identifier, a string literal's value, or one punctuation mark. */
interface Token {
  kind: "ident" | "string" | "punct";
  text: string;
  /** The 1-based line the token starts on. */
  line: number;
  /**
   * A string literal the factory could not read as JavaScript reads it: an escape it cannot
   * decode, or a literal that never closes. `text` is then not what the string names.
   */
  broken?: boolean;
}

/** The escape sequences JavaScript reads as one fixed character. */
const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  v: "\v",
};

/** Whether `text` is one or more hexadecimal digits, as `\x` and `\u` need. */
function isHex(text: string): boolean {
  return /^[0-9A-Fa-f]+$/.test(text);
}

/**
 * The escape sequence that starts at `start` (a backslash) in `text`: the character JavaScript
 * reads it as, and how many characters it spans. `null` when JavaScript cannot spell it, or reads
 * it only in a script that is not a module, so the string's value is not known.
 *
 * It decodes every escape a module may carry, because a specifier's value decides which path it
 * names: `"./repo\u0072t.ts"` names `./report.ts`, and a reader that kept the backslash would miss
 * that.
 */
function readEscape(text: string, start: number): { value: string; length: number } | null {
  const next = text[start + 1];
  if (next === undefined) return null;
  const simple = SIMPLE_ESCAPES[next];
  if (simple !== undefined) return { value: simple, length: 2 };
  switch (next) {
    // `\0` is the null character, but `\0` before a digit is a legacy octal escape, which a
    // module may not carry.
    case "0":
      return /[0-9]/.test(text[start + 2] ?? "") ? null : { value: "\0", length: 2 };
    // A line continuation: the backslash and the line break name nothing.
    case "\n":
      return { value: "", length: 2 };
    case "\r":
      return { value: "", length: text[start + 2] === "\n" ? 3 : 2 };
    case "x": {
      const hex = text.slice(start + 2, start + 4);
      return isHex(hex) && hex.length === 2
        ? { value: String.fromCodePoint(Number.parseInt(hex, 16)), length: 4 }
        : null;
    }
    case "u": {
      if (text[start + 2] === "{") {
        const close = text.indexOf("}", start + 3);
        if (close < 0) return null;
        const hex = text.slice(start + 3, close);
        if (!isHex(hex) || hex.length > 6) return null;
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff) return null;
        return { value: String.fromCodePoint(code), length: close - start + 1 };
      }
      const hex = text.slice(start + 2, start + 6);
      return isHex(hex) && hex.length === 4
        ? { value: String.fromCodePoint(Number.parseInt(hex, 16)), length: 6 }
        : null;
    }
    default:
      // `\1` to `\9` are legacy octal or decimal escapes, which a module may not carry. Every
      // other escaped character stands for itself: `\'` is `'`, and `\q` is `q`.
      return /[1-9]/.test(next) ? null : { value: next, length: 2 };
  }
}

/** The tokens after which a `/` starts a regular expression rather than a division. */
const REGEX_AFTER_PUNCT = new Set([
  "(",
  "[",
  "{",
  "}",
  ",",
  ";",
  ":",
  "=",
  "!",
  "&",
  "|",
  "?",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
  "~",
  "^",
]);

/** The words after which a `/` starts a regular expression rather than a division. */
const REGEX_AFTER_WORD = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

/**
 * Whether the `/` after `tokens` starts a regular expression rather than divides. JavaScript's
 * grammar decides this by what comes before, and so does this: after an operator, an opening
 * bracket or a word like `return` a `/` starts a literal, and after a name, a string, a number or
 * a closing bracket it divides.
 */
function startsRegex(tokens: readonly Token[]): boolean {
  const previous = tokens[tokens.length - 1];
  if (!previous) return true;
  if (previous.kind === "punct") return REGEX_AFTER_PUNCT.has(previous.text);
  if (previous.kind === "ident") return REGEX_AFTER_WORD.has(previous.text);
  return false;
}

/**
 * The index just after the regular expression literal that starts at `start`, or null when the
 * literal does not close on its line, and the `/` divides after all. A literal's own `/` inside a
 * `[…]` class, or escaped, does not close it.
 */
function regexEnd(text: string, start: number): number | null {
  let inClass = false;
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\n") return null;
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return i + 1;
  }
  return null;
}

/** How many line breaks of the source the `length` characters of `text` from `start` span. */
function sourceBreaks(text: string, start: number, length: number): number {
  let breaks = 0;
  for (let i = start; i < Math.min(text.length, start + length); i++) {
    if (text[i] === "\n") breaks++;
  }
  return breaks;
}

/**
 * `text` as tokens, comments, template literals and regular expression literals skipped, so an
 * `import` in a comment, a template or a regex is no statement, and a quote inside a regex does not
 * swallow the statements after it.
 */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (char === "/" && startsRegex(tokens)) {
      const end = regexEnd(text, i);
      if (end !== null) {
        tokens.push({ kind: "punct", text: "regex", line });
        i = end;
        continue;
      }
    }
    if (char === '"' || char === "'") {
      const start = line;
      i++;
      let value = "";
      let broken = false;
      while (i < text.length && text[i] !== char) {
        if (text[i] === "\\") {
          const escape = readEscape(text, i);
          if (escape === null) {
            // The string's value is unknown, so the check refuses rather than guesses.
            broken = true;
            line += sourceBreaks(text, i, 2);
            i += 2;
            continue;
          }
          // Lines are the source's: a line continuation spans a line break and names nothing,
          // and a `\n` escape names a line break and spans none.
          line += sourceBreaks(text, i, escape.length);
          value += escape.value;
          i += escape.length;
          continue;
        }
        if (text[i] === "\n") line++;
        value += text[i];
        i++;
      }
      // A literal that never closes is not the string JavaScript would read.
      if (i >= text.length) broken = true;
      i++;
      tokens.push({
        kind: "string",
        text: value,
        line: start,
        ...(broken ? { broken: true } : {}),
      });
      continue;
    }
    if (char === "`") {
      const start = line;
      i++;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "\\") {
          // An escape skips the character after the backslash, a line continuation's break too.
          line += sourceBreaks(text, i, 2);
          i++;
        } else if (text[i] === "\n") line++;
        i++;
      }
      i++;
      tokens.push({ kind: "punct", text: "`", line: start });
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = i + 1;
      while (end < text.length && /[\w$]/.test(text[end]!)) end++;
      tokens.push({ kind: "ident", text: text.slice(i, end), line });
      i = end;
      continue;
    }
    if (/[0-9]/.test(char)) {
      let end = i + 1;
      while (end < text.length && /[\w.]/.test(text[end]!)) end++;
      tokens.push({ kind: "punct", text: text.slice(i, end), line });
      i = end;
      continue;
    }
    tokens.push({ kind: "punct", text: char, line });
    i++;
  }
  return tokens;
}

/**
 * What a specifier names: a package or an alias (`bare`, which matches no path in the repository),
 * a path relative to the importing file (`relative`, with every path TypeScript may resolve it
 * to), or nothing the factory can resolve inside the repository.
 */
export type Resolution =
  | { kind: "bare" }
  | { kind: "unresolvable" }
  | { kind: "relative"; candidates: string[] };

/**
 * The paths `specifier` in `importer` may name, by TypeScript's rules: `./x` is `x.ts`, `x.tsx`,
 * `x/index.ts` and so on beside the importing file, `../x` one directory up, and `/x` from the
 * repository's root. A bare specifier names a package, not a path. A relative one that climbs out
 * of the repository, or names nothing at all, cannot be resolved.
 */
export function resolve(importer: string, raw: string): Resolution {
  // Vite's queries (`?raw`, `?inline`) and a fragment name the file without them.
  const specifier = raw.replace(/[?#][\s\S]*$/, "");
  if (specifier === "") return { kind: "unresolvable" };
  const absolute = specifier.startsWith("/");
  if (!absolute && !specifier.startsWith(".")) return { kind: "bare" };
  const segments = absolute ? [] : importer.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return { kind: "unresolvable" };
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return { kind: "unresolvable" };
  const path = segments.join("/");
  const written = MODULE_EXTENSIONS.find((extension) => path.endsWith(extension));
  if (written === undefined) {
    return {
      kind: "relative",
      candidates: [
        path,
        ...MODULE_EXTENSIONS.map((extension) => path + extension),
        ...MODULE_EXTENSIONS.map((extension) => `${path}/index${extension}`),
      ],
    };
  }
  const stem = path.slice(0, -written.length);
  const substituted = (SUBSTITUTIONS[written] ?? []).map((extension) => stem + extension);
  return { kind: "relative", candidates: [path, ...substituted] };
}
