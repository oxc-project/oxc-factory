import { describe, expect, it } from "vite-plus/test";
import type { WebhookPayload } from "../webhook.ts";
import {
  isPlanCommandComment,
  parseCommand,
  planAuthority,
  planRunId,
  route,
  type PlanTrigger,
} from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
const SHA = "0123456789abcdef0123456789abcdef01234567";

function comment(
  body: string,
  options: { commenter?: string; state?: string; id?: unknown; pr?: boolean } = {},
): WebhookPayload {
  const commenter = options.commenter ?? "bob";
  const type = commenter.endsWith("[bot]") ? "Bot" : "User";
  return {
    action: "created",
    sender: { login: commenter, type },
    repository: { full_name: REPO },
    issue: {
      number: 42,
      state: options.state ?? "open",
      user: { login: "alice", type: "User" },
      labels: [],
      ...(options.pr ? { pull_request: {} } : {}),
    },
    comment: {
      body,
      user: { login: commenter, type },
      ...("id" in options ? { id: options.id } : { id: 900 }),
    } as WebhookPayload["comment"],
  };
}

describe("parseCommand", () => {
  it("reads /plan and /approve with a full SHA, as the whole comment", () => {
    expect(parseCommand("  /Plan \n")).toEqual({ kind: "plan" });
    expect(parseCommand(`/approve ${SHA}`)).toEqual({ kind: "approve", sha: SHA });
    expect(parseCommand(`/APPROVE ${SHA.toUpperCase()}\n`)).toEqual({ kind: "approve", sha: SHA });
  });

  it("refuses anything else", () => {
    for (const body of [
      "/plan please",
      "please /plan",
      "/approve",
      `/approve ${SHA.slice(0, 7)}`,
      `/approve ${SHA}0`,
      `/approve  ${SHA}`,
      `/approve ${SHA} thanks`,
      `/approve\n${SHA}`,
      `/approve ${"g".repeat(40)}`,
    ]) {
      expect(parseCommand(body)).toBeNull();
    }
  });
});

describe("isPlanCommandComment", () => {
  it("matches a first word of /plan or /approve, in any case", () => {
    expect(isPlanCommandComment("/plan")).toBe(true);
    expect(isPlanCommandComment(" /Approve nope")).toBe(true);
    expect(isPlanCommandComment("/plan\nmore")).toBe(true);
    expect(isPlanCommandComment("/planning")).toBe(false);
    expect(isPlanCommandComment("let's /plan")).toBe(false);
    expect(isPlanCommandComment("")).toBe(false);
  });
});

describe("route", () => {
  it("turns /plan and /approve into triggers the queue and the run check", () => {
    expect(route("issue_comment", comment("/plan"), REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "plan", deliveryId: DELIVERY, commenter: "bob", commentId: 900 },
    });
    expect(route("issue_comment", comment(`/approve ${SHA}`), REPO, DELIVERY)).toEqual({
      trigger: {
        issue: 42,
        kind: "approve",
        deliveryId: DELIVERY,
        commenter: "bob",
        commentId: 900,
        sha: SHA,
      },
    });
  });

  it("ignores other events, repositories, pull requests, bots and closed issues", () => {
    const ignored: [string, WebhookPayload][] = [
      ["issues", { ...comment("/plan"), action: "opened" }],
      ["issue_comment", { ...comment("/plan"), action: "edited" }],
      ["issue_comment", { ...comment("/plan"), repository: { full_name: "a/b" } }],
      ["issue_comment", comment("/plan", { pr: true })],
      ["issue_comment", comment("/plan", { commenter: "oxc-captain[bot]" })],
      ["issue_comment", comment("/plan", { state: "closed" })],
      ["issue_comment", comment("/plan", { id: undefined })],
      ["issue_comment", comment("/plan", { id: "900" })],
      ["issue_comment", comment("plan this")],
      ["issue_comment", comment(`/approve ${SHA.slice(0, 12)}`)],
    ];
    for (const [event, payload] of ignored) {
      expect(route(event, payload, REPO, DELIVERY)).toHaveProperty("ignore");
    }
  });

  it("ignores a bot's comment even when a person sent the event", () => {
    const payload = comment("/plan");
    payload.comment!.user = { login: "helper[bot]", type: "Bot" };
    expect(route("issue_comment", payload, REPO, DELIVERY)).toHaveProperty("ignore");
  });

  it("matches the repository case-insensitively", () => {
    const payload = { ...comment("/plan"), repository: { full_name: "OXC-Project/OXC-Factory" } };
    expect(route("issue_comment", payload, REPO, DELIVERY)).toHaveProperty("trigger");
  });
});

describe("planRunId", () => {
  it("is a valid Workflow instance id, distinct per kind", () => {
    const base = { issue: 123456, deliveryId: DELIVERY };
    const plan = planRunId({ ...base, kind: "plan" });
    const approve = planRunId({ ...base, kind: "approve" });
    expect(plan).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/);
    expect(approve).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/);
    expect(plan).not.toBe(approve);
    expect(planRunId({ ...base, kind: "manual", deliveryId: "manual-1" })).toBe(
      "plan-123456-manual-1",
    );
  });
});

describe("planAuthority", () => {
  it("checks the commenter, and trusts a manual run", () => {
    const base: PlanTrigger = { issue: 42, kind: "plan", deliveryId: DELIVERY };
    expect(planAuthority({ ...base, commenter: "bob" })).toEqual({ kind: "writer", login: "bob" });
    expect(planAuthority({ ...base, kind: "approve", commenter: "bob" })).toEqual({
      kind: "writer",
      login: "bob",
    });
    expect(planAuthority(base)).toEqual({ kind: "unverified" });
    expect(planAuthority({ ...base, kind: "manual" })).toEqual({ kind: "event" });
  });
});
