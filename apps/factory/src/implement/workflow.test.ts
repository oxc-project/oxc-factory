import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { connectApp, type Octokit } from "../github.ts";
import { IssueChanges } from "../issue-changes.ts";
import { NO_POLICY } from "../policy.ts";
import { upsertMarkedComment } from "../github.ts";
import { RUN_LABEL, STATES } from "./labels.ts";
import { ImplementWorkflow } from "./workflow.ts";
import type { ImplementTrigger } from "./webhook.ts";

// Exercise the workflow with its real checks, but no Worker runtime, network or model.
vi.mock("@cloudflare/think/workflows", () => ({ ThinkWorkflow: class {} }));
vi.mock("../agents.ts", () => ({ reviewAgent: vi.fn() }));
vi.mock("../steps.ts", () => ({
  GITHUB_RETRY: {},
  PREPARE_STEP: {},
  CLEANUP_STEP: {},
  prepareSandbox: async () => ({ headSha: "a".repeat(40) }),
  readPolicyFile: async () => ({ ok: true, policy: NO_POLICY }),
  readSkillAt: async () => "Implement the approved feature.",
  readChanges: vi.fn(),
}));
vi.mock("../github.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github.ts")>()),
  connectApp: vi.fn(),
  upsertMarkedComment: vi.fn(),
}));

const repo = "owner/repo";
const botLogin = "factory[bot]";
const trigger = { kind: "run", labeler: "maintainer", issue: 12, deliveryId: "d1" } as const;
const closed = { kind: "closed", pull: 32, issue: 12, deliveryId: "d2" } as const;

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function fixture() {
  const labels = new Set([RUN_LABEL, "enhancement"]);
  const issue = {
    state: "open",
    number: 12,
    title: "Add a setting",
    user: { login: "maintainer" },
    assignees: [{ login: "maintainer" }],
    body: "Add a setting to the docs.",
    created_at: "2026-01-01",
  };
  const events = [{ event: "labeled", label: { name: RUN_LABEL }, actor: { login: "maintainer" } }];
  const pull = {
    number: 32,
    merged: false,
    state: "open",
    user: { login: botLogin },
    head: { ref: "factory/feature-12", repo: { full_name: repo } },
    base: { repo: { full_name: repo } },
  };
  const list = vi.fn(async () => ({ data: [pull] }));
  const permission = vi.fn(async () => ({ data: { permission: "write" } }));
  const requestReviewers = vi.fn();
  const github = {
    rest: {
      repos: { getCollaboratorPermissionLevel: permission },
      issues: {
        get: vi.fn(async () => ({ data: { ...issue, labels: [...labels] } })),
        listEvents: () => events,
        listComments: () => [],
        listLabelsOnIssue: () => [...labels],
        listLabelsForRepo: () => Object.values(STATES),
        addLabels: vi.fn(async ({ labels: added }: { labels: string[] }) => {
          for (const label of added) labels.add(label);
        }),
        removeLabel: vi.fn(async ({ name }: { name: string }) => {
          labels.delete(name);
        }),
        createLabel: vi.fn(),
      },
      pulls: { get: vi.fn(async () => ({ data: pull })), list, requestReviewers },
    },
    paginate: async (read: () => unknown) => read(),
  };
  vi.mocked(connectApp).mockResolvedValue({ github: github as unknown as Octokit, botLogin });
  const agent = {
    resetConversation: vi.fn(),
    destroySandbox: vi.fn(),
    headDescendsFrom: vi.fn(async () => true),
    changedPaths: vi.fn(async () => [
      { path: "docs/feature.md", oldMode: "100644", newMode: "100644", blob: "a" },
    ]),
    verify: vi.fn(async () => ({ ok: true, log: "" })),
  };
  const publication = vi
    .spyOn(IssueChanges.prototype, "pullRequest")
    .mockImplementation(async (_policy, _head, _id, _step, pr) => {
      if (pr.mayPublish && !(await pr.mayPublish()))
        return { status: "discarded", reason: "approval revoked" };
      return { status: "pr-opened", number: 32, url: "https://github.com/owner/repo/pull/32" };
    });
  const ask = vi.fn(async () => ({
    implemented: true,
    reason: "",
    title: "",
    summary: "Added the setting.",
    tests: [],
    maintainerNotes: "",
  }));
  const step = {
    do: (_name: string, configOrCall: unknown, call?: () => unknown) =>
      Promise.resolve((call ?? (configOrCall as () => unknown))()),
    prompt: ask,
    reportComplete: vi.fn(),
  };
  const workflow = Object.assign(
    new ImplementWorkflow({} as ConstructorParameters<typeof ImplementWorkflow>[0], {} as Env),
    {
      env: { TRIAGE_REPO: repo, REVIEW_REPO: repo },
      agent,
    },
  );
  const run = (payload: ImplementTrigger = trigger) =>
    workflow.run(
      { payload, instanceId: `implement-12-${payload.deliveryId}` } as Parameters<
        ImplementWorkflow["run"]
      >[0],
      step as unknown as Parameters<ImplementWorkflow["run"]>[1],
    );
  return {
    labels,
    issue,
    events,
    permission,
    pull,
    list,
    agent,
    publication,
    ask,
    github,
    step,
    run,
  };
}

describe("standalone implementation workflow", () => {
  it("consumes the request, checks the real diff and verification, and reports an open PR", async () => {
    const f = fixture();
    expect(await f.run()).toEqual({
      status: "implemented",
      pr: "https://github.com/owner/repo/pull/32",
    });
    expect(f.ask).toHaveBeenCalledWith(
      "implement",
      expect.objectContaining({ prompt: expect.stringContaining(f.issue.body) }),
    );
    expect(f.agent.verify).toHaveBeenCalledBefore(f.publication);
    expect(f.labels).toEqual(new Set(["enhancement", STATES.ready.name]));
    expect(f.agent.destroySandbox).toHaveBeenCalledBefore(f.step.reportComplete);
    // The label event may be delivered again, including under a different delivery ID.
    expect(await f.run({ ...trigger, deliveryId: "duplicate" })).toHaveProperty(
      "status",
      "skipped",
    );
    expect(f.publication).toHaveBeenCalledTimes(1);
  });

  it.each(["not assigned", "no write access", "different labeler", "plan issue"])(
    "does not execute or mutate labels for %s",
    async (problem) => {
      const f = fixture();
      if (problem === "not assigned") f.issue.assignees = [];
      if (problem === "no write access")
        f.permission.mockResolvedValue({ data: { permission: "read" } });
      if (problem === "different labeler") f.events[0]!.actor.login = "other";
      if (problem === "plan issue") f.labels.add("plan: approved");
      const initial = new Set(f.labels);
      expect(await f.run()).toHaveProperty("status", "skipped");
      expect(f.labels).toEqual(initial);
      expect(f.github.rest.issues.addLabels).not.toHaveBeenCalled();
      expect(f.ask).not.toHaveBeenCalled();
      expect(f.publication).not.toHaveBeenCalled();
    },
  );

  it.each(["forbidden path", "verification fails", "changed base"])(
    "does not publish when %s",
    async (problem) => {
      const f = fixture();
      if (problem === "forbidden path")
        f.agent.changedPaths.mockResolvedValue([
          { path: ".github/workflows/ci.yml", oldMode: "100644", newMode: "100644", blob: "a" },
        ]);
      if (problem === "verification fails")
        f.agent.verify.mockResolvedValue({ ok: false, log: "check failed" });
      if (problem === "changed base") f.agent.headDescendsFrom.mockResolvedValue(false);
      expect(await f.run()).toHaveProperty("status", "not-implemented");
      expect(f.publication).not.toHaveBeenCalled();
      expect(f.labels).toEqual(new Set(["enhancement", STATES.attention.name]));
    },
  );

  it("rechecks assignment before publication", async () => {
    const f = fixture();
    f.agent.verify.mockImplementation(async () => {
      f.issue.assignees = [];
      return { ok: true, log: "" };
    });
    expect(await f.run()).toHaveProperty("status", "not-implemented");
    expect(f.labels.has(STATES.attention.name)).toBe(true);
  });

  it.each([true, false])(
    "clears ready on merge or reports attention on closure (merged = %s)",
    async (merged) => {
      const f = fixture();
      f.labels.add(STATES.ready.name);
      f.pull.state = "closed";
      f.pull.merged = merged;
      expect(await f.run(closed)).toEqual({ status: merged ? "merged" : "closed" });
      expect(f.labels.has(STATES.ready.name)).toBe(false);
      expect(f.labels.has(STATES.attention.name)).toBe(!merged);
      expect(f.labels.has(RUN_LABEL)).toBe(true);
      expect(f.ask).not.toHaveBeenCalled();
      if (!merged)
        expect(upsertMarkedComment).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          12,
          botLogin,
          expect.any(String),
          expect.stringContaining("closed without merging"),
        );
    },
  );

  it("leaves current status alone when an older feature PR's close arrives", async () => {
    const f = fixture();
    f.labels.add(STATES.ready.name);
    f.pull.state = "closed";
    f.list.mockResolvedValue({ data: [{ ...f.pull, number: 33, state: "open" }] });
    expect(await f.run(closed)).toHaveProperty("status", "skipped");
    expect(f.labels.has(STATES.ready.name)).toBe(true);
  });
});
