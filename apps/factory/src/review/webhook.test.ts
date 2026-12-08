import { describe, expect, it } from "vite-plus/test";
import { handOverId as rebaseHandOverId } from "../rebase/webhook.ts";
import type { WebhookPayload } from "../webhook.ts";
import { handOverId, isPullRequestEvent, reviewRunId, route, type Trigger } from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

function prPayload(
  action = "opened",
  pr: Partial<NonNullable<WebhookPayload["pull_request"]>> = {},
  sender = { login: "alice", type: "User" },
): WebhookPayload {
  return {
    action,
    sender,
    repository: { full_name: REPO },
    pull_request: {
      number: 15,
      state: "open",
      draft: false,
      user: { login: "alice", type: "User" },
      labels: [],
      head: { ref: "alice/fix" },
      ...pr,
    },
  };
}

function commentPayload(body: string, labels: string[] = [], state = "open"): WebhookPayload {
  return {
    action: "created",
    sender: { login: "bob", type: "User" },
    repository: { full_name: REPO },
    issue: {
      number: 15,
      state,
      user: { login: "alice", type: "User" },
      labels: labels.map((name) => ({ name })),
      pull_request: { url: "https://api.github.com/repos/oxc-project/oxc-factory/pulls/15" },
    },
    comment: { body, user: { login: "bob", type: "User" } },
  };
}

describe("route", () => {
  it("reviews pull requests opened, reopened, pushed to and marked ready", () => {
    const cases = [
      ["opened", "opened"],
      ["reopened", "reopened"],
      ["synchronize", "synchronize"],
      ["ready_for_review", "ready"],
    ] as const;
    for (const [action, kind] of cases) {
      for (const event of ["pull_request", "pull_request_target"]) {
        expect(route(event, prPayload(action), REPO, DELIVERY)).toEqual({
          trigger: { pr: 15, kind, deliveryId: DELIVERY },
        });
      }
    }
  });

  it("ignores other actions, drafts, closed pull requests and other repositories", () => {
    for (const action of ["closed", "labeled", "edited", "converted_to_draft"]) {
      expect(route("pull_request", prPayload(action), REPO, DELIVERY)).toHaveProperty("ignore");
    }
    expect(
      route("pull_request", prPayload("opened", { draft: true }), REPO, DELIVERY),
    ).toHaveProperty("ignore");
    expect(
      route("pull_request", prPayload("reopened", { state: "closed" }), REPO, DELIVERY),
    ).toHaveProperty("ignore");
    expect(
      route("pull_request", { ...prPayload(), repository: { full_name: "a/b" } }, REPO, DELIVERY),
    ).toHaveProperty("ignore");
  });

  it("respects review: skip, and leaves bump-deps' pull request alone", () => {
    const skipped = prPayload("opened", { labels: [{ name: "Review: Skip" }] });
    expect(route("pull_request", skipped, REPO, DELIVERY)).toHaveProperty("ignore");
    const bump = prPayload("synchronize", { head: { ref: "factory/bump-deps" } });
    expect(route("pull_request", bump, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("ignores bots, the factory included", () => {
    const factory = prPayload("opened", {}, { login: "oxc-captain[bot]", type: "Bot" });
    expect(route("pull_request", factory, REPO, DELIVERY)).toHaveProperty("ignore");
    const other = prPayload("synchronize", {}, { login: "renovate[bot]", type: "User" });
    expect(route("pull_request", other, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("turns /review on a pull request into a command the workflow authorizes", () => {
    expect(route("issue_comment", commentPayload(" /Review\n"), REPO, DELIVERY)).toEqual({
      trigger: { pr: 15, kind: "command", deliveryId: DELIVERY, commenter: "bob" },
    });
    for (const payload of [
      commentPayload("please /review"),
      commentPayload("/triage"),
      commentPayload("/review", [], "closed"),
      commentPayload("/review", ["review: skip"]),
      { ...commentPayload("/review"), action: "edited" },
    ]) {
      expect(route("issue_comment", payload, REPO, DELIVERY)).toHaveProperty("ignore");
    }
  });

  it("leaves comments on issues to triage", () => {
    const onIssue = commentPayload("/review");
    delete onIssue.issue!.pull_request;
    expect(isPullRequestEvent("issue_comment", onIssue)).toBe(false);
    expect(route("issue_comment", onIssue, REPO, DELIVERY)).toHaveProperty("ignore");
    expect(isPullRequestEvent("issue_comment", commentPayload("/review"))).toBe(true);
    expect(isPullRequestEvent("pull_request_target", prPayload())).toBe(true);
    expect(isPullRequestEvent("issues", { action: "opened" })).toBe(false);
  });
});

describe("reviewRunId", () => {
  it("is a valid Workflow instance id", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    for (const deliveryId of [
      DELIVERY,
      "actions-47026461958",
      handOverId("fix", sha),
      handOverId("build", sha),
      rebaseHandOverId(sha, "actions-48031726752"),
    ]) {
      expect(reviewRunId({ pr: 123456, deliveryId })).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/);
    }
  });
});

describe("handOverId", () => {
  it("names a hand-over by its kind and head commit", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(handOverId("fix", sha)).toBe("fix-0123456789ab");
    expect(handOverId("build", sha)).toBe("build-0123456789ab");
  });

  it("takes the rebase queue's hand-over id as the rebase trigger's delivery id", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    // The queue's own `handOverId()` in `src/rebase/webhook.ts`, which names the rebased head
    // and the queue entry's delivery.
    for (const delivery of ["actions-48031726752", "a".repeat(64)]) {
      const deliveryId = rebaseHandOverId(sha, delivery);
      expect(deliveryId.startsWith("rebase-0123456789ab-")).toBe(true);
      const handOver: Trigger = { pr: 123456, kind: "rebase", deliveryId };
      expect(reviewRunId(handOver)).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/);
    }
  });
});
