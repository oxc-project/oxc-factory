/**
 * Text the agents wrote, made safe to post on GitHub. Every agent-written string reaches
 * GitHub through `neutralize()`.
 */

/**
 * Makes agent-written text safe to post: `@name` does not notify anyone, and `<!--` cannot
 * open an HTML comment (which could forge the factory's markers or hide text).
 */
export function neutralize(text: string): string {
  return text.replaceAll(/@(?=[A-Za-z0-9])/g, "@​").replaceAll("<!--", "<​!--");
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

/** Inline code around `text`, which loses its backticks so it cannot close the span. */
export function inlineCode(text: string): string {
  return `\`${text.replaceAll("`", "")}\``;
}

/** A code block around `text` that `text` cannot close, whatever backticks it contains. */
export function fence(text: string, lang = ""): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${lang}\n${text.trimEnd()}\n${ticks}`;
}
