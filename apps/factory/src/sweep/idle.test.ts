/**
 * The sweep's idle-pull-request rules, the pure half: when a person last touched one, when a day
 * with no activity makes it idle, which tasks' pull requests are judged at all, and which
 * bump-deps paths are a person's to merge. The sweep that reads them is driven in workerd
 * (`workers-test/workflows/sweep-idle.test.ts`).
 */
import { describe, expect, it } from "vite-plus/test";
import { NO_POLICY, type RepoPolicy } from "../policy.ts";
import {
  bumpPathsForPerson,
  IDLE_MS,
  idlePullRequest,
  lastHumanActivity,
  reviewPullRequests,
} from "./idle.ts";

const BOT = "oxc-factory[bot]";
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 5, 3, 0);

/** A policy whose planned tasks may change `src/` and `test/`, and no test file. */
function policy(overrides: Partial<RepoPolicy> = {}): RepoPolicy {
  return {
    ...NO_POLICY,
    auto_merge: { "triage-fix": [], "bump-deps": [], "planned-task": ["src/", "test/"] },
    auto_merge_except: { "planned-task": ["test/private/"], "bump-deps": [] },
    ...overrides,
  };
}

describe("a pull request's last activity by a person", () => {
  it("is the newest push, review or comment a person made", () => {
    expect(
      lastHumanActivity(
        [
          { login: "maintainer", at: NOW - 3 * HOUR },
          { login: "other-person", at: NOW - HOUR },
          { login: "maintainer", at: NOW - 2 * HOUR },
        ],
        [BOT],
      ),
    ).toBe(NOW - HOUR);
  });

  it("ignores the App's own writes, so a reviewed pull request still goes idle", () => {
    expect(
      lastHumanActivity(
        [
          { login: "maintainer", at: NOW - 30 * HOUR },
          { login: BOT, at: NOW - HOUR },
        ],
        [BOT],
      ),
    ).toBe(NOW - 30 * HOUR);
  });

  it("is null when no person has touched it", () => {
    expect(lastHumanActivity([{ login: BOT, at: NOW - HOUR }], [BOT])).toBeNull();
    expect(lastHumanActivity([], [BOT])).toBeNull();
  });
});

describe("an idle pull request", () => {
  it("is idle a day after a person's last activity, and not before", () => {
    expect(idlePullRequest({ opened: NOW - 40 * HOUR, last: NOW - IDLE_MS, now: NOW })).toBe(true);
    expect(idlePullRequest({ opened: NOW - 40 * HOUR, last: NOW - IDLE_MS + 1, now: NOW })).toBe(
      false,
    );
  });

  it("counts from the App's open when no person has touched it", () => {
    expect(idlePullRequest({ opened: NOW - IDLE_MS, last: null, now: NOW })).toBe(true);
    expect(idlePullRequest({ opened: NOW - HOUR, last: null, now: NOW })).toBe(false);
  });
});

describe("the pull requests the sweep judges", () => {
  it("names only the tasks in review, never one that waits for a person's merge", () => {
    const status = JSON.stringify({
      tasks: [
        { id: "t01", state: "in-review", pr: 12 },
        { id: "t02", state: "ready", pr: 13 },
        { id: "t03", state: "building", pr: null },
        { id: "t04", state: "in-review", pr: null },
      ],
    });
    expect(reviewPullRequests(status)).toEqual([{ task: "t01", pr: 12 }]);
  });

  it("names none for a file that does not parse", () => {
    expect(reviewPullRequests("not json")).toEqual([]);
    expect(reviewPullRequests(null)).toEqual([]);
  });
});

describe("a bump-deps pull request's paths", () => {
  it("lets the checks merge a manifest, a lockfile and a listed source fix", () => {
    const paths = ["package.json", "pnpm-lock.yaml", "src/factory.ts"];
    expect(bumpPathsForPerson(paths, policy())).toBe(false);
  });

  it("leaves a path the policy keeps to a person", () => {
    expect(bumpPathsForPerson(["test/private/one.test.ts"], policy())).toBe(true);
    expect(bumpPathsForPerson(["docs/readme.md"], policy())).toBe(true);
  });

  it("leaves the floor to a person, whatever the policy lists", () => {
    const listsEverything = policy({
      auto_merge: { "triage-fix": [], "bump-deps": [], "planned-task": ["**"] },
    });
    expect(bumpPathsForPerson([".vite-hooks/pre-commit"], listsEverything)).toBe(true);
    expect(bumpPathsForPerson([".agents/environment.json"], listsEverything)).toBe(true);
  });

  it("leaves everything to a person under a policy that lists nothing", () => {
    expect(bumpPathsForPerson(["src/factory.ts"], NO_POLICY)).toBe(true);
  });
});
