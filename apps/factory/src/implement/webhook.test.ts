import { describe, expect, it } from "vite-plus/test";
import type { WebhookPayload } from "../webhook.ts";
import { routeImplement, implementRunId } from "./webhook.ts";

const repo = "owner/repo";
const delivery = "actions-123";
const label: WebhookPayload = {
  action: "labeled",
  repository: { full_name: repo },
  sender: { login: "maintainer" },
  label: { name: "implement: run" },
  issue: { number: 12, state: "open" },
};

describe("standalone implementation routing", () => {
  it("uses the same run ID for a redelivery", () => {
    const routed = routeImplement("issues", label, repo, delivery);
    expect(routed).toEqual({
      trigger: { kind: "run", issue: 12, labeler: "maintainer", deliveryId: delivery },
    });
    if (!routed || !("trigger" in routed)) throw new Error("expected a trigger");
    expect(implementRunId(routed.trigger)).toBe("implement-12-actions-123");
  });

  it("ignores the retired label, status labels, other repositories, plan issues and bots", () => {
    for (const name of [
      "triage: implement",
      "implement: in progress",
      "implement: ready for review",
      "implement: needs attention",
    ]) {
      expect(routeImplement("issues", { ...label, label: { name } }, repo, delivery)).toBeNull();
    }
    for (const payload of [
      { ...label, repository: { full_name: "owner/other" } },
      { ...label, sender: { login: "factory[bot]" } },
      { ...label, issue: { number: 12, state: "open", labels: ["plan: approved"] } },
      { ...label, issue: { number: 12, state: "closed" } },
      { ...label, issue: { number: 12, state: "open", pull_request: {} } },
    ])
      expect(routeImplement("issues", payload, repo, delivery)).toHaveProperty("ignore");
  });

  it("routes closures only from plausible factory feature PRs in this repo", () => {
    const pr = {
      number: 32,
      user: { login: "factory[bot]" },
      head: { ref: "factory/feature-12", repo: { full_name: repo } },
    };
    const payload = { repository: { full_name: repo }, action: "closed", pull_request: pr };
    expect(routeImplement("pull_request_target", payload, repo, delivery)).toEqual({
      trigger: { kind: "closed", issue: 12, pull: 32, deliveryId: delivery },
    });
    expect(
      routeImplement(
        "pull_request_target",
        {
          ...payload,
          pull_request: { ...pr, head: { ...pr.head, repo: { full_name: "fork/repo" } } },
        },
        repo,
        delivery,
      ),
    ).toHaveProperty("ignore");
  });
});
