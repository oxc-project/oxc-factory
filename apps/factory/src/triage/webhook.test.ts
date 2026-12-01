import { describe, expect, it } from "vite-plus/test";
import { isTriageForbiddenPath, isSensitivePath } from "../protected.ts";
import { route, triageRunId, verifySignature, type WebhookPayload } from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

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

  it("ignores comments on closed issues and edited comments", () => {
    expect(
      route("issue_comment", commentPayload("/triage", "bob", [], "closed"), REPO, DELIVERY),
    ).toHaveProperty("ignore");
    const edited = { ...commentPayload("/triage", "bob"), action: "edited" };
    expect(route("issue_comment", edited, REPO, DELIVERY)).toHaveProperty("ignore");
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

describe("protected paths", () => {
  it("forbids CI, skills and Git hooks in triage fixes", () => {
    expect(isTriageForbiddenPath(".github/workflows/ci.yml")).toBe(true);
    expect(isTriageForbiddenPath("./.GitHub/CODEOWNERS")).toBe(true);
    expect(isTriageForbiddenPath(".agents/skills/triage/SKILL.md")).toBe(true);
    expect(isTriageForbiddenPath(".vite-hooks/pre-commit")).toBe(true);
    expect(isTriageForbiddenPath("apps/factory/src/tools.ts")).toBe(false);
  });

  it("flags files that run in CI or at deploy time", () => {
    expect(isSensitivePath("package.json")).toBe(true);
    expect(isSensitivePath("apps/factory/package.json")).toBe(true);
    expect(isSensitivePath("pnpm-lock.yaml")).toBe(true);
    expect(isSensitivePath("apps/factory/cloudflare.config.ts")).toBe(true);
    expect(isSensitivePath("vite.config.ts")).toBe(true);
    expect(isSensitivePath("apps/factory/src/tools.ts")).toBe(false);
  });
});
