/**
 * Text the agents wrote, made safe to post on GitHub. Agent-written text reaches GitHub only
 * through these helpers:
 *
 * - prose through `neutralize()`, or `agentMarkdown()` where relative links should resolve, with
 *   `{ comment: true }` for a comment or review;
 * - a pull request title through `neutralizeTitle()`, or `neutralizeAfterKeyword()` for the
 *   subject of a title the factory builds as `fix: ${subject}`;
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
 * keeps it (`neutralize()` checks that without the `i` flag, under which `[A-Za-z]` would
 * also match `ſ` and `K`): whether GitHub treats `éfixes #7` as a keyword is unknown, so it
 * is defused. The `ﬁ` ligature counts as `fi`, which the `i` flag does not fold. Other
 * compatibility forms (fullwidth `ｆｉｘｅｓ`, mathematical letters) are not matched: whether
 * GitHub folds them is unknown.
 */
const CLOSING_KEYWORD = /(?:close[sd]?|(?:fi|\ufb01)x(?:e[sd])?|resolve[sd]?)(?![\p{L}\p{N}])/giu;
const ASCII_WORD_CHAR = /[A-Za-z0-9]/;

/**
 * What may follow a closing keyword inside a URL, a domain or a path (`fix.rs`, `src/fix/a.ts`,
 * `?q=fixed+x`, `fix-up`): one of `.` `/` `-` `?` `=` `+` `%` `_`, then an ASCII letter or
 * digit. GitHub closes an issue only when whitespace, or a colon and whitespace, follows the
 * keyword, and none of these characters can turn into either: none of them starts an entity,
 * an escape, a tag or a link, and `_` before a letter or digit cannot end emphasis. So such a
 * keyword is left alone, in code and prose alike, and the URL keeps working.
 */
const IN_TOKEN = /^[./?=+%_-][A-Za-z0-9]/;

/**
 * What may come right before a closing keyword that ends a URL's path segment, query value or
 * anchor (`src/fix)`, `?state=closed&x=1`, `README.md#fixes)`, `<https://x.com/a/fixes>`).
 */
const TOKEN_BEFORE_END = /[/?=#.]/;

/**
 * Whether the closing keyword at `[start, end)` of `text` ends a URL's path segment, query value
 * or anchor, so it cannot close an issue (see `TOKEN_BEFORE_END`). After it may come:
 *
 * - the end of the text, only if `ownTextAfter` (see `NeutralizeOptions.ownTextAfter`);
 * - in a comment (`NeutralizeOptions.comment`), where nothing closes, the end of the text, or
 *   a backtick that ends the inline code around the URL or path (`` `release/fix` ``);
 * - `)`, which renders as itself, or ends a link destination that renders as no text;
 * - another query parameter, `&name=`, which no entity matches: an entity ends with `;`;
 * - `>`, then a letter, a digit, one of `)` `.` `,` `;` `?` `'` `"` `/` `-`, spaces and a
 *   `SAFE_DESCRIPTION`, or the end of the text if `ownTextAfter`. Rendering drops an autolink's
 *   `>`, so `<https://x.com/a/fixes> #7` reads as `https://x.com/a/fixes #7`, and what follows
 *   the `>` must not be a reference.
 *
 * Never whitespace, `:`, an entity or markup right after the keyword.
 */
function endsToken(text: string, start: number, end: number, keep: EndKeep): boolean {
  if (!TOKEN_BEFORE_END.test(text[start - 1] ?? "")) return false;
  const ownTextAfter = keep.ownTextAfter || keep.comment;
  const after = text.slice(end);
  if (after === "") return ownTextAfter;
  if (keep.comment && after.startsWith("`")) return true;
  if (after.startsWith(")") || /^&[A-Za-z0-9_-]+=/.test(after)) return true;
  if (!after.startsWith(">")) return false;
  const rest = after.slice(1);
  return (
    (rest === "" && ownTextAfter) ||
    /^[A-Za-z0-9).,;?'"/-]/.test(rest) ||
    (/^[ \t]/.test(rest) && SAFE_DESCRIPTION.test(rest.trimStart()))
  );
}

/** Which ends `endsToken()` accepts besides those it always does. */
interface EndKeep {
  ownTextAfter: boolean;
  comment: boolean;
}

/**
 * Text that may follow a closing keyword without forming an issue reference: its first word is
 * plain ASCII letters, digits and hyphens, followed by whitespace or the end (`crash`,
 * `no-foo false positive`). The word may also hold an inner apostrophe (`don't`) and end with
 * one `,` `.` `;` or `:` before the whitespace or the end (`crash.`, `Panic: on x`); neither can
 * start a reference. Anything else is not, whatever it holds: `#7`, `GH-7`, `o/r#7`, an entity
 * (`&num;7`, `o/r&#x23;7`), HTML, a link, a URL in any case, but also `[linter]`, `1.2` or
 * `I/O`. `GH-7` is plain but a reference, so it is excluded too. Only ASCII counts, so it has
 * no `u` or `i` flag.
 */
const SAFE_DESCRIPTION = /^(?![Gg][Hh]-\d)[A-Za-z0-9-]+(?:'[A-Za-z0-9-]+)*[,.;:]?(?:\s|$)/;

/** A line break, which could start a link reference definition on the title's next line. */
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** An issue or pull request reference in a conventional-commit scope, in any case. */
const SCOPE_REFERENCE = /#\d|gh-\d|www\.|:\/\/|\/(?:issues|pull)\//i;

/**
 * A conventional-commit `fix` header at the start of a title (`fix: crash`, `fix(a,b)!: keep`)
 * whose scope holds no whitespace, entity or HTML. `neutralizeTitle()` also checks the scope for
 * a `SCOPE_REFERENCE` and the rest for a `SAFE_DESCRIPTION`: then the header is a pull request
 * title's and its squash commit's type, and it stays literal.
 */
const CONVENTIONAL_FIX = /^fix(?:\(([^()\s&<]*)\))?!?: /;

export interface NeutralizeOptions {
  /**
   * The text is posted as an issue comment, a review or a review comment, where a closing
   * keyword closes nothing: closing keywords in fenced code blocks, ```` ```suggestion ````
   * blocks included, are then left alone, and `inlineCode()` leaves them alone too. So is one
   * that ends a URL or path at the end of the text or of an inline code span, as if
   * `ownTextAfter` were set (see `endsToken()`). Mentions are
   * still defused, in code too, so an `@param` or `@scope/x` in a block, and in a suggestion
   * committed from it, keeps its zero-width space. Leave it unset for a pull request body: its
   * squash commit message can be the body as plain text, where a fence is no code.
   */
  comment?: boolean;
  /**
   * With `comment`: the caller puts the text at the start of a line, after a blank line or a
   * heading, with nothing before it on that line. A fence on its first line then counts like
   * any other (see `fencedBlocks()`). Leave it unset when anything precedes the text on its
   * line, such as a list marker or `**Blocking**:`.
   */
  startsLine?: boolean;
  /**
   * The caller puts its own text right after this text, on the same line, and that text cannot
   * start an issue reference, as the `.` in `${neutralize(reason)}.`. A closing keyword that
   * ends a URL at the very end of the text is then left alone (see `endsToken()`). Otherwise it
   * is defused: whatever follows may be agent text, which rendering can put right after the
   * keyword, as a table's next cell (`| 1.0/fixes | #7 |` renders as `1.0/fixes` and `#7` on
   * two lines).
   */
  ownTextAfter?: boolean;
}

/**
 * Makes agent-written text safe to post:
 *
 * - `@name` does not notify anyone, in code too;
 * - `<!--` cannot open an HTML comment, which could forge the factory's markers or hide text;
 * - a closing keyword (`Closes #12`, `fixes <https://github.com/o/r/issues/7>`) cannot close an
 *   issue when a pull request merges: every one gets a zero-width space, whatever reference
 *   follows it. Only `neutralizeTitle()` keeps a title's conventional-commit `fix` type.
 *
 * Two kinds of closing keyword are left alone:
 *
 * - one inside a URL, a domain or a path, or at the end of one (see `IN_TOKEN` and
 *   `endsToken()`), which nothing can make close an issue;
 * - with `{ comment: true }`, one in a fenced code block, but only when `fencedBlocks()` is
 *   sure where every fence is. Otherwise every keyword is defused, code included: a mistake
 *   there would let a keyword through.
 *
 * Inline code is defused like prose: telling it apart takes a CommonMark inline parser, and a
 * mention or a keyword in it gets only a zero-width space.
 */
export function neutralize(text: string, options: NeutralizeOptions = {}): string {
  const code = options.comment ? (fencedBlocks(text, options.startsLine ?? false) ?? []) : [];
  const end = { ownTextAfter: options.ownTextAfter ?? false, comment: options.comment ?? false };
  const keywords = defuseKeywords(text, end, (offset) =>
    code.some(([start, end]) => start <= offset && offset < end),
  );
  return defuseComments(keywords.replaceAll(/@(?=[A-Za-z0-9])/g, `@${ZWSP}`));
}

/**
 * Puts a zero-width space into every closing keyword in `text`, except a keyword inside a longer
 * ASCII word or a URL (see `IN_TOKEN` and `endsToken()`), and one at an offset that `keep`
 * accepts.
 */
function defuseKeywords(
  text: string,
  end: EndKeep,
  keep: (offset: number) => boolean = () => false,
): string {
  return text.replaceAll(CLOSING_KEYWORD, (keyword, offset: number) =>
    ASCII_WORD_CHAR.test(text[offset - 1] ?? "") ||
    IN_TOKEN.test(text.slice(offset + keyword.length, offset + keyword.length + 2)) ||
    endsToken(text, offset, offset + keyword.length, end) ||
    keep(offset)
      ? keyword
      : `${keyword[0]}${ZWSP}${keyword.slice(1)}`,
  );
}

/**
 * A line that may start an HTML block, at any depth of block quotes and list items. Until its
 * end condition, which may be far below, a fence line is HTML and not a fence.
 */
const HTML_BLOCK_START = /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+[ \t>]*)*<[A-Za-z/!?]/;

/**
 * The fenced code blocks in `text`, as `[start, end)` offsets from their opening line to the end
 * of their closing line, or null when it is not sure where they are. Telling a fence the way
 * GitHub does takes a whole CommonMark block parser, so only one shape counts, and any other
 * fence-like line makes the whole text uncertain:
 *
 * - a block opens with a backtick fence at column 0, with no backtick in its info string. At
 *   column 0 it is in no list item or block quote, and it cannot be the lazy continuation of a
 *   paragraph, so it closes any open one;
 * - it closes at a later line that is only a backtick run at least as long, after up to three
 *   spaces, as CommonMark's closing fence is.
 *
 * Uncertain: a fence on the first line, where a caller may have put text before it on the same
 * line, unless `startsLine` says it did not; any other line with ```` ``` ```` or `~~~`
 * (indented, nested, in a list item or quote, a tilde fence); a fence that does not close; a
 * line that may start an HTML block; a bare `\r`, which CommonMark also reads as a line break.
 */
export function fencedBlocks(text: string, startsLine: boolean): Array<[number, number]> | null {
  if (/\r(?!\n)/.test(text)) return null;
  const blocks: Array<[number, number]> = [];
  let open: { start: number; ticks: number } | null = null;
  let offset = 0;
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const end = offset + raw.length;
    if (open) {
      if (new RegExp(`^ {0,3}\`{${open.ticks},}[ \\t]*$`).test(line)) {
        blocks.push([open.start, end]);
        open = null;
      }
    } else {
      const opener = index > 0 || startsLine ? /^(`{3,})[^`]*$/.exec(line) : null;
      if (opener) {
        open = { start: offset, ticks: opener[1].length };
      } else if (/`{3}|~{3}/.test(line) || HTML_BLOCK_START.test(line)) {
        return null;
      }
    }
    offset = end + 1;
  }
  return open ? null : blocks;
}

function defuseComments(text: string): string {
  return text.replaceAll("<!--", `<${ZWSP}!--`);
}

/**
 * `neutralize()`s an agent-written pull request title, but keeps a leading conventional-commit
 * `fix` type (see `CONVENTIONAL_FIX`) literal, so the squash commit keeps its type. For titles
 * only: a body goes through `neutralize()`, which defuses every keyword.
 */
export function neutralizeTitle(title: string): string {
  const safe = neutralize(title);
  const header = CONVENTIONAL_FIX.exec(title);
  return header &&
    !LINE_BREAK.test(title) &&
    !SCOPE_REFERENCE.test(header[1] ?? "") &&
    SAFE_DESCRIPTION.test(title.slice(header[0].length))
    ? `fix${safe.slice(`f${ZWSP}ix`.length)}`
    : safe;
}

/**
 * `neutralize()`s `text` for use right after a literal closing keyword, as in a title built as
 * `fix: ${text}`: unless it is a `SAFE_DESCRIPTION`, a zero-width space goes before it, so
 * `fix: #9 crashes` cannot close #9.
 */
export function neutralizeAfterKeyword(text: string): string {
  const safe = neutralize(text);
  return SAFE_DESCRIPTION.test(text) && !LINE_BREAK.test(text) ? safe : `${ZWSP}${safe}`;
}

/**
 * Agent-written markdown as posted on `repo`: relative repository links made absolute at `sha`
 * (see `absolutize()`), then `neutralize()`d. In that order, `neutralize()` meets the `@` of a
 * relative `packages/@scope/x` already percent-encoded, and cannot break the link.
 */
export function agentMarkdown(
  text: string,
  repo: string,
  sha: string,
  options: NeutralizeOptions = {},
): string {
  return neutralize(absolutize(text, repo, sha), options);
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
 * breaks become spaces, so it cannot end the paragraph and start a block of its own. `<!--` is
 * defused. Closing keywords are defused as `neutralize()` defuses them (keywords in URLs and
 * paths stay, but not one that ends `text`: rendering drops the closing backticks, so whatever
 * the caller puts next follows it), unless `{ comment: true }` says the span is posted in a
 * comment or review, where nothing closes: in a pull request body, a squash commit message can
 * hold the span as plain text, where `fixes #12` closes #12. Mentions are not defused: they do
 * nothing in a span `text` cannot close, nor in a commit message.
 */
export function inlineCode(text: string, options: NeutralizeOptions = {}): string {
  const line = text.replaceAll(/\r\n?|\n/g, " ");
  // No code span is empty, so empty text gets a space, which a span of spaces keeps.
  const flat =
    defuseComments(
      options.comment ? line : defuseKeywords(line, { ownTextAfter: false, comment: false }),
    ) || " ";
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
 * looks like a file in it. `options` are `inlineCode()`'s, for the label.
 */
export function blobLink(
  repo: string,
  sha: string,
  path: string,
  line = 0,
  options: NeutralizeOptions = {},
): string {
  const clean = repoPath(path).toWellFormed();
  const label = inlineCode(line > 0 ? `${clean}:${line}` : clean, options);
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
 * A code block around `text` exactly as it is, which `text` cannot close, whatever backticks it
 * contains: for a diff a person applies, where `fence()`'s defusing and trimming would change what
 * applies. It defuses nothing, so the caller must refuse text that holds the factory's comment
 * markers (`hasFactoryMarker()` in `build/draft.ts`).
 */
export function verbatimFence(text: string, lang = ""): string {
  const ticks = "`".repeat(Math.max(3, longestRun(text) + 1));
  return `${ticks}${lang}\n${text.endsWith("\n") ? text : `${text}\n`}${ticks}`;
}

/**
 * A code block around `text` that `text` cannot close, whatever backticks it contains. It
 * defuses only `<!--`, so it is for comments: in a pull request body, use `inlineCode()`, which
 * also defuses closing keywords.
 */
export function fence(text: string, lang = ""): string {
  const ticks = "`".repeat(Math.max(3, longestRun(text) + 1));
  return `${ticks}${lang}\n${defuseComments(text.trimEnd())}\n${ticks}`;
}
