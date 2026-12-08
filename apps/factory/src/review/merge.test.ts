import { describe, expect, it } from "vite-plus/test";
import { MERGE_LABEL } from "../rebase/webhook.ts";
import {
  checkRunResult,
  commitStatusResults,
  COMPARE_FILE_CAP,
  comparedFiles,
  graphqlRefusal,
  hasRequiredChecks,
  QUEUE_REMOVED_REASON,
  queueEnd,
  queueProgress,
  refusedForMergeQueue,
  requiresMergeQueue,
  mergeReadiness,
  needsCheckGate,
  NO_CHECKS_GRACE_CHECKS,
  UNREADABLE_CHECKS_REASON,
  stopReason,
  waitedReason,
  type CheckResult,
  type MergeState,
} from "./merge.ts";
import { isRateLimited, isTransient, rateLimitWaitMs } from "./pr.ts";

const SHA = "8c79f1f232351812ea917f1f38fd8b9508dba0af";
const REVIEWED = { headSha: SHA, baseRef: "main" };

function state(overrides: Partial<MergeState> = {}): MergeState {
  return { open: true, headSha: SHA, baseRef: "main", draft: false, labels: [], ...overrides };
}

function file(filename: string) {
  return { filename, status: "modified", additions: 1, deletions: 0 };
}

describe("comparedFiles", () => {
  it("is complete below the compare API's cap", () => {
    const listed = comparedFiles([file("a.ts"), file("b.ts")]);
    expect(listed.complete).toBe(true);
    expect(listed.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("is incomplete at the cap, or when GitHub omits the files", () => {
    const capped = Array.from({ length: COMPARE_FILE_CAP }, (_, i) => file(`f${i}.ts`));
    expect(comparedFiles(capped).complete).toBe(false);
    expect(comparedFiles(undefined)).toEqual({ files: [], complete: false });
  });
});

describe("stopReason", () => {
  it("lets the reviewed, open, ready head merge", () => {
    expect(stopReason(state(), REVIEWED)).toBeNull();
  });

  it("stops on a close, a draft or review: skip", () => {
    const stopped = (reason: string) => ({ status: "stopped", reason });
    expect(stopReason(state({ open: false }), REVIEWED)).toEqual(stopped("it was closed"));
    expect(stopReason(state({ draft: true }), REVIEWED)).toEqual(stopped("it became a draft"));
    expect(stopReason(state({ labels: ["Review: Skip"] }), REVIEWED)).toEqual(
      stopped("it was labeled review: skip"),
    );
  });

  it("is superseded by a push, whose own run reviews the new head", () => {
    expect(stopReason(state({ headSha: "0".repeat(40) }), REVIEWED)).toEqual({
      status: "superseded",
      reason: "someone pushed to it",
    });
  });

  it("does not merge a retargeted pull request, and says why, since no run starts for it", () => {
    expect(stopReason(state({ baseRef: "next" }), REVIEWED)).toEqual({
      status: "not-merged",
      reason: "its base branch changed to `next` after the review read the old one",
    });
  });

  it("stops a merge the rebase queue ordered when the writer took the merge label off", () => {
    const order = { queued: true, byLabel: true };
    expect(stopReason(state({ labels: [MERGE_LABEL] }), REVIEWED, order)).toBeNull();
    expect(stopReason(state(), REVIEWED, order)).toEqual({
      status: "stopped",
      reason: `it is no longer labeled ${MERGE_LABEL}`,
    });
  });

  it("reads the merge label only for the queue's merge, not for every review run", () => {
    expect(stopReason(state(), REVIEWED)).toBeNull();
    expect(stopReason(state(), REVIEWED, { queued: false, byLabel: false })).toBeNull();
    // A `/merge` entry merges without the label.
    expect(stopReason(state(), REVIEWED, { queued: true, byLabel: false })).toBeNull();
    expect(stopReason(state({ labels: [MERGE_LABEL] }), REVIEWED)).toBeNull();
  });
});

describe("mergeReadiness", () => {
  const required = { required: true } as const;
  const none = (...checks: CheckResult[]) => ({ required: false, checks }) as const;
  const unreadable = { required: false, checks: null } as const;
  const passed = (name: string): CheckResult => ({ name, completed: true, passed: true });
  const pending = (name: string): CheckResult => ({ name, completed: false, passed: false });
  const failed = (name: string): CheckResult => ({ name, completed: true, passed: false });
  const late = NO_CHECKS_GRACE_CHECKS;

  it("merges once the required checks pass, whatever other checks say", () => {
    for (const s of ["clean", "unstable", "has_hooks"]) {
      expect(mergeReadiness(s, required, 0)).toEqual({ state: "ready" });
    }
  });

  it("without required checks, waits for every check on the commit", () => {
    for (const s of ["clean", "unstable", "has_hooks"]) {
      expect(mergeReadiness(s, none(passed("ci"), pending("lint")), 0)).toEqual({
        state: "wait",
        check: { name: "lint", failed: false },
      });
      expect(mergeReadiness(s, none(passed("ci"), passed("lint")), 0)).toEqual({ state: "ready" });
    }
  });

  it("without required checks, waits out a failed check in case it is re-run", () => {
    expect(mergeReadiness("unstable", none(pending("ci"), failed("lint")), late)).toEqual({
      state: "wait",
      check: { name: "lint", failed: true },
    });
  });

  it("waits a few merge checks for a first check before taking none as passed", () => {
    for (const s of ["clean", "has_hooks"]) {
      for (let before = 0; before < NO_CHECKS_GRACE_CHECKS; before++) {
        expect(mergeReadiness(s, none(), before)).toEqual({ state: "wait", noChecks: true });
      }
      expect(mergeReadiness(s, none(), late)).toEqual({ state: "ready" });
    }
    expect(mergeReadiness("unstable", none(), late)).toEqual({ state: "wait" });
  });

  it("refuses every state when it cannot read the checks, naming the permissions", () => {
    for (const s of ["clean", "has_hooks", "unstable"]) {
      for (const before of [0, late, late + 5]) {
        expect(mergeReadiness(s, unreadable, before)).toEqual({
          state: "refused",
          reason: UNREADABLE_CHECKS_REASON,
        });
      }
    }
    expect(UNREADABLE_CHECKS_REASON).toContain("Checks and Commit statuses");
  });

  it("waits while GitHub blocks the merge or is still computing", () => {
    for (const s of ["blocked", "unknown", "draft"]) {
      expect(needsCheckGate(s)).toBe(false);
      expect(mergeReadiness(s, undefined, 0)).toEqual({ state: "wait" });
    }
  });

  it("refuses what waiting cannot fix", () => {
    expect(needsCheckGate("dirty")).toBe(false);
    expect(mergeReadiness("dirty", undefined, 0)).toEqual({
      state: "refused",
      reason: "it has merge conflicts",
    });
    expect(mergeReadiness("behind", undefined, 0)).toMatchObject({ state: "refused" });
  });

  it("reads the checks only for the states that can merge", () => {
    for (const s of ["clean", "unstable", "has_hooks"]) expect(needsCheckGate(s)).toBe(true);
  });
});

describe("isRateLimited", () => {
  const error = (headers: Record<string, string>, message = "Forbidden") => ({
    status: 403,
    message,
    response: { headers },
  });

  it("counts server errors and rate limits as transient, not missing permissions", () => {
    expect(isTransient({ ...error({}), status: 502 })).toBe(true);
    expect(isTransient({ ...error({}), status: 500 })).toBe(true);
    expect(isTransient(error({ "retry-after": "60" }))).toBe(true);
    expect(isTransient(error({}))).toBe(false);
    expect(isTransient({ ...error({}), status: 404 })).toBe(false);
    expect(isTransient({ ...error({}), status: 422 })).toBe(false);
    expect(isTransient(new Error("no status"))).toBe(false);
  });

  it("waits as long as GitHub asks before retrying a rate-limited call", () => {
    const now = 1_700_000_000_000;
    expect(rateLimitWaitMs(error({ "retry-after": "90" }), now)).toBe(90_000);
    // retry-after wins over the reset time.
    expect(
      rateLimitWaitMs(
        error({ "retry-after": "2", "x-ratelimit-reset": String(now / 1000 + 600) }),
        now,
      ),
    ).toBe(2_000);
    expect(
      rateLimitWaitMs(
        error({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 600) }),
        now,
      ),
    ).toBe(600_000);
    // A reset already past still waits a second.
    expect(
      rateLimitWaitMs(
        error({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 - 5) }),
        now,
      ),
    ).toBe(1_000);
    // A secondary limit, with requests left, waits a minute whatever the reset says, and so does
    // retry-after: 0, or no header at all.
    for (const headers of [
      { "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(now / 1000 + 3000) },
      { "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(now / 1000 + 2) },
      { "x-ratelimit-reset": String(now / 1000 + 600) },
      { "retry-after": "0" },
      { "retry-after": "0", "x-ratelimit-remaining": "4000" },
      {},
    ] as Array<Record<string, string>>) {
      expect(
        rateLimitWaitMs(error(headers, "You have exceeded a secondary rate limit"), now),
        JSON.stringify(headers),
      ).toBe(60_000);
    }
    // retry-after: 0 on the primary limit waits for its reset.
    expect(
      rateLimitWaitMs(
        error({
          "retry-after": "0",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(now / 1000 + 30),
        }),
        now,
      ),
    ).toBe(30_000);
    expect(rateLimitWaitMs(error({ "retry-after": "soon" }), now)).toBe(60_000);
  });

  it("tells GitHub's rate limits from a missing permission", () => {
    expect(isRateLimited(error({ "x-ratelimit-remaining": "0" }))).toBe(true);
    expect(isRateLimited(error({ "retry-after": "60" }))).toBe(true);
    expect(isRateLimited(error({}, "You have exceeded a secondary rate limit"))).toBe(true);
    expect(isRateLimited(error({ "x-ratelimit-remaining": "4999" }))).toBe(false);
    expect(isRateLimited({ ...error({ "retry-after": "60" }), status: 429 })).toBe(true);
    expect(isRateLimited({ ...error({ "retry-after": "60" }), status: 500 })).toBe(false);
    expect(isRateLimited({ ...error({}), status: 429 })).toBe(true);
    expect(isRateLimited(new Error("Resource not accessible by integration"))).toBe(false);
  });
});

describe("check results", () => {
  it("counts success, neutral and skipped check runs as passed", () => {
    expect(checkRunResult({ name: "a", status: "completed", conclusion: "skipped" })).toEqual({
      name: "a",
      completed: true,
      passed: true,
    });
    expect(checkRunResult({ name: "a", status: "completed", conclusion: "failure" }).passed).toBe(
      false,
    );
    expect(checkRunResult({ name: "a", status: "in_progress", conclusion: null })).toEqual({
      name: "a",
      completed: false,
      passed: false,
    });
  });

  it("keeps the newest status of each context", () => {
    expect(
      commitStatusResults([
        { context: "ci", state: "success" },
        { context: "ci", state: "failure" },
        { context: "deploy", state: "pending" },
        { context: "lint", state: "error" },
      ]),
    ).toEqual([
      { name: "ci", completed: true, passed: true },
      { name: "deploy", completed: false, passed: false },
      { name: "lint", completed: true, passed: false },
    ]);
  });
});

describe("hasRequiredChecks", () => {
  it("reads classic branch protection", () => {
    const protection = (contexts: string[], enforcement_level = "everyone") => ({
      required_status_checks: { enforcement_level, contexts, checks: [] },
    });
    expect(hasRequiredChecks(protection(["ci"]), [])).toBe(true);
    expect(hasRequiredChecks(protection([]), [])).toBe(false);
    expect(hasRequiredChecks(protection(["ci"], "off"), [])).toBe(false);
    expect(hasRequiredChecks(null, [])).toBe(false);
    expect(hasRequiredChecks({}, [])).toBe(false);
  });

  it("reads rulesets", () => {
    const rule = (checks: { context: string }[]) => ({
      type: "required_status_checks",
      parameters: { required_status_checks: checks, strict_required_status_checks_policy: false },
    });
    expect(hasRequiredChecks(undefined, [{ type: "deletion" }, rule([{ context: "ci" }])])).toBe(
      true,
    );
    expect(hasRequiredChecks(undefined, [rule([])])).toBe(false);
    expect(hasRequiredChecks(undefined, [{ type: "pull_request", parameters: {} }])).toBe(false);
  });
});

describe("waitedReason", () => {
  it("says what GitHub last reported", () => {
    expect(waitedReason("blocked", 30)).toMatch(/blocked the merge after 30 minutes/);
    expect(waitedReason("unknown", 30)).toMatch(/had not worked out/);
    expect(waitedReason(null, 30)).toMatch(/rate limit kept the factory .* for 30 minutes/);
    expect(waitedReason("weird", 30)).toContain("`weird`");
    expect(waitedReason("unstable", 30, { name: "ci", failed: false })).toMatch(
      /check `ci` had not completed after 30/,
    );
    expect(waitedReason("unstable", 30, { name: "lint`\n@x", failed: true })).toMatch(
      /check ``lint` @x`` failed and had not passed on a re-run after 30/,
    );
  });
});

describe("requiresMergeQueue", () => {
  it("finds a merge_queue rule among the branch's rules", () => {
    expect(
      requiresMergeQueue([
        { type: "required_status_checks" },
        { type: "merge_queue", parameters: { merge_method: "SQUASH" } },
      ] as { type: string }[]),
    ).toBe(true);
  });

  it("is false without one, and for unreadable rules (an empty list)", () => {
    expect(requiresMergeQueue([{ type: "pull_request" }, { type: "deletion" }])).toBe(false);
    expect(requiresMergeQueue([])).toBe(false);
  });
});

describe("refusedForMergeQueue", () => {
  const message =
    "Repository rule violations found\n\nChanges must be made through the merge queue";

  it("falls back to the queue only on the merge queue rule's 405", () => {
    expect(refusedForMergeQueue(405, message)).toBe(true);
    expect(refusedForMergeQueue(405, "Pull Request is not mergeable")).toBe(false);
    expect(refusedForMergeQueue(409, message)).toBe(false);
    expect(refusedForMergeQueue(undefined, message)).toBe(false);
  });
});

describe("queueProgress", () => {
  it("reports a merge only once GitHub has merged it", () => {
    expect(queueProgress({ merged: true, mergeCommit: SHA, isInMergeQueue: false })).toEqual({
      state: "merged",
      sha: SHA,
    });
    expect(queueProgress({ merged: false, mergeCommit: null, isInMergeQueue: true })).toEqual({
      state: "queued",
    });
  });

  it("reads an unmerged pull request out of the queue as removed", () => {
    expect(queueProgress({ merged: false, mergeCommit: null, isInMergeQueue: false })).toEqual({
      state: "removed",
      reason: QUEUE_REMOVED_REASON,
    });
  });
});

describe("queueEnd", () => {
  it("reports what the run did with the entry, and says why only when it has something to say", () => {
    expect(queueEnd("merged")).toEqual({ outcome: "merged", comment: false });
    expect(queueEnd("not-merged")).toEqual({ outcome: "not-merged", comment: true });
    expect(queueEnd("not-eligible")).toEqual({ outcome: "not-merged", comment: false });
    expect(queueEnd("skipped")).toEqual({ outcome: "skipped", comment: false });
    expect(queueEnd("stopped")).toEqual({ outcome: "skipped", comment: false });
    expect(queueEnd("superseded")).toEqual({ outcome: "superseded", comment: false });
    expect(queueEnd("failed")).toEqual({ outcome: "failed", comment: false });
  });
});

describe("graphqlRefusal", () => {
  const graphqlError = (errors: { type?: string; message?: string }[]) =>
    Object.assign(new Error("Request failed"), { name: "GraphqlResponseError", errors });

  it("returns GitHub's messages for a refused request", () => {
    expect(
      graphqlRefusal(graphqlError([{ type: "UNPROCESSABLE", message: "Head ref is outdated" }])),
    ).toBe("Head ref is outdated");
  });

  it("leaves rate limits and other errors to the step's retries", () => {
    expect(graphqlRefusal(graphqlError([{ type: "RATE_LIMITED", message: "slow down" }]))).toBe(
      null,
    );
    expect(graphqlRefusal(graphqlError([{ message: "Something went wrong" }]))).toBe(null);
    expect(
      graphqlRefusal(
        graphqlError([
          { type: "UNPROCESSABLE", message: "a" },
          { type: "INTERNAL", message: "b" },
        ]),
      ),
    ).toBe(null);
    expect(graphqlRefusal(new Error("socket hang up"))).toBe(null);
    expect(graphqlRefusal("nope")).toBe(null);
  });
});
