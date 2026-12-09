import { describe, expect, it } from "vite-plus/test";
import { BUMP_DEPS_BRANCH } from "../branches.ts";
import { isValidDeliveryId, type WebhookPayload } from "../webhook.ts";
import { route as routeReview } from "../review/webhook.ts";
import {
  handOverId,
  isMergeCommand,
  MERGE_LABEL,
  rebaseRunId,
  REBASE_SKIP_LABEL,
  route,
} from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

function labeledPayload(
  pr: Partial<NonNullable<WebhookPayload["pull_request"]>> = {},
  label: string = MERGE_LABEL,
  sender: { login: string; type?: string } = { login: "alice", type: "User" },
): WebhookPayload {
  return {
    action: "labeled",
    sender,
    repository: { full_name: REPO },
    label: { name: label },
    pull_request: {
      number: 15,
      state: "open",
      draft: false,
      user: { login: "alice", type: "User" },
      labels: [],
      head: { ref: "alice/fix", repo: { full_name: REPO } },
      base: { ref: "main", repo: { default_branch: "main" } },
      ...pr,
    },
  };
}

describe("route", () => {
  it("enters a pull request in the rebase queue when the merge label is added to it", () => {
    for (const event of ["pull_request", "pull_request_target"]) {
      expect(route(event, labeledPayload(), REPO, DELIVERY)).toEqual({
        trigger: { pr: 15, kind: "merge-label", deliveryId: DELIVERY, labeler: "alice" },
      });
    }
    // The factory's own branches enter too; only bump-deps' and build branches stay out.
    const feature = labeledPayload({
      head: { ref: "factory/feature-43", repo: { full_name: REPO } },
    });
    expect(route("pull_request", feature, REPO, DELIVERY)).toHaveProperty("trigger");
  });

  it("takes the merge label however it is spelled, and only it", () => {
    const spelled = labeledPayload({}, " Merge: Run ");
    expect(route("pull_request", spelled, REPO, DELIVERY)).toHaveProperty("trigger");
    for (const label of ["merge", "merge: queue", "rebase", "review: skip", "bug"]) {
      expect(route("pull_request", labeledPayload({}, label), REPO, DELIVERY)).toHaveProperty(
        "ignore",
      );
    }
  });

  it("ignores other actions and events, and other repositories", () => {
    for (const action of ["unlabeled", "opened", "synchronize", "ready_for_review", "closed"]) {
      expect(route("pull_request", { ...labeledPayload(), action }, REPO, DELIVERY)).toHaveProperty(
        "ignore",
      );
    }
    for (const event of ["issues", "issue_comment", "push", "pull_request_review"]) {
      expect(route(event, labeledPayload(), REPO, DELIVERY)).toHaveProperty("ignore");
    }
    const elsewhere = labeledPayload();
    elsewhere.repository = { full_name: "elsewhere/oxc-factory" };
    expect(route("pull_request", elsewhere, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("ignores bots, the factory included", () => {
    for (const sender of [
      { login: "oxc-captain[bot]", type: "Bot" },
      { login: "renovate[bot]", type: "User" },
    ]) {
      expect(
        route("pull_request", labeledPayload({}, MERGE_LABEL, sender), REPO, DELIVERY),
      ).toHaveProperty("ignore");
    }
  });

  it("refuses drafts and closed pull requests", () => {
    expect(route("pull_request", labeledPayload({ draft: true }), REPO, DELIVERY)).toHaveProperty(
      "ignore",
    );
    expect(
      route("pull_request", labeledPayload({ state: "closed" }), REPO, DELIVERY),
    ).toHaveProperty("ignore");
  });

  it("refuses heads that are not in this repository", () => {
    const fork = labeledPayload({
      head: { ref: "alice/fix", repo: { full_name: "alice/oxc-factory" } },
    });
    expect(route("pull_request", fork, REPO, DELIVERY)).toHaveProperty("ignore");
    // A repository gone from the payload reads as null, which is not this one either.
    const gone = labeledPayload({ head: { ref: "alice/fix", repo: null } });
    expect(route("pull_request", gone, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("refuses bases other than the repository's default branch", () => {
    const retargeted = labeledPayload({
      base: { ref: "next", repo: { default_branch: "main" } },
    });
    expect(route("pull_request", retargeted, REPO, DELIVERY)).toHaveProperty("ignore");
    // A payload that does not show the default branch cannot say the base is it.
    const unknown = labeledPayload({ base: { ref: "main", repo: {} } });
    expect(route("pull_request", unknown, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("refuses bump-deps' and build branches, and rebase: skip", () => {
    for (const ref of [BUMP_DEPS_BRANCH, "factory/build-43-t01"]) {
      const branch = labeledPayload({ head: { ref, repo: { full_name: REPO } } });
      expect(route("pull_request", branch, REPO, DELIVERY)).toHaveProperty("ignore");
    }
    for (const labels of [[{ name: REBASE_SKIP_LABEL }], [{ name: "Rebase: Skip" }]]) {
      expect(route("pull_request", labeledPayload({ labels }), REPO, DELIVERY)).toHaveProperty(
        "ignore",
      );
    }
  });
});

function commentPayload(
  body = "/merge",
  overrides: Partial<WebhookPayload> = {},
  issue: Partial<NonNullable<WebhookPayload["issue"]>> = {},
): WebhookPayload {
  return {
    action: "created",
    sender: { login: "alice", type: "User" },
    repository: { full_name: REPO },
    issue: { number: 15, state: "open", labels: [], pull_request: {}, ...issue },
    comment: { id: 901, body, user: { login: "alice", type: "User" } },
    ...overrides,
  };
}

describe("route, for the /merge command", () => {
  it("enters a pull request in the rebase queue on a /merge comment, naming the comment", () => {
    expect(route("issue_comment", commentPayload(), REPO, DELIVERY)).toEqual({
      trigger: {
        pr: 15,
        kind: "merge-command",
        deliveryId: DELIVERY,
        commenter: "alice",
        commentId: 901,
      },
    });
    expect(route("issue_comment", commentPayload("  /Merge \n"), REPO, DELIVERY)).toHaveProperty(
      "trigger",
    );
  });

  it("takes the whole comment as the command, and nothing else", () => {
    for (const body of ["/merge please", "please /merge", "/merged", "/review", "`/merge`", ""]) {
      expect(route("issue_comment", commentPayload(body), REPO, DELIVERY)).toHaveProperty("ignore");
    }
  });

  it("ignores edits, issues, closed pull requests, rebase: skip, bots and other repositories", () => {
    const ignored: WebhookPayload[] = [
      commentPayload("/merge", { action: "edited" }),
      commentPayload("/merge", { action: "deleted" }),
      commentPayload("/merge", {}, { pull_request: undefined }),
      commentPayload("/merge", {}, { state: "closed" }),
      commentPayload("/merge", {}, { labels: [{ name: "Rebase: Skip" }] }),
      commentPayload("/merge", { sender: { login: "oxc-captain[bot]", type: "Bot" } }),
      commentPayload("/merge", { repository: { full_name: "elsewhere/oxc-factory" } }),
      commentPayload("/merge", { comment: { body: "/merge", user: { login: "alice" } } }),
    ];
    for (const payload of ignored) {
      expect(route("issue_comment", payload, REPO, DELIVERY)).toHaveProperty("ignore");
    }
  });

  it("is not a /review for the review route", () => {
    expect(routeReview("issue_comment", commentPayload(), REPO, DELIVERY)).toHaveProperty("ignore");
    expect(isMergeCommand("/review")).toBe(false);
  });
});

describe("the labels", () => {
  it("spell the merge label as the relay and the repository's own label do", () => {
    expect(MERGE_LABEL).toBe("merge: run");
    expect(REBASE_SKIP_LABEL).toBe("rebase: skip");
  });
});

describe("rebaseRunId", () => {
  it("is a valid Workflow instance id", () => {
    for (const deliveryId of [DELIVERY, "actions-47026461958"]) {
      expect(rebaseRunId({ pr: 123456, deliveryId })).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/);
    }
  });
});

describe("handOverId", () => {
  it("names the hand-over to review by the rebased head commit", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(handOverId(sha, "actions-48031726752")).toBe("rebase-0123456789ab-actions-48031726752");
    // A new entry on the same head gets a new review run, so a writer's retry is not a duplicate.
    expect(handOverId(sha, "actions-1")).not.toBe(handOverId(sha, "actions-2"));
    // It becomes a review trigger's delivery id, so it must be a valid one, however long the
    // entry's delivery id is.
    for (const delivery of [DELIVERY, "actions-48031726752", "a".repeat(64)]) {
      expect(isValidDeliveryId(handOverId(sha, delivery))).toBe(true);
    }
  });
});
