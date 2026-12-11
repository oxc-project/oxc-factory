import { describe, expect, it } from "vite-plus/test";
import { selfReviewOutcome } from "./self-review.ts";

const verified = { implemented: true, reason: "", summary: "Adds the note.", tests: [] };
const fixed = { implemented: true, reason: "", summary: "Adds the note, and its test.", tests: [] };

describe("selfReviewOutcome", () => {
  it("commits a self-review's fix that passed verification, with its own report", () => {
    expect(selfReviewOutcome({ verified, report: fixed, ranOut: false, ok: true })).toEqual({
      keepVerified: false,
      report: fixed,
    });
  });

  it("keeps the verified change when the self-review's fix failed verification", () => {
    // Whatever the check refused it for: the area, the floor, the policy or `vp run ready`.
    expect(selfReviewOutcome({ verified, report: fixed, ranOut: false, ok: false })).toEqual({
      keepVerified: true,
      report: verified,
    });
    expect(selfReviewOutcome({ verified, report: null, ranOut: false, ok: false })).toEqual({
      keepVerified: true,
      report: verified,
    });
  });

  it("commits the change but keeps the verified report when the turn's own says nothing", () => {
    // A report forced at the turn's last step.
    expect(selfReviewOutcome({ verified, report: fixed, ranOut: true, ok: true })).toEqual({
      keepVerified: false,
      report: verified,
    });
    // No report at all.
    expect(selfReviewOutcome({ verified, report: null, ranOut: false, ok: true })).toEqual({
      keepVerified: false,
      report: verified,
    });
    // A report that says the task is not built: the change passed, so it goes as it is.
    const refused = {
      implemented: false,
      reason: "A maintainer must decide.",
      summary: "",
      tests: [],
    };
    expect(selfReviewOutcome({ verified, report: refused, ranOut: false, ok: true })).toEqual({
      keepVerified: false,
      report: verified,
    });
  });
});
