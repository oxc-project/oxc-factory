/**
 * The base checks reader: what a commit's checks say, judged against the checks the default branch
 * requires. It reads the branch's classic protection and the rulesets that apply to it the way
 * `hasRequiredChecks()` does (`review/merge.ts`), then the check runs and commit statuses on the
 * given sha, the way `loadCheckGate()` reads them (`review/pr.ts`). Unlike the merge gate it can
 * say red as well as green: `loadCheckGate()` answers only whether checks are required.
 *
 * The answer is `red`, `green` or `unknown`:
 *
 * - red: a required check is `failure`, `cancelled`, `timed_out` or `action_required`, or a
 *   commit status is `error` or `failure`. One red required check makes the base red;
 * - green: every required check is a success, `success`, `neutral` or `skipped`;
 * - unknown: a required check is pending or `stale`, no run or status carries its name, or a read
 *   failed. With no required checks, every latest run and status on the sha counts, by the same
 *   rules; a commit with no check at all is green, since nothing on it is red.
 *
 * A rate-limited read is thrown, as in `loadCheckGate()`, so the step retries it; a read GitHub
 * refuses for want of permission reads as unknown. Only a read of the default branch's current
 * head may set or clear the hold (`recordMainRead()` in `./main.ts`), which is why the answer names
 * both the sha it read and the head it saw.
 */
import { httpStatus, type Octokit, type RepoRef } from "../github.ts";
import { isRateLimited } from "../review/pr.ts";
import type { CheckState } from "./report.ts";

/** The classic branch protection the branch API returns, as far as the required checks go. */
export interface BranchProtection {
  required_status_checks?: {
    /** `off` when the branch does not enforce them. */
    enforcement_level?: string;
    /** The required contexts, as the older API names them. */
    contexts?: readonly string[];
    /** The required checks, as the newer API names them. */
    checks?: readonly { context?: string }[];
  };
}

/** One rule of the branch-rules API, as the required checks rule holds them. */
export interface BranchRule {
  type: string;
  parameters?: unknown;
}

/** What one check run or commit status says about the commit it is on. */
export type CheckVerdict = "success" | "red" | "unknown";

/** One check on the commit: its name, and what it says. */
export interface CheckReading {
  name: string;
  verdict: CheckVerdict;
}

/** What a read of the default branch says about a commit, and the head it saw. */
export interface BaseChecks {
  /**
   * The default branch's head sha when the read began, or null when the branch itself could not
   * be read.
   */
  head: string | null;
  /** The sha whose checks were read: the commit the caller asked about. */
  sha: string;
  /** What the checks say: red, green, or unknown. */
  state: CheckState;
}

/**
 * The names of the checks the base branch requires, from its classic branch protection (the
 * branch API's `protection`) and the rulesets that apply to it (the branch-rules API), read the
 * way `hasRequiredChecks()` reads them. A required entry with no name cannot be matched to a run
 * or a status, so it is left out.
 */
export function requiredCheckNames(
  protection: BranchProtection | null | undefined,
  rules: readonly BranchRule[],
): string[] {
  const names = new Set<string>();
  const classic = protection?.required_status_checks;
  if (classic && classic.enforcement_level !== "off") {
    for (const context of classic.contexts ?? []) names.add(context);
    for (const check of classic.checks ?? []) {
      if (check.context) names.add(check.context);
    }
  }
  for (const rule of rules) {
    if (rule.type !== "required_status_checks") continue;
    const params = rule.parameters as
      | { required_status_checks?: readonly { context?: string }[] }
      | undefined;
    for (const check of params?.required_status_checks ?? []) {
      if (check.context) names.add(check.context);
    }
  }
  return [...names];
}

/**
 * What a check run says: a run that has not completed is pending, whatever conclusion it carries;
 * `success`, `neutral` and `skipped` pass; `failure`, `cancelled`, `timed_out` and
 * `action_required` are red; anything else, `stale` included, reads as unknown.
 */
export function checkRunVerdict(run: { status: string; conclusion: string | null }): CheckVerdict {
  if (run.status !== "completed") return "unknown";
  switch (run.conclusion) {
    case "success":
    case "neutral":
    case "skipped":
      return "success";
    case "failure":
    case "cancelled":
    case "timed_out":
    case "action_required":
      return "red";
    default:
      return "unknown";
  }
}

/** What a commit status says: `error` and `failure` are red, `success` passes, pending waits. */
export function commitStatusVerdict(status: { state: string }): CheckVerdict {
  switch (status.state) {
    case "success":
      return "success";
    case "error":
    case "failure":
      return "red";
    default:
      return "unknown";
  }
}

/**
 * What `readings` say for the checks `required` names: red when any required check is red, green
 * when every one is a success, and unknown otherwise — a pending or `stale` one, or one no
 * reading carries. With no required checks every reading counts, by the same rules, and a commit
 * with no reading at all is green: nothing on it is red.
 */
export function judgeChecks(
  required: readonly string[],
  readings: readonly CheckReading[],
): CheckState {
  if (required.length === 0) return judgeReadings(readings);
  const verdicts = required.map((name) => nameVerdict(name, readings));
  if (verdicts.includes("red")) return "red";
  return verdicts.includes("unknown") ? "unknown" : "green";
}

/** One required check's verdict: red wins over unknown, which wins over a success. */
function nameVerdict(name: string, readings: readonly CheckReading[]): CheckVerdict {
  const mine = readings.filter((reading) => reading.name === name);
  if (mine.length === 0) return "unknown";
  if (mine.some((reading) => reading.verdict === "red")) return "red";
  return mine.some((reading) => reading.verdict === "unknown") ? "unknown" : "success";
}

/** Every reading's verdict, as red, unknown or green. */
function judgeReadings(readings: readonly CheckReading[]): CheckState {
  if (readings.some((reading) => reading.verdict === "red")) return "red";
  return readings.some((reading) => reading.verdict === "unknown") ? "unknown" : "green";
}

/**
 * Reads the default branch's required checks, then the check runs and commit statuses on `sha`,
 * live, and says what they mean for it (`judgeChecks()`). A 403 or 404 for the branch rules reads
 * as no required checks, as in `hasRequiredChecks()`; for the branch, the checks or the statuses,
 * as unknown. A rate-limited read, or any other failure, is thrown, so the step retries it.
 */
export async function readBaseChecks(
  github: Octokit,
  ref: RepoRef,
  branch: string,
  sha: string,
): Promise<BaseChecks> {
  let head: string | null;
  let protection: BranchProtection | null | undefined;
  try {
    const { data } = await github.rest.repos.getBranch({ ...ref, branch });
    head = data.commit.sha;
    protection = data.protection;
  } catch (error) {
    if (!unreadable(error)) throw error;
    return { head: null, sha, state: "unknown" };
  }
  const rules = await github
    .paginate(github.rest.repos.getBranchRules, { ...ref, branch, per_page: 100 })
    .catch((error: unknown) => {
      if (unreadable(error)) return [];
      throw error;
    });
  const required = requiredCheckNames(protection, rules);
  const runs = await github
    .paginate(github.rest.checks.listForRef, { ...ref, ref: sha, filter: "latest", per_page: 100 })
    .catch((error: unknown) => {
      if (unreadable(error)) return null;
      throw error;
    });
  const statuses = await latestStatuses(github, ref, sha).catch((error: unknown) => {
    if (unreadable(error)) return null;
    throw error;
  });
  if (runs === null || statuses === null) return { head, sha, state: "unknown" };
  const readings: CheckReading[] = [
    ...runs.map((run) => ({ name: run.name, verdict: checkRunVerdict(run) })),
    ...statuses.map((status) => ({ name: status.context, verdict: commitStatusVerdict(status) })),
  ];
  return { head, sha, state: judgeChecks(required, readings) };
}

/**
 * Whether GitHub answered that the App may not read it: 404 for what is not there, 403 for want
 * of a permission. A rate-limited 403 is not unreadable: it is waited out, not taken as unknown.
 */
function unreadable(error: unknown): boolean {
  const code = httpStatus(error);
  return code === 404 || (code === 403 && !isRateLimited(error));
}

/**
 * The statuses on `sha`, from the combined status, which Octokit's paginate() cannot page: the
 * latest status of each context, newest first.
 */
async function latestStatuses(
  github: Octokit,
  ref: RepoRef,
  sha: string,
): Promise<{ context: string; state: string }[]> {
  const statuses: { context: string; state: string }[] = [];
  for (let page = 1; ; page++) {
    const { data } = await github.rest.repos.getCombinedStatusForRef({
      ...ref,
      ref: sha,
      per_page: 100,
      page,
    });
    statuses.push(...data.statuses);
    if (data.statuses.length < 100 || statuses.length >= data.total_count) return statuses;
  }
}
