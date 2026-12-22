import { describe, expect, it } from "vite-plus/test";
import { BUMP_DEPS_BRANCH } from "../branches.ts";
import { CAPTAIN_COMMAND } from "../captain/webhook.ts";
import { handOverId as rebaseHandOverId } from "../rebase/webhook.ts";
import { decide } from "../run-queue-decision.ts";
import type { WebhookPayload } from "../webhook.ts";
import {
  FIX_COMMAND,
  handOverId,
  isFactoryBranch,
  isPullRequestEvent,
  reviewAuthority,
  reviewRunId,
  route,
  type Trigger,
} from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
const COMMENT_ID = 900;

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
      ...pr,
      // A head in the repository unless the test names another, or none (a deleted fork).
      head: { ref: "alice/fix", repo: { full_name: REPO }, ...pr.head },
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
    comment: { id: COMMENT_ID, body, user: { login: "bob", type: "User" } },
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

  it("starts no review on its own for a fork's pull request, which a writer's /review still reviews", () => {
    const FORK =
      "head is not in the repository: a fork's pull request is reviewed on a writer's /review";
    for (const action of ["opened", "reopened", "synchronize", "ready_for_review"]) {
      for (const repo of [{ full_name: "eve/oxc-factory" }, null]) {
        const fork = prPayload(action, { head: { ref: "main", repo } });
        for (const event of ["pull_request", "pull_request_target"]) {
          expect(route(event, fork, REPO, DELIVERY)).toEqual({ ignore: FORK });
        }
      }
    }
    // The head's repository is matched without case, as the payload's own repository is.
    const sameRepo = prPayload("opened", {
      head: { ref: "alice/fix", repo: { full_name: "OXC-Project/OXC-Factory" } },
    });
    expect(route("pull_request", sameRepo, REPO, DELIVERY)).toHaveProperty("trigger");
    // A comment's payload names no head: a writer's /review reviews a fork's pull request, and
    // the queue checks the writer live.
    expect(route("issue_comment", commentPayload("/review"), REPO, DELIVERY)).toEqual({
      trigger: { pr: 15, kind: "command", deliveryId: DELIVERY, commenter: "bob" },
    });
  });

  it("respects review: skip", () => {
    const skipped = prPayload("opened", { labels: [{ name: "Review: Skip" }] });
    expect(route("pull_request", skipped, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("routes bump-deps' pull request, which its workflow hands over", () => {
    const bump = prPayload("synchronize", { head: { ref: "factory/bump-deps" } });
    expect(route("pull_request", bump, REPO, DELIVERY)).toEqual({
      trigger: { pr: 15, kind: "synchronize", deliveryId: DELIVERY },
    });
    // A comment's payload names no head ref: the run reads the pull request live, so a
    // maintainer's /review on it starts a review like any other.
    expect(route("issue_comment", commentPayload("/review"), REPO, DELIVERY)).toEqual({
      trigger: { pr: 15, kind: "command", deliveryId: DELIVERY, commenter: "bob" },
    });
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

  it("turns a writer's /fix on a pull request into a fix-command the run reads live", () => {
    // The trigger carries the comment id and the commenter: the comment names no head ref, so
    // the run reads the pull request and the comment by id, and the queue checks the commenter.
    expect(
      route("issue_comment", commentPayload(` ${FIX_COMMAND} rename it`), REPO, DELIVERY),
    ).toEqual({
      trigger: {
        pr: 15,
        kind: "fix-command",
        deliveryId: DELIVERY,
        commenter: "bob",
        comment: COMMENT_ID,
      },
    });
    expect(
      route("issue_comment", commentPayload("/FIX\nrename it"), REPO, DELIVERY),
    ).toHaveProperty("trigger");
  });

  it("routes a /fix even on a pull request labeled review: skip, which asks for no review", () => {
    expect(
      route("issue_comment", commentPayload("/fix rename it", ["review: skip"]), REPO, DELIVERY),
    ).toHaveProperty("trigger");
    // The command itself is still kept off the pull request.
    expect(
      route("issue_comment", commentPayload("/review", ["review: skip"]), REPO, DELIVERY),
    ).toHaveProperty("ignore");
  });

  it("ignores an edit, an empty /fix, a bot's comment, a closed pull request and an issue", () => {
    const edited = { ...commentPayload("/fix rename it"), action: "edited" };
    expect(route("issue_comment", edited, REPO, DELIVERY)).toHaveProperty("ignore");
    const bot = {
      ...commentPayload("/fix rename it"),
      sender: { login: "oxc-captain[bot]", type: "Bot" },
    };
    expect(route("issue_comment", bot, REPO, DELIVERY)).toHaveProperty("ignore");
    for (const payload of [
      commentPayload("/fix"),
      commentPayload("/fix   \n\t"),
      commentPayload("/fix rename it", [], "closed"),
      {
        ...commentPayload("/fix rename it"),
        comment: { body: "/fix rename it", user: { login: "bob", type: "User" } },
      },
    ]) {
      expect(route("issue_comment", payload, REPO, DELIVERY)).toHaveProperty("ignore");
    }
    const onIssue = commentPayload("/fix rename it");
    delete onIssue.issue!.pull_request;
    expect(route("issue_comment", onIssue, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("leaves a captain mention to the captain, on a pull request and under a review thread", () => {
    // The ignore names the mention, so the test shows the route's own guard, not another check.
    expect(
      route("issue_comment", commentPayload(`${CAPTAIN_COMMAND} is #7 solved?`), REPO, DELIVERY),
    ).toEqual({ ignore: `comment starts with ${CAPTAIN_COMMAND}` });
    const thread: WebhookPayload = {
      action: "created",
      sender: { login: "bob", type: "User" },
      repository: { full_name: REPO },
      pull_request: { number: 15, state: "open", labels: [] },
      comment: {
        id: COMMENT_ID,
        body: `${CAPTAIN_COMMAND} is #7 solved?`,
        user: { login: "bob", type: "User" },
      },
    };
    expect(route("pull_request_review_comment", thread, REPO, DELIVERY)).toHaveProperty("ignore");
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

describe("route with the repository's review scope", () => {
  const FACTORY = { scope: "factory" } as const;
  const IGNORED = "the repository reviews only the factory's own pull requests";

  it("reviews every pull request when the repository names no scope", () => {
    // Today's behaviour, and the default a repository that sets no `review.scope` keeps.
    expect(route("pull_request", prPayload(), REPO, DELIVERY)).toHaveProperty("trigger");
    expect(route("pull_request", prPayload(), REPO, DELIVERY, { scope: "all" })).toHaveProperty(
      "trigger",
    );
    expect(route("issue_comment", commentPayload("/review"), REPO, DELIVERY)).toHaveProperty(
      "trigger",
    );
  });

  it("reviews only the factory's own pull requests where the repository asks", () => {
    // A person's branch is left alone; a build branch and bump-deps' are the factory's own.
    expect(route("pull_request", prPayload(), REPO, DELIVERY, FACTORY)).toEqual({
      ignore: IGNORED,
    });
    for (const ref of ["factory/build-42-t08", BUMP_DEPS_BRANCH]) {
      expect(
        route("pull_request", prPayload("opened", { head: { ref } }), REPO, DELIVERY, FACTORY),
      ).toHaveProperty("trigger");
    }
    // A feature branch is not one: no run pushes to one any more.
    expect(
      route(
        "pull_request",
        prPayload("opened", { head: { ref: "factory/feature-7" } }),
        REPO,
        DELIVERY,
        FACTORY,
      ),
    ).toEqual({ ignore: IGNORED });
  });

  it("reads a comment's head branch live, since its payload names none", () => {
    expect(
      route("issue_comment", commentPayload("/review"), REPO, DELIVERY, {
        scope: "factory",
        head: "factory/build-42-t08",
      }),
    ).toHaveProperty("trigger");
    expect(
      route("issue_comment", commentPayload("/review"), REPO, DELIVERY, {
        scope: "factory",
        head: "alice/fix",
      }),
    ).toEqual({ ignore: IGNORED });
    // A command whose branch the caller could not read reviews nothing.
    expect(route("issue_comment", commentPayload("/review"), REPO, DELIVERY, FACTORY)).toEqual({
      ignore: IGNORED,
    });
    // A `/fix` asks for a fix round, not a review: the scope leaves it alone.
    expect(
      route("issue_comment", commentPayload("/fix rename it"), REPO, DELIVERY, FACTORY),
    ).toHaveProperty("trigger");
  });

  it("knows the branches the factory pushes to", () => {
    for (const branch of ["factory/build-42-t08", BUMP_DEPS_BRANCH]) {
      expect(isFactoryBranch(branch)).toBe(true);
    }
    for (const branch of ["main", "alice/fix", "factory/feature-7", "factory/build-42"]) {
      expect(isFactoryBranch(branch)).toBe(false);
    }
  });
});

describe("reviewAuthority", () => {
  it("checks a /fix commenter's write access live, as a /review commander's", () => {
    const fix: Trigger = {
      pr: 15,
      kind: "fix-command",
      deliveryId: DELIVERY,
      commenter: "bob",
      comment: COMMENT_ID,
    };
    expect(reviewAuthority(fix)).toEqual({ kind: "writer", login: "bob" });
    expect(
      reviewAuthority({ pr: 15, kind: "command", deliveryId: DELIVERY, commenter: "bob" }),
    ).toEqual({ kind: "writer", login: "bob" });
    // The run checks a commenter, never a comment without one.
    expect(reviewAuthority({ ...fix, commenter: undefined })).toEqual({ kind: "unverified" });
    // A push is an event: nothing to check.
    expect(reviewAuthority({ pr: 15, kind: "synchronize", deliveryId: DELIVERY })).toEqual({
      kind: "event",
    });
  });

  it("makes the queue check the /fix commenter before the trigger takes a slot", () => {
    const trigger: Trigger = {
      pr: 15,
      kind: "fix-command",
      deliveryId: DELIVERY,
      commenter: "bob",
      comment: COMMENT_ID,
    };
    const authority = reviewAuthority(trigger).kind;
    const id = reviewRunId(trigger);
    const busy = { active: "review-15-a", pending: null };
    expect(decide(busy, id, authority)).toEqual({ action: "check" });
    expect(decide(busy, id, authority, false)).toEqual({ action: "keep-pending" });
    expect(decide(busy, id, authority, true)).toEqual({ action: "queue", replaces: null });
  });
});

describe("reviewRunId", () => {
  it("is a valid Workflow instance id", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    for (const deliveryId of [
      DELIVERY,
      "actions-47026461958",
      handOverId("build", sha),
      handOverId("bump-deps", sha),
      rebaseHandOverId(sha, "actions-48031726752"),
    ]) {
      expect(reviewRunId({ pr: 123456, deliveryId })).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/);
    }
  });
});

describe("handOverId", () => {
  it("names a hand-over by its kind and head commit", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(handOverId("build", sha)).toBe("build-0123456789ab");
    // bump-deps hands its own pull request over the same way.
    expect(handOverId("bump-deps", sha)).toBe("bump-deps-0123456789ab");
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
