/**
 * What the build does with its self-review's result, kept pure so it is unit-tested: the turn
 * reviews the change after the factory's own checks passed and fixes what a reviewer would block
 * on, and the factory checks what it left once more. A fix that fails that check is never
 * committed: the pull request keeps the change the factory verified before the self-review, which
 * a fix round's review then sees as any other change (the plan's answer to q2 of #155).
 */
import type { BuildReport } from "./report.ts";

/** What the pull request commits and shows after the self-review. */
export interface SelfReviewOutcome {
  /**
   * The pull request commits the change the factory verified before the self-review, which the
   * build kept (`self-review-kept`), not what the sandbox holds now: the self-review's fix failed
   * verification, and the verified change is the one that passed everything a pull request needs.
   */
  keepVerified: boolean;
  /** The report the pull request shows: the self-review's when it is usable, else the verified one. */
  report: BuildReport;
}

/**
 * What a self-review leaves for the pull request. A change that fails the factory's check
 * (`ok: false`, whatever the check refused it for) is not committed, and the verified change goes
 * with the report it was verified with. A change that passes it goes as it is, with the
 * self-review's report when that report is usable: it ran within its budget and says the task is
 * built. A report forced at the turn's last step, one that missed its schema (none), or one that
 * says the task is not built, says nothing about the change, so the verified report stays.
 */
export function selfReviewOutcome(input: {
  /** The report the change was verified with, before the self-review. */
  verified: BuildReport;
  /** The self-review turn's report, or null when it gave none or one that missed its schema. */
  report: BuildReport | null;
  /** The turn used its whole step budget, so Think let it only report. */
  ranOut: boolean;
  /** The factory's check of what the self-review left passed (area, floor, policy, `vp run ready`). */
  ok: boolean;
}): SelfReviewOutcome {
  const { verified, report, ranOut, ok } = input;
  if (!ok) return { keepVerified: true, report: verified };
  const usable = !ranOut && report !== null && report.implemented;
  return { keepVerified: false, report: usable ? report : verified };
}
