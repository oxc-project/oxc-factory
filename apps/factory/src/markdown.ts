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
 * GitHub's closing keywords as whole words, whatever follows them. GitHub accepts many forms
 * of issue reference after a keyword (`#12`, `GH-12`, `owner/repo#12`, URLs bare or in `<>`,
 * escaped or quoted), so the keyword itself is defused rather than the reference. A keyword
 * inside a longer word (`prefix`, `fixture`, `enclosed`) is left alone; `_` counts as a word
 * boundary, so `__Fixes__` is defused too. Only an ASCII letter or digit before the keyword
 * keeps it: whether GitHub treats `éfixes #7` as a keyword is unknown, so it is defused.
 */
const CLOSING_KEYWORD =
  /(?<![A-Za-z0-9])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?![\p{L}\p{N}])/giu;

/**
 * A conventional-commit `fix` header at the start of a title (`fix: crash`, `fix(scope)!: keep`)
 * whose scope is a plain name (`[\w./-]`, so no `#7`) and whose description starts with a plain
 * word. A reference cannot follow the keyword there, and the header is a pull request title's
 * and its squash commit's type, so it stays literal.
 */
const CONVENTIONAL_FIX = /^fix(?:\([\w./-]*\))?!?: \p{L}+(?=\s|$)/u;

/**
 * Makes agent-written text safe to post:
 *
 * - `@name` does not notify anyone;
 * - `<!--` cannot open an HTML comment, which could forge the factory's markers or hide text;
 * - a closing keyword (`Closes #12`, `fixes <https://github.com/o/r/issues/7>`) cannot close an
 *   issue when a pull request merges: every one gets a zero-width space, whatever follows it,
 *   except a title's conventional-commit `fix` type (see `CONVENTIONAL_FIX`).
 */
export function neutralize(text: string): string {
  return text
    .replaceAll(/@(?=[A-Za-z0-9])/g, `@${ZWSP}`)
    .replaceAll("<!--", `<${ZWSP}!--`)
    .replaceAll(CLOSING_KEYWORD, (keyword, offset: number, whole: string) =>
      offset === 0 && CONVENTIONAL_FIX.test(whole)
        ? keyword
        : `${keyword[0]}${ZWSP}${keyword.slice(1)}`,
    );
}

/**
 * Agent-written markdown as posted on `repo`: `neutralize()`d, with relative repository links
 * made absolute at `sha` (see `absolutize()`).
 */
export function agentMarkdown(text: string, repo: string, sha: string): string {
  return absolutize(neutralize(text), repo, sha);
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

/** The absolute URL for a link target, or `target` unchanged if it is not a relative path. */
function absolute(target: string, repo: string, sha: string): string {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|<)/i.test(target)) return target;
  return `https://github.com/${repo}/blob/${sha}/${encodeURI(target.replace(/^(?:\.?\/)+/, ""))}`;
}

/**
 * Inline code around `text` on one line. It loses its backticks, so it cannot close the span,
 * and its line breaks, so it cannot end the paragraph and start a block of its own.
 */
export function inlineCode(text: string): string {
  return `\`${text.replaceAll("`", "").replaceAll(/\s+/g, " ")}\``;
}

/**
 * A link to `path` (at `line`, if positive) in `repo` at `sha`, labeled with the path as inline
 * code. Each path segment is percent-encoded, `(`, `)` and `@` included, so a path such as
 * `x)@org/team` cannot end the link target early and leave a mention behind it.
 */
export function blobLink(repo: string, sha: string, path: string, line = 0): string {
  const clean = path.replace(/^(?:\.?\/)+/, "");
  const encoded = clean
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replaceAll(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
  const anchor = line > 0 ? `#L${line}` : "";
  const label = line > 0 ? `${clean}:${line}` : clean;
  return `[${inlineCode(label)}](https://github.com/${repo}/blob/${sha}/${encoded}${anchor})`;
}

/** A code block around `text` that `text` cannot close, whatever backticks it contains. */
export function fence(text: string, lang = ""): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${lang}\n${text.trimEnd()}\n${ticks}`;
}
