import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { fixture, repo } from "../src/fixtures/implement-workflow.ts";
import { upsertMarkedComment } from "../src/github.ts";
import { RUN_LABEL, STATES } from "../src/implement/labels.ts";
import { routeImplement, implementRunId } from "../src/implement/webhook.ts";
import type { reviewSchema, Review } from "../src/review/report.ts";
import { reviewRunId, type Trigger } from "../src/review/webhook.ts";
import { ReviewWorkflow } from "../src/review/workflow.ts";

// No HTTP fallback, even if the developer has production credentials in their environment.
// Workflow logging is verbose; print the resulting issue/PR state instead.
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Network access is disabled in the local harness");
  });
  if (process.env.HARNESS_TRACE !== "1") {
    vi.spyOn(console, "log").mockImplementation(() => {});
  }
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

const file = {
  filename: "docs/feature.md",
  status: "added",
  additions: 1,
  deletions: 0,
  patch: "@@ -0,0 +1 @@\n+Set the option to true.",
};
const finding = {
  severity: "blocking",
  path: file.filename,
  line: 1,
  body: "The option is named in the brief but missing from the example. Show its name so the example can be used.",
} as const;

/** Run the real reviewer on the queued request; capture the GitHub write at the API boundary. */
async function review(
  f: ReturnType<typeof fixture>,
  request: Trigger,
  answer: Review,
  onReview?: () => void,
) {
  const posted = vi.fn(
    async (_input: {
      commit_id: string;
      event: string;
      body: string;
      comments: { path: string; line: number; body: string }[];
    }) => ({ data: { html_url: `${f.pull.html_url}#fixture-review` } }),
  );
  const merge = vi.fn(() => {
    throw new Error("the harness must not merge a feature PR");
  });
  Object.assign(f.github.rest.pulls, {
    listFiles: () => [file],
    listReviews: () => [],
    createReview: posted,
    merge,
  });
  Object.assign(f.github.rest.repos, { compareCommits: async () => ({ data: { files: [file] } }) });
  const workflow = Object.assign(
    new ReviewWorkflow({} as ConstructorParameters<typeof ReviewWorkflow>[0], {} as Env),
    {
      env: { REVIEW_REPO: repo },
      agent: { resetConversation: vi.fn(), destroySandbox: vi.fn() },
    },
  );
  const step = {
    ...f.step,
    prompt: vi.fn(
      async (_name: string, options: { prompt: string; output: typeof reviewSchema }) => {
        // A canned review is not evidence of model quality. It must still be about this PR and head.
        expect(options.prompt).toContain(f.pull.head.sha);
        expect(options.prompt).toContain(f.pull.title);
        onReview?.();
        return options.output.parse(answer);
      },
    ),
  };
  const result = await workflow.run(
    { payload: request, instanceId: reviewRunId(request) } as Parameters<ReviewWorkflow["run"]>[0],
    step as unknown as Parameters<ReviewWorkflow["run"]>[1],
  );
  expect(step.reportComplete).toHaveBeenCalledWith(result);
  expect(merge).not.toHaveBeenCalled();
  return { result, posted };
}

describe("offline implement → review", () => {
  it.each(["approve", "blocking"] as const)("%s", async (scenario) => {
    const f = fixture();
    const triggered = labelEvent();
    const built = await f.run(triggered);
    expect(built).toEqual({ status: "implemented", pr: f.pull.html_url });
    expect(f.labels.has(STATES.ready.name)).toBe(true);
    expect(vi.mocked(upsertMarkedComment).mock.lastCall?.[5]).toContain(`in #${f.pull.number}`);
    // This fails if implementation's best-effort request-review step swallowed an error.
    expect(f.reviewQueue).toEqual([
      { kind: "fix", pr: f.pull.number, deliveryId: `fix-${f.pull.head.sha.slice(0, 12)}` },
    ]);
    const { result, posted } = await review(f, f.reviewQueue[0]!, {
      verdict: "approve",
      summary: "Local scripted review.",
      checks: [],
      findings: scenario === "blocking" ? [finding] : [],
    });
    if (result.status !== "reviewed") throw new Error(`unexpected review result: ${result.status}`);
    expect(posted).toHaveBeenCalledTimes(1);
    const post = posted.mock.calls[0]![0];
    expect(post.commit_id).toBe(f.pull.head.sha);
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
        `[local fixture: ${scenario}] ${implementRunId(triggered)} → PR #${f.pull.number} → ${reviewRunId(f.reviewQueue[0]!)}`,
        `Issue: ${[...f.labels].join(", ")}. Reviewed head: ${post.commit_id.slice(0, 12)}.`,
        `Verdict: ${result.verdict}. Merge: ${"reason" in result.merge ? result.merge.reason : result.merge.status}.`,
        ...post.comments.map((c) => `Finding at ${c.path}:${c.line}: ${c.body}`),
      ].join("\n"),
    );
  });

  it("head changes during review", async () => {
    const f = fixture();
    await f.run(labelEvent());
    expect(f.reviewQueue).toHaveLength(1);
    const oldHead = f.pull.head.sha;
    const { result, posted } = await review(
      f,
      f.reviewQueue[0]!,
      {
        verdict: "approve",
        findings: [],
        summary: "Local scripted approval.",
        checks: [],
      },
      () => {
        f.pull.head.sha = "c".repeat(40);
      },
    );
    expect(result.status).toBe("superseded");
    expect(posted).not.toHaveBeenCalled();
    console.info(
      `[local fixture: head changes during review] PR #${f.pull.number}: ${oldHead.slice(0, 12)} → ${f.pull.head.sha.slice(0, 12)}. Stale review not posted.`,
    );
  });

  it("verification fails", async () => {
    const f = fixture();
    f.agent.verify.mockResolvedValue({ ok: false, log: "fixture check failed" });
    const built = await f.run(labelEvent());
    expect(built).toEqual({ status: "not-implemented", pr: null });
    expect(f.labels.has(STATES.attention.name)).toBe(true);
    expect(f.publication).not.toHaveBeenCalled();
    expect(f.reviewQueue).toEqual([]);
    const comment = vi.mocked(upsertMarkedComment).mock.lastCall?.[5];
    expect(comment).toContain("failed on it in the sandbox");
    console.info(
      `[local fixture: verification fails] Issue: ${[...f.labels].join(", ")}. No PR or review.\n${comment}`,
    );
  });
});
