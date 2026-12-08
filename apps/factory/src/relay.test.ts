/**
 * Static checks on `.github/workflows/relay.yml` against the factory's routes: every event a
 * `route()` acts on must reach the factory, so a new label or command cannot be routed on while
 * the relay drops it (as the rebase route once was, reachable from nothing). Each GitHub
 * happening below is sent through every route `src/index.ts` would try; whenever one acts, at
 * least one copy of it the relay receives (its `on:` event and action) must pass the relay job's
 * `if`, evaluated as GitHub does (`actions-expression.ts`). Also checks the relay's own rules
 * from AGENTS.md: no `uses:` line, and no `${{ }}` in its commands.
 */
import { parse } from "yaml";
import { describe, expect, it } from "vite-plus/test";
import { evaluate, passes } from "./actions-expression.ts";
import { BUMP_DEPS_BRANCH, buildBranch } from "./branches.ts";
import {
  IMPLEMENT_LABEL,
  PLAN_LABELS,
  routeBuildClosed,
  route as routePlan,
} from "./plan/webhook.ts";
import { MERGE_LABEL, REBASE_SKIP_LABEL, route as routeRebase } from "./rebase/webhook.ts";
import {
  REVIEW_COMMAND,
  SKIP_LABEL as REVIEW_SKIP_LABEL,
  isPullRequestEvent,
  route as routeReview,
} from "./review/webhook.ts";
import { SKIP_LABEL as TRIAGE_SKIP_LABEL, STATE_LABELS } from "./triage/labels.ts";
import { TRIAGE_COMMAND, route as routeTriage } from "./triage/webhook.ts";
import type { WebhookPayload } from "./webhook.ts";
import RELAY_TEXT from "../../../.github/workflows/relay.yml?raw";

const RELAY = parse(RELAY_TEXT) as {
  on: Record<string, { types?: string[] } | null>;
  jobs: Record<string, { if?: string; steps?: { run?: string }[] }>;
};
const JOB = Object.values(RELAY.jobs)[0]!;
const IF = JOB.if!;

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

/** Which agents' routes `src/index.ts` tries for an event, and their answers. */
function routes(event: string, payload: WebhookPayload): Record<string, boolean> {
  const acts = (routed: object) => "trigger" in routed;
  if (isPullRequestEvent(event, payload)) {
    return {
      rebase: acts(routeRebase(event, payload, REPO, DELIVERY)),
      "plan (build closed)": acts(routeBuildClosed(event, payload, REPO, DELIVERY)),
      review: acts(routeReview(event, payload, REPO, DELIVERY)),
    };
  }
  return {
    plan: acts(routePlan(event, payload, REPO, DELIVERY)),
    triage: acts(routeTriage(event, payload, REPO, DELIVERY)),
  };
}

/** Whether GitHub runs the relay for `event`.`action`: an `on:` entry and, if listed, its type. */
function subscribed(event: string, action: string): boolean {
  if (!Object.hasOwn(RELAY.on, event)) return false;
  const types = RELAY.on[event]?.types;
  return !types || types.includes(action);
}

function relays(event: string, payload: WebhookPayload): boolean {
  return (
    subscribed(event, payload.action ?? "") &&
    passes(IF, { github: { event_name: event, event: payload, repository: REPO } })
  );
}

// --- The happenings ----------------------------------------------------------------------------

const LABELS = [
  ...new Set([
    ...Object.values(PLAN_LABELS).map((label) => label.name),
    IMPLEMENT_LABEL.name,
    MERGE_LABEL,
    REBASE_SKIP_LABEL,
    REVIEW_SKIP_LABEL,
    TRIAGE_SKIP_LABEL,
    ...Object.values(STATE_LABELS).map((label) => label.name),
    "bug",
  ]),
];
const PERSON = { login: "alice", type: "User" };
const AUTHOR = { login: "carol", type: "User" };
const BOT = { login: "oxc-factory[bot]", type: "Bot" };
const ISSUE_LABELS = [[], [PLAN_LABELS.ready.name], [STATE_LABELS.needsInfo.name], ["bug"]];

const SHA = "0123456789abcdef0123456789abcdef01234567";
const STATUS = [
  `<!-- oxc-factory:direction issue=1 -->`,
  `<!-- oxc-factory:revision sha=${SHA} -->`,
  "Question q1: Which?",
  "- [ ] **q1 a.** x",
  "- [x] **q1 b.** y (recommended)",
].join("\n");

/** A happening: the copies GitHub delivers of it, by event name, with one payload. */
interface Happening {
  name: string;
  events: string[];
  payload: WebhookPayload;
}

function* issueHappenings(): Generator<Happening> {
  for (const action of ["opened", "reopened", "edited", "closed", "labeled", "unlabeled"]) {
    const labels = action === "labeled" || action === "unlabeled" ? LABELS : [undefined];
    for (const label of labels) {
      for (const issueLabels of ISSUE_LABELS) {
        for (const sender of [PERSON, BOT]) {
          for (const state of ["open", "closed"]) {
            yield {
              name: `issues.${action} ${label ?? ""} on [${issueLabels.join(",")}] by ${sender.login}, ${state}`,
              events: ["issues"],
              payload: {
                action,
                sender,
                repository: { full_name: REPO },
                issue: {
                  number: 1,
                  state,
                  user: AUTHOR,
                  labels: [...issueLabels, ...(label ? [label] : [])].map((name) => ({ name })),
                },
                ...(label ? { label: { name: label } } : {}),
              },
            };
          }
        }
      }
    }
  }
}

function* pullHappenings(): Generator<Happening> {
  const actions = [
    "opened",
    "reopened",
    "synchronize",
    "ready_for_review",
    "edited",
    "closed",
    "labeled",
    "unlabeled",
  ];
  const refs = ["feature", buildBranch(1, "t01"), "factory/triage-1", BUMP_DEPS_BRANCH];
  for (const action of actions) {
    const labels = action === "labeled" || action === "unlabeled" ? LABELS : [undefined];
    for (const label of labels) {
      for (const ref of refs) {
        for (const headRepo of [REPO, "someone/fork"]) {
          for (const draft of [false, true]) {
            for (const sender of [PERSON, BOT]) {
              yield {
                name: `pull request ${action} ${label ?? ""} from ${headRepo}:${ref}${draft ? " (draft)" : ""} by ${sender.login}`,
                events: ["pull_request", "pull_request_target"],
                payload: {
                  action,
                  sender,
                  repository: { full_name: REPO },
                  pull_request: {
                    number: 2,
                    state: action === "closed" ? "closed" : "open",
                    draft,
                    user: AUTHOR,
                    labels: label ? [{ name: label }] : [],
                    head: { ref, repo: { full_name: headRepo } },
                    base: { ref: "main", repo: { default_branch: "main" } },
                  },
                  ...(label ? { label: { name: label } } : {}),
                },
              };
            }
          }
        }
      }
    }
  }
}

function* commentHappenings(): Generator<Happening> {
  const bodies: { body: string; from?: string; author?: typeof PERSON }[] = [
    { body: REVIEW_COMMAND },
    { body: ` ${REVIEW_COMMAND.toUpperCase()} ` },
    { body: TRIAGE_COMMAND },
    { body: "hello" },
    { body: "> Question q1: Which?\n\nNeither: do z." },
    { body: "> Task t02: Add it\n\nSplit it in two." },
    {
      body: STATUS.replace("- [ ] **q1 a.**", "- [x] **q1 a.**"),
      from: STATUS,
      author: BOT,
    },
  ];
  for (const action of ["created", "edited", "deleted"]) {
    for (const onPull of [false, true]) {
      for (const { body, from, author } of bodies) {
        for (const commenter of [author ?? AUTHOR, PERSON, BOT]) {
          for (const issueLabels of ISSUE_LABELS) {
            const sender = action === "edited" && author ? PERSON : commenter;
            yield {
              name: `issue_comment.${action} on ${onPull ? "a pull request" : "an issue"} [${issueLabels.join(",")}] by ${commenter.login}: ${JSON.stringify(body.slice(0, 30))}`,
              events: ["issue_comment"],
              payload: {
                action,
                sender,
                repository: { full_name: REPO },
                issue: {
                  number: 1,
                  state: "open",
                  user: AUTHOR,
                  labels: issueLabels.map((name) => ({ name })),
                  ...(onPull ? { pull_request: {} } : {}),
                },
                comment: {
                  id: 7,
                  body,
                  user: commenter,
                  updated_at: "2026-12-04T03:00:00Z",
                },
                ...(action === "edited" && from !== undefined
                  ? { changes: { body: { from } } }
                  : {}),
              },
            };
          }
        }
      }
    }
  }
}

const HAPPENINGS = [...issueHappenings(), ...pullHappenings(), ...commentHappenings()];

/**
 * Events a route acts on that the relay drops on purpose, each for a reason AGENTS.md records.
 * Each must match something, so a stale one fails the test.
 */
const EXCEPTIONS: { why: string; matches: (payload: WebhookPayload) => boolean }[] = [
  {
    why: "a fork's run gets no secrets, so the relay skips pull requests from forks; a writer's /review still reviews one",
    matches: (payload) =>
      payload.pull_request?.head?.repo?.full_name !== undefined &&
      payload.pull_request.head.repo.full_name !== REPO,
  },
  {
    why: "the relay skips the App's own events; a review that merges a build pull request hands the board back itself",
    matches: (payload) =>
      payload.action === "closed" &&
      payload.sender?.type === "Bot" &&
      payload.pull_request?.head?.ref?.startsWith("factory/build-") === true,
  },
];

describe("relay.yml", () => {
  it("forwards every event a route acts on", () => {
    const dropped: string[] = [];
    const acted = new Set<string>();
    const used = new Set<string>();
    for (const happening of HAPPENINGS) {
      const acting = happening.events.filter((event) => {
        const answers = routes(event, happening.payload);
        for (const [agent, acts] of Object.entries(answers)) if (acts) acted.add(agent);
        return Object.values(answers).some(Boolean);
      });
      if (acting.length === 0) continue;
      if (acting.some((event) => relays(event, happening.payload))) continue;
      const exception = EXCEPTIONS.find((e) => e.matches(happening.payload));
      if (exception) used.add(exception.why);
      else dropped.push(`${happening.name} (routed as ${acting.join(", ")})`);
    }
    expect(dropped).toEqual([]);
    expect([...used].sort()).toEqual(EXCEPTIONS.map((e) => e.why).sort());
    // Every route acted on something, so the check above is not vacuous.
    expect([...acted].sort()).toEqual(
      ["plan", "plan (build closed)", "rebase", "review", "triage"].sort(),
    );
  });

  it("skips what no route acts on, such as a bot's events and a fork's pull request", () => {
    const issue = HAPPENINGS.find((h) => h.name.startsWith("issues.opened  on [] by oxc-factory"));
    expect(issue && relays("issues", issue.payload)).toBe(false);
    const fork = HAPPENINGS.find((h) => h.name.includes("someone/fork:feature by alice"));
    expect(fork && relays("pull_request", fork.payload)).toBe(false);
  });

  it("has no uses: line and puts no expression into a command", () => {
    expect(RELAY_TEXT).not.toMatch(/^\s*(-\s*)?uses:/m);
    for (const step of JOB.steps ?? []) expect(step.run ?? "").not.toContain("${{");
  });
});

describe("evaluate", () => {
  const context = {
    github: {
      event_name: "issues",
      event: { label: { name: "Plan: Run" }, issue: { labels: [{ name: "a" }, { name: "b" }] } },
    },
  };

  it("compares strings without case, and reads a missing property as null", () => {
    expect(evaluate("github.event.label.name == 'plan: run'", context)).toBe(true);
    expect(evaluate("github.event.nothing.here == null", context)).toBe(true);
    expect(evaluate("!github.event.issue.pull_request", context)).toBe(true);
  });

  it("filters with .* and has GitHub's functions", () => {
    expect(evaluate("join(github.event.issue.labels.*.name, ',')", context)).toBe("a,b");
    expect(evaluate("contains(github.event.issue.labels.*.name, 'B')", context)).toBe(true);
    expect(evaluate("startsWith('factory/build-1', 'Factory/')", context)).toBe(true);
    expect(evaluate("contains('/Review', '/review')", context)).toBe(true);
  });

  it("returns an operand from && and ||, and escapes quotes", () => {
    expect(evaluate("'' || 'x'", context)).toBe("x");
    expect(evaluate("'a' && 0", context)).toBe(0);
    expect(evaluate("'it''s'", context)).toBe("it's");
  });

  it("refuses what it does not understand", () => {
    expect(() => evaluate("format('{0}', 1)", context)).toThrow();
    expect(() => evaluate("github.event_name === 'x'", context)).toThrow();
  });
});
