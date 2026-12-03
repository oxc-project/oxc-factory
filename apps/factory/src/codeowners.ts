/**
 * Code owners, from the repository's CODEOWNERS file in GitHub's format: the last pattern that
 * matches a path names its owners. Pure, so it is unit-tested. The triage workflow reads the
 * file from the default branch and assigns a feature request to the owners of the files the
 * agent says it would change.
 */

/** Where GitHub looks for the file, in the order it looks. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

export interface OwnerRule {
  pattern: string;
  /**
   * The users the rule names, without `@`. Teams and email addresses are left out: an issue
   * can only be assigned to users. A rule without users leaves its paths unowned.
   */
  users: string[];
  matches: RegExp;
}

/** `@login`, not `@org/team` or an email address. */
const USER = /^@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)$/;

export function parseCodeowners(text: string): OwnerRule[] {
  const rules: OwnerRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(?:^|\s)#.*$/, "").trim();
    if (!line) continue;
    const [pattern = "", ...owners] = line.split(/\s+/);
    rules.push({
      pattern,
      users: owners.flatMap((owner) => USER.exec(owner)?.[1] ?? []),
      matches: patternRegex(pattern),
    });
  }
  return rules;
}

/**
 * A CODEOWNERS pattern as a regular expression over repository paths. It follows `.gitignore`
 * as GitHub documents it: a pattern with a `/` before its end is relative to the root, one
 * without matches at any depth, and a directory owns everything under it. Unlike
 * `.gitignore`, `docs/*` owns only the files directly in `docs/`. Paths are case-sensitive.
 */
function patternRegex(pattern: string): RegExp {
  const anchored = pattern.replace(/\/+$/, "").includes("/");
  const directory = pattern.endsWith("/");
  const glob = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
  let body = "";
  for (let i = 0; i < glob.length;) {
    if (glob.startsWith("**/", i)) {
      body += "(?:.*/)?";
      i += 3;
    } else if (glob.startsWith("**", i)) {
      body += ".*";
      i += 2;
    } else if (glob[i] === "*") {
      body += "[^/]*";
      i++;
    } else if (glob[i] === "?") {
      body += "[^/]";
      i++;
    } else {
      body += glob[i]!.replace(/[.+^${}()|[\]\\]/, "\\$&");
      i++;
    }
  }
  const last = glob.slice(glob.lastIndexOf("/") + 1);
  const contents = directory ? "/.*" : /[*?]/.test(last) ? "" : "(?:/.*)?";
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}${contents}$`);
}

/** The users who own `path`: those of the last rule that matches it. */
export function ownersOf(rules: readonly OwnerRule[], path: string): string[] {
  const normalized = path
    .trim()
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
  for (let i = rules.length - 1; i >= 0; i--) {
    if (rules[i]!.matches.test(normalized)) return rules[i]!.users;
  }
  return [];
}

/**
 * Who owns a change to `paths`: the owners of each path, in the order the paths come, without
 * repeats. When no path has an owner, the owners of the whole repository (the last `*` rule).
 */
export function changeOwners(rules: readonly OwnerRule[], paths: readonly string[]): string[] {
  const owners = new Map<string, string>();
  const add = (users: readonly string[]) => {
    for (const user of users) {
      if (!owners.has(user.toLowerCase())) owners.set(user.toLowerCase(), user);
    }
  };
  for (const path of paths) add(ownersOf(rules, path));
  if (owners.size === 0) {
    add(rules.findLast((rule) => rule.pattern === "*" || rule.pattern === "**")?.users ?? []);
  }
  return [...owners.values()];
}
