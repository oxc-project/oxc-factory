/**
 * The review's report: its output schema, the verdict that counts, what decides a merge
 * (`mergeDecision()` and the refusals behind it), and how the review reads on GitHub.
 */
import { z } from "zod";
import { agentMarkdown, blobLink, inlineCode, neutralize, repoPath } from "../markdown.ts";
import { areaViolations } from "../build/area.ts";
import { POLICY_PATH, type AutoMergeKind, type ParsedPolicy, type RepoPolicy } from "../policy.ts";
import {
  isSensitivePath,
  isTriageForbiddenPath,
  policyTriageForbidden,
  triageForbidden,
  autoMergeAllows,
  autoMergeExcept,
  type PathChange,
} from "../protected.ts";
import { MERGE_COMMAND, MERGE_LABEL } from "../rebase/webhook.ts";
import { bumpRefusal, type BumpEvidence } from "./bump.ts";
import { importsDenied, type ImportEvidence } from "./imports.ts";
import { retargetedReason } from "./merge.ts";

/**
 * Characters, whitespace collapsed, a review's assessment must have, so it says something: the
 * word `placeholder` has 11, and the report of #358 held nothing else. The build agent's refusal
 * reason has its own floor (`MIN_REASON_CHARS` in `../build/budget.ts`).
 */
export const MIN_ASSESSMENT_CHARS = 100;

/** What the agent returns after reviewing. Every field is required but `previous`. */
export const reviewSchema = z.object({
  verdict: z
    .enum(["approve", "request-changes", "comment"])
    .describe(
      "approve: you read the whole change and would merge it as is. request-changes: something must change before it merges. comment: you cannot judge it, or have only questions",
    ),
  summary: z
    .string()
    .describe(
      `Markdown, at most 3 sentences, at least ${MIN_ASSESSMENT_CHARS} characters: your assessment. Whether the change is right and meets the task or description, the main risk, and what would change your verdict (or what a person merging must check by hand). When you do not approve, say why. Do not describe the change, list what you read or ran, or repeat your findings. A shorter assessment does not count: an empty, blank or one-word one, like "placeholder", is no review, so it is never posted and the turn is asked again`,
    ),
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
  previous: z
    .array(
      z.object({
        finding: z
          .number()
          .int()
          .describe("The number the prompt gave the previous finding this one judges"),
        state: z
          .enum(["resolved", "still-open"])
          .describe(
            "resolved: this round fixed it. still-open: it must still change before the pull request merges",
          ),
        reason: z.string().describe("Markdown: why, in a sentence or two"),
      }),
    )
    .describe(
      "Only on a re-review, and only for the numbered findings its prompt showed: your judgement of each. Leave it out when the prompt shows no previous findings",
    )
    .optional(),
  checks: z
    .array(z.string())
    .describe(
      "The checks you ran, each a few words with its result, such as `vp run ready` passed. Not the files you read. Empty if none",
    ),
});

export type Review = z.infer<typeof reviewSchema>;
export type Finding = Review["findings"][number];
export type Verdict = Review["verdict"];

/**
 * How a re-review judged one finding of the verdict recorded on the head its round started from:
 * the number the prompt gave that finding, whether the round resolved it or left it open, and why.
 */
export type Judgement = NonNullable<Review["previous"]>[number];

/**
 * A finding as a recorded verdict keeps it (`fixFindings()`): the same shape, with the text
 * capped, and the severity as recorded, which a record written before the schema named one may
 * spell otherwise (`findingSeverity()`).
 */
export interface RecordedFinding {
  path: string;
  line: number;
  severity: string;
  body: string;
  /**
   * The id of the review comment the review posted it as, when it placed it inline: the answer
   * step replies to that comment (`answer.ts`). Missing for a finding the review kept in its
   * body, for every finding of a review GitHub refused inline (the 422 fallback), and on every
   * verdict recorded before the factory kept the ids.
   */
  comment?: number;
}

/**
 * The verdict recorded on the head a fix round started from, as the re-review reads it
 * (`ReviewAgent.verdict()`): the head itself, the run that posted the verdict, and the findings
 * that verdict recorded, capped.
 */
export interface PreviousReview {
  head: string;
  runId: string;
  findings: readonly RecordedFinding[];
}

/** A re-review: the verdict it read, and how it judged its findings. */
export interface ReReview extends PreviousReview {
  judgements: readonly Judgement[];
}

/**
 * The severity a recorded finding has, as a finding of a review: one the schema names as it is,
 * and anything else as `blocking`, so a severity the factory cannot read never lets an approval
 * through.
 */
export function findingSeverity(severity: string): Finding["severity"] {
  return severity === "suggestion" || severity === "question" ? severity : "blocking";
}

/** How many characters an assessment has, its runs of whitespace collapsed to one space. */
export function assessmentChars(summary: string): number {
  return Array.from(summary.replaceAll(/\s+/g, " ").trim()).length;
}

/**
 * Whether a report is usable: its assessment has `MIN_ASSESSMENT_CHARS` characters, whitespace
 * collapsed, so an empty, blank or one-word field is not usable. It reads the length and never the
 * meaning, as `credibleRefusal()` reads a build's reason, and it holds for every verdict and for a
 * re-review's judgements alike. A report it refuses is never posted as a verdict, never recorded
 * and never counted as an approval: the run drops it, findings and judgements included, and
 * reviews again (`ReviewWorkflow`); `effectiveVerdict()` refuses it whatever the run does.
 */
export function credibleAssessment(summary: string): boolean {
  return assessmentChars(summary) >= MIN_ASSESSMENT_CHARS;
}

/**
 * The verdict the factory acts on: an approval with a blocking finding is not one, and a report
 * whose assessment says nothing (`credibleAssessment()`) is no verdict at all, whatever it said.
 */
export function effectiveVerdict(review: Review): Verdict {
  if (review.verdict === "approve" && review.findings.some((f) => f.severity === "blocking")) {
    return "request-changes";
  }
  if (!credibleAssessment(review.summary)) return "comment";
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
   * The repository's policy at the base commit (`readPolicyFile`), which a planned task must also
   * obey; null when it was not read. Only a planned task needs it, and none merges without a valid
   * one.
   */
  policy: ParsedPolicy | null;
  /**
   * The paths in `paths` that are, or were, symbolic links or not files at all
   * (`nonFilePaths`); null when the factory could not read the modes, which counts every path
   * as one. Only a planned task needs it.
   */
  links: ReadonlySet<string> | null;
  /**
   * How many files GitHub listed (`listed`: the compare API's list when the review decides,
   * `pulls.listFiles` at merge) and how many the pull request says it changes (`changed_files`).
   * Only a planned task needs it: its `paths` are checked against the policy, so they must be every
   * path it changes.
   */
  fileCount: { listed: number; changed: number };
  /**
   * The base branch it merges into now, when that changed after the review read the old
   * base's skill and diff; null when it did not.
   */
  retargetedTo: string | null;
  /**
   * For a planned task: its task on the issue's approved board, read live from the board branch
   * against the policy at the base commit (and again, at the merge, against the policy at the base
   * branch's newest commit) (`readPlannedTask()`), or why it cannot be merged by the factory; null
   * when it was not read. Only a planned task needs it, and none merges without its task's `files`.
   */
  plannedTask: PlannedTask | null;
  /**
   * What the import check reads (`importsDenied()`): every changed file, and, for the ones
   * `importCheckedFiles()` names, its text at the reviewed head and at the base commit. Gathered
   * only while the policy's `auto_merge_except["planned-task"]` lists a path; null when it was
   * not gathered, which refuses the merge then, since the check fails closed.
   */
  imports: ImportEvidence | null;
  /**
   * What the bump-deps checks read (`bumpRefusal()`): every changed path, and each checked file's
   * content at the reviewed head and at the base commit (`bumpCheckedFiles()`). Only the weekly
   * upgrade's pull request needs it (`mergeKind()`); null when it was not gathered, which refuses
   * its merge, since the checks fail closed.
   */
  bump: BumpEvidence | null;
}

/**
 * A planned task's entry on its approved board as the merge rule reads it: the task's `files`, the
 * board's `source`, or why the board no longer stands for it (gone, unapproved, failing the
 * factory's checks, a person's task).
 */
export type PlannedTask =
  | { ok: true; files: string[]; source: BoardSource | null }
  | { ok: false; reason: string };

/**
 * What wrote a board without a planner run (`Board.source` in `src/plan/board.ts`): `bump` is the
 * weekly dependency upgrade's, whose one task's pull request merges under the bump checks
 * (`mergeKind()`).
 */
export type BoardSource = "implement" | "bug" | "bump";

/** The most files `pulls.listFiles` lists for one pull request. */
export const LIST_FILES_LIMIT = 3000;

export type Eligibility =
  | { eligible: true; as: "maintainer" }
  /** The build agent's pull request for task `task` of the plan board on issue `issue`. */
  | { eligible: true; as: "planned-task"; issue: number; task: string }
  /**
   * The weekly upgrade's pull request, opened by the App: from `factory/bump-deps` in this
   * repository, as the ones from before the upgrade became a board task were, with every commit
   * the App's. A review merges one only within the policy's `auto_merge["bump-deps"]` and its own
   * file checks (`bumpRefusal()`).
   */
  | { eligible: true; as: "bump-deps" }
  | { eligible: false; reason: string };

/** The App's own pull requests that merge only within the policy's `auto_merge` for their kind. */
export type AppKind = Extract<AutoMergeKind, "planned-task" | "bump-deps">;

/** How a merge refusal names the pull request of `kind`. */
const KIND_NAME: Record<AppKind, string> = {
  "planned-task": "planned task",
  "bump-deps": "weekly upgrade's pull request",
};

/**
 * The kind the App's own pull request `eligibility` describes merges under, or null for a
 * maintainer's: `planned-task` for one from a build branch, and `bump-deps` for the weekly
 * upgrade's — an open `factory/bump-deps` pull request from before the upgrade became a board
 * task, and a planned task whose board `source` is `bump` (`readPlannedTask()`), which comes from
 * a build branch too. `board` is that task's board, or null when the factory read none.
 */
export function mergeKind(
  eligibility: Eligibility,
  board: { source: BoardSource | null } | null = null,
): AppKind | null {
  if (!eligibility.eligible || eligibility.as === "maintainer") return null;
  if (eligibility.as === "planned-task" && board?.source === "bump") return "bump-deps";
  return eligibility.as;
}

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
 * - only a maintainer's pull request (its author can push) or the factory's own planned task;
 * - only when every changed path is known, so the rules below see all of them;
 * - never a change to `.github/`, `.agents/` or `.vite-hooks/`: workflows run with deploy
 *   secrets once merged, skills steer the agents, and hooks run on maintainers' machines (the
 *   weekly upgrade's pull request reads its own floor: only a workflow file whose actions are
 *   re-pinned);
 * - a planned task, built by the factory's agents from an approved plan board (a bug board from
 *   an untrusted issue included), also never changes a file that runs in CI or at deploy time
 *   (`isSensitivePath`), nor a path the base commit's policy forbids (`triageForbidden`), and
 *   merges only when that policy lists every changed path under `auto_merge["planned-task"]`
 *   (`autoMergeAllows`), none a symbolic link, and none under
 *   `auto_merge_except["planned-task"]` (`autoMergeExcept`, which narrows the allow list), and
 *   none of its files adds an import of a module that list names (`importsDenied()`, which fails
 *   closed on a dynamic import, a statement it cannot parse, a specifier it cannot resolve or a
 *   file it could not read), so a person merges every planned task by default; never when that
 *   policy is invalid or unread; and
 *   only when its task is still on the approved board and every changed path is within the task's
 *   `files`.
 *
 * The factory's triage agent no longer opens fix pull requests, so a `factory/triage-<n>` pull
 * request left from before is not the factory's to merge (`eligibility()` in `pr.ts`).
 *
 * The weekly upgrade's pull request (`mergeKind()`) merges as a bump-deps one does, whatever
 * branch it comes from: it obeys the policy for that kind (`policyRefusal`, so
 * `auto_merge["bump-deps"]` and `auto_merge_except["bump-deps"]` narrow it), and then its own
 * per-file checks (`bumpRefusal`): package.json fields, the workspace catalogues, the lockfile's
 * registry integrity, re-pinned actions, and source fixes only within the planned-task lists.
 * Those checks replace the planned-task area, sensitive-path and allow-list rules above. Its
 * source fixes may not add an import of a module `auto_merge_except["planned-task"]` names
 * (`importsDenied()`, as for a planned task), and the `.github/` floor lifts only for a workflow
 * file that passes its pin check.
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
  const task = input.plannedTask;
  // A planned task's board names the rules it merges under (`mergeKind()`), so one the factory
  // could not read is refused here, before a list that would name the wrong kind. Not `final`:
  // the board may record the pull request by the next review.
  if (input.eligibility.eligible && input.eligibility.as === "planned-task") {
    if (!task) return { merge: false, reason: "the factory could not read the task's plan board" };
    if (!task.ok) return { merge: false, reason: task.reason };
  }
  const kind = mergeKind(input.eligibility, task?.ok === true ? task : null);
  // The weekly upgrade's own checks read its floor: they refuse every `.github/`, `.agents/` and
  // `.vite-hooks/` path themselves, and lift `.github/` for a workflow file that only re-pins
  // actions, which the generic floor below would refuse whatever it holds.
  if (kind === "bump-deps") {
    return (
      policyRefusal(input, kind) ??
      bumpChecksRefusal(input) ??
      importsRefusal(input) ?? { merge: true }
    );
  }
  const forbidden = input.paths.filter(isTriageForbiddenPath);
  if (forbidden.length > 0) {
    return {
      merge: false,
      reason: `it changes ${listPaths(forbidden)}, which only a maintainer merges`,
    };
  }
  if (kind === "planned-task") {
    const refused =
      policyRefusal(input, kind) ?? importsRefusal(input) ?? plannedTaskRefusal(input);
    if (refused) return refused;
    const sensitive = input.paths.filter(isSensitivePath);
    if (sensitive.length > 0) {
      return {
        merge: false,
        reason: `this ${KIND_NAME[kind]} changes ${listPaths(sensitive)}, which run in CI or at deploy time`,
      };
    }
  }
  return { merge: true };
}

/**
 * `importsDenied()` for a planned task or a bump-deps pull request whose policy `policyRefusal()`
 * has already found valid: a file the change adds an import of a denied module to never merges
 * without a person, and the check fails closed on what it cannot read.
 */
function importsRefusal(input: Pick<MergeInput, "policy" | "imports">): MergeDecision | null {
  const policy = input.policy;
  // An invalid or unread policy is `policyRefusal()`'s refusal; there is nothing to deny.
  return policy?.ok ? importsDenied(policy.policy, input.imports) : null;
}

/**
 * `bumpRefusal()` for a bump-deps pull request whose policy `policyRefusal()` has already found
 * valid: its per-file checks fail closed, so evidence the factory could not gather refuses the
 * merge.
 */
function bumpChecksRefusal(input: Pick<MergeInput, "policy" | "bump">): MergeDecision | null {
  const policy = input.policy;
  // An invalid or unread policy is `policyRefusal()`'s refusal; there is nothing to check against.
  return policy?.ok ? bumpRefusal(policy.policy, input.bump) : null;
}

/**
 * Why a planned task that changes `paths` must not be merged by the factory under its approved
 * board (`plannedTask`), or null: the board was not read, no longer stands for the task, or a path
 * is outside the task's `files` (`areaViolations()`, as the build agent checks before it commits).
 * Read at the base commit when the review decides, and again at the newest one before the merge.
 */
export function plannedTaskRefusal(
  input: Pick<MergeInput, "paths" | "plannedTask">,
): MergeDecision | null {
  const task = input.plannedTask;
  if (!task) return { merge: false, reason: "the factory could not read the task's plan board" };
  if (!task.ok) return { merge: false, reason: task.reason };
  const area = areaViolations(
    input.paths.map((path) => ({ path, link: false })),
    task.files,
  );
  if (area) {
    return {
      merge: false,
      reason: `this planned task changes ${listPaths(area.outside)}, outside the task's files on the approved board`,
      final: true,
    };
  }
  return null;
}

/**
 * Why the repository's policy (`policy`, read at the base commit) refuses to merge an App pull
 * request of `kind` (a planned task or a bump-deps pull request) that changes `paths`, or null if
 * it allows it. It refuses a file list that may be incomplete
 * (`fileCount`: GitHub lists at most `LIST_FILES_LIMIT` files), an invalid or unread policy, a path
 * the policy forbids (`triage_forbidden`; for bump-deps, the paths the repository names, since its
 * floor lets a re-pinned workflow file through), or a symbolic link (`links`) that can stand in for
 * one, as `touchesPattern` explains, any path its `auto_merge_except[kind]` lists (`autoMergeExcept`,
 * which
 * a person merges whatever the allow list says), and then any path its `auto_merge[kind]` does
 * not list (`autoMergeAllows`), and any symbolic link, or any path at all when the modes are
 * unknown. The merge step checks it again against the newest base commit.
 */
export function policyRefusal(
  input: Pick<MergeInput, "paths" | "policy" | "links" | "fileCount">,
  kind: AppKind,
): MergeDecision | null {
  const { listed, changed } = input.fileCount;
  if (listed >= LIST_FILES_LIMIT || listed !== changed) {
    return {
      merge: false,
      reason: `GitHub listed ${listed} of the ${changed} files this ${KIND_NAME[kind]} changes, so the factory cannot check them all`,
    };
  }
  if (!input.policy?.ok) {
    const state = input.policy ? "is invalid" : "could not be read";
    return { merge: false, reason: `the base commit's ${inlineCode(POLICY_PATH)} ${state}` };
  }
  return (
    matchRefusal(
      input,
      // bump-deps' floor lets a workflow file through where only actions are re-pinned
      // (`bumpRefusal()`), so only the paths the repository names bar it.
      kind === "bump-deps"
        ? policyTriageForbidden(input.policy.policy)
        : triageForbidden(input.policy.policy),
      `the repository's policy forbids a ${KIND_NAME[kind]}`,
      kind,
    ) ??
    matchRefusal(
      input,
      autoMergeExcept(input.policy.policy, kind),
      `the repository's policy lists under auto_merge_except["${kind}"], so a person must merge this pull request`,
      kind,
    ) ??
    autoMergeRefusal(input, input.policy.policy, kind)
  );
}

/**
 * Why an App pull request of `kind` that changes `paths` must be merged by a person under
 * `policy`, which must list each of them under `auto_merge[kind]`, or null if none must. A symbolic link (by
 * `links`, or any path when they are unknown) never merges without a person.
 */
function autoMergeRefusal(
  input: Pick<MergeInput, "paths" | "links">,
  policy: RepoPolicy,
  kind: AppKind,
): MergeDecision | null {
  const allows = autoMergeAllows(policy, kind);
  const listed = policy.auto_merge[kind].length > 0;
  const name = KIND_NAME[kind];
  const outside = input.paths.filter((path) => !allows({ path, link: false }));
  if (outside.length > 0) {
    return {
      merge: false,
      reason: listed
        ? `the repository's policy does not list ${outside.length === 1 ? "one" : outside.length} of the paths it changes under \`auto_merge.${kind}\`, so a person merges it`
        : `the repository's policy lists no path under \`auto_merge.${kind}\`, so a person merges every ${name}`,
      final: true,
    };
  }
  const links = input.links;
  const linked = input.paths.filter((path) => links === null || links.has(path));
  if (linked.length > 0) {
    return links === null
      ? {
          merge: false,
          reason: `this ${name} changes ${listPaths(linked)}, each of which may be a symbolic link (the factory could not read their modes), and a symbolic link never merges without a person`,
        }
      : {
          merge: false,
          reason: `this ${name} changes ${listPaths(linked)}, a symbolic link or other non-file, so a person must merge this pull request`,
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
  kind: AppKind,
): MergeDecision | null {
  const direct = input.paths.filter((path) => matches({ path, link: false }));
  if (direct.length > 0) {
    return {
      merge: false,
      reason: `this ${KIND_NAME[kind]} changes ${listPaths(direct)}, which ${what}`,
      final: true,
    };
  }
  const links = input.links;
  const linked = input.paths.filter(
    (path) => (links === null || links.has(path)) && matches({ path, link: true }),
  );
  if (linked.length > 0) {
    const modes =
      links === null
        ? "each of which may be a symbolic link (the factory could not read their modes)"
        : "a symbolic link or other non-file";
    return {
      merge: false,
      reason: `this ${KIND_NAME[kind]} changes ${listPaths(linked)}, ${modes}, which can stand in for a path ${what}`,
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
): {
  inline: InlineComment[];
  general: Finding[];
  /**
   * The index in `findings` of each inline comment, in the order GitHub posts them, so the
   * review's comments can be matched to the findings they post by that order alone (`#post()`),
   * never by path and line, which two findings may share.
   */
  placed: number[];
} {
  const inline: InlineComment[] = [];
  const general: Finding[] = [];
  const placed: number[] = [];
  findings.forEach((finding, index) => {
    const path = repoPath(finding.path);
    if (finding.line > 0 && commentable.get(path)?.has(finding.line)) {
      inline.push({
        path,
        line: finding.line,
        side: "RIGHT",
        body: `${SEVERITY[finding.severity]}: ${agentMarkdown(finding.body.trim(), repo, headSha, { comment: true })}`,
      });
      placed.push(index);
    } else {
      general.push(finding);
    }
  });
  return { inline, general, placed };
}

/** Identifies a run's review, so a retried step finds it instead of posting a second one. */
export function reviewMarker(runId: string): string {
  return `<!-- oxc-factory:review run=${runId} -->`;
}

/** Identifies a run's comment that it approved but did not merge. */
export function mergeMarker(runId: string): string {
  return `<!-- oxc-factory:review-merge run=${runId} -->`;
}

/** Identifies a run's note that its review could not finish, so a retried step updates it. */
export function incompleteMarker(runId: string): string {
  return `<!-- oxc-factory:review-incomplete run=${runId} -->`;
}

/**
 * Why a run posted no review: every review turn's sandbox stopped (`sandbox`), or every turn's
 * report had no usable assessment (`assessment`).
 */
export type IncompleteReviewWhy = "sandbox" | "assessment";

/** What the run says about an incomplete review of `why`, in a fixed phrase. */
export function incompleteReason(why: IncompleteReviewWhy): string {
  return why === "sandbox"
    ? "the review's sandbox stopped"
    : "the review's report had no usable assessment";
}

/**
 * The note a run posts instead of a review when no review turn gave it one: fixed text, never the
 * model's, so a partial review is never posted as a verdict.
 */
export function renderIncomplete(
  runId: string,
  headSha: string,
  queued = false,
  why: IncompleteReviewWhy = "sandbox",
): string {
  const again = queued
    ? "A writer can add `merge: run` or comment `/merge` to queue the merge again."
    : "A writer can comment `/review` to run it again.";
  const stopped =
    why === "sandbox"
      ? "its sandbox stopped before the review could finish"
      : "its report had no usable assessment of the change";
  return [
    incompleteMarker(runId),
    `The review of ${headSha.slice(0, 12)} is incomplete: ${stopped}, so no verdict was posted. ${again}`,
  ].join("\n\n");
}

/**
 * Identifies a run's answer to a writer's `/fix` it did not hand on, so a retried step updates
 * its own answer instead of posting another.
 */
export function fixMarker(runId: string): string {
  return `<!-- oxc-factory:review-fix run=${runId} -->`;
}

/**
 * Which retry a run that approved and did not merge names: the `/review` comment a maintainer
 * reruns it with, the merge label or `/merge` comment the rebase queue entered it by, or nothing
 * when the end is final.
 */
export type NotMergedRetry = "review" | "merge-label" | "merge-command" | null;

/**
 * The comment when a run promised to merge and then did not. `retry` names whose retry it
 * says: `review` when another `/review` could merge it, `merge-label` for a run the rebase
 * queue handed over from the merge label — its hand-back has just taken the label off, and on a
 * head the factory rebased only the author's own `/review` lifts the refusal
 * (`personInstructsMerge()`), so the queue's retry is the label — or `merge-command` for one a
 * writer's `/merge` comment entered, whose retry is another `/merge`, and nothing when a final refusal (`policyRefusal`) leaves it to
 * a person.
 */
export function renderNotMergedComment(
  runId: string,
  headSha: string,
  reason: string,
  retry: NotMergedRetry,
): string {
  const next =
    retry === "review"
      ? " Comment `/review` to try again."
      : retry === "merge-label"
        ? ` Add the ${inlineCode(MERGE_LABEL, { comment: true })} label to try again.`
        : retry === "merge-command"
          ? ` Comment ${inlineCode(MERGE_COMMAND, { comment: true })} to try again.`
          : "";
  return `${mergeMarker(runId)}\nI approved this at ${headSha.slice(0, 7)} but did not merge it: ${neutralize(reason, { comment: true, ownTextAfter: true })}.${next}`;
}

/** One line of agent text: its whitespace collapsed. */
function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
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
  /**
   * The re-review: the verdict recorded on the head its round started from, and how it judged its
   * findings, which the comment lists. Null or absent for a first review.
   */
  previous?: ReReview | null;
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
      ? "**Merge:** I'll merge this once its checks pass, unless someone pushes first."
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
  if (input.previous && input.previous.findings.length > 0) {
    const judged = new Map(input.previous.judgements.map((one) => [one.finding, one] as const));
    lines.push("", `#### Previous findings at ${input.previous.head.slice(0, 7)}`, "");
    input.previous.findings.forEach((finding, index) => {
      const judgement = judged.get(index + 1);
      // Fail closed, as `reReviewed()` does: a finding the re-review left unjudged is still open
      // when it blocks, and only one that does not goes without a state.
      const state = judgement
        ? judgement.state === "resolved"
          ? "**resolved**"
          : "**still open**"
        : findingSeverity(finding.severity) === "blocking"
          ? "**not judged**, so still open"
          : "**not judged**";
      const why = judgement ? ` — ${agentText(judgement.reason.trim())}` : "";
      lines.push(
        `- ${index + 1}. ${SEVERITY[findingSeverity(finding.severity)]} ${blobLink(input.repo, input.headSha, finding.path, finding.line, { comment: true })}: ${state}${why}`,
      );
    });
  }
  const checks = review.checks.map((check) => oneLine(check)).filter((check) => check !== "");
  if (checks.length > 0) {
    lines.push("", `Verified: ${agentText(checks.join("; "))}`);
  }
  lines.push(
    "",
    `<sub>oxc-factory review agent (a language model; it can be wrong) at ${input.headSha.slice(0, 7)} · run \`${input.runId}\` · comment \`/review\` to rerun</sub>`,
  );
  return lines.join("\n");
}
