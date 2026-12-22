import { describe, expect, it } from "vite-plus/test";
import {
  isForkPullRequest,
  sentByBot,
  hasLabel,
  isBot,
  isValidDeliveryId,
  labelNames,
  verifySignature,
  type WebhookPayload,
} from "./webhook.ts";

async function sign(secret: string, body: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** A request body as the Worker reads it (`new Uint8Array(await request.arrayBuffer())`). */
function bytes(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

describe("verifySignature", () => {
  const body = bytes('{"action":"opened"}');

  it("accepts GitHub's signature of the raw body", async () => {
    expect(await verifySignature("secret", body, await sign("secret", body))).toBe(true);
  });

  it("rejects another secret, another body, and malformed headers", async () => {
    const other = bytes('{"action":"closed"}');
    expect(await verifySignature("secret", body, await sign("wrong", body))).toBe(false);
    expect(await verifySignature("secret", other, await sign("secret", body))).toBe(false);
    expect(await verifySignature("secret", body, null)).toBe(false);
    expect(await verifySignature("secret", body, "sha1=abc")).toBe(false);
    expect(await verifySignature("secret", body, "sha256=zz")).toBe(false);
    expect(await verifySignature("", body, `sha256=${"0".repeat(64)}`)).toBe(false);
  });
});

describe("isValidDeliveryId", () => {
  it("accepts GitHub's GUIDs and the relay's ids", () => {
    expect(isValidDeliveryId("72d3162e-cc78-11e3-81ab-4c9367dc0958")).toBe(true);
    expect(isValidDeliveryId("actions-47026461958")).toBe(true);
  });

  it("rejects anything that could not be part of a run id", () => {
    expect(isValidDeliveryId("")).toBe(false);
    expect(isValidDeliveryId("a/b")).toBe(false);
    expect(isValidDeliveryId("x".repeat(65))).toBe(false);
  });
});

describe("isForkPullRequest", () => {
  const pr = (head: string | null) => ({
    repository: { full_name: "oxc-project/oxc" },
    pull_request: {
      number: 1,
      head: { ref: "x", repo: head === null ? null : { full_name: head } },
    },
  });

  it("is a pull request event whose head is in another repository, or in none", () => {
    expect(isForkPullRequest("pull_request", pr("someone/oxc"))).toBe(true);
    expect(isForkPullRequest("pull_request_target", pr("someone/oxc"))).toBe(true);
    expect(isForkPullRequest("pull_request", pr(null))).toBe(true);
  });

  it("is not a same-repository pull request, in any case", () => {
    expect(isForkPullRequest("pull_request", pr("oxc-project/oxc"))).toBe(false);
    expect(isForkPullRequest("pull_request", pr("OXC-Project/OXC"))).toBe(false);
  });

  it("is not a comment, even on a fork's pull request", () => {
    expect(isForkPullRequest("issue_comment", pr("someone/oxc"))).toBe(false);
  });
});

describe("sentByBot", () => {
  it("is a delivery whose sender is a bot account, by type as the relay checked", () => {
    expect(sentByBot({ sender: { login: "oxc-factory[bot]", type: "Bot" } })).toBe(true);
    expect(sentByBot({ sender: { login: "alice", type: "User" } })).toBe(false);
    expect(sentByBot({})).toBe(false);
  });
});

describe("labels and bots", () => {
  it("reads labels as objects or strings and compares them case-insensitively", () => {
    const labels = labelNames([{ name: "Review: Skip" }, "bug", {}]);
    expect(labels).toEqual(["Review: Skip", "bug"]);
    expect(hasLabel(labels, "review: skip")).toBe(true);
    expect(hasLabel(labels, "triage: skip")).toBe(false);
  });

  it("tells bots from people", () => {
    expect(isBot({ login: "oxc-factory[bot]", type: "Bot" })).toBe(true);
    expect(isBot({ login: "renovate[bot]" })).toBe(true);
    expect(isBot({ login: "alice", type: "User" })).toBe(false);
  });
});

describe("pull request payloads", () => {
  it("carry the head and base that routing reads", () => {
    const payload: WebhookPayload = {
      action: "labeled",
      label: { name: "merge: run" },
      pull_request: {
        number: 15,
        state: "open",
        head: { ref: "alice/fix", repo: { full_name: "oxc-project/oxc-factory" } },
        base: { ref: "main", repo: { default_branch: "main" } },
      },
    };
    const pr = payload.pull_request!;
    expect(pr.head?.repo?.full_name).toBe("oxc-project/oxc-factory");
    expect(pr.base?.ref).toBe("main");
    expect(pr.base?.repo?.default_branch).toBe("main");
    // A head repository that is gone reads as null, which no repository's name is.
    const gone: WebhookPayload = {
      pull_request: { number: 15, head: { ref: "alice/fix", repo: null } },
    };
    expect(gone.pull_request?.head?.repo?.full_name).toBeUndefined();
  });
});
