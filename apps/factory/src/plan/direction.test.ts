import { describe, expect, it } from "vite-plus/test";
import { directionText } from "./board.ts";
import {
  MAX_AUTHORS,
  commandProblem,
  directionHash,
  writersComments,
  type LiveComment,
} from "./direction.ts";
import type { PlanTrigger } from "./webhook.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("commandProblem", () => {
  const plan: PlanTrigger = {
    issue: 42,
    kind: "plan",
    deliveryId: "d",
    commenter: "bob",
    commentId: 1,
  };
  const approve: PlanTrigger = { ...plan, kind: "approve", sha: SHA };
  const live = (overrides: Partial<LiveComment> = {}): LiveComment => ({
    author: "bob",
    bot: false,
    url: "https://x",
    createdAt: "2026-12-04T00:00:00Z",
    edited: false,
    command: { kind: "plan" },
    issue: 42,
    ...overrides,
  });

  it("accepts the comment the webhook described", () => {
    expect(commandProblem(live(), plan)).toBeNull();
    expect(commandProblem(live({ command: { kind: "approve", sha: SHA } }), approve)).toBeNull();
  });

  it("refuses a comment that is gone, moved, edited, changed or someone else's", () => {
    expect(commandProblem(null, plan)).toContain("gone");
    expect(commandProblem(live({ issue: 43 }), plan)).toContain("not on this issue");
    expect(commandProblem(live({ edited: true }), plan)).toContain("edited");
    expect(commandProblem(live({ author: "eve" }), plan)).toContain("author");
    expect(commandProblem(live({ bot: true }), plan)).toContain("author");
    expect(commandProblem(live({ command: null }), plan)).toContain("/plan");
    expect(commandProblem(live(), approve)).toContain("/approve");
    const other = { kind: "approve" as const, sha: "f".repeat(40) };
    expect(commandProblem(live({ command: other }), approve)).toContain("/approve");
  });
});

describe("directionHash", () => {
  it("hashes title and body unambiguously", async () => {
    expect(await directionHash("a", "b")).toMatch(/^[0-9a-f]{64}$/);
    expect(await directionHash("a b", "")).not.toBe(await directionHash("a", " b"));
    expect(directionText("a", "b")).toBe('["a","b"]');
  });
});

describe("writersComments", () => {
  const comment = (login: string, body: string, type = "User") => ({
    user: { login, type },
    body,
    created_at: "2026-12-04T00:00:00Z",
  });

  it("keeps writers' comments only, oldest first, and checks each author once", async () => {
    const checked: string[] = [];
    const kept = await writersComments(
      [
        comment("bob", "first"),
        comment("eve", "ignore me"),
        comment("oxc-captain[bot]", "plan", "Bot"),
        comment("bob", "/plan"),
        comment("bob", "second"),
      ],
      async (login) => {
        checked.push(login);
        return login === "bob";
      },
    );
    expect(kept.map((c) => c.body)).toEqual(["first", "second"]);
    expect(checked.sort()).toEqual(["bob", "eve"]);
  });

  it("checks at most MAX_AUTHORS authors, the newest first", async () => {
    const comments = Array.from({ length: MAX_AUTHORS + 5 }, (_, i) => comment(`u${i}`, `c${i}`));
    let calls = 0;
    const kept = await writersComments(comments, async () => {
      calls++;
      return true;
    });
    expect(calls).toBe(MAX_AUTHORS);
    expect(kept[0]!.body).toBe("c5");
  });
});
