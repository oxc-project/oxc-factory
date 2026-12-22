import { describe, expect, it } from "vite-plus/test";
import { CAPTAIN_COMMAND } from "../captain/webhook.ts";
import type { WebhookPayload } from "../webhook.ts";
import {
  DEFAULT_RERUN,
  MAX_FAILED_RUNS,
  failedRunsAfter,
  readsRerunRules,
  rerunRefusal,
  route,
  triageRunId,
  triggerAuthority,
  type RerunRules,
} from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

function issuePayload(overrides: Partial<WebhookPayload> = {}): WebhookPayload {
  return {
    action: "opened",
    sender: { login: "alice", type: "User" },
    repository: { full_name: REPO },
    issue: { number: 7, state: "open", user: { login: "alice", type: "User" }, labels: [] },
    ...overrides,
  };
}

function commentPayload(
  body: string,
  commenter: string,
  labels: string[] = [],
  state = "open",
): WebhookPayload {
  return {
    action: "created",
    sender: { login: commenter, type: "User" },
    repository: { full_name: REPO },
    issue: {
      number: 7,
      state,
      user: { login: "alice", type: "User" },
      labels: labels.map((name) => ({ name })),
    },
    comment: { body, user: { login: commenter, type: "User" } },
  };
}

describe("route", () => {
  it("triages opened and reopened issues", () => {
    expect(route("issues", issuePayload(), REPO, DELIVERY)).toEqual({
      trigger: { issue: 7, kind: "opened", deliveryId: DELIVERY },
    });
    expect(route("issues", issuePayload({ action: "reopened" }), REPO, DELIVERY)).toEqual({
      trigger: { issue: 7, kind: "reopened", deliveryId: DELIVERY },
    });
  });

  it("ignores other issue actions, other repositories, pull requests and bots", () => {
    expect(route("issues", issuePayload({ action: "labeled" }), REPO, DELIVERY)).toHaveProperty(
      "ignore",
    );
    expect(
      route("issues", issuePayload({ repository: { full_name: "a/b" } }), REPO, DELIVERY),
    ).toHaveProperty("ignore");
    expect(
      route(
        "issues",
        issuePayload({ issue: { number: 7, pull_request: {}, labels: [] } }),
        REPO,
        DELIVERY,
      ),
    ).toHaveProperty("ignore");
    expect(
      route(
        "issues",
        issuePayload({ sender: { login: "oxc-factory[bot]", type: "Bot" } }),
        REPO,
        DELIVERY,
      ),
    ).toHaveProperty("ignore");
    expect(
      route("issues", issuePayload({ sender: { login: "renovate[bot]" } }), REPO, DELIVERY),
    ).toHaveProperty("ignore");
  });

  it("respects triage: skip", () => {
    const payload = issuePayload({
      issue: { number: 7, state: "open", labels: [{ name: "Triage: Skip" }] },
    });
    expect(route("issues", payload, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("matches the repository case-insensitively", () => {
    const payload = issuePayload({ repository: { full_name: "Oxc-Project/Oxc-Factory" } });
    expect(route("issues", payload, REPO, DELIVERY)).toHaveProperty("trigger");
  });

  it("turns /triage from anyone into a command the workflow authorizes", () => {
    expect(route("issue_comment", commentPayload("  /triage\n", "bob"), REPO, DELIVERY)).toEqual({
      trigger: {
        issue: 7,
        kind: "command",
        deliveryId: DELIVERY,
        commenter: "bob",
        command: "/triage",
      },
    });
    expect(
      route("issue_comment", commentPayload("please /triage", "bob"), REPO, DELIVERY),
    ).toHaveProperty("ignore");
  });

  it("starts nothing when a label is added, triage: implement included", () => {
    const labeled = (name: string) =>
      issuePayload({ action: "labeled", label: { name }, sender: { login: "bob", type: "User" } });
    for (const name of ["triage: implement", "enhancement", "implement: run"]) {
      expect(route("issues", labeled(name), REPO, DELIVERY)).toEqual({
        ignore: "issues.labeled",
      });
    }
  });

  it("reruns on the author's reply only while the issue needs info", () => {
    const reply = commentPayload("here is a repro", "alice", ["triage: needs info"]);
    expect(route("issue_comment", reply, REPO, DELIVERY)).toEqual({
      trigger: { issue: 7, kind: "reply", deliveryId: DELIVERY, commenter: "alice" },
    });
    const otherUser = commentPayload("me too", "bob", ["triage: needs info"]);
    expect(route("issue_comment", otherUser, REPO, DELIVERY)).toHaveProperty("ignore");
    const notWaiting = commentPayload("here is a repro", "alice", ["triage: confirmed"]);
    expect(route("issue_comment", notWaiting, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("leaves a captain mention to the captain, even on an issue that needs info", () => {
    const mention = commentPayload(`${CAPTAIN_COMMAND} is #7 solved?`, "alice", [
      "triage: needs info",
    ]);
    expect(route("issue_comment", mention, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("ignores comments on closed issues and edited comments", () => {
    expect(
      route("issue_comment", commentPayload("/triage", "bob", [], "closed"), REPO, DELIVERY),
    ).toHaveProperty("ignore");
    const edited = { ...commentPayload("/triage", "bob"), action: "edited" };
    expect(route("issue_comment", edited, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("leaves issues with any plan: or implement: label to the plan agent", () => {
    for (const label of [
      "plan: run",
      "Plan: Ready",
      "plan: approved",
      "plan: other",
      "implement: run",
      "Implement: Other",
    ]) {
      const direction = issuePayload({
        issue: { number: 7, state: "open", labels: [{ name: label }] },
      });
      expect(route("issues", direction, REPO, DELIVERY)).toEqual({ ignore: `labeled ${label}` });
      expect(
        route("issue_comment", commentPayload("/triage", "bob", [label]), REPO, DELIVERY),
      ).toHaveProperty("ignore");
    }
    // After an implement run the issue keeps only the `plan: approved` the factory added, once the
    // build ends or holds and `plan: building` is gone.
    const built = commentPayload("reply", "alice", ["plan: approved", "triage: needs info"]);
    expect(route("issue_comment", built, REPO, DELIVERY)).toEqual({
      ignore: "labeled plan: approved",
    });
    // A comment that starts with /plan is no longer anything special.
    const reply = commentPayload("/plan", "alice", ["triage: needs info"]);
    expect(route("issue_comment", reply, REPO, DELIVERY)).toHaveProperty("trigger");
  });

  it("keeps today's rules for a repository without the keys", () => {
    expect(DEFAULT_RERUN).toEqual({
      commands: ["/triage"],
      author_reply: true,
      any_comment: false,
    });
    for (const [body, commenter, labels] of [
      ["/triage", "bob", []],
      ["here is a repro", "alice", ["triage: needs info"]],
      ["me too", "bob", ["triage: needs info"]],
      ["/retriage", "bob", []],
    ] as const) {
      const payload = commentPayload(body, commenter, [...labels]);
      expect(route("issue_comment", payload, REPO, DELIVERY, DEFAULT_RERUN)).toEqual(
        route("issue_comment", payload, REPO, DELIVERY),
      );
    }
  });

  it("reruns on the repository's own commands, and only those", () => {
    const rerun: RerunRules = { ...DEFAULT_RERUN, commands: ["/retriage"] };
    expect(
      route("issue_comment", commentPayload(" /RETRIAGE ", "bob"), REPO, DELIVERY, rerun),
    ).toEqual({
      trigger: {
        issue: 7,
        kind: "command",
        deliveryId: DELIVERY,
        commenter: "bob",
        command: "/retriage",
      },
    });
    expect(
      route("issue_comment", commentPayload("/triage", "bob"), REPO, DELIVERY, rerun),
    ).toHaveProperty("ignore");
    const none: RerunRules = { ...DEFAULT_RERUN, commands: [] };
    expect(
      route("issue_comment", commentPayload("/triage", "bob"), REPO, DELIVERY, none),
    ).toHaveProperty("ignore");
  });

  it("takes no author reply where the repository turns it off", () => {
    const rerun: RerunRules = { ...DEFAULT_RERUN, author_reply: false };
    const reply = commentPayload("here is a repro", "alice", ["triage: needs info"]);
    expect(route("issue_comment", reply, REPO, DELIVERY, rerun)).toHaveProperty("ignore");
  });

  it("reruns on any person's comment on an open issue where the repository asks", () => {
    const rerun: RerunRules = { ...DEFAULT_RERUN, any_comment: true };
    for (const [commenter, labels] of [
      ["bob", []],
      ["bob", ["triage: not reproduced"]],
      ["bob", ["triage: needs info"]],
      ["alice", ["triage: confirmed"]],
    ] as const) {
      const comment = commentPayload("it also happens on Windows", commenter, [...labels]);
      expect(route("issue_comment", comment, REPO, DELIVERY, rerun)).toEqual({
        trigger: { issue: 7, kind: "comment", deliveryId: DELIVERY, commenter },
      });
    }
    // A command and the author's reply keep their own kinds, and their checks.
    expect(route("issue_comment", commentPayload("/triage", "bob"), REPO, DELIVERY, rerun)).toEqual(
      {
        trigger: {
          issue: 7,
          kind: "command",
          deliveryId: DELIVERY,
          commenter: "bob",
          command: "/triage",
        },
      },
    );
    const reply = commentPayload("here is a repro", "alice", ["triage: needs info"]);
    expect(route("issue_comment", reply, REPO, DELIVERY, rerun)).toEqual({
      trigger: { issue: 7, kind: "reply", deliveryId: DELIVERY, commenter: "alice" },
    });
    // Still never a closed issue, an edit, a bot, a captain mention, or the plan agent's issue.
    const ignored: WebhookPayload[] = [
      commentPayload("more", "bob", [], "closed"),
      { ...commentPayload("more", "bob"), action: "edited" },
      {
        ...commentPayload("more", "renovate[bot]"),
        sender: { login: "renovate[bot]", type: "Bot" },
      },
      commentPayload(`${CAPTAIN_COMMAND} what is this?`, "bob"),
      commentPayload("more", "bob", ["plan: ready"]),
      commentPayload("more", "bob", ["triage: skip"]),
    ];
    for (const payload of ignored) {
      expect(route("issue_comment", payload, REPO, DELIVERY, rerun)).toHaveProperty("ignore");
    }
  });

  it("ignores the factory's own comments", () => {
    const own = commentPayload("/triage", "oxc-factory[bot]", ["triage: needs info"]);
    own.sender = { login: "oxc-factory[bot]", type: "Bot" };
    expect(route("issue_comment", own, REPO, DELIVERY)).toHaveProperty("ignore");
  });
});

describe("triageRunId", () => {
  it("is a valid Workflow instance id", () => {
    const id = triageRunId({ issue: 123456, deliveryId: DELIVERY });
    expect(id).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/);
  });
});

describe("triggerAuthority", () => {
  it("checks the commenter of /triage, and trusts events", () => {
    const base = { issue: 7, deliveryId: DELIVERY };
    expect(triggerAuthority({ ...base, kind: "command", commenter: "bob" })).toEqual({
      kind: "writer",
      login: "bob",
    });
    expect(triggerAuthority({ ...base, kind: "command" })).toEqual({ kind: "unverified" });
    expect(triggerAuthority({ ...base, kind: "reply", commenter: "alice" })).toEqual({
      kind: "unverified",
    });
    expect(triggerAuthority({ ...base, kind: "comment", commenter: "bob" })).toEqual({
      kind: "unverified",
    });
    expect(triggerAuthority({ ...base, kind: "opened" })).toEqual({ kind: "event" });
    expect(triggerAuthority({ ...base, kind: "manual" })).toEqual({ kind: "event" });
  });
});

describe("readsRerunRules", () => {
  it("reads the rules only for a person's new comment on an open issue", () => {
    expect(readsRerunRules("issue_comment", commentPayload("more", "bob"))).toBe(true);
    expect(
      readsRerunRules("issue_comment", { ...commentPayload("more", "bob"), action: "edited" }),
    ).toBe(false);
    expect(readsRerunRules("issue_comment", commentPayload("more", "bob", [], "closed"))).toBe(
      false,
    );
    const bot = { ...commentPayload("more", "x[bot]"), sender: { login: "x[bot]", type: "Bot" } };
    expect(readsRerunRules("issue_comment", bot)).toBe(false);
    expect(readsRerunRules("issues", issuePayload())).toBe(false);
  });
});

describe("the cap on comment-started runs", () => {
  const anyComment: RerunRules = { ...DEFAULT_RERUN, any_comment: true };

  it("counts failed runs in a row, each once, and clears them on any other end", () => {
    let failed: string[] = [];
    failed = failedRunsAfter(failed, "run-1", true);
    failed = failedRunsAfter(failed, "run-1", true);
    failed = failedRunsAfter(failed, "run-2", true);
    expect(failed).toEqual(["run-1", "run-2"]);
    expect(failedRunsAfter(failed, "run-3", false)).toEqual([]);
    // Only the newest the cap reads are kept.
    for (let i = 3; i <= MAX_FAILED_RUNS + 2; i++)
      failed = failedRunsAfter(failed, `run-${i}`, true);
    expect(failed).toHaveLength(MAX_FAILED_RUNS);
    expect(failed.at(-1)).toBe(`run-${MAX_FAILED_RUNS + 2}`);
  });

  it(`stops a comment's run after ${MAX_FAILED_RUNS} failed runs in a row`, () => {
    const comment = { kind: "comment" } as const;
    expect(rerunRefusal(comment, anyComment, 0)).toBeNull();
    expect(rerunRefusal(comment, anyComment, MAX_FAILED_RUNS - 1)).toBeNull();
    expect(rerunRefusal(comment, anyComment, MAX_FAILED_RUNS)).toBe(
      "the issue's last 3 triage runs failed, so a comment starts no more until a run that does not fail",
    );
  });

  it("stops a comment's run once the repository no longer re-runs on any comment", () => {
    expect(rerunRefusal({ kind: "comment" }, DEFAULT_RERUN, 0)).toBe(
      "the repository no longer re-runs triage on any comment",
    );
  });

  it("stops a queued command or reply the repository no longer re-runs on", () => {
    const rerun: RerunRules = { commands: ["/retriage"], author_reply: false, any_comment: false };
    expect(rerunRefusal({ kind: "command", command: "/retriage" }, rerun, 0)).toBeNull();
    expect(rerunRefusal({ kind: "command", command: "/triage" }, rerun, 0)).toBe(
      "the repository no longer re-runs triage on /triage",
    );
    // A command queued before the trigger kept its text was `/triage`.
    expect(rerunRefusal({ kind: "command" }, rerun, 0)).toBe(
      "the repository no longer re-runs triage on /triage",
    );
    expect(rerunRefusal({ kind: "command" }, DEFAULT_RERUN, 0)).toBeNull();
    expect(rerunRefusal({ kind: "reply" }, rerun, 0)).toBe(
      "the repository no longer re-runs triage on the author's reply",
    );
    expect(rerunRefusal({ kind: "reply" }, DEFAULT_RERUN, 0)).toBeNull();
    // Failed runs cap only a comment's run; openings and manual runs always go on.
    for (const kind of ["opened", "reopened", "manual"] as const) {
      expect(rerunRefusal({ kind }, rerun, MAX_FAILED_RUNS)).toBeNull();
    }
    expect(rerunRefusal({ kind: "reply" }, DEFAULT_RERUN, MAX_FAILED_RUNS)).toBeNull();
  });
});
