import { describe, expect, it } from "vite-plus/test";
import type { WebhookPayload } from "../webhook.ts";
import { CAPTAIN_COMMAND, captainRunId, isCaptainCommand, route } from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
const PERSON = { login: "alice", type: "User" };
const BOT = { login: "oxc-factory[bot]", type: "Bot" };

/** A comment on an issue, a pull request, or a review thread of one. */
function commentPayload(
  body: string,
  options: {
    on?: "issue" | "pull" | "review";
    sender?: { login: string; type?: string };
    author?: { login: string; type?: string } | null;
    id?: number;
    action?: string;
    repo?: string;
  } = {},
): WebhookPayload {
  const on = options.on ?? "issue";
  const sender = options.sender ?? PERSON;
  const author = options.author === undefined ? sender : options.author;
  const target = { number: on === "pull" || on === "review" ? 15 : 7, state: "open", labels: [] };
  return {
    action: options.action ?? "created",
    sender,
    repository: { full_name: options.repo ?? REPO },
    ...(on === "review"
      ? { pull_request: target }
      : { issue: { ...target, ...(on === "pull" ? { pull_request: {} } : {}) } }),
    comment: { id: options.id ?? 900, body, user: author ?? undefined },
  };
}

describe("isCaptainCommand", () => {
  it("reads the mention as the comment's first word, without case", () => {
    expect(isCaptainCommand(`${CAPTAIN_COMMAND} is #7 solved?`)).toBe(true);
    expect(isCaptainCommand(` ${CAPTAIN_COMMAND}`)).toBe(true);
    expect(isCaptainCommand(`@OXC-CAPTAIN\nis #7 solved?`)).toBe(true);
    expect(isCaptainCommand("@Oxc-Captain")).toBe(true);
  });

  it("is false for a mention later in the comment, and for anything else", () => {
    expect(isCaptainCommand(`please ${CAPTAIN_COMMAND} look`)).toBe(false);
    expect(isCaptainCommand(`> ${CAPTAIN_COMMAND} is #7 solved?`)).toBe(false);
    expect(isCaptainCommand(`${CAPTAIN_COMMAND}s`)).toBe(false);
    expect(isCaptainCommand(`${CAPTAIN_COMMAND}: is #7 solved?`)).toBe(false);
    expect(isCaptainCommand("hello")).toBe(false);
    expect(isCaptainCommand("")).toBe(false);
    expect(isCaptainCommand(undefined)).toBe(false);
  });
});

describe("route", () => {
  it("routes a person's mention on an issue", () => {
    expect(
      route("issue_comment", commentPayload(`${CAPTAIN_COMMAND} is #7 solved?`), REPO, DELIVERY),
    ).toEqual({
      trigger: { issue: 7, kind: "issue", comment: 900, deliveryId: DELIVERY, sender: "alice" },
    });
  });

  it("routes a person's mention on a pull request", () => {
    expect(
      route(
        "issue_comment",
        commentPayload(`${CAPTAIN_COMMAND} is #7 solved?`, { on: "pull" }),
        REPO,
        DELIVERY,
      ),
    ).toEqual({
      trigger: { issue: 15, kind: "issue", comment: 900, deliveryId: DELIVERY, sender: "alice" },
    });
  });

  it("ignores a delivery that names no sender, since the queue checks one live", () => {
    const payload = commentPayload(`${CAPTAIN_COMMAND} is #7 solved?`);
    delete payload.sender;
    expect(route("issue_comment", payload, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("routes a person's mention under a review thread, read as a review comment", () => {
    expect(
      route(
        "pull_request_review_comment",
        commentPayload(`${CAPTAIN_COMMAND} is #7 solved?`, { on: "review", id: 901 }),
        REPO,
        DELIVERY,
      ),
    ).toEqual({
      trigger: { issue: 15, kind: "review", comment: 901, deliveryId: DELIVERY, sender: "alice" },
    });
  });

  it("starts nothing for a mention later in a comment", () => {
    for (const body of [`please ${CAPTAIN_COMMAND} look`, `> ${CAPTAIN_COMMAND} is #7 solved?`]) {
      expect(route("issue_comment", commentPayload(body), REPO, DELIVERY)).toHaveProperty("ignore");
    }
  });

  it("starts nothing for a mention in an issue's or pull request's body", () => {
    const body = `${CAPTAIN_COMMAND} close it`;
    for (const payload of [
      { ...commentPayload(body), action: "opened" as const, comment: undefined },
      { ...commentPayload(body, { on: "pull" }), action: "opened" as const, comment: undefined },
    ]) {
      expect(route("issues", payload, REPO, DELIVERY)).toHaveProperty("ignore");
      expect(route("pull_request", payload, REPO, DELIVERY)).toHaveProperty("ignore");
    }
  });

  it("starts nothing for a bot's comment, or one a bot wrote", () => {
    expect(
      route(
        "issue_comment",
        commentPayload(`${CAPTAIN_COMMAND} is #7 solved?`, { sender: BOT }),
        REPO,
        DELIVERY,
      ),
    ).toHaveProperty("ignore");
    expect(
      route(
        "issue_comment",
        commentPayload(`${CAPTAIN_COMMAND} is #7 solved?`, { author: BOT }),
        REPO,
        DELIVERY,
      ),
    ).toHaveProperty("ignore");
  });

  it("starts nothing for another repository, an edit, another event, or a comment with no id", () => {
    const ignored = (event: string, payload: WebhookPayload) =>
      "ignore" in route(event, payload, REPO, DELIVERY);
    expect(ignored("issue_comment", commentPayload(`${CAPTAIN_COMMAND} hi`, { repo: "a/b" }))).toBe(
      true,
    );
    expect(
      ignored("issue_comment", commentPayload(`${CAPTAIN_COMMAND} hi`, { action: "edited" })),
    ).toBe(true);
    expect(
      ignored("issue_comment", commentPayload(`${CAPTAIN_COMMAND} hi`, { action: "deleted" })),
    ).toBe(true);
    const noId = commentPayload(`${CAPTAIN_COMMAND} hi`);
    delete noId.comment!.id;
    expect(ignored("issue_comment", noId)).toBe(true);
    expect(ignored("issues", commentPayload(`${CAPTAIN_COMMAND} hi`))).toBe(true);
    expect(ignored("pull_request", commentPayload(`${CAPTAIN_COMMAND} hi`, { on: "pull" }))).toBe(
      true,
    );
  });

  it("matches the repository without case", () => {
    expect(
      route(
        "issue_comment",
        commentPayload(`${CAPTAIN_COMMAND} hi`, { repo: REPO.toUpperCase() }),
        REPO,
        DELIVERY,
      ),
    ).toHaveProperty("trigger");
  });
});

describe("captainRunId", () => {
  it("names the run by the issue or pull request and the delivery", () => {
    expect(captainRunId({ issue: 7, deliveryId: DELIVERY })).toBe(`captain-7-${DELIVERY}`);
    expect(captainRunId({ issue: 7, deliveryId: "manual-1" })).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
  });
});
