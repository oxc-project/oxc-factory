import { describe, expect, it } from "vite-plus/test";
import { decide } from "../run-queue-decision.ts";
import type { WebhookPayload } from "../webhook.ts";
import {
  isPlanLabel,
  planAuthority,
  planRunId,
  route,
  triggerLabel,
  type PlanTrigger,
} from "./webhook.ts";

const REPO = "oxc-project/oxc-factory";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

function labeled(
  label: string | undefined,
  options: { sender?: string; state?: string; pr?: boolean } = {},
): WebhookPayload {
  const sender = options.sender ?? "bob";
  return {
    action: "labeled",
    sender: { login: sender, type: sender.endsWith("[bot]") ? "Bot" : "User" },
    repository: { full_name: REPO },
    issue: {
      number: 42,
      state: options.state ?? "open",
      user: { login: "alice", type: "User" },
      labels: label ? [{ name: label }] : [],
      ...(options.pr ? { pull_request: {} } : {}),
    },
    ...(label === undefined ? {} : { label: { name: label } }),
  };
}

describe("isPlanLabel", () => {
  it("matches every plan: label, in any case", () => {
    for (const name of ["plan: run", "Plan: Ready", "plan: approved", "plan:x", " PLAN: y"]) {
      expect(isPlanLabel(name)).toBe(true);
    }
    for (const name of ["planning", "plan", "triage: implement", "direction"]) {
      expect(isPlanLabel(name)).toBe(false);
    }
  });
});

describe("route", () => {
  it("turns plan: run and plan: approved into triggers, with the sender as labeler", () => {
    expect(route("issues", labeled("plan: run"), REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "plan", deliveryId: DELIVERY, labeler: "bob" },
    });
    expect(route("issues", labeled("Plan: Approved"), REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "approve", deliveryId: DELIVERY, labeler: "bob" },
    });
  });

  it("ignores everything else", () => {
    const cases: [string, WebhookPayload][] = [
      ["issue_comment", { ...labeled("plan: run"), action: "created" }],
      ["issues", { ...labeled("plan: run"), action: "unlabeled" }],
      ["issues", { ...labeled("plan: run"), action: "opened" }],
      ["issues", labeled("plan: ready")],
      ["issues", labeled("direction")],
      ["issues", labeled(undefined)],
      ["issues", { ...labeled("plan: run"), repository: { full_name: "a/b" } }],
      ["issues", labeled("plan: run", { pr: true })],
      ["issues", labeled("plan: run", { sender: "oxc-captain[bot]" })],
      ["issues", labeled("plan: approved", { state: "closed" })],
    ];
    for (const [event, payload] of cases) {
      expect(route(event, payload, REPO, DELIVERY)).toHaveProperty("ignore");
    }
  });

  it("matches the repository without case", () => {
    const payload = {
      ...labeled("plan: run"),
      repository: { full_name: "OXC-Project/OXC-Factory" },
    };
    expect(route("issues", payload, REPO, DELIVERY)).toHaveProperty("trigger");
  });
});

describe("planRunId", () => {
  it("separates plan and approval runs of the same delivery", () => {
    const base = { issue: 123456, deliveryId: DELIVERY };
    const plan = planRunId({ ...base, kind: "plan" });
    const approve = planRunId({ ...base, kind: "approve" });
    expect(plan).toBe(`plan-123456-${DELIVERY}`);
    expect(approve).toBe(`approve-123456-${DELIVERY}`);
    expect(plan.length).toBeLessThanOrEqual(100);
  });
});

describe("planAuthority", () => {
  it("checks the sender live, and trusts no trigger without one", () => {
    const base: PlanTrigger = { issue: 42, kind: "plan", deliveryId: DELIVERY };
    expect(planAuthority({ ...base, labeler: "bob" })).toEqual({ kind: "writer", login: "bob" });
    expect(planAuthority({ ...base, kind: "approve", labeler: "bob" })).toEqual({
      kind: "writer",
      login: "bob",
    });
    expect(planAuthority(base)).toEqual({ kind: "unverified" });
  });

  it("never lets a labeler who cannot push take or displace the pending slot", () => {
    const authority = planAuthority({
      issue: 42,
      kind: "approve",
      deliveryId: DELIVERY,
      labeler: "tess",
    }).kind;
    const busy = { active: "plan-42-a", pending: null };
    expect(decide(busy, "approve-42-b", authority)).toEqual({ action: "check" });
    expect(decide(busy, "approve-42-b", authority, false)).toEqual({ action: "keep-pending" });
    const pending = { active: "plan-42-a", pending: "plan-42-c" };
    expect(decide(pending, "approve-42-b", authority, false)).toEqual({ action: "keep-pending" });
  });
});

describe("triggerLabel", () => {
  it("names the label each trigger adds", () => {
    expect(triggerLabel("plan")).toBe("plan: run");
    expect(triggerLabel("approve")).toBe("plan: approved");
  });
});
