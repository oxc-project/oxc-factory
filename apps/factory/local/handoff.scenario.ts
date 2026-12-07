import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { reviewAgent } from "../src/agents.ts";
import { connectApp, createReadToken, type Octokit } from "../src/github.ts";
import { RUN_LABEL, STATES } from "../src/implement/labels.ts";
import { implementRunId, routeImplement } from "../src/implement/webhook.ts";
import { ImplementWorkflow } from "../src/implement/workflow.ts";
import type { Review } from "../src/review/report.ts";
import { reviewRunId, type Trigger } from "../src/review/webhook.ts";
import { ReviewWorkflow } from "../src/review/workflow.ts";
import { botLogin, localGitHub, repo } from "./github.ts";
import { finalAnswer, localStep } from "./model.ts";
import { featurePath, featureText, git, localAgent, seedRepository } from "./workspace.ts";

// Stand-ins for runtime/transport boundaries only: the workflows, workspace operations, and
// publication decisions below are the same code used by the Worker.
vi.mock("@cloudflare/think/workflows", () => ({ ThinkWorkflow: class {} }));
vi.mock("@cloudflare/think", () => ({
  Think: class {
    constructor(readonly ctx: DurableObjectState) {}
    clearMessages() {}
  },
}));
vi.mock("agents/models/ai-sdk", () => ({
  createAI: () => {
    throw new Error("The harness must not use a hosted model");
  },
}));
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));
vi.mock("../src/agents.ts", () => ({ reviewAgent: vi.fn() }));
vi.mock("../src/github.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github.ts")>()),
  connectApp: vi.fn(),
  createReadToken: vi.fn(),
}));

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Network access is disabled in the local harness");
  });
  if (process.env.HARNESS_TRACE !== "1") vi.spyOn(console, "log").mockImplementation(() => {});
});

function labelEvent() {
  const routed = routeImplement(
    "issues",
    {
      action: "labeled",
      repository: { full_name: repo },
      label: { name: RUN_LABEL },
      issue: { number: 12, state: "open", labels: [RUN_LABEL] },
      sender: { login: "maintainer" },
    },
    repo,
    "delivery-12",
  );
  if (!routed || !("trigger" in routed))
    throw new Error("the label did not route to the implementer");
  return routed.trigger;
}

const finding = {
  severity: "blocking",
  path: featurePath,
  line: 1,
  body: "Explain when to turn previewMode back off.",
} as const;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "factory-harness-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const { source, baseSha } = seedRepository(root);
  const f = localGitHub(source, baseSha);
  const env = { TRIAGE_REPO: repo, REVIEW_REPO: repo };
  vi.mocked(connectApp).mockResolvedValue({ github: f.github as unknown as Octokit, botLogin });
  vi.mocked(createReadToken).mockResolvedValue({
    token: "local",
    appSlug: "factory",
    revoke: async () => {},
  });
  const reviewQueue: Trigger[] = [];
  const enqueue = async (request: Trigger) => {
    reviewQueue.push(request);
    return { disposition: "started" as const, id: reviewRunId(request) };
  };
  vi.mocked(reviewAgent).mockResolvedValue({ enqueue } as Awaited<ReturnType<typeof reviewAgent>>);

  async function implement(content: string) {
    const cwd = join(root, "implement");
    const agent = localAgent(source, baseSha, cwd);
    const workflow = Object.assign(
      new ImplementWorkflow({} as ConstructorParameters<typeof ImplementWorkflow>[0], {} as Env),
      { env, agent },
    );
    const step = localStep(
      agent,
      [
        { tool: "write_file", input: { path: featurePath, content } },
        finalAnswer({
          implemented: true,
          reason: "",
          title: "",
          summary: "Documented the setting.",
          tests: [],
          maintainerNotes: "",
        }),
      ],
      (prompt) => {
        expect(prompt).toContain(baseSha);
        expect(prompt).toContain("previewMode");
      },
    );
    const trigger = labelEvent();
    const result = await workflow.run(
      { payload: trigger, instanceId: implementRunId(trigger) } as Parameters<
        ImplementWorkflow["run"]
      >[0],
      step as unknown as Parameters<ImplementWorkflow["run"]>[1],
    );
    expect(step.reportComplete).toHaveBeenCalledWith(result);
    expect(existsSync(cwd)).toBe(false);
    return { result, trigger };
  }

  async function review(request: Trigger, answer: Review, onReview?: () => void) {
    const cwd = join(root, "review");
    const agent = localAgent(source, baseSha, cwd);
    const workflow = Object.assign(
      new ReviewWorkflow({} as ConstructorParameters<typeof ReviewWorkflow>[0], {} as Env),
      { env, agent },
    );
    const pull = f.currentPull();
    const step = localStep(agent, [finalAnswer(answer)], (prompt) => {
      expect(prompt).toContain(pull.head.sha);
      expect(prompt).toContain(pull.title);
      expect(git(cwd, ["rev-parse", "HEAD"]).toString().trim()).toBe(pull.head.sha);
      onReview?.();
    });
    const result = await workflow.run(
      { payload: request, instanceId: reviewRunId(request) } as Parameters<
        ReviewWorkflow["run"]
      >[0],
      step as unknown as Parameters<ReviewWorkflow["run"]>[1],
    );
    expect(step.reportComplete).toHaveBeenCalledWith(result);
    expect(f.merge).not.toHaveBeenCalled();
    expect(existsSync(cwd)).toBe(false);
    return result;
  }

  return { ...f, source, baseSha, implement, review, reviewQueue };
}

const approval: Review = {
  verdict: "approve",
  summary: "Local scripted review.",
  checks: [],
  findings: [],
};

describe("offline implement → review", () => {
  it.each(["approve", "blocking"] as const)("%s", async (scenario) => {
    const f = fixture();
    const { result: built, trigger } = await f.implement(featureText);
    expect(f.createPull).toHaveBeenCalledTimes(1);
    const pull = f.currentPull();
    expect(built).toEqual({ status: "implemented", pr: pull.html_url });
    expect(f.labels.has(STATES.ready.name)).toBe(true);
    expect(f.comments.at(-1)?.body).toContain(`in #${pull.number}`);
    expect(git(f.source, ["show", `${pull.head.sha}:${featurePath}`]).toString()).toBe(featureText);
    expect(
      git(f.source, ["rev-parse", `${pull.head.sha}^`])
        .toString()
        .trim(),
    ).toBe(f.baseSha);
    expect(f.reviewQueue).toEqual([
      { kind: "fix", pr: pull.number, deliveryId: `fix-${pull.head.sha.slice(0, 12)}` },
    ]);
    const result = await f.review(f.reviewQueue[0]!, {
      ...approval,
      findings: scenario === "blocking" ? [finding] : [],
    });
    if (result.status !== "reviewed") throw new Error(`unexpected review result: ${result.status}`);
    expect(f.createReview).toHaveBeenCalledTimes(1);
    const post = f.createReview.mock.calls[0]![0];
    expect(post.commit_id).toBe(pull.head.sha);
    expect(post.event).toBe("COMMENT"); // The App cannot approve or request changes on its own PR.
    expect(result.verdict).toBe(scenario === "blocking" ? "request-changes" : "approve");
    expect(result.merge).toHaveProperty("status", "not-eligible");
    expect(post.comments).toHaveLength(scenario === "blocking" ? 1 : 0);
    if (scenario === "blocking")
      expect(post.comments[0]).toMatchObject({
        path: finding.path,
        line: finding.line,
        body: expect.stringContaining(finding.body),
      });
    console.info(
      [
        `[local fixture: ${scenario}] ${implementRunId(trigger)} → PR #${pull.number} → ${reviewRunId(f.reviewQueue[0]!)}`,
        `Issue: ${[...f.labels].join(", ")}. Reviewed head: ${post.commit_id.slice(0, 12)}.`,
        `Verdict: ${result.verdict}. Merge: ${"reason" in result.merge ? result.merge.reason : result.merge.status}.`,
        ...post.comments.map((c) => `Finding at ${c.path}:${c.line}: ${c.body}`),
      ].join("\n"),
    );
  });

  it("head changes during review", async () => {
    const f = fixture();
    await f.implement(featureText);
    expect(f.reviewQueue).toHaveLength(1);
    const oldHead = f.currentPull().head.sha;
    const result = await f.review(f.reviewQueue[0]!, approval, f.pushNewHead);
    expect(result.status).toBe("superseded");
    expect(f.createReview).not.toHaveBeenCalled();
    console.info(
      `[local fixture: head changes during review] PR #${f.currentPull().number}: ${oldHead.slice(0, 12)} → ${f.currentPull().head.sha.slice(0, 12)}. Stale review not posted.`,
    );
  });

  it("verification fails", async () => {
    const f = fixture();
    const warn = vi.spyOn(console, "warn");
    if (process.env.HARNESS_TRACE !== "1") warn.mockImplementation(() => {});
    const { result } = await f.implement("Set the option to true.\n");
    expect(result).toEqual({ status: "not-implemented", pr: null });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "verify",
        ok: false,
        log: expect.stringContaining("✖ documents the previewMode setting"),
      }),
    );
    expect(f.labels.has(STATES.attention.name)).toBe(true);
    expect(f.createPull).not.toHaveBeenCalled();
    expect(f.reviewQueue).toEqual([]);
    const comment = f.comments.at(-1)?.body;
    expect(comment).toContain("failed on it in the sandbox");
    console.info(
      `[local fixture: verification fails] Issue: ${[...f.labels].join(", ")}. No PR or review.\n${comment}`,
    );
  });
});
