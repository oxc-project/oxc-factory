/**
 * The area check of a planned task's build (`docs/design/self-development-m2.md` §2): the
 * factory commits a change only when every path it changes is within one of the task's `files`.
 * Pure, so it is unit-tested; the build workflow runs it in verify and again in pull-request.
 */
import { withinPattern } from "../policy.ts";
import type { PathChange } from "../protected.ts";

export interface AreaViolations {
  /** Changed paths within none of the task's `files`. */
  outside: string[];
  /** Changed paths that are, or were, symbolic links. */
  links: string[];
}

/**
 * Whether `path` is within `pattern`: `withinPattern()`, except that a pattern ending in `/`
 * admits only paths inside the directory, never the directory's own path, where a file or link
 * would replace the whole directory.
 */
function inArea(path: string, pattern: string): boolean {
  if (!withinPattern(path, pattern)) return false;
  return !(pattern.endsWith("/") && withinPattern(path, pattern.replace(/\/+$/, "")));
}

/**
 * What in `changes` the task with `files` may not commit: paths outside every pattern
 * (`withinPattern()`, so a parent of a match never counts, and case matters; a directory
 * pattern admits only what is inside it), and every symbolic link,
 * wherever it is, since an area does not say where a link may point. Deleted paths count
 * like any other. Null when there is nothing.
 */
export function areaViolations(
  changes: readonly PathChange[],
  files: readonly string[],
): AreaViolations | null {
  const outside = changes
    .filter((change) => !files.some((pattern) => inArea(change.path, pattern)))
    .map((change) => change.path);
  const links = changes.filter((change) => change.link).map((change) => change.path);
  return outside.length === 0 && links.length === 0 ? null : { outside, links };
}
