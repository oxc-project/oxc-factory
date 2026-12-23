/**
 * Static checks on `.github/workflows/relay.yml` against the factory's routes: every event a
 * `route()` acts on must reach the factory, so a new label or command cannot be routed on while
 * the relay drops it (as the rebase route once was, reachable from nothing). Each GitHub
 * happening below is sent through every route `src/index.ts` would try; whenever one acts, at
 * least one copy of it the relay receives (its `on:` event and action) must pass the relay job's
 * `if`, evaluated as GitHub does (`actions-expression.ts`). Also checks the relay's own rules
 * from apps/factory/AGENTS.md: no `uses:` line, and no `${{ }}` in its commands.
 */
import { parse } from "yaml";
import { describe, expect, it } from "vite-plus/test";
import { evaluate, passes } from "./actions-expression.ts";
import { BUMP_DEPS_BRANCH, buildBranch } from "./branches.ts";
import * as captainWebhook from "./captain/webhook.ts";
import { CAPTAIN_COMMAND, route as routeCaptain } from "./captain/webhook.ts";
import * as planWebhook from "./plan/webhook.ts";
import { PLAN_LABELS, routeBuildClosed, route as routePlan } from "./plan/webhook.ts";
import * as rebaseWebhook from "./rebase/webhook.ts";
import { route as routeRebase } from "./rebase/webhook.ts";
import * as reviewWebhook from "./review/webhook.ts";
import { isPullRequestEvent, route as routeReview } from "./review/webhook.ts";
import * as triageLabels from "./triage/labels.ts";
import { STATE_LABELS } from "./triage/labels.ts";
import * as triageWebhook from "./triage/webhook.ts";
import { DEFAULT_RERUN, route as routeTriage } from "./triage/webhook.ts";
import type { WebhookPayload } from "./webhook.ts";
import RELAY_TEXT from "../../../.github/workflows/relay.yml?raw";
import WATCH_TEXT from "../../../.github/workflows/relay-watch.yml?raw";

const RELAY = parse(RELAY_TEXT) as {
  on: Record<string, { types?: string[] } | null>;
  jobs: Record<string, { if?: string; steps?: { run?: string }[] }>;
};
// The relay has one job, whose `if` decides what is forwarded.
const [JOB, ...OTHER_JOBS] = Object.values(RELAY.jobs);
if (!JOB?.if || OTHER_JOBS.length > 0) {
  throw new Error("relay.yml must have exactly one job, with an if");
}
const IF = JOB.if;

const REPO = "oxc-project/oxc-factory";
const ROUTE_MODULES: readonly Record<string, unknown>[] = [
  captainWebhook,
  planWebhook,
  rebaseWebhook,
  reviewWebhook,
  triageLabels,
  triageWebhook,
];
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
/** A repository's config that re-runs triage on any person's comment (`triage.rerun`). */
const ANY_COMMENT = { ...DEFAULT_RERUN, any_comment: true };

/** Which agents' routes `src/index.ts` tries for an event, and their answers. */
function routes(event: string, payload: WebhookPayload): Record<string, boolean> {
  const acts = (routed: object) => "trigger" in routed;
  const captain = { captain: acts(routeCaptain(event, payload, REPO, DELIVERY)) };
  if (isPullRequestEvent(event, payload)) {
    return {
      ...captain,
      rebase: acts(routeRebase(event, payload, REPO, DELIVERY)),
      "plan (build closed)": acts(routeBuildClosed(event, payload, REPO, DELIVERY)),
      review: acts(routeReview(event, payload, REPO, DELIVERY)),
    };
  }
  return {
    ...captain,
    plan: acts(routePlan(event, payload, REPO, DELIVERY)),
    triage: acts(routeTriage(event, payload, REPO, DELIVERY)),
    "triage (any comment)": acts(routeTriage(event, payload, REPO, DELIVERY, ANY_COMMENT)),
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

/**
 * Every label and command the route modules export (`*_LABEL`, `*_LABELS`, `*_COMMAND`), so a
 * new one is in the events below without editing this file.
 */
function exported(suffix: RegExp): string[] {
  const names: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string") names.push(value);
    else if (typeof value === "object" && value !== null) {
      const name = (value as { name?: unknown }).name;
      if (typeof name === "string") names.push(name);
      else for (const item of Object.values(value)) add(item);
    }
  };
  for (const module of ROUTE_MODULES) {
    for (const [key, value] of Object.entries(module)) if (suffix.test(key)) add(value);
  }
  return [...new Set(names)];
}
const LABELS = [...exported(/_LABELS?$/), "bug"];
const COMMANDS = exported(/_COMMAND$/);
const PERSON = { login: "alice", type: "User" };
const AUTHOR = { login: "carol", type: "User" };
const BOT = { login: "oxc-factory[bot]", type: "Bot" };
/**
 * The App the factory runs as, whose login is `connectApp()`'s `botLogin`: it files the
 * factory's own issues.
 */
const APP = { login: "oxc-captain[bot]", type: "Bot" };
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

/**
 * A person's own pull request closing out their task: merged, its body naming the task
 * (`personBuildLine()`), from a branch that is not a build branch. `relay.yml` forwards a closed
 * pull request GitHub reports merged whatever its head branch, since a person's pull request comes
 * from a branch of the person's choosing.
 */
function* personBuildHappenings(): Generator<Happening> {
  for (const body of ["Builds #1 t01", "Work on the task.\n\nBuilds #1 t01\n"]) {
    yield {
      name: `pull request closed merged from ${REPO}:feature, its body naming a task: ${JSON.stringify(body)}`,
      events: ["pull_request", "pull_request_target"],
      payload: {
        action: "closed",
        sender: PERSON,
        repository: { full_name: REPO },
        pull_request: {
          number: 2,
          state: "closed",
          merged: true,
          body,
          user: AUTHOR,
          labels: [],
          head: { ref: "feature", repo: { full_name: REPO } },
          base: { ref: "main", repo: { default_branch: "main" } },
        },
      },
    };
  }
}

/**
 * What a command needs after it to act: a `/fix` asks for nothing on its own
 * (`fixRequestText()` returns null for a bare one), so its happenings carry a request, as the
 * relay forwards a comment that contains it. A `/plan` is no command without its subcommand and
 * its text (`parsePlanCommand()`), so its happenings carry an `add` with an instruction.
 */
const COMMAND_TEXTS: Readonly<Record<string, string>> = {
  "/fix": " rename it",
  "/plan": " add a task that splits the parser out",
};

function* commentHappenings(): Generator<Happening> {
  const bodies: { body: string; from?: string; author?: typeof PERSON }[] = [
    ...COMMANDS.flatMap((command) => {
      const text = COMMAND_TEXTS[command] ?? "";
      return [{ body: `${command}${text}` }, { body: ` ${command.toUpperCase()}${text} ` }];
    }),
    { body: "hello" },
    { body: "> Question q1: Which?\n\nNeither: do z." },
    { body: "> Task t02: Add it\n\nSplit it in two." },
    { body: "Agreed.\n>> **Question q1:** Which?\n\nb" },
    { body: ">Task t02: Add it\nSplit it." },
    // A writer holds tasks: the plan route reads it, and its deletion lifts the hold.
    { body: "Hold: t02" },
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

/**
 * The App's own events: an issue it opened (one of the factory's self-filed reports), a label it
 * adds and a comment it writes. No route acts on any of them, so none starts a run: each issue
 * route refuses a bot's delivery before it reads anything else, and the fast path, the one thing
 * that reads the author, is no route (`fastPathAllowed()`). The relay's `if` skips them too.
 */
function* appHappenings(): Generator<Happening> {
  const issue = (labels: readonly string[]) => ({
    number: 1,
    state: "open",
    user: APP,
    labels: labels.map((name) => ({ name })),
  });
  for (const action of ["opened", "reopened"]) {
    for (const labels of ISSUE_LABELS) {
      yield {
        name: `issues.${action} on the App's own issue [${labels.join(",")}] by ${APP.login}`,
        events: ["issues"],
        payload: { action, sender: APP, repository: { full_name: REPO }, issue: issue(labels) },
      };
    }
  }
  for (const label of LABELS) {
    yield {
      name: `issues.labeled ${label} on the App's own issue by ${APP.login}`,
      events: ["issues"],
      payload: {
        action: "labeled",
        sender: APP,
        repository: { full_name: REPO },
        issue: issue([label]),
        label: { name: label },
      },
    };
  }
  const bodies = [
    "/triage",
    "hello",
    `${CAPTAIN_COMMAND} is #1 solved?`,
    "> Question q1: Which?\n\nb",
  ];
  for (const body of bodies) {
    for (const labels of ISSUE_LABELS) {
      yield {
        name: `issue_comment.created on the App's own issue [${labels.join(",")}] by ${APP.login}: ${JSON.stringify(body.slice(0, 30))}`,
        events: ["issue_comment"],
        payload: {
          action: "created",
          sender: APP,
          repository: { full_name: REPO },
          issue: issue(labels),
          comment: { id: 8, body, user: APP, updated_at: "2026-12-04T03:00:00Z" },
        },
      };
    }
  }
}

/**
 * A reply under a review thread: `pull_request_review_comment` `created`, which the captain
 * acts on when the first word is its mention and a person wrote it. The relay forwards every
 * review comment that holds the mention.
 */
function* reviewCommentHappenings(): Generator<Happening> {
  for (const body of [
    `${CAPTAIN_COMMAND} is #2 solved?`,
    CAPTAIN_COMMAND,
    `please ${CAPTAIN_COMMAND} look`,
  ]) {
    for (const author of [PERSON, AUTHOR, BOT]) {
      for (const sender of [PERSON, BOT]) {
        yield {
          name: `pull_request_review_comment.created by ${sender.login}, written by ${author.login}: ${JSON.stringify(body.slice(0, 30))}`,
          events: ["pull_request_review_comment"],
          payload: {
            action: "created",
            sender,
            repository: { full_name: REPO },
            pull_request: { number: 2, state: "open", user: AUTHOR, labels: [] },
            comment: { id: 9, body, user: author },
          },
        };
      }
    }
  }
}

const HAPPENINGS = [
  ...issueHappenings(),
  ...pullHappenings(),
  ...personBuildHappenings(),
  ...commentHappenings(),
  ...appHappenings(),
  ...reviewCommentHappenings(),
];

/**
 * Events a route acts on that the relay drops on purpose, each for a reason
 * apps/factory/AGENTS.md records. Each must match something, so a stale one fails the test.
 */
const EXCEPTIONS: {
  why: string;
  matches: (payload: WebhookPayload, agents: string[]) => boolean;
}[] = [
  {
    why: "a fork's run gets no secrets, so the relay skips pull requests from forks; a writer's /review still reviews one",
    matches: (payload, agents) =>
      agents.every((agent) => agent === "review") &&
      payload.pull_request?.head?.repo?.full_name !== undefined &&
      payload.pull_request.head.repo.full_name !== REPO,
  },
  {
    why: "the relay skips the App's own events; a review that merges a build pull request hands the board back itself",
    matches: (payload, agents) =>
      agents.every((agent) => agent === "plan (build closed)") &&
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
      const agents = new Set<string>();
      const acting = happening.events.filter((event) => {
        const answers = routes(event, happening.payload);
        for (const [agent, acts] of Object.entries(answers)) if (acts) agents.add(agent);
        return Object.values(answers).some(Boolean);
      });
      for (const agent of agents) acted.add(agent);
      if (acting.length === 0) continue;
      if (acting.some((event) => relays(event, happening.payload))) continue;
      const exception = EXCEPTIONS.find((e) => e.matches(happening.payload, [...agents]));
      if (exception) used.add(exception.why);
      else dropped.push(`${happening.name} (routed as ${acting.join(", ")})`);
    }
    expect(dropped).toEqual([]);
    expect([...used].sort()).toEqual(EXCEPTIONS.map((e) => e.why).sort());
    // Every route acted on something, so the check above is not vacuous.
    expect([...acted].sort()).toEqual(
      [
        "captain",
        "plan",
        "plan (build closed)",
        "rebase",
        "review",
        "triage",
        "triage (any comment)",
      ].sort(),
    );
  });

  it("starts nothing for an issue the App opened, nor its own labels and comments", () => {
    const happenings = [...appHappenings()];
    expect(happenings.length).toBeGreaterThan(0);
    const acting = happenings.flatMap((happening) =>
      happening.events.flatMap((event) =>
        Object.entries(routes(event, happening.payload))
          .filter(([, acts]) => acts)
          .map(([agent]) => `${agent} acts on ${happening.name}`),
      ),
    );
    expect(acting).toEqual([]);
  });

  it("finds every label and command the route modules export", () => {
    expect(LABELS).toEqual(
      expect.arrayContaining([
        "plan: run",
        "plan: stop",
        "implement: run",
        "merge: run",
        "rebase: skip",
        "review: skip",
        "triage: skip",
        "triage: needs info",
      ]),
    );
    expect(COMMANDS).toEqual(
      expect.arrayContaining(["/review", "/triage", "/fix", CAPTAIN_COMMAND]),
    );
  });

  it("forwards a person's merged pull request that names its task from any branch", () => {
    const person = HAPPENINGS.find(
      (h) =>
        h.name.startsWith("pull request closed merged from") &&
        h.payload.pull_request?.body === "Builds #1 t01",
    );
    expect(person).toBeDefined();
    expect(routes("pull_request", person!.payload)).toMatchObject({
      "plan (build closed)": true,
    });
    expect(relays("pull_request", person!.payload)).toBe(true);
  });

  it("forwards a writer's hold comment, and the deletion that lifts it", () => {
    const labels = (payload: WebhookPayload) =>
      (payload.issue?.labels ?? []).map((label) =>
        typeof label === "string" ? label : label.name,
      );
    for (const action of ["created", "deleted"]) {
      const hold = HAPPENINGS.find(
        (happening) =>
          happening.payload.action === action &&
          happening.payload.comment?.body === "Hold: t02" &&
          happening.payload.issue?.pull_request === undefined &&
          happening.payload.sender?.login === "alice" &&
          labels(happening.payload).includes(PLAN_LABELS.ready.name),
      );
      expect(hold).toBeDefined();
      expect(routes("issue_comment", hold!.payload)).toMatchObject({ plan: true });
      expect(relays("issue_comment", hold!.payload)).toBe(true);
    }
  });

  it("skips what no route acts on, such as a bot's events and a fork's pull request", () => {
    const issue = HAPPENINGS.find((h) => h.name.startsWith("issues.opened  on [] by oxc-factory"));
    expect(issue && relays("issues", issue.payload)).toBe(false);
    const fork = HAPPENINGS.find((h) => h.name.includes("someone/fork:feature by alice"));
    expect(fork && relays("pull_request", fork.payload)).toBe(false);
  });

  it("has no uses: line and puts no expression into a command, nor does the relay watch", () => {
    for (const text of [RELAY_TEXT, WATCH_TEXT]) {
      expect(text).not.toMatch(/^\s*(-\s*)?uses:/m);
      const workflow = parse(text) as typeof RELAY;
      for (const job of Object.values(workflow.jobs)) {
        for (const step of job.steps ?? []) expect(step.run ?? "").not.toContain("${{");
      }
    }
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
