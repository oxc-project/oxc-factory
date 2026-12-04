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

describe("routeAnswer", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const status = [
    "<!-- oxc-factory:direction issue=42 -->",
    `<!-- oxc-factory:revision sha=${SHA} -->`,
    "Question q1: Which?",
    "- [ ] **q1 a.** x",
    "- [x] **q1 b.** y (recommended)",
    "- [ ] **q1 other.** Other",
  ].join("\n");

  function comment(
    action: string,
    body: string,
    options: {
      sender?: string;
      author?: string;
      from?: string;
      labels?: string[];
      state?: string;
      pr?: boolean;
    } = {},
  ): WebhookPayload {
    const sender = options.sender ?? "bob";
    const author = options.author ?? "oxc-factory[bot]";
    return {
      action,
      sender: { login: sender, type: sender.endsWith("[bot]") ? "Bot" : "User" },
      repository: { full_name: REPO },
      issue: {
        number: 42,
        state: options.state ?? "open",
        labels: (options.labels ?? ["plan: ready"]).map((name) => ({ name })),
        ...(options.pr ? { pull_request: {} } : {}),
      },
      comment: {
        id: 7,
        body,
        user: { login: author, type: author.endsWith("[bot]") ? "Bot" : "User" },
        updated_at: "2026-12-04T03:00:00Z",
      },
      ...(options.from === undefined ? {} : { changes: { body: { from: options.from } } }),
    };
  }
  const ticked = status.replace("- [ ] **q1 a.**", "- [x] **q1 a.**");

  it("turns a tick in the status comment into an answer trigger", () => {
    expect(
      route("issue_comment", comment("edited", ticked, { from: status }), REPO, DELIVERY),
    ).toEqual({
      trigger: {
        issue: 42,
        kind: "answer",
        deliveryId: DELIVERY,
        sender: "bob",
        edit: {
          comment: 7,
          revision: SHA,
          ticks: [{ question: "q1", choice: "a" }],
          at: "2026-12-04T03:00:00Z",
        },
      },
    });
  });

  it("turns a quote-reply of a question into an answer trigger", () => {
    const reply = comment("created", "> Question q1: Which?\n\nNeither: do z.", { author: "bob" });
    expect(route("issue_comment", reply, REPO, DELIVERY)).toEqual({
      trigger: { issue: 42, kind: "answer", deliveryId: DELIVERY, sender: "bob", comment: 7 },
    });
  });

  it("ignores everything else", () => {
    const ignored = (payload: WebhookPayload) =>
      "ignore" in route("issue_comment", payload, REPO, DELIVERY);
    // An edit that ticked nothing, unticked a box, or had no `changes`.
    expect(ignored(comment("edited", status, { from: status }))).toBe(true);
    expect(ignored(comment("edited", status, { from: ticked }))).toBe(true);
    expect(ignored(comment("edited", ticked))).toBe(true);
    // An edit with no time to record the answer at.
    const timeless = comment("edited", ticked, { from: status });
    delete timeless.comment!.updated_at;
    expect(ignored(timeless)).toBe(true);
    // An edit of someone else's comment, or of a bot comment without the status marker.
    expect(ignored(comment("edited", ticked, { from: status, author: "carol" }))).toBe(true);
    expect(
      ignored(
        comment("edited", ticked.replace("issue=42", "issue=43"), {
          from: status.replace("issue=42", "issue=43"),
        }),
      ),
    ).toBe(true);
    // A bot's edit: the factory's own re-render.
    expect(ignored(comment("edited", ticked, { from: status, sender: "x[bot]" }))).toBe(true);
    // A comment that quotes no question, or on an issue without a plan label, closed, or a PR.
    expect(ignored(comment("created", "> Question\nhi", { author: "bob" }))).toBe(true);
    const reply = "> Question q1: Which?\nz";
    expect(ignored(comment("created", reply, { author: "bob", labels: [] }))).toBe(true);
    expect(ignored(comment("created", reply, { author: "bob", state: "closed" }))).toBe(true);
    expect(ignored(comment("created", reply, { author: "bob", pr: true }))).toBe(true);
    expect(ignored(comment("deleted", reply, { author: "bob" }))).toBe(true);
  });

  it("gives the sender's write access to the queue to check, and its own run id", () => {
    const trigger: PlanTrigger = { issue: 42, kind: "answer", deliveryId: "d", sender: "bob" };
    expect(planAuthority(trigger)).toEqual({ kind: "writer", login: "bob" });
    expect(planAuthority({ ...trigger, sender: undefined })).toEqual({ kind: "unverified" });
    expect(planRunId(trigger)).toBe("answer-42-d");
  });
});
