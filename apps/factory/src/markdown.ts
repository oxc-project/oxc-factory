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

/** A code block around `text` that `text` cannot close, whatever backticks it contains. */
export function fence(text: string, lang = ""): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${lang}\n${text.trimEnd()}\n${ticks}`;
}
