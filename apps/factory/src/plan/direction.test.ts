import { describe, expect, it } from "vite-plus/test";
import type { Octokit } from "../github.ts";
import { directionText } from "./board.ts";
import {
  MAX_AUTHORS,
  checkLabeler,
  directionHash,
  labelProblem,
  lastLabeled,
  readEditTimes,
  writersComments,
  type ListedEvent,
} from "./direction.ts";

describe("lastLabeled", () => {
  const event = (
    id: number,
    name: string,
    login: string,
    overrides: Partial<ListedEvent> = {},
  ): ListedEvent => ({
    id,
    event: "labeled",
    created_at: `2026-12-04T00:00:0${id}Z`,
    actor: { login, type: login.endsWith("[bot]") ? "Bot" : "User" },
    label: { name },
    ...overrides,
  });

  it("names whoever last added the label, without case", () => {
    const events = [
      event(1, "plan: approved", "bob"),
      event(2, "plan: run", "carol"),
      event(3, "Plan: Approved", "dave"),
      event(4, "plan: approved", "eve", { event: "unlabeled" }),
    ];
    expect(lastLabeled(events, "plan: approved")).toEqual({
      actor: "dave",
      bot: false,
      at: "2026-12-04T00:00:03Z",
      eventId: 3,
    });
    expect(lastLabeled(events, "plan: run")?.actor).toBe("carol");
    expect(lastLabeled(events, "plan: ready")).toBeNull();
    expect(lastLabeled([event(1, "plan: run", "x[bot]")], "plan: run")?.bot).toBe(true);
    expect(lastLabeled([event(1, "plan: run", "x", { actor: null })], "plan: run")?.actor).toBe("");
  });
});

describe("labelProblem", () => {
  const by = { actor: "bob", bot: false, at: "2026-12-04T00:00:00Z", eventId: 1 };

  it("accepts a label the issue has, last added by the webhook's sender", () => {
    expect(labelProblem(["plan: run"], by, { kind: "plan", labeler: "bob" })).toBeNull();
    expect(labelProblem(["Plan: Approved"], by, { kind: "approve", labeler: "BOB" })).toBeNull();
  });

  it("refuses a label the events credit to someone other than the sender", () => {
    expect(labelProblem(["plan: run"], by, { kind: "plan", labeler: "tess" })).toContain("tess");
    expect(labelProblem(["plan: run"], by, { kind: "plan" })).toContain("do not show");
  });

  it("refuses a label that is gone, unattributed or a bot's", () => {
    expect(labelProblem(["plan: ready"], by, { kind: "approve", labeler: "bob" })).toContain(
      "no longer labeled",
    );
    expect(labelProblem(["plan: run"], null, { kind: "plan", labeler: "bob" })).toContain(
      "do not show",
    );
    expect(
      labelProblem(["plan: run"], { ...by, actor: "" }, { kind: "plan", labeler: "bob" }),
    ).toContain("do not show");
    expect(
      labelProblem(["plan: run"], { ...by, bot: true }, { kind: "plan", labeler: "bob" }),
    ).toContain("bot");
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

  it("skips a /plan command, which is an amend run's and no direction", async () => {
    const checked: string[] = [];
    const kept = await writersComments(
      [
        comment("bob", "first"),
        comment("bob", "/plan add Split the parser out"),
        comment("carol", "  /plan drop t03"),
        comment("bob", "Should we /plan drop t03?"),
        comment("bob", "/plan add"),
      ],
      async (login) => {
        checked.push(login);
        return true;
      },
    );
    // A comment that only mentions the command, or one the parser does not read, is direction.
    expect(kept.map((c) => c.body)).toEqual(["first", "Should we /plan drop t03?", "/plan add"]);
    // A command's author is never checked for it: the command is not read at all.
    expect(checked).toEqual(["bob"]);
  });

  it("skips a captain request, whoever wrote it, without checking its author", async () => {
    const checked: string[] = [];
    const kept = await writersComments(
      [
        comment("bob", "first"),
        comment("bob", "@oxc-captain is this still the right shape?"),
        comment("carol", "  @oxc-captain please look at #12"),
        comment("dave", "I asked @oxc-captain about this."),
      ],
      async (login) => {
        checked.push(login);
        return true;
      },
    );
    // A comment that only mentions the captain later in it is direction.
    expect(kept.map((c) => c.body)).toEqual(["first", "I asked @oxc-captain about this."]);
    // A request's author is never checked for it, even a writer: it is not read at all.
    expect(checked.sort()).toEqual(["bob", "dave"]);
  });

  it("keeps each comment's id and edit time when the read has them", async () => {
    const kept = await writersComments(
      [
        {
          id: 41,
          user: { login: "bob", type: "User" },
          body: "Make it smaller.",
          created_at: "2026-12-04T00:00:00Z",
          updated_at: "2026-12-04T01:00:00Z",
        },
        {
          user: { login: "bob", type: "User" },
          body: "No id and no edit time.",
          created_at: "2026-12-04T02:00:00Z",
        },
      ],
      async () => true,
    );
    expect(kept).toEqual([
      {
        id: 41,
        author: "bob",
        createdAt: "2026-12-04T00:00:00Z",
        updatedAt: "2026-12-04T01:00:00Z",
        body: "Make it smaller.",
      },
      { author: "bob", createdAt: "2026-12-04T02:00:00Z", body: "No id and no edit time." },
    ]);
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

describe("checkLabeler", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };
  // Just the calls checkLabeler makes: the issue's events and a collaborator's permission.
  const github = (labeler: string, permission: string) =>
    ({
      paginate: async () => [
        {
          id: 1,
          event: "labeled",
          created_at: "2026-12-04T00:00:00Z",
          actor: { login: labeler, type: "User" },
          label: { name: "plan: run" },
        },
      ],
      rest: {
        issues: { listEvents: () => undefined },
        repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission } }) },
      },
    }) as unknown as Octokit;

  it("refuses a plan: label added by someone who cannot push", async () => {
    // The triage role can add labels; GitHub reports it as read.
    for (const kind of ["plan", "approve"] as const) {
      const label = kind === "plan" ? "plan: run" : "plan: approved";
      const trigger = { issue: 42, kind, deliveryId: "d", labeler: "tess" };
      const result = await checkLabeler(github("tess", "read"), ref, trigger, [label]);
      expect(result).toHaveProperty("refuse");
    }
  });

  it("refuses when the events name someone other than the webhook's sender", async () => {
    // The events lag the webhook: they still show a writer's earlier addition, while the
    // sender, who cannot push, added the label again. The writer is never credited.
    for (const labeler of ["tess", undefined]) {
      const trigger = { issue: 42, kind: "approve" as const, deliveryId: "d", labeler };
      const result = await checkLabeler(github("bob", "write"), ref, trigger, ["plan: approved"]);
      expect(result).toHaveProperty("refuse");
    }
  });

  it("accepts a labeler who can push", async () => {
    const trigger = { issue: 42, kind: "plan" as const, deliveryId: "d", labeler: "Bob" };
    const result = await checkLabeler(github("bob", "write"), ref, trigger, ["plan: run"]);
    expect(result).toEqual({
      labeled: { actor: "bob", bot: false, at: "2026-12-04T00:00:00Z", eventId: 1 },
    });
  });
});

describe("readEditTimes", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };
  const github = (issue: unknown) =>
    ({ graphql: async () => ({ repository: { issue } }) }) as unknown as Octokit;

  it("reads the body's last edit and the newest title rename", async () => {
    const times = await readEditTimes(
      github({
        lastEditedAt: "2026-12-08T10:00:00Z",
        timelineItems: { nodes: [{ createdAt: "2026-12-08T09:00:00Z" }] },
      }),
      ref,
      43,
    );
    expect(times).toEqual({ body: "2026-12-08T10:00:00Z", title: "2026-12-08T09:00:00Z" });
    const never = await readEditTimes(
      github({ lastEditedAt: null, timelineItems: { nodes: [] } }),
      ref,
      43,
    );
    expect(never).toEqual({ body: null, title: null });
  });

  it("fails on a missing issue or a rename without its time", async () => {
    await expect(readEditTimes(github(null), ref, 43)).rejects.toThrow();
    await expect(
      readEditTimes(github({ lastEditedAt: null, timelineItems: { nodes: [{}] } }), ref, 43),
    ).rejects.toThrow();
  });
});
