import { describe, expect, it } from "vite-plus/test";
import {
  checkRunVerdict,
  commitStatusVerdict,
  judgeChecks,
  requiredCheckNames,
  type CheckReading,
} from "./checks.ts";

/** A reading of a check named `name`, saying `verdict`. */
function reading(name: string, verdict: CheckReading["verdict"]): CheckReading {
  return { name, verdict };
}

describe("requiredCheckNames", () => {
  it("reads the classic protection's contexts and checks", () => {
    expect(
      requiredCheckNames(
        {
          required_status_checks: {
            enforcement_level: "everyone",
            contexts: ["ci", "lint"],
            checks: [{ context: "types" }],
          },
        },
        [],
      ),
    ).toEqual(["ci", "lint", "types"]);
  });

  it("reads the branch rules' required checks", () => {
    expect(
      requiredCheckNames(null, [
        { type: "merge_queue" },
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "ci" }, { context: "docs" }] },
        },
      ]),
    ).toEqual(["ci", "docs"]);
  });

  it("reads no required checks from protection that is off, or from none at all", () => {
    expect(
      requiredCheckNames(
        {
          required_status_checks: {
            enforcement_level: "off",
            contexts: ["ci"],
          },
        },
        [],
      ),
    ).toEqual([]);
    expect(requiredCheckNames(undefined, [])).toEqual([]);
  });
});

describe("checkRunVerdict", () => {
  it("passes a success, a neutral and a skipped run", () => {
    for (const conclusion of ["success", "neutral", "skipped"]) {
      expect(checkRunVerdict({ status: "completed", conclusion })).toBe("success");
    }
  });

  it("reads each red conclusion as red", () => {
    for (const conclusion of ["failure", "cancelled", "timed_out", "action_required"]) {
      expect(checkRunVerdict({ status: "completed", conclusion })).toBe("red");
    }
  });

  it("reads a pending, a stale or an unknown run as unknown", () => {
    expect(checkRunVerdict({ status: "in_progress", conclusion: null })).toBe("unknown");
    expect(checkRunVerdict({ status: "queued", conclusion: null })).toBe("unknown");
    expect(checkRunVerdict({ status: "completed", conclusion: "stale" })).toBe("unknown");
    expect(checkRunVerdict({ status: "completed", conclusion: null })).toBe("unknown");
  });
});

describe("commitStatusVerdict", () => {
  it("reads error and failure as red, success as success and pending as unknown", () => {
    expect(commitStatusVerdict({ state: "error" })).toBe("red");
    expect(commitStatusVerdict({ state: "failure" })).toBe("red");
    expect(commitStatusVerdict({ state: "success" })).toBe("success");
    expect(commitStatusVerdict({ state: "pending" })).toBe("unknown");
  });
});

describe("judgeChecks", () => {
  it("is red when any required check is red, whatever the others say", () => {
    expect(judgeChecks(["ci", "lint"], [reading("ci", "red"), reading("lint", "success")])).toBe(
      "red",
    );
    // A red check is red even while another required one has not finished.
    expect(judgeChecks(["ci", "lint"], [reading("ci", "red"), reading("lint", "unknown")])).toBe(
      "red",
    );
  });

  it("is green when every required check is a success", () => {
    expect(
      judgeChecks(["ci", "lint"], [reading("ci", "success"), reading("lint", "success")]),
    ).toBe("green");
    // A check that is not required says nothing.
    expect(judgeChecks(["ci"], [reading("ci", "success"), reading("docs", "red")])).toBe("green");
  });

  it("is unknown when a required check is pending, missing, or has a red and a success", () => {
    expect(
      judgeChecks(["ci", "lint"], [reading("ci", "success"), reading("lint", "unknown")]),
    ).toBe("unknown");
    expect(judgeChecks(["ci"], [reading("docs", "success")])).toBe("unknown");
    expect(judgeChecks(["ci"], [reading("ci", "success"), reading("ci", "red")])).toBe("red");
    expect(judgeChecks(["ci"], [reading("ci", "success"), reading("ci", "unknown")])).toBe(
      "unknown",
    );
  });

  it("judges every reading on the sha when the branch requires no checks", () => {
    expect(judgeChecks([], [reading("ci", "success"), reading("docs", "success")])).toBe("green");
    expect(judgeChecks([], [reading("ci", "success"), reading("docs", "red")])).toBe("red");
    expect(judgeChecks([], [reading("ci", "success"), reading("docs", "unknown")])).toBe("unknown");
    // No check at all: nothing on the commit is red.
    expect(judgeChecks([], [])).toBe("green");
  });
});
