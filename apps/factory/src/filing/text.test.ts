import { describe, expect, it } from "vite-plus/test";
import {
  MAX_GROUP_BODY_CHARS,
  MAX_REPEAT_LINES,
  filedMarker,
  groupBody,
  groupTitle,
  hasFiledMarker,
  keyHash,
  modelLabel,
  repeatComment,
  repeatMarker,
  reportBody,
  reportTitle,
} from "./text.ts";
import {
  FAILED_RUN_EVENT,
  buildFailureReport,
  environmentBrokenReport,
  firstCheckReport,
  idlePullRequestReport,
  incompleteReviewReport,
  mainRedReport,
  planFailureReport,
  repeatErrorReport,
  reportKey,
  risingWarningReport,
  stuckRunReport,
  unansweredCommandReport,
  worseTurnReport,
  type BuildReport,
  type ErrorsReport,
  type RepeatReport,
  type Report,
  type TurnReport,
  type WarningReport,
} from "./report.ts";
import { MAX_GROUP_ROWS, groupCause, joinGroup, startGroup, type FilingGroup } from "./group.ts";

const REPO = "oxc-project/oxc-factory";
const REV = "a".repeat(40);
const RUN = "build-7-aaaaaaaa";
const WEBSITE = "https://factory.example.com";
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

/** An environment's stored failure record: two failed builds in a row for one key. */
const BROKEN = { key: "environment-key", at: NOW, count: 2 };

/** A build whose gate failed: the `build:gate` source, which the base's checks judge first. */
const BUILD: BuildReport = {
  kind: "build",
  repo: REPO,
  issue: 225,
  task: "t01",
  rev: REV,
  run: RUN,
  why: { kind: "gate", exitCode: 1 },
};

describe("reportTitle", () => {
  it("titles a build from its kind and its numbers alone", () => {
    expect(reportTitle(BUILD)).toBe("Factory: #225 t01 build failed (gate)");
  });

  it("titles every kind from its kind and its numbers", () => {
    expect(
      reportTitle(
        incompleteReviewReport({
          repo: REPO,
          pr: 123,
          rev: REV,
          run: "review-9-bbbb",
          why: "sandbox",
        }),
      ),
    ).toBe("Factory: #123 review posted nothing (post-incomplete)");
    expect(reportTitle(mainRedReport(REPO))).toBe("Factory: the default branch is red");
    expect(reportTitle(environmentBrokenReport(REPO, BROKEN) as Report)).toBe(
      "Factory: the environment is broken",
    );
    expect(
      reportTitle(
        stuckRunReport({ repo: REPO, issue: 225, task: "t01", run: RUN, agent: "build" }),
      ),
    ).toBe("Factory: #225 t01 run is stuck");
    expect(reportTitle(idlePullRequestReport({ repo: REPO, pr: 123 }))).toBe(
      "Factory: #123 App pull request is idle",
    );
    expect(
      reportTitle(unansweredCommandReport({ repo: REPO, issue: 225, comment: 9, run: RUN })),
    ).toBe("Factory: #225 a command has no answer");
    const plan = planFailureReport({
      repo: REPO,
      issue: 225,
      rev: REV,
      run: "plan-9-aaaa",
      cause: { step: "plan", timedOut: false },
    });
    expect(reportTitle(plan as Report)).toBe("Factory: #225 plan run failed (planner)");
  });

  it("never takes a task's, pull request's or branch's title", () => {
    const titled: BuildReport = { ...BUILD, task: "Fix the parser: it drops `)`" };
    expect(reportTitle(titled)).toBe("Factory: #225 a task build failed (gate)");
    expect(reportTitle(titled)).not.toContain("parser");
  });
});

describe("reportBody", () => {
  it("holds the kind, the run, the factory's phrase and the website link, and nothing else", () => {
    expect(reportBody(BUILD, { website: WEBSITE })).toBe(
      [
        filedMarker(reportKey(BUILD)),
        `**Build failure** (\`gate\`): #225 \`t01\` at \`${REV}\`, run \`${RUN}\` in \`${REPO}\`.`,
        "",
        "`vp run ready` failed with exit code 1, and again after one round fixing it",
        "",
        `[The run on the website](${WEBSITE}/agents/build/runs/${RUN})`,
      ].join("\n"),
    );
  });

  it("says a broken environment in the factory's own words, with a link to the website", () => {
    const report = environmentBrokenReport(REPO, BROKEN) as Report;
    expect(reportBody(report, { website: WEBSITE })).toBe(
      [
        filedMarker(reportKey(report)),
        `**Broken environment** (\`broken\`): \`${REPO}\`.`,
        "",
        "the environment's build failed twice in a row, so every run in this repository waits for it to be fixed",
        "",
        `[The build agent on the website](${WEBSITE}/agents/build)`,
      ].join("\n"),
    );
  });

  it("says why a review posted nothing, in the factory's own words", () => {
    const report = (why: "sandbox" | "assessment") =>
      incompleteReviewReport({ repo: REPO, pr: 123, rev: REV, run: "review-9-bbbb", why });
    expect(reportBody(report("sandbox"))).toContain(
      "the review found its sandbox gone on every retry, so it posted no review",
    );
    expect(reportBody(report("assessment"))).toContain(
      "the review's report had no usable assessment on every turn, so it posted no review",
    );
    expect(reportBody(report("assessment"))).not.toContain("sandbox");
  });

  it("leaves the link out when the website is unset or not a URL", () => {
    const body = reportBody(BUILD);
    expect(body).not.toContain("](http");
    expect(reportBody(BUILD, { website: "not a url" })).not.toContain("](http");
  });

  it("keeps the implementer's reason, log text and issue text out", () => {
    const reason = "I stopped because the tests need a database";
    const log = "Error: expected 2 but got 3 at src/x.ts:4";
    const notImplemented = buildFailureReport({
      repo: REPO,
      issue: 225,
      task: "t01",
      rev: REV,
      run: RUN,
      why: { kind: "not-implemented", reason },
      base: null,
    });
    expect(notImplemented).toBeNull();

    const titled: BuildReport = { ...BUILD, task: "Fix the parser: it drops `)`" };
    const body = reportBody(titled, { website: WEBSITE });
    expect(body).not.toContain(reason);
    expect(body).not.toContain(log);
    expect(body).not.toContain("Fix the parser");
  });

  it("holds the factory's own phrase for a step that failed, never the error's text", () => {
    const report = buildFailureReport({
      repo: REPO,
      issue: 225,
      task: "t01",
      rev: REV,
      run: RUN,
      why: { kind: "error", step: "verify", timeout: false },
      base: null,
    });
    expect(reportBody(report as Report)).toContain("the `verify` step failed");
    expect(reportBody(report as Report)).not.toContain("Error");
  });
});

describe("filedMarker", () => {
  it("holds a hash of the key, never the key, and cannot close the comment", () => {
    const key = "build:gate:a/b#1/t01@x";
    expect(filedMarker(key)).toBe(`<!-- oxc-factory:self-filed key-hash=${keyHash(key)} -->`);
    expect(filedMarker(key)).toMatch(/^<!-- oxc-factory:self-filed key-hash=[0-9a-f]{16} -->$/);
    expect(filedMarker(key)).not.toContain(key);
    expect(filedMarker("a --> b")).toMatch(
      /^<!-- oxc-factory:self-filed key-hash=[0-9a-f]{16} -->$/,
    );
  });

  it("matches only the body of the issue its own key filed", () => {
    const key = reportKey(BUILD);
    expect(hasFiledMarker(`${filedMarker(key)}\n**Build failure**`, key)).toBe(true);
    expect(hasFiledMarker("a person's body", key)).toBe(false);
    expect(hasFiledMarker(`${filedMarker("idle:idle:a/b#1")}\n`, key)).toBe(false);
    expect(hasFiledMarker(null, key)).toBe(false);
    expect(hasFiledMarker(undefined, key)).toBe(false);
  });

  it("hashes a key the same way every time, and tells two keys apart", () => {
    expect(keyHash("main:red:a/b")).toBe(keyHash("main:red:a/b"));
    expect(keyHash("main:red:a/b")).not.toBe(keyHash("main:red:a/c"));
    expect(keyHash("")).toHaveLength(16);
  });
});

describe("repeatComment", () => {
  const KEY = reportKey(BUILD);

  it("starts the one comment a key's repeats go in", () => {
    expect(repeatComment({ key: KEY, current: null, at: NOW })).toBe(
      [repeatMarker(KEY), "The factory saw this again:", "- 2026-01-02T03:04:05Z"].join("\n"),
    );
  });

  it("adds a line per repeat, up to the cap, then leaves the repeat to the record", () => {
    let comment: string | null = null;
    for (let seen = 1; seen <= MAX_REPEAT_LINES; seen++) {
      comment = repeatComment({ key: KEY, current: comment, at: NOW + seen * 1000 });
      expect(comment).not.toBeNull();
    }
    expect(comment?.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(
      MAX_REPEAT_LINES,
    );
    expect(repeatComment({ key: KEY, current: comment, at: NOW })).toBeNull();
  });

  it("starts over when the comment is another key's", () => {
    const other = repeatComment({ key: "idle:idle:a/b#1", current: null, at: NOW });
    expect(repeatComment({ key: KEY, current: other, at: NOW })).toBe(
      [repeatMarker(KEY), "The factory saw this again:", "- 2026-01-02T03:04:05Z"].join("\n"),
    );
  });
});

describe("a group's issue", () => {
  /** A build of `issue` whose sandbox was lost: one cause, whatever the issue. */
  function lost(issue: number): BuildReport {
    return { ...BUILD, issue, run: `build-${issue}-aaaaaaaa`, why: { kind: "sandbox-lost" } };
  }
  const CALLER = { run: "r", step: "s" };

  /** A group of `count` lost sandboxes, the first at `NOW` and one a minute after another. */
  function group(count: number): FilingGroup {
    const first = lost(1);
    let made = startGroup({
      cause: groupCause(first)!,
      repo: REPO,
      member: { key: reportKey(first), report: first, at: NOW },
      caller: CALLER,
      now: NOW,
    });
    made = { ...made, issue: 31 };
    for (let index = 2; index <= count; index++) {
      const report = lost(index);
      made = joinGroup(made, { key: reportKey(report), report, at: NOW + index * 60_000 }, CALLER);
    }
    return made;
  }

  it("keeps the first report's own title while it is alone, then names the kind alone", () => {
    expect(groupTitle(group(1))).toBe("Factory: #1 t01 build failed (sandbox-lost)");
    expect(groupTitle(group(2))).toBe("Factory: several builds failed (sandbox-lost)");
  });

  it("lists every run with its link, and holds the group's and the first key's markers", () => {
    const made = group(3);
    const body = groupBody(made, { website: WEBSITE });
    expect(body).toContain(filedMarker(made.id));
    expect(body).toContain(filedMarker(reportKey(lost(1))));
    expect(body).toContain("one cause, 3 runs");
    expect(body).toContain("Runs (3):");
    for (const issue of [1, 2, 3]) {
      expect(body).toContain(`${WEBSITE}/agents/build/runs/build-${issue}-aaaaaaaa`);
    }
    expect(body.split("\n").filter((line) => line.startsWith("- #"))).toHaveLength(3);
    // The factory's own facts only: its phrase and the cause, never a log or a model's words.
    expect(body).toContain("its sandbox stopped");
  });

  it("lists the first rows only and counts the rest, far under GitHub's limit", () => {
    const made = group(MAX_GROUP_ROWS + 12);
    const body = groupBody(made, { website: WEBSITE });
    expect(body.split("\n").filter((line) => line.startsWith("- #"))).toHaveLength(MAX_GROUP_ROWS);
    expect(body).toContain("…and 12 more, the last at");
    expect(body.length).toBeLessThan(MAX_GROUP_BODY_CHARS);
    expect(body.length).toBeLessThan(65_536);
  });

  it("counts rows instead of listing them past the body's character cap", () => {
    const made = group(10);
    const full = groupBody(made, { website: WEBSITE });
    const capped = groupBody(made, { website: WEBSITE, maxChars: full.length - 1 });
    expect(capped.length).toBeLessThan(full.length);
    expect(capped).toContain("more, the last at");
  });
});

describe("a report filed away from the repository it is about", () => {
  const TARGET = "oxc-project/oxc";
  /** The build of `BUILD`, in the repository the run worked on. */
  const AWAY: BuildReport = { ...BUILD, repo: TARGET };
  /** A lost sandbox, which groups by its cause. */
  const LOST: BuildReport = { ...AWAY, why: { kind: "sandbox-lost" } };

  /** Whether `text` holds `label` as a bare `#N`, not as the tail of `owner/repo#N`. */
  function bare(text: string, label: string): boolean {
    return new RegExp(`(?<![\\w/])${label}`).test(text);
  }

  it("names the issue owner/repo#N in code in the title and the headline", () => {
    const title = reportTitle(AWAY, REPO);
    expect(title).toBe("Factory: `oxc-project/oxc#225` t01 build failed (gate)");
    expect(bare(title, "#225")).toBe(false);
    const body = reportBody(AWAY, { website: WEBSITE, filedIn: REPO });
    expect(body).toContain("**Build failure** (`gate`): `oxc-project/oxc#225` `t01` at");
    expect(bare(body, "#225")).toBe(false);
    // The run's own link stays.
    expect(body).toContain(`${WEBSITE}/agents/build/runs/${RUN}`);
  });

  it("keeps #N when the issue is filed in the repository it is about", () => {
    expect(reportTitle(AWAY, TARGET)).toBe("Factory: #225 t01 build failed (gate)");
    expect(reportBody(AWAY, { website: WEBSITE, filedIn: TARGET })).toContain(
      "**Build failure** (`gate`): #225 `t01` at",
    );
    // Without the repository the text is what it always was.
    expect(reportTitle(AWAY)).toBe("Factory: #225 t01 build failed (gate)");
  });

  it("names a group's rows owner/repo#N in code, and keeps #N for its own repository", () => {
    const caller = { run: "r", step: "s" };
    const group = startGroup({
      cause: groupCause(LOST)!,
      repo: REPO,
      member: { key: reportKey(LOST), report: LOST, at: NOW },
      caller,
      now: NOW,
    });
    const away = groupBody(group, { website: WEBSITE, filedIn: REPO });
    expect(away).toContain("- `oxc-project/oxc#225`");
    expect(bare(away, "#225")).toBe(false);
    expect(groupTitle(group, REPO)).toBe(
      "Factory: `oxc-project/oxc#225` t01 build failed (sandbox-lost)",
    );
    // Filed in the repository it is about, the row is a bare `#N` again.
    const own = groupBody(group, { website: WEBSITE, filedIn: TARGET });
    expect(own).toContain("- #225 `t01` at");
    expect(groupTitle(group, TARGET)).toBe("Factory: #225 t01 build failed (sandbox-lost)");
  });

  it("keeps #N for an idle report about another repository, filed there", () => {
    const idle = idlePullRequestReport({ repo: TARGET, pr: 123 });
    expect(reportTitle(idle, TARGET)).toBe("Factory: #123 App pull request is idle");
    const body = reportBody(idle, { website: WEBSITE, filedIn: TARGET });
    expect(body).toContain("pull request #123 in `oxc-project/oxc`");
    expect(body).not.toContain("`oxc-project/oxc#123`");
  });

  it("links a command's plan at the repository it is about when filed elsewhere", () => {
    const command = unansweredCommandReport({ repo: TARGET, issue: 225, comment: 9, run: RUN });
    expect(reportBody(command, { website: WEBSITE })).toContain(`](${WEBSITE}/plans/225)`);
    expect(reportBody(command, { website: WEBSITE, filedIn: TARGET })).toContain(
      `](${WEBSITE}/plans/225)`,
    );
    const away = reportBody(command, { website: WEBSITE, filedIn: REPO });
    expect(away).toContain(`](${WEBSITE}/plans/oxc-project/oxc/225)`);
    expect(away).toContain("`oxc-project/oxc#225`");
  });
});

describe("the logs' reports", () => {
  /** A repeating error of the triage agent's `failed-run`: two runs, one with another error. */
  const REPEAT: RepeatReport = repeatErrorReport({
    repo: REPO,
    agent: "triage",
    event: FAILED_RUN_EVENT,
    runs: [
      { run: "triage-1-aaaaaaaa", started: NOW, events: ["model-http-500", "Not An Event"] },
      { run: "triage-2-bbbbbbbb", started: NOW + 1000 },
    ],
  });

  /** The logs' first check: two errors, one of them the Worker's own line. */
  const ERRORS: ErrorsReport = firstCheckReport({
    repo: REPO,
    errors: [
      { agent: "build", event: "slow-step", runs: [{ run: "build-1", started: NOW }] },
      { agent: "worker", event: "fetch-failed", runs: [] },
    ],
  });

  /** A warning that took a larger share of the build agent's runs than the day before. */
  const WARNING: WarningReport = risingWarningReport({
    repo: REPO,
    agent: "build",
    event: "slow-step",
    runs: 9,
    share: 0.3,
    before: 0.1,
    windows: [Date.UTC(2026, 0, 1)],
  });

  /** A turn time that got worse, on two models, between two commits. */
  const TURN: TurnReport = worseTurnReport({
    repo: REPO,
    agent: "build",
    measure: "turn-time",
    value: 90.1234,
    before: 30,
    models: ["@cf/zai-org/glm-5.3", "@cf/other/model"],
    commits: ["abc1234", "def5678"],
    windows: [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 2)],
  });

  it("titles a repeating error from its agent and its runs", () => {
    expect(reportTitle(REPEAT)).toBe("Factory: the triage agent failed 2 runs");
    expect(reportTitle({ ...REPEAT, event: "slow-step" })).toBe(
      "Factory: the triage agent logs `slow-step` 2 runs",
    );
    expect(reportTitle(ERRORS)).toBe("Factory: the logs repeat 2 errors");
    expect(reportTitle(WARNING)).toBe("Factory: the build agent warnings rise (`slow-step`)");
    expect(reportTitle(TURN)).toBe("Factory: the build agent turns got worse (`turn-time`)");
  });

  it("holds the runs, their start times and their other errors, and nothing else", () => {
    expect(reportBody(REPEAT, { website: WEBSITE })).toBe(
      [
        filedMarker(reportKey(REPEAT)),
        `**Repeating error** (\`${FAILED_RUN_EVENT}\`): the triage agent, 2 runs in \`${REPO}\`.`,
        "",
        "the same error repeats in the factory's logs",
        "",
        "- run `triage-1-aaaaaaaa` at 2026-01-02T03:04:05Z, errors `model-http-500`",
        "- run `triage-2-bbbbbbbb` at 2026-01-02T03:04:06Z",
        "",
        `[The factory's runs on the website](${WEBSITE}/)`,
      ].join("\n"),
    );
    // The name that is not an event name is dropped, never written as it came.
    expect(reportBody(REPEAT)).not.toContain("Not An Event");
  });

  it("lists the first check's errors, the Worker's own line among them", () => {
    expect(reportBody(ERRORS, { website: WEBSITE })).toBe(
      [
        filedMarker(reportKey(ERRORS)),
        `**Repeating errors** (\`first\`): 2 errors in \`${REPO}\`.`,
        "",
        "the factory's logs hold errors that repeat, and none of them has an issue yet",
        "",
        "- `slow-step`: the build agent, 1 run",
        "- `fetch-failed`: the Worker, 0 runs",
        "",
        `[The factory's runs on the website](${WEBSITE}/)`,
      ].join("\n"),
    );
  });

  it("says the share a warning rose to, and when its check began", () => {
    expect(reportBody(WARNING, { website: WEBSITE })).toBe(
      [
        filedMarker(reportKey(WARNING)),
        `**Rising warning** (\`slow-step\`): the build agent, 0.3 of 9 runs in \`${REPO}\`.`,
        "",
        "a warning event takes a larger share of the agent's runs than the day before",
        "",
        "- 0.3 of 9 runs logged it, from 0.1 the day before",
        "- checks began at 2026-01-01T00:00:00Z",
        "",
        `[The factory's runs on the website](${WEBSITE}/)`,
      ].join("\n"),
    );
  });

  it("names a model FACTORY_MODELS does not name as another model", () => {
    expect(modelLabel("@cf/zai-org/glm-5.3", ["@cf/zai-org/glm-5.3"])).toBe(
      "`@cf/zai-org/glm-5.3`",
    );
    expect(modelLabel("@cf/other/model", ["@cf/zai-org/glm-5.3"])).toBe("another model");
    const body = reportBody(TURN, { website: WEBSITE, models: ["@cf/zai-org/glm-5.3"] });
    expect(body).toContain("- models: `@cf/zai-org/glm-5.3`, another model");
    // With no allowlist at all, no model is named.
    expect(reportBody(TURN)).toContain("- models: another model");
    expect(reportBody(TURN)).not.toContain("@cf/other/model");
  });

  it("holds a turn measure's two values, its commits and the checks it counts", () => {
    const body = reportBody(TURN, { website: WEBSITE });
    expect(body).toContain(
      `**Worse turn measure** (\`turn-time\`): the build agent, 90.123 from 30 in \`${REPO}\`.`,
    );
    expect(body).toContain("- commits: `abc1234`, `def5678`");
    expect(body).toContain("- checks began at 2026-01-01T00:00:00Z, 2026-01-02T00:00:00Z");
  });

  it("lists at most MAX_GROUP_ROWS runs and errors, and stays under the body's cap", () => {
    const many: RepeatReport = {
      ...REPEAT,
      runs: Array.from({ length: 31 }, (_, index) => ({
        run: `triage-${index}-aaaaaaaa`,
        started: NOW + index * 1000,
      })),
    };
    const runsBody = reportBody(many);
    expect(runsBody.split("\n").filter((line) => line.startsWith("- run "))).toHaveLength(
      MAX_GROUP_ROWS,
    );
    expect(runsBody).toContain("- …and 1 more run.");
    expect(runsBody.length).toBeLessThanOrEqual(MAX_GROUP_BODY_CHARS);

    const errors: ErrorsReport = {
      kind: "errors",
      repo: REPO,
      errors: Array.from({ length: 31 }, (_, index) => ({
        agent: "build" as const,
        event: `error-${index}`,
        runs: [{ run: `build-${index}`, started: NOW }],
      })),
    };
    const errorsBody = reportBody(errors);
    expect(errorsBody.split("\n").filter((line) => line.startsWith("- `"))).toHaveLength(
      MAX_GROUP_ROWS,
    );
    expect(errorsBody).toContain("- …and 1 more error.");
    expect(errorsBody.length).toBeLessThanOrEqual(MAX_GROUP_BODY_CHARS);
  });
});
