/**
 * Makes text an agent wrote safe to post. It could otherwise notify people, forge the factory's
 * own hidden markers, or close issues when a pull request merges.
 */

/** A zero-width space: it breaks GitHub's patterns without changing what readers see. */
const ZWSP = "\u200b";
const KEYWORD = /(?<![A-Za-z0-9])(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?![A-Za-z0-9])/gi;

/** For a pull request's body, which can become a commit message, where keywords close issues. */
export function neutralize(text: string): string {
  return comment(text).replaceAll(KEYWORD, (word) => `${word[0]}${ZWSP}${word.slice(1)}`);
}

/** For a comment or a review, where a closing keyword does nothing and stays readable. */
export function comment(text: string): string {
  return text.replaceAll(/@(?=[A-Za-z0-9])/g, `@${ZWSP}`).replaceAll("<!--", `<${ZWSP}!--`);
}

/** One line. A leading `fix:` or `fix(scope):` stays, unless what follows could be a reference. */
export function title(text: string): string {
  const line = text.replaceAll(/\s+/g, " ").trim();
  const type = /^fix(\([a-z0-9_,-]+\))?!?: (?=[A-Za-z`])(?!gh-\d|https?:|\S+\/\S*#)/i.exec(line);
  return type ? type[0] + neutralize(line.slice(type[0].length)) : neutralize(line);
}

const longestRun = (text: string): number =>
  Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));

/** Inline code for a comment or a review, where a closing keyword does nothing. */
export function code(text: string): string {
  return inlineCode(comment(text));
}

/** Inline code for a pull request's body, which can become a commit message. */
export function bodyCode(text: string): string {
  return inlineCode(neutralize(text));
}

function inlineCode(safe: string): string {
  const line = safe.replaceAll(/\s+/g, " ").trim() || " ";
  const ticks = "`".repeat(longestRun(line) + 1);
  const pad = line.startsWith("`") || line.endsWith("`") ? " " : "";
  return `${ticks}${pad}${line}${pad}${ticks}`;
}

/** A code block that `text` cannot close. For comments. */
export function fence(text: string): string {
  const ticks = "`".repeat(Math.max(3, longestRun(text) + 1));
  return `${ticks}\n${text.trimEnd().replaceAll("<!--", `<${ZWSP}!--`)}\n${ticks}`;
}
