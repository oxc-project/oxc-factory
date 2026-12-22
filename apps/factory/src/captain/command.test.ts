import { describe, expect, it } from "vite-plus/test";
import type { Octokit } from "../github.ts";
import {
  appLabelEvent,
  captainCommandProblem,
  captainCommentProblem,
  captainProof,
  captainRefusalReason,
  captainRequestText,
  readCaptainRequest,
  type CaptainRefusal,
  type CaptainRequest,
  type ListedComment,
} from "./command.ts";
import { CAPTAIN_COMMAND, sha256Hex } from "./webhook.ts";

const REF = { owner: "oxc-project", repo: "oxc-factory" };
const ON_ISSUE = "https://api.github.com/repos/oxc-project/oxc-factory/issues/7";
const ON_PULL = "https://api.github.com/repos/oxc-project/oxc-factory/pulls/15";

/** The body the delivery brought, and the hash its trigger carries. */
const BODY = `${CAPTAIN_COMMAND} is #7 solved?`;
const BODY_HASH = await sha256Hex(BODY);

function comment(overrides: Partial<ListedComment> = {}): ListedComment {
  return {
    body: BODY,
    issue_url: ON_ISSUE,
    user: { login: "alice", type: "User" },
    ...overrides,
  };
}

function request(overrides: Partial<CaptainRequest> = {}): CaptainRequest {
  return { issue: 7, kind: "issue", comment: 900, bodyHash: BODY_HASH, ...overrides };
}

/** The author's place in the repository's organization, as `github()`'s membership checks see it. */
interface Org {
  /** Whether the author is a member, and whether the membership is public. */
  member?: "public" | "private" | "none";
  /** Whether the token holds the organization's Members permission, so it sees private members. */
  members?: boolean;
  /** The private membership check fails with a server error. */
  error?: boolean;
}

/**
 * A GitHub whose comment read answers `found`, whose review-comment read answers `found` too,
 * whose permission check answers `role`, and whose membership checks answer `org`. It records
 * what it was asked, so a test can show the comment was read by its id and nothing else.
 */
function github(
  found: ListedComment | "deleted" | "error",
  role = "maintain",
  org: Org = {},
): {
  github: Octokit;
  reads: { kind: string; comment: number }[];
  checked: string[];
  orgs: string[];
} {
  const reads: { kind: string; comment: number }[] = [];
  const checked: string[] = [];
  const orgs: string[] = [];
  const read = (kind: string, comment_id: number) => {
    reads.push({ kind, comment: comment_id });
    if (found === "deleted") throw Object.assign(new Error("Not Found"), { status: 404 });
    if (found === "error") throw Object.assign(new Error("Server Error"), { status: 500 });
    return { data: found };
  };
  const status = (code: number, what: string) => {
    if (code === 204) return { status: 204 };
    throw Object.assign(new Error(what), { status: code });
  };
  const member = org.member ?? "none";
  const fake = {
    rest: {
      issues: {
        getComment: async ({ comment_id }: { comment_id: number }) => read("issue", comment_id),
      },
      pulls: {
        getReviewComment: async ({ comment_id }: { comment_id: number }) =>
          read("review", comment_id),
      },
      repos: {
        getCollaboratorPermissionLevel: async ({ username }: { username: string }) => {
          checked.push(username);
          return { data: { role_name: role } };
        },
      },
      orgs: {
        checkMembershipForUser: async ({
          org: name,
          username,
        }: {
          org: string;
          username: string;
        }) => {
          orgs.push(`members ${name} ${username}`);
          if (org.error) return status(500, "Server Error");
          // Without the Members permission GitHub refuses the private check outright.
          if (!org.members) return status(403, "Resource not accessible by integration");
          return status(member === "none" ? 404 : 204, "Not Found");
        },
        checkPublicMembershipForUser: async ({
          org: name,
          username,
        }: {
          org: string;
          username: string;
        }) => {
          orgs.push(`public ${name} ${username}`);
          return status(member === "public" ? 204 : 404, "Not Found");
        },
      },
    },
  };
  return { github: fake as unknown as Octokit, reads, checked, orgs };
}

describe("captainCommentProblem", () => {
  it("accepts a person's mention on the issue it names", async () => {
    expect(await captainCommentProblem(comment(), request())).toBeNull();
    const upper = ` ${CAPTAIN_COMMAND.toUpperCase()} hi`;
    expect(
      await captainCommentProblem(
        comment({ body: upper }),
        request({ bodyHash: await sha256Hex(upper) }),
      ),
    ).toBeNull();
  });

  it("accepts a person's mention in the pull request's review thread", async () => {
    const review = comment({ issue_url: undefined, pull_request_url: ON_PULL });
    expect(await captainCommentProblem(review, request({ kind: "review", issue: 15 }))).toBeNull();
  });

  it("refuses a comment deleted, elsewhere, edited away, or by a bot", async () => {
    expect(await captainCommentProblem(null, request())).toBe("deleted");
    expect(await captainCommentProblem(comment({ issue_url: `${ON_ISSUE}5` }), request())).toBe(
      "other",
    );
    expect(await captainCommentProblem(comment({ issue_url: undefined }), request())).toBe("other");
    const review = comment({ issue_url: undefined, pull_request_url: ON_PULL });
    expect(await captainCommentProblem(review, request({ kind: "review", issue: 7 }))).toBe(
      "other",
    );
    expect(
      await captainCommentProblem(comment({ body: `please ${CAPTAIN_COMMAND} look` }), request()),
    ).toBe("edited");
    expect(await captainCommentProblem(comment({ body: null }), request())).toBe("edited");
    expect(await captainCommentProblem(comment({ user: null }), request())).toBe("author");
    expect(
      await captainCommentProblem(comment({ user: { login: "x[bot]", type: "Bot" } }), request()),
    ).toBe("author");
  });

  it("refuses a body edited after the delivery, though the mention and its author stay", async () => {
    // The delivery brought `BODY`; the comment now says more, and still starts with the mention.
    expect(await captainCommentProblem(comment({ body: `${BODY} and #12?` }), request())).toBe(
      "edited",
    );
    // The body the delivery brought still stands, so a request nobody touched is answered.
    expect(await captainCommentProblem(comment({ body: BODY }), request())).toBeNull();
    // A hash of another body refuses it the other way round too.
    expect(
      await captainCommentProblem(comment(), request({ bodyHash: await sha256Hex("another") })),
    ).toBe("edited");
  });

  it("refuses an edited review-thread comment the same way", async () => {
    const review = (body: string) =>
      comment({ body, issue_url: undefined, pull_request_url: ON_PULL });
    const delivered = request({ kind: "review", issue: 15 });
    expect(await captainCommentProblem(review(BODY), delivered)).toBeNull();
    expect(await captainCommentProblem(review(`${CAPTAIN_COMMAND} close #7`), delivered)).toBe(
      "edited",
    );
  });
});

describe("captainCommandProblem", () => {
  it("accepts a maintainer's mention, reading the comment by its id", async () => {
    const { github: fake, reads, checked } = github(comment());
    expect(await captainCommandProblem(fake, REF, request())).toBeNull();
    expect(reads).toEqual([{ kind: "issue", comment: 900 }]);
    expect(checked).toEqual(["alice"]);
  });

  it("reads a review thread's comment with the review-comment API", async () => {
    const { github: fake, reads } = github(
      comment({ issue_url: undefined, pull_request_url: ON_PULL }),
    );
    expect(
      await captainCommandProblem(fake, REF, request({ kind: "review", issue: 15 })),
    ).toBeNull();
    expect(reads).toEqual([{ kind: "review", comment: 900 }]);
  });

  it("refuses a comment that is gone, edited, elsewhere, or by a bot", async () => {
    expect(await captainCommandProblem(github("deleted").github, REF, request())).toBe("deleted");
    expect(
      await captainCommandProblem(github(comment({ body: "hello" })).github, REF, request()),
    ).toBe("edited");
    // The mention stays its first word, and only the rest of the body changed: still edited.
    expect(
      await captainCommandProblem(
        github(comment({ body: `${CAPTAIN_COMMAND} and #12?` })).github,
        REF,
        request(),
      ),
    ).toBe("edited");
    expect(await captainCommandProblem(github(comment()).github, REF, request({ issue: 8 }))).toBe(
      "other",
    );
    const bot = comment({ user: { login: "x[bot]", type: "Bot" } });
    expect(await captainCommandProblem(github(bot).github, REF, request())).toBe("author");
  });

  it("refuses an author who is neither a maintainer nor a member of the organization", async () => {
    for (const role of ["write", "read", "triage", "none"]) {
      for (const members of [true, false]) {
        const { github: fake, checked } = github(comment(), role, { member: "none", members });
        expect(await captainCommandProblem(fake, REF, request())).toBe("no-maintain");
        expect(checked).toEqual(["alice"]);
      }
    }
    expect(
      await captainCommandProblem(github(comment(), "admin").github, REF, request()),
    ).toBeNull();
  });

  it("accepts a maintainer without asking whether they are a member", async () => {
    const { github: fake, orgs } = github(comment(), "maintain");
    expect(await captainCommandProblem(fake, REF, request())).toBeNull();
    expect(orgs).toEqual([]);
  });

  it("accepts a member of the repository's organization, whatever their role", async () => {
    for (const role of ["write", "read", "none"]) {
      const { github: fake, orgs } = github(comment(), role, { member: "private", members: true });
      expect(await captainCommandProblem(fake, REF, request())).toBeNull();
      expect(orgs).toEqual(["members oxc-project alice"]);
    }
  });

  it("counts a public membership when the token cannot see private members", async () => {
    const pub = github(comment(), "write", { member: "public", members: false });
    expect(await captainCommandProblem(pub.github, REF, request())).toBeNull();
    expect(pub.orgs).toEqual(["members oxc-project alice", "public oxc-project alice"]);

    // A private member is refused until the App holds the Members permission.
    const hidden = github(comment(), "write", { member: "private", members: false });
    expect(await captainCommandProblem(hidden.github, REF, request())).toBe("no-maintain");
  });

  it("throws when the membership cannot be read, so a failed check never counts as yes", async () => {
    await expect(
      captainCommandProblem(github(comment(), "write", { error: true }).github, REF, request()),
    ).rejects.toThrow("Server Error");
  });

  it("throws when the comment cannot be read, so a failed check never counts as yes", async () => {
    await expect(captainCommandProblem(github("error").github, REF, request())).rejects.toThrow(
      "Server Error",
    );
  });
});

describe("captainRefusalReason", () => {
  it("gives each refusal one fixed phrase, which carries no one's words", () => {
    const refusals: CaptainRefusal[] = ["deleted", "other", "edited", "author", "no-maintain"];
    const reasons = refusals.map(captainRefusalReason);
    expect(new Set(reasons).size).toBe(refusals.length);
    for (const reason of reasons) expect(reason).not.toContain("is #7 solved?");
    expect(captainRefusalReason("edited")).toContain("edited after it was delivered");
    expect(captainRefusalReason("no-maintain")).toContain("maintainer");
    expect(captainRefusalReason("no-maintain")).toContain("member of its organization");
  });
});

describe("readCaptainRequest", () => {
  it("returns the comment it read and its author, when the request stands", async () => {
    const { github: fake, reads } = github(comment());
    const read = await readCaptainRequest(fake, REF, request());
    expect(reads).toEqual([{ kind: "issue", comment: 900 }]);
    expect(read).toEqual({ comment: comment(), author: "alice" });
  });

  it("returns why a request does not stand, and reads the comment once", async () => {
    const { github: fake, reads } = github(comment(), "write");
    expect(await readCaptainRequest(fake, REF, request())).toEqual({ problem: "no-maintain" });
    expect(reads).toEqual([{ kind: "issue", comment: 900 }]);
  });

  it("refuses a body edited since the delivery, reading the comment once", async () => {
    const { github: fake, reads } = github(comment({ body: `${BODY} now` }));
    expect(await readCaptainRequest(fake, REF, request())).toEqual({ problem: "edited" });
    expect(reads).toEqual([{ kind: "issue", comment: 900 }]);
  });

  it("refuses an edited review-thread comment, read by its review-comment id", async () => {
    const edited = comment({
      body: `${CAPTAIN_COMMAND} and #12?`,
      issue_url: undefined,
      pull_request_url: ON_PULL,
    });
    const { github: fake, reads } = github(edited);
    expect(await readCaptainRequest(fake, REF, request({ kind: "review", issue: 15 }))).toEqual({
      problem: "edited",
    });
    expect(reads).toEqual([{ kind: "review", comment: 900 }]);
  });
});

describe("captainRequestText", () => {
  it("is the comment's text after the mention", () => {
    expect(captainRequestText(`${CAPTAIN_COMMAND} is #7 solved?`)).toBe("is #7 solved?");
    expect(captainRequestText(`  @Oxc-Captain\n\nlook at #12`)).toBe("look at #12");
    expect(captainRequestText(`${CAPTAIN_COMMAND}`)).toBe("");
    expect(captainRequestText(null)).toBe("");
  });

  it("keeps a mention that is not the first word, since it is the request's own text", () => {
    expect(captainRequestText("why does @oxc-captain answer?")).toBe(
      "why does @oxc-captain answer?",
    );
  });
});

describe("captainProof", () => {
  it("hands on the request, its delivered body's hash, the run and the maintainer", () => {
    const handOff = captainProof({
      repo: "oxc-project/oxc-factory",
      request: request(),
      author: "alice",
      run: "captain-7-abc",
      action: 2,
    });
    expect(handOff.captain).toEqual({
      repo: "oxc-project/oxc-factory",
      request: { issue: 7, kind: "issue", comment: 900, bodyHash: BODY_HASH },
      run: "captain-7-abc",
    });
    // The maintainer the request read live names, never the payload's sender.
    expect(handOff.labeler).toBe("alice");
    expect(handOff.deliveryId).toBe("captain-7-abc-a2");
  });

  it("gives one action of one run one delivery, so a retry starts no second run", () => {
    const proof = (action: number) =>
      captainProof({ repo: "o/r", request: request(), author: "alice", run: "run-1", action });
    expect(proof(0).deliveryId).toBe(proof(0).deliveryId);
    expect(proof(0).deliveryId).not.toBe(proof(1).deliveryId);
    // A plan run id built from it stays inside the Workflow's own cap.
    expect(proof(0).deliveryId.length).toBeLessThan(60);
  });

  it("refuses an action index that is not a whole, non-negative number", () => {
    for (const action of [-1, 1.5, Number.NaN]) {
      expect(() =>
        captainProof({ repo: "o/r", request: request(), author: "alice", run: "run-1", action }),
      ).toThrow("Invalid action index");
    }
  });

  it("keeps the request's kind, so a review-thread request stays one", () => {
    const handOff = captainProof({
      repo: "oxc-project/oxc-factory",
      request: request({ issue: 15, kind: "review", comment: 901 }),
      author: "alice",
      run: "captain-15-abc",
      action: 0,
    });
    expect(handOff.captain.request).toMatchObject({ issue: 15, kind: "review", comment: 901 });
  });
});

describe("appLabelEvent", () => {
  const BOT = "oxc-factory[bot]";

  /** A `labeled` or `unlabeled` event for `label`, as `listEvents` lists it. */
  function event(
    id: number,
    kind: "labeled" | "unlabeled",
    label: string,
    actor = BOT,
  ): { id: number; event: string; label: { name: string }; actor: { login: string } } {
    return { id, event: kind, label: { name: label }, actor: { login: actor } };
  }

  it("finds the App's own label event, and says the label is still on the issue", () => {
    const events = [
      event(1, "labeled", "implement: run", "maintainer"),
      event(2, "unlabeled", "implement: run", "maintainer"),
      event(3, "labeled", "implement: run"),
    ];
    expect(appLabelEvent(events, "implement: run", BOT)).toEqual({ eventId: 3, removed: false });
  });

  it("reads the newest addition, so a label added twice is read at its last event", () => {
    const events = [
      event(1, "labeled", "plan: run"),
      event(2, "unlabeled", "plan: run", "maintainer"),
      event(3, "labeled", "plan: run"),
    ];
    expect(appLabelEvent(events, "plan: run", BOT)).toEqual({ eventId: 3, removed: false });
  });

  it("says the label was removed when an unlabel follows the App's event", () => {
    const events = [
      event(1, "labeled", "implement: run"),
      event(2, "unlabeled", "implement: run", "maintainer"),
    ];
    expect(appLabelEvent(events, "implement: run", BOT)).toEqual({ eventId: 1, removed: true });
  });

  it("is no proof for a person's event, another label, or another bot", () => {
    expect(
      appLabelEvent([event(1, "labeled", "implement: run", "maintainer")], "implement: run", BOT),
    ).toBeNull();
    expect(appLabelEvent([event(1, "labeled", "plan: run")], "implement: run", BOT)).toBeNull();
    expect(
      appLabelEvent([event(1, "labeled", "implement: run", "other[bot]")], "implement: run", BOT),
    ).toBeNull();
    expect(appLabelEvent([], "implement: run", BOT)).toBeNull();
  });

  it("compares the label and the App's login without regard to case or spacing", () => {
    const events = [event(1, "labeled", " Implement: Run ")];
    expect(appLabelEvent(events, "implement: run", "OXC-FACTORY[BOT]")).toEqual({
      eventId: 1,
      removed: false,
    });
  });
});
