import { describe, expect, it } from "vite-plus/test";
import { CAPTAIN_COMMAND } from "../captain/webhook.ts";
import type { WebhookPayload } from "../webhook.ts";
import { route, triageRunId, triggerAuthority } from "./webhook.ts";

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
        issuePayload({ sender: { login: "oxc-captain[bot]", type: "Bot" } }),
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
      trigger: { issue: 7, kind: "command", deliveryId: DELIVERY, commenter: "bob" },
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

  it("ignores the factory's own comments", () => {
    const own = commentPayload("/triage", "oxc-captain[bot]", ["triage: needs info"]);
    own.sender = { login: "oxc-captain[bot]", type: "Bot" };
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
    expect(triggerAuthority({ ...base, kind: "opened" })).toEqual({ kind: "event" });
    expect(triggerAuthority({ ...base, kind: "manual" })).toEqual({ kind: "event" });
  });
});
