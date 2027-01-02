/** The agents that post to GitHub, and their stages safe to run twice. */
import { describe, expect, it } from "vite-plus/test";
import type { Context, RunParams } from "../core/agent.ts";
import { config, item } from "../core/fixtures.ts";
import { captain } from "./captain.ts";
import { review } from "./review.ts";

function context(params: Partial<RunParams> = {}) {
  const kept = new Map<string, unknown>();
  const reviews: unknown[][] = [];
  const comments: unknown[][] = [];
  const hub = {
    pull: async () => ({ head: "h1", author: "ann", title: "Fix", body: "Body" }),
    pullFiles: async () => [{ filename: "src/a.ts", changes: 4 }],
    review: async (...args: unknown[]) => void reviews.push(args),
    comment: async (...args: unknown[]) => void comments.push(args),
  };
  const ctx = {
    params: {
      branch: "main",
      base: "b0",
      head: "h1",
      pull: 7,
      config,
      mode: "review",
      id: "run",
      item: item(),
      request: { number: 7, by: "ann", text: "Please fix." },
      ...params,
    },
    hub: async () => hub,
    keep: (key: string, value: unknown) => void kept.set(key, value),
    kept: (key: string) => kept.get(key),
    note: () => {},
  } as unknown as Context;
  return { ctx, reviews, comments };
}

describe("review", () => {
  it("posts one review when act is retried", async () => {
    const { ctx, reviews } = context();
    const report = { assessment: "Looks good.", findings: [] };
    await review.prompt(ctx);
    const first = await review.act(ctx, report);
    const second = await review.act(ctx, report);
    expect(reviews).toHaveLength(1);
    expect(second).toEqual(first);
    expect(first).toEqual({
      agent: "review",
      report,
      head: "h1",
      files: ["src/a.ts"],
      lines: 4,
    });
  });
});

describe("captain", () => {
  it("comments once when act is retried", async () => {
    const { ctx, comments } = context();
    const report = { reply: "Done.", actions: [] };
    const first = await captain.act(ctx, report);
    const second = await captain.act(ctx, report);
    expect(comments).toHaveLength(1);
    expect(second).toEqual(first);
  });
});
