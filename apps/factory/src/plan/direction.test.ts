import { describe, expect, it } from "vite-plus/test";
import { CAPTAIN_COMMAND, sha256Hex } from "../captain/webhook.ts";
import type { CaptainProof } from "../captain/command.ts";
import type { CaptainProofRecord } from "../captain/record.ts";
import type { Octokit } from "../github.ts";
import { directionText } from "./board.ts";
import {
  MAX_BODY_CHARS,
  MAX_COMMENT_TOTAL_CHARS,
  changedUnderProof,
  checkLabeler,
  commentOverflow,
  directionHash,
  labelProblem,
  lastLabeled,
  loadDirection,
  readDirection,
  readEditTimes,
  writersComments,
  type Labeled,
  type ListedComment,
  type ListedEvent,
} from "./direction.ts";
import type { LabelTrigger } from "./webhook.ts";

/** The body a captain request delivered, and the hash its proof carries. */
const PROOF_BODY = `${CAPTAIN_COMMAND} fix this`;
const PROOF_HASH = await sha256Hex(PROOF_BODY);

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
  const comment = (login: string, body: string, overrides: Partial<ListedComment> = {}) => ({
    user: { login, type: login.endsWith("[bot]") ? "Bot" : "User" },
    body,
    created_at: "2026-12-04T00:00:00Z",
    ...overrides,
  });

  it("keeps writers' comments only, oldest first, and checks each author once", async () => {
    const checked: string[] = [];
    const kept = await writersComments(
      [
        comment("bob", "first"),
        comment("eve", "ignore me"),
        comment("oxc-captain[bot]", "plan"),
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

  it("keeps a 9,988-character comment whole: no per-comment cap", async () => {
    // The 14-fix comment on #237, which a 4,000-character cut lost fixes 5 to 14 of.
    const tail = "Fix 14: the last one";
    const body = `${"x".repeat(9_988 - tail.length)}${tail}`;
    expect(body).toHaveLength(9_988);
    const kept = await writersComments([comment("bob", body)], async () => true);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.body).toBe(body);
    expect(kept[0]!.body.endsWith(tail)).toBe(true);
  });

  it("keeps 60 comments from 30 authors, checking each author once", async () => {
    // A comment count and an author count are no caps either: every writer's comment is read.
    const comments = Array.from({ length: 60 }, (_, i) => comment(`u${i % 30}`, `c${i}`));
    const checked: string[] = [];
    const kept = await writersComments(comments, async (login) => {
      checked.push(login);
      return true;
    });
    expect(kept).toHaveLength(60);
    expect(kept[0]!.body).toBe("c0");
    expect(kept.at(-1)!.body).toBe("c59");
    // One live check per author, and no author is left out.
    expect(checked).toHaveLength(30);
    expect(new Set(checked).size).toBe(30);
  });

  it("skips authors whose author_association shows they cannot push, and checks the rest", async () => {
    const checked: string[] = [];
    const kept = await writersComments(
      [
        comment("owner", "owner", { author_association: "OWNER" }),
        comment("member", "member", { author_association: "MEMBER" }),
        comment("collab", "collaborator", { author_association: "COLLABORATOR" }),
        comment("stranger", "stranger", { author_association: "NONE" }),
        comment("contrib", "contributor", { author_association: "CONTRIBUTOR" }),
        comment("first", "first timer", { author_association: "FIRST_TIME_CONTRIBUTOR" }),
        comment("mannequin", "mannequin", { author_association: "MANNEQUIN" }),
        comment("guest", "no association"),
        comment("enigma", "an association this list does not know", {
          author_association: "SOMETHING_NEW",
        }),
        // A later comment by a skipped author spends no call either.
        comment("stranger", "stranger again", { author_association: "NONE" }),
      ],
      async (login) => {
        checked.push(login);
        return true;
      },
    );
    expect(kept.map((c) => c.body)).toEqual([
      "owner",
      "member",
      "collaborator",
      "no association",
      "an association this list does not know",
    ]);
    // The association is the pre-filter; every other author is live-checked, once.
    expect(checked).toEqual(["owner", "member", "collab", "guest", "enigma"]);
  });

  it("judges each comment by its own association, so a later writer's comments are kept", async () => {
    const checked: string[] = [];
    const kept = await writersComments(
      [
        comment("newcomer", "before push access", { author_association: "NONE" }),
        comment("newcomer", "after push access", { author_association: "COLLABORATOR" }),
        comment("newcomer", "and again", { author_association: "COLLABORATOR" }),
      ],
      async (login) => {
        checked.push(login);
        return true;
      },
    );
    expect(kept.map((c) => c.body)).toEqual(["after push access", "and again"]);
    // The NONE comment spends no call; the author is live-checked once, for the later comments.
    expect(checked).toEqual(["newcomer"]);
  });

  it("live-checks a MEMBER whose permission is read only, and drops them", async () => {
    const kept = await writersComments(
      [comment("member", "member", { author_association: "MEMBER" }), comment("guest", "guest")],
      async (login) => login !== "member",
    );
    expect(kept.map((c) => c.body)).toEqual(["guest"]);
  });
});

describe("commentOverflow", () => {
  const read = (body: string, id: number, author = "bob") => ({
    id,
    author,
    createdAt: "2026-12-04T00:00:00Z",
    body,
  });

  it("lets comments that fit exactly through", () => {
    expect(commentOverflow([read("x".repeat(MAX_COMMENT_TOTAL_CHARS), 1)])).toBeNull();
    expect(commentOverflow([read("x".repeat(60_000), 1), read("y".repeat(60_000), 2)])).toBeNull();
  });

  it("names each comment that does not fit, with no comment text", () => {
    const refusal = commentOverflow([
      read("x".repeat(100_000), 11),
      read("y".repeat(30_000), 12, "carol"),
      read("z".repeat(1_000), 13, "dave"),
    ]);
    expect(refusal?.reason).toBe(
      "the writers' comments hold 131,000 characters of text, over the 120,000 a run reads, so the run refuses rather than plan on a cut",
    );
    expect(refusal?.details).toEqual([
      "comment 12 by carol: 30,000 characters",
      "comment 13 by dave: 1,000 characters",
    ]);
    // Ids, authors and lengths only: never the comment's text.
    expect(JSON.stringify(refusal)).not.toContain("yyy");
    expect(JSON.stringify(refusal)).not.toContain("zzz");
  });
});

describe("readDirection", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };
  const issue = {
    number: 42,
    html_url: "https://github.com/oxc-project/oxc-factory/issues/42",
    title: "Plan the thing",
    body: "b".repeat(MAX_BODY_CHARS + 10),
    user: { login: "bob" },
    updated_at: "2026-12-04T00:00:00Z",
  };

  /** A GitHub that lists `comments` and lets every writer push, and answers nothing else. */
  function fakeGitHub(comments: readonly unknown[], permission = "write") {
    const api = {
      paginate: async (method: unknown) =>
        method === api.rest.issues.listComments ? comments : [],
      rest: {
        issues: {
          listLabelsForRepo: () => undefined,
          listComments: () => undefined,
          createLabel: async () => ({ data: {} }),
        },
        repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission } }) },
      },
    };
    return api as unknown as Octokit;
  }

  const listed = (id: number, login: string, body: string) => ({
    id,
    user: { login, type: "User" },
    body,
    created_at: "2026-12-04T00:00:00Z",
    author_association: "MEMBER",
  });

  it("reads every writer's comment whole and cuts only the issue body", async () => {
    const body = "x".repeat(9_988);
    const direction = await readDirection(fakeGitHub([listed(1, "bob", body)]), ref, issue);
    expect(direction.comments.map((c) => c.body)).toEqual([body]);
    // The issue body keeps its own cap, and only it.
    expect(direction.body.startsWith("b".repeat(MAX_BODY_CHARS))).toBe(true);
    expect(direction.body).toContain("more characters truncated");
    expect(direction.refusal).toBeUndefined();
  });

  it("carries a refusal past the total, naming each comment that does not fit", async () => {
    const direction = await readDirection(
      fakeGitHub([
        listed(11, "bob", "a".repeat(100_000)),
        listed(12, "carol", "b".repeat(30_000)),
        listed(13, "dave", "c".repeat(1_000)),
      ]),
      ref,
      issue,
    );
    // Every comment is still read whole; the refusal is the run's to post.
    expect(direction.comments).toHaveLength(3);
    expect(direction.comments[1]!.body).toHaveLength(30_000);
    expect(direction.refusal?.reason).toContain("131,000 characters of text");
    expect(direction.refusal?.details).toEqual([
      "comment 12 by carol: 30,000 characters",
      "comment 13 by dave: 1,000 characters",
    ]);
  });

  it("leaves out comments whose authors cannot push before it measures the total", async () => {
    // A stranger's huge comment is no direction, so it fills no budget.
    const stranger = {
      ...listed(2, "tess", "z".repeat(MAX_COMMENT_TOTAL_CHARS)),
      author_association: "NONE",
    };
    const direction = await readDirection(
      fakeGitHub([listed(1, "bob", "x".repeat(MAX_COMMENT_TOTAL_CHARS)), stranger]),
      ref,
      issue,
    );
    expect(direction.comments.map((c) => c.author)).toEqual(["bob"]);
    expect(direction.refusal).toBeUndefined();
  });
});

describe("loadDirection", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };
  const trigger: LabelTrigger = { issue: 42, kind: "plan", deliveryId: "d", labeler: "bob" };
  const issue = {
    number: 42,
    html_url: "https://github.com/oxc-project/oxc-factory/issues/42",
    title: "Plan the thing",
    body: "the direction",
    state: "open",
    labels: [{ name: "plan: run" }],
    user: { login: "bob" },
    updated_at: "2026-12-04T00:00:00Z",
  };
  const listed = (id: number, login: string, body: string) => ({
    id,
    user: { login, type: "User" },
    body,
    created_at: "2026-12-04T00:00:00Z",
    author_association: "MEMBER",
  });

  /** A GitHub that shows the issue, bob's `plan: run` event and `comments`, and lets all push. */
  function fakeGitHub(comments: readonly unknown[]) {
    const api = {
      paginate: async (method: unknown) => {
        if (method === api.rest.issues.listComments) return comments;
        if (method === api.rest.issues.listEvents)
          return [
            {
              id: 1,
              event: "labeled",
              created_at: "2026-12-04T00:00:00Z",
              actor: { login: "bob", type: "User" },
              label: { name: "plan: run" },
            },
          ];
        return [];
      },
      rest: {
        issues: {
          get: async () => ({ data: issue }),
          listEvents: () => undefined,
          listComments: () => undefined,
          listLabelsForRepo: () => undefined,
          createLabel: async () => ({ data: {} }),
        },
        repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "write" } }) },
      },
    };
    return api as unknown as Octokit;
  }

  it("refuses a direction whose comments hold more than a run reads, before it plans", async () => {
    // The plan run posts this from load-direction through #refuseLabel(), so the refusal is
    // not left on a Direction that a run then plans from.
    const loaded = await loadDirection(
      fakeGitHub([listed(11, "bob", "a".repeat(100_000)), listed(12, "bob", "b".repeat(30_000))]),
      ref,
      trigger,
    );
    expect(loaded).toEqual({
      refuse:
        "the writers' comments hold 130,000 characters of text, over the 120,000 a run reads, so the run refuses rather than plan on a cut; comment 12 by bob: 30,000 characters",
    });
  });

  it("plans a direction whose comments fit", async () => {
    const loaded = await loadDirection(fakeGitHub([listed(1, "bob", "small")]), ref, trigger);
    expect(loaded).toMatchObject({ by: "bob" });
    expect("direction" in loaded && loaded.direction.comments.map((c) => c.body)).toEqual([
      "small",
    ]);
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
      by: "bob",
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

describe("checkLabeler with a captain proof", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };
  const ON = "https://api.github.com/repos/oxc-project/oxc-factory/issues/42";
  const EVENT = 4242;
  const RUN = "captain-42-run-1";
  const APP = "oxc-factory[bot]";
  const RECORD: CaptainProofRecord = { issue: 42, label: "implement: run", eventId: EVENT };

  const proof = (overrides: Partial<CaptainProof> = {}): CaptainProof => ({
    repo: "oxc-project/oxc-factory",
    request: { issue: 42, kind: "issue", comment: 900, bodyHash: PROOF_HASH },
    run: RUN,
    ...overrides,
  });

  const trigger = (
    overrides: Partial<LabelTrigger> = {},
  ): LabelTrigger & { captain: CaptainProof } => ({
    issue: 42,
    kind: "implement",
    deliveryId: `${RUN}-a0`,
    labeler: "alice",
    captain: proof(),
    ...overrides,
  });

  /** The label's own event: the App's addition, which the captain's record names. */
  const labeled = (overrides: Partial<ListedEvent> = {}): ListedEvent => ({
    id: EVENT,
    event: "labeled",
    created_at: "2026-12-04T00:00:00Z",
    actor: { login: APP, type: "Bot" },
    label: { name: "implement: run" },
    ...overrides,
  });

  /** What the proof's checks read: the request comment, its author's role, the events. */
  interface Fake {
    comment?: {
      body?: string | null;
      issue_url?: string;
      user?: { login: string; type?: string } | null;
    } | null;
    role?: string;
    /** Whether the request's author is a public member of the repository's organization. */
    member?: "public" | "none";
    events?: readonly ListedEvent[];
    comments?: readonly { id: number; body: string; user: string; createdAt: string }[];
  }

  function fakeGitHub(fake: Fake = {}) {
    const comment =
      fake.comment === undefined
        ? { body: PROOF_BODY, issue_url: ON, user: { login: "alice", type: "User" } }
        : fake.comment;
    const events = fake.events ?? [labeled()];
    const comments = fake.comments ?? [];
    const calls: string[] = [];
    const api = {
      paginate: async (method: unknown) =>
        method === api.rest.issues.listComments
          ? comments.map((one) => ({
              id: one.id,
              body: one.body,
              user: { login: one.user, type: one.user.endsWith("[bot]") ? "Bot" : "User" },
              created_at: one.createdAt,
              updated_at: one.createdAt,
            }))
          : events,
      rest: {
        issues: {
          getComment: async () => ({ data: comment }),
          listEvents: () => undefined,
          listComments: () => undefined,
        },
        repos: {
          getCollaboratorPermissionLevel: async ({ username }: { username: string }) => {
            calls.push(`permission ${username}`);
            return { data: { role_name: fake.role ?? "maintain", permission: "write" } };
          },
        },
        orgs: {
          checkMembershipForUser: async () => ({ status: 404 }),
          checkPublicMembershipForUser: async () => ({
            status: fake.member === "public" ? 204 : 404,
          }),
        },
      },
    };
    return { github: api as unknown as Octokit, calls };
  }

  it("accepts a proof whose every piece holds, and names the maintainer", async () => {
    const { github: fake, calls } = fakeGitHub();
    const result = await checkLabeler(fake, ref, trigger(), ["implement: run"], async () => RECORD);
    expect(result).toEqual({
      labeled: {
        actor: APP,
        bot: true,
        at: "2026-12-04T00:00:00Z",
        eventId: EVENT,
      },
      by: "alice",
    });
    // The author is checked live: once as the request's own check reads them, and again at the
    // stricter rule a proof needs. Nobody else is asked about.
    expect(new Set(calls)).toEqual(new Set(["permission alice"]));
  });

  it("refuses a proof of another repository", async () => {
    const { github: fake } = fakeGitHub();
    const result = await checkLabeler(
      fake,
      ref,
      trigger({ captain: proof({ repo: "someone/else" }) }),
      ["implement: run"],
      async () => RECORD,
    );
    expect(result).toEqual({ refuse: expect.stringContaining("someone/else") });
  });

  it("skips a proof whose label is gone, since there is nothing to answer", async () => {
    const { github: fake } = fakeGitHub();
    expect(await checkLabeler(fake, ref, trigger(), [], async () => RECORD)).toEqual({
      skip: "the issue is no longer labeled implement: run",
    });
  });

  it("refuses a request that was deleted or edited after the delivery", async () => {
    const gone = fakeGitHub({ comment: null });
    expect(
      await checkLabeler(gone.github, ref, trigger(), ["implement: run"], async () => RECORD),
    ).toEqual({ refuse: expect.stringContaining("no longer stands") });
    // The mention stays the first word and only the rest changed: the hash refuses it.
    const edited = fakeGitHub({ comment: { body: `${PROOF_BODY} now`, issue_url: ON } });
    expect(
      await checkLabeler(edited.github, ref, trigger(), ["implement: run"], async () => RECORD),
    ).toEqual({ refuse: expect.stringContaining("edited after it was delivered") });
  });

  it("refuses a proof whose labeler is not the request's author", async () => {
    const { github: fake } = fakeGitHub();
    const result = await checkLabeler(
      fake,
      ref,
      trigger({ labeler: "bob" }),
      ["implement: run"],
      async () => RECORD,
    );
    expect(result).toEqual({ refuse: expect.stringContaining("bob") });
    const none = await checkLabeler(
      fake,
      ref,
      trigger({ labeler: undefined }),
      ["implement: run"],
      async () => RECORD,
    );
    expect(none).toEqual({ refuse: expect.stringContaining("no labeler") });
  });

  it("refuses an author without maintain or admin, though they may ask the captain", async () => {
    // A public member may ask the read-only captain, but their request approves no build.
    const member = fakeGitHub({ role: "write", member: "public" });
    expect(
      await checkLabeler(member.github, ref, trigger(), ["implement: run"], async () => RECORD),
    ).toEqual({ refuse: expect.stringContaining("is not a maintainer") });
    const stranger = fakeGitHub({ role: "read" });
    expect(
      await checkLabeler(stranger.github, ref, trigger(), ["implement: run"], async () => RECORD),
    ).toEqual({ refuse: expect.stringContaining("no longer stands") });
  });

  it("refuses a proof the captain's record does not name, or names another write", async () => {
    const { github: fake } = fakeGitHub();
    const check = (record: CaptainProofRecord | null) =>
      checkLabeler(fake, ref, trigger(), ["implement: run"], async () => record);
    expect(await check(null)).toEqual({ refuse: expect.stringContaining("recorded no proof") });
    expect(await check({ ...RECORD, issue: 43 })).toEqual({
      refuse: expect.stringContaining("on #43"),
    });
    expect(await check({ ...RECORD, label: "plan: run" })).toEqual({
      refuse: expect.stringContaining("plan: run"),
    });
    expect(await check({ ...RECORD, eventId: 1 })).toEqual({
      refuse: expect.stringContaining("event (1)"),
    });
  });

  it("refuses unless the App's own event is the label's last adder", async () => {
    // A person added the label again after the App's event: the record's event is not the last.
    const again = fakeGitHub({
      events: [labeled(), labeled({ id: EVENT + 1, actor: { login: "bob", type: "User" } })],
    });
    expect(
      await checkLabeler(again.github, ref, trigger(), ["implement: run"], async () => RECORD),
    ).toEqual({ refuse: expect.stringContaining("as the last to add it") });
    // The recorded event, added by a person, is no proof of the captain's write either.
    const person = fakeGitHub({ events: [labeled({ actor: { login: "bob", type: "User" } })] });
    expect(
      await checkLabeler(person.github, ref, trigger(), ["implement: run"], async () => RECORD),
    ).toEqual({ refuse: expect.stringContaining("as the last to add it") });
  });

  it("refuses a proof on an approve trigger: only a writer approves a board", async () => {
    const { github: fake } = fakeGitHub({
      events: [labeled({ label: { name: "plan: approved" } })],
    });
    const result = await checkLabeler(
      fake,
      ref,
      trigger({ kind: "approve", captain: proof() }),
      ["plan: approved"],
      async () => ({ ...RECORD, label: "plan: approved" }),
    );
    expect(result).toEqual({ refuse: expect.stringContaining("only a writer approves a board") });
  });

  it("refuses every proof a run that passes no reader can read", async () => {
    const { github: fake } = fakeGitHub();
    expect(await checkLabeler(fake, ref, trigger(), ["implement: run"])).toEqual({
      refuse: expect.stringContaining("recorded no proof"),
    });
  });

  it("accepts a plan run's proof too, which still waits for a writer's approval", async () => {
    const { github: fake } = fakeGitHub({
      events: [labeled({ label: { name: "plan: run" } })],
    });
    const result = await checkLabeler(
      fake,
      ref,
      trigger({ kind: "plan", captain: proof() }),
      ["plan: run"],
      async () => ({ ...RECORD, label: "plan: run" }),
    );
    expect(result).toEqual({ by: "alice", labeled: expect.objectContaining({ eventId: EVENT }) });
  });
});

describe("changedUnderProof", () => {
  const ref = { owner: "oxc-project", repo: "oxc-factory" };
  const RUN = "captain-42-run-1";
  const labeled: Labeled = {
    actor: "oxc-factory[bot]",
    bot: true,
    at: "2026-12-04T00:00:00Z",
    eventId: 4242,
  };
  const APP = "oxc-factory[bot]";

  /** A GitHub that answers the issue's comments and events, and nothing else. */
  function fakeGitHub(input: {
    comments?: readonly { body: string; user: string; createdAt: string }[];
    events?: readonly ListedEvent[];
  }) {
    const comments = (input.comments ?? []).map((one, index) => ({
      id: 900 + index,
      body: one.body,
      user: { login: one.user, type: one.user.endsWith("[bot]") ? "Bot" : "User" },
      created_at: one.createdAt,
      updated_at: one.createdAt,
    }));
    const events = input.events ?? [];
    const api = {
      paginate: async (method: unknown) =>
        method === api.rest.issues.listComments ? comments : events,
      rest: { issues: { listEvents: () => undefined, listComments: () => undefined } },
    };
    return api as unknown as Octokit;
  }

  const after = "2026-12-04T01:00:00Z";
  const reply = {
    body: `<!-- oxc-factory:captain run=${RUN} -->\nAnswering: done.`,
    user: APP,
    createdAt: after,
  };

  it("allows nothing when the issue did not change after the label", async () => {
    const github = fakeGitHub({
      comments: [{ body: "earlier", user: "bob", createdAt: "2026-12-03T00:00:00Z" }],
    });
    expect(await changedUnderProof(github, ref, 42, labeled.at, labeled, RUN)).toBeNull();
  });

  it("allows the captain run's own reply after the label, and nothing else", async () => {
    const clean = fakeGitHub({ comments: [reply] });
    expect(await changedUnderProof(clean, ref, 42, after, labeled, RUN)).toBeNull();
    // A person's comment after the label refuses the run.
    const other = fakeGitHub({
      comments: [reply, { body: "me too", user: "bob", createdAt: after }],
    });
    expect(await changedUnderProof(other, ref, 42, after, labeled, RUN)).toContain("comment");
    // A person who copies the captain's marker into their own comment does not pass for it.
    const copied = fakeGitHub({ comments: [{ ...reply, user: "bob" }] });
    expect(await changedUnderProof(copied, ref, 42, after, labeled, RUN)).toContain("comment");
  });

  it("refuses another label or timeline event after the label", async () => {
    const github = fakeGitHub({
      comments: [reply],
      events: [
        {
          id: labeled.eventId,
          event: "labeled",
          created_at: labeled.at,
          actor: { login: APP, type: "Bot" },
        },
        {
          id: 5000,
          event: "labeled",
          created_at: after,
          actor: { login: "bob", type: "User" },
          label: { name: "plan: stop" },
        },
      ],
    });
    expect(await changedUnderProof(github, ref, 42, after, labeled, RUN)).toContain("event");
  });
});
