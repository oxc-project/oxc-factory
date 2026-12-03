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
 * same way wherever the text is posted — URLs, anchors, `<>` destinations — are left alone.
 */
export function absolutize(text: string, repo: string, sha: string): string {
  return text.replaceAll(
    /\]\(([^)\s]+)\)/g,
    (_, target: string) => `](${absolute(target, repo, sha)})`,
  );
}

/** The absolute URL for a link target, or `target` unchanged if it is not a relative path. */
function absolute(target: string, repo: string, sha: string): string {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|<)/i.test(target)) return target;
  return `https://github.com/${repo}/blob/${sha}/${encodeURI(target.replace(/^(?:\.?\/)+/, ""))}`;
}

/** A code block around `text` that `text` cannot close, whatever backticks it contains. */
export function fence(text: string, lang = ""): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${lang}\n${text.trimEnd()}\n${ticks}`;
}
