/**
 * What reaches the factory's routes now that the App's own webhook delivers every issue, comment
 * and pull request event, which the App cannot filter by action. The retired Actions relay's `if`
 * used to drop most of them before they reached `POST /webhook`; the routes are now the only
 * filter. Each GitHub happening below is sent through every route `src/index.ts` would try, and
 * whenever one acts, the happening must be one `mayAct()` describes: a person's event of a kind
 * some route is for. So a bot's event (the App's own included), a fork's pull request, a draft,
 * an unrelated label, an edited comment and the rest start nothing.
 */
import { describe, expect, it } from "vite-plus/test";
import { BUMP_DEPS_BRANCH, buildBranch } from "./branches.ts";
import * as captainWebhook from "./captain/webhook.ts";
import { CAPTAIN_COMMAND, route as routeCaptain } from "./captain/webhook.ts";
import {
  IMPLEMENT_LABEL,
  PLAN_LABELS,
  routeBuildClosed,
  route as routePlan,
} from "./plan/webhook.ts";
import * as planWebhook from "./plan/webhook.ts";
import * as rebaseWebhook from "./rebase/webhook.ts";
import { MERGE_LABEL, route as routeRebase } from "./rebase/webhook.ts";
import * as reviewWebhook from "./review/webhook.ts";
import { isPullRequestEvent, route as routeReview } from "./review/webhook.ts";
import * as triageLabels from "./triage/labels.ts";
import { STATE_LABELS } from "./triage/labels.ts";
import * as triageWebhook from "./triage/webhook.ts";
import { DEFAULT_RERUN, route as routeTriage } from "./triage/webhook.ts";
import type { WebhookPayload } from "./webhook.ts";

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

/** The labels a route acts on when a person adds one to an issue. */
const ISSUE_ROUTE_LABELS: readonly string[] = [
  PLAN_LABELS.run.name,
  PLAN_LABELS.approved.name,
  PLAN_LABELS.stop.name,
  IMPLEMENT_LABEL.name,
];

/** The texts a comment on a pull request must hold for a route to act on it. */
const PULL_COMMENT_TEXTS = ["/review", "/merge", "/fix", CAPTAIN_COMMAND];

/**
 * The events some route may act on, as the retired relay's `if` described them: a person's
 * (never a bot's) issue opened or reopened, or labeled with a plan or implement label; a pull
 * request from a head in the repository opened, reopened, pushed to or marked ready, not a draft;
 * one closed that GitHub reports merged, or from a build branch; the merge label added; a
 * person's new comment, which on a pull request holds a command or the captain's mention; an edit
 * of the App's own comment on a `plan:` issue (a tick in its status comment); and a reply under a
 * review thread that holds the mention. Every other event the App delivers starts nothing.
 */
function mayAct(event: string, payload: WebhookPayload): boolean {
  if (payload.sender?.type === "Bot") return false;
  const action = payload.action ?? "";
  if (event === "issues") {
    if (action === "labeled") return ISSUE_ROUTE_LABELS.includes(payload.label?.name ?? "");
    return action === "opened" || action === "reopened";
  }
  if (event === "pull_request") {
    const pr = payload.pull_request;
    if (pr?.head?.repo?.full_name !== REPO) return false;
    if (action === "labeled") return payload.label?.name === MERGE_LABEL && !pr.draft;
    if (action === "closed") {
      return pr.merged === true || (pr.head.ref ?? "").startsWith("factory/build-");
    }
    return ["opened", "reopened", "synchronize", "ready_for_review"].includes(action) && !pr.draft;
  }
  const body = payload.comment?.body ?? "";
  if (event === "issue_comment") {
    const issue = payload.issue;
    if (action === "edited") {
      return (
        issue?.pull_request === undefined &&
        (issue?.labels ?? []).some(
          (label) => typeof label !== "string" && label.name?.startsWith("plan:"),
        ) &&
        payload.comment?.user?.type === "Bot"
      );
    }
    if (action !== "created") return false;
    return (
      issue?.pull_request === undefined ||
      PULL_COMMENT_TEXTS.some((text) => body.toLowerCase().includes(text))
    );
  }
  if (event === "pull_request_review_comment") {
    return action === "created" && body.toLowerCase().includes(CAPTAIN_COMMAND);
  }
  return false;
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
/** A dependency bot, as Renovate's pushes and comments arrive. */
const RENOVATE = { login: "renovate[bot]", type: "Bot" };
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
  for (const action of [
    "opened",
    "reopened",
    "edited",
    "closed",
    "labeled",
    "unlabeled",
    "assigned",
  ]) {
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
    "assigned",
    "converted_to_draft",
  ];
  const refs = ["feature", buildBranch(1, "t01"), "factory/triage-1", BUMP_DEPS_BRANCH];
  for (const action of actions) {
    const labels = action === "labeled" || action === "unlabeled" ? LABELS : [undefined];
    for (const label of labels) {
      for (const ref of refs) {
        for (const headRepo of [REPO, "someone/fork", null]) {
          for (const draft of [false, true]) {
            for (const sender of [PERSON, BOT, RENOVATE]) {
              yield {
                name: `pull request ${action} ${label ?? ""} from ${headRepo ?? "(deleted)"}:${ref}${draft ? " (draft)" : ""} by ${sender.login}`,
                events: ["pull_request"],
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
                    head: { ref, repo: headRepo === null ? null : { full_name: headRepo } },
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
 * (`personBuildLine()`), from a branch that is not a build branch, which a person chooses.
 */
function* personBuildHappenings(): Generator<Happening> {
  for (const body of ["Builds #1 t01", "Work on the task.\n\nBuilds #1 t01\n"]) {
    yield {
      name: `pull request closed merged from ${REPO}:feature, its body naming a task: ${JSON.stringify(body)}`,
      events: ["pull_request"],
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
 * (`fixRequestText()` returns null for a bare one), so its happenings carry a request. A `/plan`
 * is no command without its subcommand and its text (`parsePlanCommand()`), so its happenings
 * carry an `add` with an instruction.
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
 * that reads the author, is no route (`fastPathAllowed()`).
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
 * acts on when the first word is its mention and a person wrote it.
 */
function* reviewCommentHappenings(): Generator<Happening> {
  for (const body of [
    `${CAPTAIN_COMMAND} is #2 solved?`,
    CAPTAIN_COMMAND,
    `please ${CAPTAIN_COMMAND} look`,
    "LGTM",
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
describe("the routes, with every event delivered", () => {
  it("act on no event of a kind no route is for", () => {
    const acted = new Set<string>();
    const unexpected: string[] = [];
    for (const happening of HAPPENINGS) {
      for (const event of happening.events) {
        const agents = Object.entries(routes(event, happening.payload))
          .filter(([, acts]) => acts)
          .map(([agent]) => agent);
        for (const agent of agents) acted.add(agent);
        if (agents.length > 0 && !mayAct(event, happening.payload)) {
          unexpected.push(`${happening.name} (routed as ${agents.join(", ")})`);
        }
      }
    }
    expect(unexpected).toEqual([]);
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

  it("start nothing for the App's own issues, labels and comments, nor another bot's", () => {
    const happenings = [
      ...appHappenings(),
      ...HAPPENINGS.filter((happening) => happening.payload.sender?.type === "Bot"),
    ];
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

  it("start nothing for a fork's pull request events, nor a draft's, nor an unrelated label", () => {
    const pulls = [...pullHappenings()];
    const quiet = pulls.filter(({ payload }) => {
      const pr = payload.pull_request!;
      const fork = pr.head?.repo?.full_name !== REPO;
      const draft = pr.draft === true && payload.action !== "closed";
      const label = payload.action === "labeled" && payload.label?.name !== MERGE_LABEL;
      return fork || draft || label;
    });
    expect(quiet.length).toBeGreaterThan(0);
    const acting = quiet.flatMap((happening) =>
      Object.entries(routes("pull_request", happening.payload))
        .filter(([, acts]) => acts)
        .map(([agent]) => `${agent} acts on ${happening.name}`),
    );
    expect(acting).toEqual([]);
  });

  it("start nothing for an issue labeled with a label no route is for", () => {
    const labeled = [...issueHappenings()].filter(
      ({ payload }) =>
        payload.action === "labeled" && !ISSUE_ROUTE_LABELS.includes(payload.label?.name ?? ""),
    );
    expect(labeled.length).toBeGreaterThan(0);
    const acting = labeled.flatMap((happening) =>
      Object.entries(routes("issues", happening.payload))
        .filter(([, acts]) => acts)
        .map(([agent]) => `${agent} acts on ${happening.name}`),
    );
    expect(acting).toEqual([]);
  });

  it("still act on a person's merged pull request that names its task, from any branch", () => {
    const person = HAPPENINGS.find(
      (h) =>
        h.name.startsWith("pull request closed merged from") &&
        h.payload.pull_request?.body === "Builds #1 t01",
    );
    expect(person).toBeDefined();
    expect(routes("pull_request", person!.payload)).toMatchObject({
      "plan (build closed)": true,
    });
  });

  it("find every label and command the route modules export", () => {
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
});
