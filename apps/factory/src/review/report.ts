import { z } from "zod";
import { agentMarkdown, blobLink, inlineCode, neutralize, repoPath } from "../markdown.ts";
import { POLICY_PATH, type ParsedPolicy, type RepoPolicy } from "../policy.ts";
import {
  isSensitivePath,
  isTriageForbiddenPath,
  triageForbidden,
  autoMergeAllows,
  type PathChange,
} from "../protected.ts";
import { retargetedReason } from "./merge.ts";

/** What the agent returns after reviewing. Every field is required; see the sentinels. */
export const reviewSchema = z.object({
  verdict: z
    .enum(["approve", "request-changes", "comment"])
    .describe(
      "approve: you read the whole change and would merge it as is. request-changes: something must change before it merges. comment: you cannot judge it, or have only questions",
    ),
  summary: z
    .string()
    .describe("Markdown: what the pull request does and your assessment, in a few sentences"),
  findings: z
    .array(
      z.object({
        path: z.string().describe("File path relative to the repository root"),
        line: z
          .number()
          .int()
          .describe("Line in the pull request's version of the file, or 0 for the whole file"),
        severity: z
          .enum(["blocking", "suggestion", "question"])
          .describe("blocking: must change before merging"),
        body: z.string().describe("Markdown: the problem and what to do about it"),
      }),
    )
    .describe("Your findings, most important first. Empty if there are none"),
  checks: z
    .array(z.string())
    .describe("The commands you ran to check the change, such as tests. Empty if none"),
});

export type Review = z.infer<typeof reviewSchema>;
export type Finding = Review["findings"][number];
export type Verdict = Review["verdict"];

/** The verdict the factory acts on: an approval with a blocking finding is not one. */
export function effectiveVerdict(review: Review): Verdict {
  if (review.verdict === "approve" && review.findings.some((f) => f.severity === "blocking")) {
    return "request-changes";
  }
  return review.verdict;
}

/** The parts of the pull request that the merge decision reads. */
export interface MergeInput {
  verdict: Verdict;
  /** Why the pull request may or may not be merged by the factory; see `eligibility()`. */
  eligibility: Eligibility;
  /** Every path the pull request changes, renames' old paths included. */
  paths: readonly string[];
  /** Whether `paths` is known to be the whole list; GitHub caps the lists it returns. */
  complete: boolean;
  /** Why GitHub could not compare the reviewed commit with its base, or null if it did. */
  compareError: string | null;
  draft: boolean;
  skipped: boolean;
  /**
   * The repository's policy at the base commit (`readPolicyFile`), which a triage fix must also
   * obey; null when it was not read. Only a triage fix needs it, and none merges without a valid
   * one.
   */
  policy: ParsedPolicy | null;
  /**
   * The paths in `paths` that are, or were, symbolic links or not files at all
   * (`nonFilePaths`); null when the factory could not read the modes, which counts every path
   * as one. Only a triage fix needs it.
   */
  links: ReadonlySet<string> | null;
  /**
   * How many files GitHub listed (`listed`: the compare API's list when the review decides,
   * `pulls.listFiles` at merge) and how many the pull request says it changes (`changed_files`).
   * Only a triage fix needs it: its `paths` are checked against the policy, so they must be every
   * path it changes.
   */
  fileCount: { listed: number; changed: number };
  /**
   * The base branch it merges into now, when that changed after the review read the old
   * base's skill and diff; null when it did not.
   */
  retargetedTo: string | null;
}

/** The most files `pulls.listFiles` lists for one pull request. */
export const LIST_FILES_LIMIT = 3000;

export type Eligibility =
  | { eligible: true; as: "maintainer" | "triage-fix" }
  | { eligible: false; reason: string };

/**
 * `final` marks a refusal that another review cannot change: the policy leaves the pull request
 * to a person.
 */
export type MergeDecision = { merge: true } | { merge: false; reason: string; final?: true };

function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).map((path) => inlineCode(path, { comment: true }));
  return paths.length > 5 ? `${shown.join(", ")} and ${paths.length - 5} more` : shown.join(", ");
}

/**
 * Whether the factory merges the pull request it just reviewed. Decided here, not by the
 * agent: the agent only gives the verdict. Hard rules, whatever the skill or the verdict say:
 *
 * - only an approval merges;
 * - only a maintainer's pull request (its author can push) or the factory's own triage fix;
 * - only when every changed path is known, so the rules below see all of them;
 * - never a change to `.github/`, `.agents/` or `.vite-hooks/`: workflows run with deploy
 *   secrets once merged, skills steer the agents, and hooks run on maintainers' machines;
 * - a triage fix, written from an untrusted issue, also never changes a file that runs in CI
 *   or at deploy time (`isSensitivePath`), nor a path the base commit's policy forbids a triage
 *   fix (`triageForbidden`), and merges only when that policy lists every changed path under
 *   `auto_merge["triage-fix"]` (`autoMergeAllows`), none a symbolic link, so a person merges
 *   every triage fix by default; never when that policy is invalid or unread.
 */
export function mergeDecision(input: MergeInput): MergeDecision {
  if (input.verdict !== "approve") return { merge: false, reason: "the review did not approve" };
  if (!input.eligibility.eligible) return { merge: false, reason: input.eligibility.reason };
  if (input.draft) return { merge: false, reason: "it is a draft" };
  if (input.skipped) return { merge: false, reason: "it is labeled `review: skip`" };
  if (input.retargetedTo !== null) {
    return { merge: false, reason: retargetedReason(input.retargetedTo) };
  }
  if (input.compareError !== null) {
    return {
      merge: false,
      reason: `GitHub could not compare it with its base branch (${input.compareError})`,
    };
  }
  if (!input.complete) {
    return { merge: false, reason: "GitHub did not list all of its changed files" };
  }
  const forbidden = input.paths.filter(isTriageForbiddenPath);
  if (forbidden.length > 0) {
    return {
      merge: false,
      reason: `it changes ${listPaths(forbidden)}, which only a maintainer merges`,
    };
  }
  if (input.eligibility.as === "triage-fix") {
    const refused = policyRefusal(input);
    if (refused) return refused;
    const sensitive = input.paths.filter(isSensitivePath);
    if (sensitive.length > 0) {
      return {
        merge: false,
        reason: `this triage fix changes ${listPaths(sensitive)}, which run in CI or at deploy time`,
      };
    }
  }
  return { merge: true };
}

/**
 * Why the repository's policy (`policy`, read at the base commit) refuses to merge a triage fix
 * that changes `paths`, or null if it allows it. It refuses a file list that may be incomplete
 * (`fileCount`: GitHub lists at most `LIST_FILES_LIMIT` files), an invalid or unread policy, a path
 * the policy forbids a triage fix, or a symbolic link (`links`) that can stand in for one, as
 * `touchesPattern` explains, and then any path its `auto_merge["triage-fix"]` does not list
 * (`autoMergeAllows`), and any symbolic link, or any path at all when the modes are unknown. The
 * merge step checks it again against the newest base commit.
 */
export function policyRefusal(
  input: Pick<MergeInput, "paths" | "policy" | "links" | "fileCount">,
): MergeDecision | null {
  const { listed, changed } = input.fileCount;
  if (listed >= LIST_FILES_LIMIT || listed !== changed) {
    return {
      merge: false,
      reason: `GitHub listed ${listed} of the ${changed} files this triage fix changes, so the factory cannot check them all`,
    };
  }
  if (!input.policy?.ok) {
    const state = input.policy ? "is invalid" : "could not be read";
    return { merge: false, reason: `the base commit's ${inlineCode(POLICY_PATH)} ${state}` };
  }
  return (
    matchRefusal(
      input,
      triageForbidden(input.policy.policy),
      "the repository's policy forbids a triage fix",
    ) ?? autoMergeRefusal(input, input.policy.policy)
  );
}

/**
 * Why a triage fix that changes `paths` must be merged by a person under `policy`, which must
 * list each of them under `auto_merge["triage-fix"]`, or null if none must. A symbolic link (by
 * `links`, or any path when they are unknown) never merges without a person.
 */
function autoMergeRefusal(
  input: Pick<MergeInput, "paths" | "links">,
  policy: RepoPolicy,
): MergeDecision | null {
  const allows = autoMergeAllows(policy, "triage-fix");
  const listed = policy.auto_merge["triage-fix"].length > 0;
  const outside = input.paths.filter((path) => !allows({ path, link: false }));
  if (outside.length > 0) {
    return {
      merge: false,
      reason: listed
        ? `this triage fix changes ${listPaths(outside)}, which the repository's policy does not list under \`auto_merge.triage-fix\`, so a person must merge this pull request`
        : "the repository's policy lists no path under `auto_merge.triage-fix`, so a person merges every triage fix",
      final: true,
    };
  }
  const links = input.links;
  const linked = input.paths.filter((path) => links === null || links.has(path));
  if (linked.length > 0) {
    return links === null
      ? {
          merge: false,
          reason: `this triage fix changes ${listPaths(linked)}, each of which may be a symbolic link (the factory could not read their modes), and a symbolic link never merges without a person`,
        }
      : {
          merge: false,
          reason: `this triage fix changes ${listPaths(linked)}, a symbolic link or other non-file, so a person must merge this pull request`,
          final: true,
        };
  }
  return null;
}

/**
 * The refusal for the paths `matches` matches, directly or as a symbolic link (`links`) that can
 * stand in for a match; `what` names what the match means.
 */
function matchRefusal(
  input: Pick<MergeInput, "paths" | "links">,
  matches: (change: PathChange) => boolean,
  what: string,
): MergeDecision | null {
  const direct = input.paths.filter((path) => matches({ path, link: false }));
  if (direct.length > 0) {
    return {
      merge: false,
      reason: `this triage fix changes ${listPaths(direct)}, which ${what}`,
      final: true,
    };
  }
  const links = input.links;
  const linked = input.paths.filter(
    (path) => (links === null || links.has(path)) && matches({ path, link: true }),
  );
  if (linked.length > 0) {
    const kind =
      links === null
        ? "each of which may be a symbolic link (the factory could not read their modes)"
        : "a symbolic link or other non-file";
    return {
      merge: false,
      reason: `this triage fix changes ${listPaths(linked)}, ${kind}, which can stand in for a path ${what}`,
      ...(links === null ? {} : { final: true as const }),
    };
  }
  return null;
}

/** The GitHub review event for a verdict. GitHub lets no one approve their own pull request. */
export function reviewEvent(
  verdict: Verdict,
  ownPullRequest: boolean,
): "APPROVE" | "REQUEST_CHANGES" | "COMMENT" {
  if (ownPullRequest || verdict === "comment") return "COMMENT";
  return verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES";
}

/**
 * The lines of the new file that a unified diff (`patch` from the list-files API) shows, which
 * are the only lines GitHub accepts review comments on (`side: RIGHT`).
 */
export function diffLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let line = 0;
  let inHunk = false;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    // "-" lines are only in the old file; "\" is "No newline at end of file".
    if (text.startsWith("+") || text.startsWith(" ")) {
      lines.add(line);
      line++;
    }
  }
  return lines;
}

export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

const SEVERITY: Record<Finding["severity"], string> = {
  blocking: "**Blocking**",
  suggestion: "**Suggestion**",
  question: "**Question**",
};

/** Splits findings into inline comments (on lines the diff shows) and the rest. */
export function placeFindings(
  findings: readonly Finding[],
  commentable: ReadonlyMap<string, ReadonlySet<number>>,
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string,
  headSha: string,
): { inline: InlineComment[]; general: Finding[] } {
  const inline: InlineComment[] = [];
  const general: Finding[] = [];
  for (const finding of findings) {
    const path = repoPath(finding.path);
    if (finding.line > 0 && commentable.get(path)?.has(finding.line)) {
      inline.push({
        path,
        line: finding.line,
        side: "RIGHT",
        body: `${SEVERITY[finding.severity]}: ${agentMarkdown(finding.body.trim(), repo, headSha, { comment: true })}`,
      });
    } else {
      general.push(finding);
    }
  }
  return { inline, general };
}

/** Identifies a run's review, so a retried step finds it instead of posting a second one. */
export function reviewMarker(runId: string): string {
  return `<!-- oxc-factory:review run=${runId} -->`;
}

/** Identifies a run's comment that it approved but did not merge. */
export function mergeMarker(runId: string): string {
  return `<!-- oxc-factory:review-merge run=${runId} -->`;
}

/**
 * The comment when a run promised to merge and then did not. `retry` says whether another
 * `/review` could merge it; a policy refusal (`policyRefusal`) leaves it to a person.
 */
export function renderNotMergedComment(
  runId: string,
  headSha: string,
  reason: string,
  retry: boolean,
): string {
  const next = retry ? " Comment `/review` to try again." : "";
  return `${mergeMarker(runId)}\nI approved this at ${headSha.slice(0, 7)} but did not merge it: ${neutralize(reason, { comment: true, ownTextAfter: true })}.${next}`;
}

const HEADLINES: Record<Verdict, string> = {
  approve: "approved",
  "request-changes": "changes requested",
  comment: "comments",
};

export interface ReviewBodyInput {
  runId: string;
  /** `owner/repo`, for absolute links: relative ones resolve against the page and 404. */
  repo: string;
  headSha: string;
  verdict: Verdict;
  review: Review;
  /** Findings that are not inline comments. */
  general: readonly Finding[];
  decision: MergeDecision;
}

export function renderReviewBody(input: ReviewBodyInput): string {
  const { review } = input;
  const agentText = (text: string) =>
    agentMarkdown(text, input.repo, input.headSha, { comment: true });
  const lines: string[] = [reviewMarker(input.runId)];
  lines.push(
    `### Review: ${HEADLINES[input.verdict]}`,
    "",
    agentMarkdown(review.summary.trim(), input.repo, input.headSha, {
      comment: true,
      startsLine: true,
    }),
    "",
  );
  lines.push(
    input.decision.merge
      ? "**Merge:** I'll merge this once its checks pass (the ones the base branch requires, or every check if it requires none), if no one pushes to it first."
      : `**Merge:** I won't merge this: ${neutralize(input.decision.reason, { comment: true, ownTextAfter: true })}.`,
  );
  if (input.general.length > 0) {
    lines.push("", "#### Findings", "");
    for (const finding of input.general) {
      lines.push(
        `- ${SEVERITY[finding.severity]} ${blobLink(input.repo, input.headSha, finding.path, finding.line, { comment: true })}: ${agentText(finding.body.trim())}`,
      );
    }
  }
  if (review.checks.length > 0) {
    lines.push("", "#### Checks I ran", "");
    for (const check of review.checks) {
      lines.push(`- ${inlineCode(check.trim(), { comment: true })}`);
    }
  }
  lines.push(
    "",
    "---",
    `<sub>Automated review by the oxc-factory **review** agent at ${input.headSha.slice(0, 7)}, run \`${input.runId}\`. It is a language model and can be wrong. Maintainers can rerun it by commenting \`/review\`.</sub>`,
  );
  return lines.join("\n");
}
