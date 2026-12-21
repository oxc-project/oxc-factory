import { describe, expect, it } from "vite-plus/test";
import type { BuildFailure } from "../environment.ts";
import { ENV_BROKEN_COUNT } from "../filing/report.ts";
import { AGENT_NAMES } from "../model.ts";
import { brokenEnvironmentReport, environmentFailureNames } from "./env.ts";

const REPO = "oxc-project/oxc-factory";

/** A stored failure of `count` builds in a row, with one key. */
function failure(count: number): BuildFailure {
  return { key: "k".repeat(64), at: Date.UTC(2026, 0, 2), count };
}

describe("the environment's stored failures", () => {
  it("names one registry record per agent class, for the repository", () => {
    const names = environmentFailureNames(REPO);
    expect(names).toHaveLength(AGENT_NAMES.length);
    for (const agent of AGENT_NAMES) expect(names).toContain(`${agent}:env:${REPO}`);
  });

  it("files env:broken once the rule says so, whatever class met it", () => {
    expect(brokenEnvironmentReport(REPO, [null, failure(ENV_BROKEN_COUNT)])).toEqual({
      kind: "env",
      repo: REPO,
    });
    expect(brokenEnvironmentReport(REPO, [failure(ENV_BROKEN_COUNT), failure(1)])).toEqual({
      kind: "env",
      repo: REPO,
    });
  });

  it("files nothing for one failure, no record, or a count under the rule's", () => {
    expect(brokenEnvironmentReport(REPO, [])).toBeNull();
    expect(brokenEnvironmentReport(REPO, [null, null])).toBeNull();
    expect(brokenEnvironmentReport(REPO, [failure(1), failure(ENV_BROKEN_COUNT - 1)])).toBeNull();
  });
});
