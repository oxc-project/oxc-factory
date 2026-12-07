import { vi } from "vite-plus/test";
import { reviewAgent } from "../agents.ts";
import { reviewRunId, type Trigger as ReviewTrigger } from "../review/webhook.ts";
import { connectApp, type Octokit } from "../github.ts";
import { IssueChanges } from "../issue-changes.ts";
import { NO_POLICY } from "../policy.ts";
import { RUN_LABEL, STATES } from "../implement/labels.ts";
import { ImplementWorkflow } from "../implement/workflow.ts";
import type { ImplementTrigger } from "../implement/webhook.ts";

// Exercise the workflow with its real checks, but no Worker runtime, network or model.
vi.mock("@cloudflare/think/workflows", () => ({ ThinkWorkflow: class {} }));
vi.mock("../agents.ts", () => ({ reviewAgent: vi.fn() }));
vi.mock("../steps.ts", () => ({
  GITHUB_RETRY: {},
  PREPARE_STEP: {},
  CLEANUP_STEP: {},
  prepareSandbox: async (...args: Parameters<typeof import("../steps.ts").prepareSandbox>) => ({
    headSha: args[4]?.pullRequest?.sha ?? "a".repeat(40),
    baseSha: "a".repeat(40),
  }),
  readPolicyFile: async () => ({ ok: true, policy: NO_POLICY }),
  readSkillAt: async () => "Implement the approved feature.",
  readChanges: vi.fn(),
}));
vi.mock("../github.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github.ts")>()),
  connectApp: vi.fn(),
  upsertMarkedComment: vi.fn(),
}));

export const repo = "owner/repo";
export const botLogin = "factory[bot]";
export const trigger = { kind: "run", labeler: "maintainer", issue: 12, deliveryId: "d1" } as const;
export const closed = { kind: "closed", pull: 32, issue: 12, deliveryId: "d2" } as const;

export function fixture() {
  const reviewQueue: ReviewTrigger[] = [];
  const enqueue = async (request: ReviewTrigger) => {
    reviewQueue.push(request);
    return { disposition: "started" as const, id: reviewRunId(request) };
  };
  vi.mocked(reviewAgent).mockResolvedValue({ enqueue } as Awaited<ReturnType<typeof reviewAgent>>);
  const labels = new Set([RUN_LABEL, "enhancement"]);
  const issue = {
    state: "open",
    number: 12,
    title: "Add a setting",
    user: { login: "maintainer" },
    assignees: [{ login: "maintainer" }],
    body: "Show the previewMode setting in the feature documentation.",
    created_at: "2026-01-01",
  };
  const events = [{ event: "labeled", label: { name: RUN_LABEL }, actor: { login: "maintainer" } }];
  const pull = {
    number: 32,
    merged: false,
    state: "open",
    user: { login: botLogin },
    head: {
      ref: "factory/feature-12",
      sha: "b".repeat(40),
      repo: { full_name: repo, owner: { login: "owner" } },
    },
    base: { ref: "main", repo: { full_name: repo, default_branch: "main" } },
    html_url: "https://github.com/owner/repo/pull/32",
    title: "",
    body: "",
    labels: [],
    draft: false,
    changed_files: 1,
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
      pull.title = pr.title;
      pull.body = pr.body(["docs/feature.md"]);
      return { status: "pr-opened", number: pull.number, url: pull.html_url };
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
    reviewQueue,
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
