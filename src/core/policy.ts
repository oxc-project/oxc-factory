/**
 * The rules no agent and no setting can change: what each level may write, which paths need a
 * person, how risky a change is, and what proof a merge needs. Pure, so tests cover all of it.
 */
import type { RepoConfig } from "./config.ts";
import { KINDS, type Settings } from "./settings.ts";
import type { Ci, Finding, Item } from "./types.ts";

export type Write = "comment" | "label" | "review" | "issue" | "push" | "merge";
const NEEDS: Record<Write, number> = {
  comment: 1,
  label: 1,
  review: 1,
  issue: 1,
  push: 2,
  // Level 2 merges only what a person asked for with `/merge`; `mergeDecision` holds that rule.
  merge: 2,
};
export const mayWrite = (level: number, write: Write): boolean => level >= NEEDS[write];

/** Glob match for repository paths: `**` crosses folders, `*` and `?` do not. */
export function matches(glob: string, path: string): boolean {
  const pattern = glob.endsWith("/") ? `${glob}**` : glob;
  const source = pattern.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
    if (token === "**/") return "(?:.*/)?";
    if (token === "**") return ".*";
    if (token === "*") return "[^/]*";
    if (token === "?") return "[^/]";
    return `\\${token}`;
  });
  return new RegExp(`^${source}$`).test(path);
}
export const matchesAny = (globs: readonly string[], path: string): boolean =>
  globs.some((glob) => matches(glob, path));

/** Always a person's to merge: what runs with secrets, and what tells the factory how to act. */
const PROTECTED = [".github/**", ".agents/**", "**/agents.md", "**/claude.md"];
export function protectedFiles(files: readonly string[], config: RepoConfig): string[] {
  // Case is folded so `.GitHub/` on a case-insensitive checkout cannot slip through.
  return files.filter(
    (file) => matchesAny(config.protected, file) || matchesAny(PROTECTED, file.toLowerCase()),
  );
}
/** Paths no agent may push at all: a workflow runs before anyone reviews it. */
export const unpushable = (files: readonly string[]): string[] =>
  files.filter((file) => matches(".github/**", file.toLowerCase()));

export type Risk = "low" | "medium" | "high";
const SENSITIVE = ["**/package.json", "**/*lock*", "**/Cargo.toml", "**/build.rs", "**/*.config.*"];
export function riskOf(files: readonly string[], lines: number, config: RepoConfig): Risk {
  if (files.some((file) => matchesAny([...SENSITIVE, ...config.sensitive], file))) return "high";
  if (files.length > 20 || lines > 500) return "high";
  if (files.every((file) => matchesAny(["**/*.md", "docs/**"], file))) return "low";
  return "medium";
}

/** One critical finding or a pattern of warnings sends a change back. Nits never do. */
export function approves(findings: readonly Finding[]): boolean {
  const count = (severity: Finding["severity"]) =>
    findings.filter((finding) => finding.severity === severity).length;
  return count("critical") === 0 && count("warning") < 3;
}

export type MergeDecision = { merge: true } | { merge: false; why: string };

/** Whether the factory may merge `item` at `head`, its pull request's live head. */
export function mergeDecision(input: {
  item: Item;
  head: string;
  ci: Ci;
  settings: Settings;
  config: RepoConfig;
}): MergeDecision {
  const { item, head, ci, settings, config } = input;
  const { data } = item;
  const no = (why: string): MergeDecision => ({ merge: false, why });
  if (settings.paused) return no("the factory is paused");
  if (!mayWrite(settings.level, "merge")) return no(`level ${settings.level} does not merge`);
  if (ci !== "passed") return no(`CI on this commit is ${ci}`);

  // A revert restores a state that already passed, and the level has just dropped to 2.
  if (data.reverts && !data.foreign) return { merge: true };

  if (data.approved !== head) return no("the review has not approved this commit");
  const files = data.files ?? [];
  if (files.length === 0) return no("the changed files are unknown");

  // `/merge` is a person's decision, so paths and levels do not apply; the review and CI still do.
  if (data.mergeRequest?.head === head) return { merge: true };

  if (item.kind !== "task") return no("a person merges pull requests the factory did not write");
  if (data.foreign) return no("someone else pushed to this pull request, so a person merges it");
  if (settings.level < 3) return no(`level ${settings.level} leaves merging to a person`);
  const guarded = protectedFiles(files, config);
  if (guarded.length > 0) return no(`a person merges changes to ${guarded[0]}`);
  if (data.verified !== head) return no("the acceptance checks have not passed on this commit");
  const kind = data.task?.kind;
  if (!kind) return no("the kind of change is unknown");
  if (kind === "bug" && data.proven !== head) {
    return no("no test was shown to fail before this fix and pass after it");
  }
  const rule = settings.merge[kind];
  if (rule === "person") return no(`the settings leave ${KINDS[kind].toLowerCase()} to a person`);
  // Anything but an explicit "proven" is held to the low-risk paths, a missing rule too.
  if (rule !== "proven") {
    if (riskOf(files, data.lines ?? Infinity, config) === "high")
      return no("the change is high risk");
    const outside = files.find((file) => !matchesAny(settings.lowRiskPaths, file));
    if (outside) return no(`${outside} is outside the low-risk paths`);
  }
  return { merge: true };
}
