/**
 * Text the agents wrote, made safe to post on GitHub. Agent-written text reaches GitHub only
 * through these helpers:
 *
 * - prose through `neutralize()`, or `agentMarkdown()` where relative links should resolve;
 * - paths and other code through `inlineCode()` or `fence()`;
 * - links to repository files through `blobLink()`.
 */

/** A zero-width space: it breaks GitHub's patterns without changing what readers see. */
const ZWSP = "\u200b";

/**
 * GitHub's closing keywords followed by an issue reference (`#12`, `GH-12`, `owner/repo#12`,
 * or an issue URL), with markdown emphasis or a link bracket in between.
 */
const CLOSING_KEYWORD =
  /(?<!\w)(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=[*_~]*:?[*_~]*\s+[[(*_~]*(?:#\d|gh-\d|[\w.-]+\/[\w.-]+#\d|https?:\/\/))/gi;

/**
 * Makes agent-written text safe to post:
 *
 * - `@name` does not notify anyone;
 * - `<!--` cannot open an HTML comment, which could forge the factory's markers or hide text;
 * - a closing keyword (`Closes #12`) cannot close an issue when a pull request merges.
 *
 * Code is left as written, so copying it, or committing a suggestion, picks up no zero-width
 * space: mentions and issue references do nothing in code. Only `<!--` is defused there too,
 * because the factory finds its markers in the raw text. Code is left alone only where GitHub
 * surely renders it as code (see `codeRanges()`); otherwise the whole text is defused.
 */
export function neutralize(text: string): string {
  text = lineFeeds(text);
  let out = "";
  let from = 0;
  for (const [start, end] of codeRanges(text) ?? []) {
    out += neutralizeProse(text.slice(from, start)) + text.slice(start, end);
    from = end;
  }
  out += neutralizeProse(text.slice(from));
  return defuseComments(out);
}

function neutralizeProse(text: string): string {
  return text
    .replaceAll(/@(?=[A-Za-z0-9])/g, `@${ZWSP}`)
    .replaceAll(CLOSING_KEYWORD, (keyword) => `${keyword[0]}${ZWSP}${keyword.slice(1)}`);
}

/**
 * `text` with every line ending as `\n`. GitHub also ends a line at a lone `\r`, which would
 * otherwise hide a line break from the code detection here.
 */
function lineFeeds(text: string): string {
  return text.replaceAll(/\r\n?/g, "\n");
}

function defuseComments(text: string): string {
  return text.replaceAll("<!--", `<${ZWSP}!--`);
}

/**
 * The code in `text`, as `[start, end)` ranges, or `null` when GitHub might render part of it as
 * prose. Taking prose for code would let a mention through, so this errs toward `null`:
 *
 * - a fenced code block counts only when it opens at column 0 of a line after the first. The
 *   first line follows the factory's own text (`- **Blocking** path: `), where it starts no
 *   line. An indented fence may sit in a list item that a later unindented line ends, along with
 *   the fence, while a column-0 fence always ends any list or block quote. It closes at the
 *   first line indented at most three spaces that is only a fence run at least as long;
 * - an inline code span must close on its own line and hold no `|`, which splits table cells;
 * - a backtick run that closes nothing, or follows a backslash, gives `null`. So does raw HTML
 *   (`<` before a letter, `/`, `!` or `?`), or a link destination, reference definition or
 *   autolink that could hold a backtick, since GitHub would pair the backtick runs differently.
 *
 * `text` must end its lines with `\n` only (see `lineFeeds()`).
 */
function codeRanges(text: string): [number, number][] | null {
  const ranges: [number, number][] = [];
  const lines: [number, number][] = [];
  for (let start = 0; ;) {
    const newline = text.indexOf("\n", start);
    lines.push([start, newline === -1 ? text.length : newline]);
    if (newline === -1) break;
    start = newline + 1;
  }
  for (let n = 0; n < lines.length; n++) {
    const [start, lineEnd] = lines[n];
    const fence = n > 0 && /^(`{3,}(?=[^`]*$)|~{3,})/.exec(text.slice(start, lineEnd));
    if (fence) {
      const run = fence[1];
      const close = new RegExp(`^ {0,3}${run[0]}{${run.length},}[ \\t]*$`);
      let m = n + 1;
      while (m < lines.length && !close.test(text.slice(...lines[m]))) m++;
      ranges.push([start, m < lines.length ? lines[m][1] : text.length]);
      n = m;
      continue;
    }
    for (let i = start; i < lineEnd;) {
      if (text[i] !== "`") {
        i++;
        continue;
      }
      if (text[i - 1] === "\\") return null;
      let ticks = 0;
      while (text[i + ticks] === "`") ticks++;
      const close = new RegExp(`(?<!\`)\`{${ticks}}(?!\`)`, "g");
      close.lastIndex = i + ticks;
      const closed = close.exec(text.slice(0, lineEnd));
      if (!closed || text.slice(i, closed.index).includes("|")) return null;
      ranges.push([i, closed.index + ticks]);
      i = closed.index + ticks;
    }
  }

  const inProse = (index: number) => !ranges.some(([start, end]) => start <= index && index < end);
  let prose = "";
  let from = 0;
  for (const [start, end] of ranges) {
    prose += `${text.slice(from, start)}\0`;
    from = end;
  }
  prose += text.slice(from);
  if (/<[A-Za-z/!?]/.test(prose)) return null;
  if (ranges.length > 0 && prose.includes("]:")) return null;
  for (const match of text.matchAll(/\]\(/g)) {
    if (!inProse(match.index)) continue;
    let depth = 1;
    for (let i = match.index + 2; depth > 0; i++) {
      if (i === text.length || /[`"'<\\]/.test(text[i])) return null;
      if (text[i] === "(") depth++;
      if (text[i] === ")") depth--;
    }
  }
  // A GFM autolink runs to the next space or `<`, over backticks too.
  for (const match of text.matchAll(/:\/\/|www\./gi)) {
    if (inProse(match.index) && /^[^\s<]*`/.test(text.slice(match.index))) return null;
  }
  return ranges;
}

/**
 * Agent-written markdown as posted on `repo`: relative repository links made absolute at `sha`
 * (see `absolutize()`), then `neutralize()`d. In that order, `neutralize()` meets the `@` of a
 * relative `packages/@scope/x` already percent-encoded, and cannot break the link.
 */
export function agentMarkdown(text: string, repo: string, sha: string): string {
  return neutralize(absolutize(text, repo, sha));
}

/**
 * Rewrites relative link targets in agent-written markdown to absolute `blob` URLs in `repo`
 * at `sha`. GitHub resolves a relative target against the page the text is posted on, so
 * `[Run an agent workflow](.github/workflows/run.yml)` in an issue comment points at
 * `.../issues/.github/workflows/run.yml`, which is a 404. Targets that already resolve the
 * same way wherever the text is posted — URLs, anchors, `<>` destinations — are left alone,
 * and so is code: inside inline code and fenced code blocks `](...)` is not a link target.
 */
export function absolutize(text: string, repo: string, sha: string): string {
  let out = "";
  let prose = "";
  const flush = () => {
    out += prose.replaceAll(
      /\]\(([^)\s]+)\)/g,
      (_, target: string) => `](${absolute(target, repo, sha)})`,
    );
    prose = "";
  };
  for (let i = 0; i < text.length;) {
    const end = codeEnd(text, i);
    if (end === i) {
      prose += text[i++];
    } else {
      flush();
      out += text.slice(i, end);
      i = end;
    }
  }
  flush();
  return out;
}

/**
 * The end of the code that starts at `i`, or `i` itself when no code starts there. A fenced
 * code block opens with a line-start backtick run of three or more and closes at a later
 * line that is only a run at least as long; an unterminated fence runs to the end of `text`.
 * An inline code span opens with a backtick run and closes with the next run of the same
 * length; a run that closes nothing is plain text, and the prose resumes after it.
 */
function codeEnd(text: string, i: number): number {
  if (text[i] !== "`") return i;
  const fence =
    (i === 0 || text[i - 1] === "\n") && /^ {0,3}(`{3,})[^\n`]*(?:\n|$)/.exec(text.slice(i));
  if (fence) {
    const from = i + fence[0].length;
    const close = new RegExp(`^ {0,3}\`{${fence[1].length},}[ \\t]*$`, "gm").exec(text.slice(from));
    return close ? from + close.index + close[0].length : text.length;
  }
  let ticks = 0;
  while (text[i + ticks] === "`") ticks++;
  for (let j = text.indexOf("`", i + ticks); j !== -1; j = text.indexOf("`", j + 1)) {
    let run = j;
    while (text[run] === "`") run++;
    if (run - j === ticks) return run;
    j = run;
  }
  return i + ticks;
}

/**
 * The absolute URL for a link target, or `target` unchanged if it is not a relative path. Its
 * `@` is percent-encoded, so `neutralize()` leaves the URL intact.
 */
function absolute(target: string, repo: string, sha: string): string {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|<)/i.test(target)) return target;
  const path = encodeURI(repoPath(target).toWellFormed()).replaceAll("@", "%40");
  return `https://github.com/${repo}/blob/${sha}/${path}`;
}

/** `path` relative to the repository root: without leading `./` or `/`. */
export function repoPath(path: string): string {
  return path.replace(/^(?:\.?\/)+/, "");
}

/**
 * Inline code around `text` on one line, with every other character shown as written. Its
 * backtick fence is longer than any run in `text`, so `text` cannot close the span. Its line
 * breaks become spaces, so it cannot end the paragraph and start a block of its own. Only
 * `<!--` is defused, as in `neutralize()`: mentions and issue references do nothing in code.
 */
export function inlineCode(text: string): string {
  // No code span is empty, so empty text gets a space, which a span of spaces keeps.
  const flat = defuseComments(text.replaceAll(/\r\n?|\n/g, " ")) || " ";
  const ticks = "`".repeat(longestRun(flat) + 1);
  // GitHub strips one space from each end when both ends have one, and a backtick at an end
  // would join the fence, so pad with a space then.
  const pad = /^`|`$|^ .*[^ ].* $/.test(flat) ? " " : "";
  return `${ticks}${pad}${flat}${pad}${ticks}`;
}

/** The length of the longest backtick run in `text`. */
function longestRun(text: string): number {
  return Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
}

/**
 * A link to `path` (at `line`, if positive) in `repo` at `sha`, labeled with the path as inline
 * code. Each path segment is percent-encoded, `(`, `)` and `@` included, so a path such as
 * `x)@org/team` cannot end the link target early and leave a mention behind it. A path with a
 * `.` or `..` segment gets the label alone: browsers resolve those segments even when they are
 * percent-encoded, so `../../evil/repo` would link out of the repository under a label that
 * looks like a file in it.
 */
export function blobLink(repo: string, sha: string, path: string, line = 0): string {
  const clean = repoPath(path).toWellFormed();
  const label = inlineCode(line > 0 ? `${clean}:${line}` : clean);
  const segments = clean.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return label;
  const encoded = segments
    .map((segment) =>
      encodeURIComponent(segment).replaceAll(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
  const anchor = line > 0 ? `#L${line}` : "";
  return `[${label}](https://github.com/${repo}/blob/${sha}/${encoded}${anchor})`;
}

/**
 * A code block around `text` that `text` cannot close, whatever backticks it contains. Like
 * `inlineCode()`, it defuses only `<!--`.
 */
export function fence(text: string, lang = ""): string {
  const ticks = "`".repeat(Math.max(3, longestRun(text) + 1));
  return `${ticks}${lang}\n${defuseComments(text.trimEnd())}\n${ticks}`;
}
