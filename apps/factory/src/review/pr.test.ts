import { describe, expect, it } from "vite-plus/test";
import type { Octokit, RepoRef } from "../github.ts";
import { withRebaseTrailer } from "../rebase/marker.ts";
import { MERGE_LABEL } from "../rebase/webhook.ts";
import { loadPullRequest, type RebaseRunReader } from "./pr.ts";
import type { Trigger } from "./webhook.ts";

const REPO: RepoRef = { owner: "oxc-project", repo: "oxc-factory" };
/** The pull request's head commit, whose message the rebased-head refusal reads. */
const HEAD = "c".repeat(40);
const OTHER_HEAD = "d".repeat(40);
/** The rebase run that wrote `HEAD`, and another, for another pull request. */
const RUN = "rebase-15-72d3162e";
const OTHER_RUN = "rebase-16-9c4d5e";
const BOT = "oxc-captain[bot]";

/** What `eligibility()` says of a head the factory rebased and no person has taken over. */
const REFUSED = {
  eligible: false,
  reason: "the factory rebased its conflicts, so a person merges it",
} as const;

/** The pull request as `pulls.get` returns it, reduced to what `loadPullRequest` reads. */
function pullRequest(overrides: Record<string, unknown> = {}) {
  return {
    number: 15,
    state: "open",
    draft: false,
    title: "A change",
    body: "What it does.",
    html_url: "https://github.com/oxc-project/oxc-factory/pull/15",
    user: { login: "alice", type: "User" },
    author_association: "OWNER",
    head: {
      sha: HEAD,
      ref: "alice/change",
      repo: { full_name: "oxc-project/oxc-factory", owner: { login: "oxc-project" } },
    },
    base: { ref: "main", repo: { full_name: "oxc-project/oxc-factory", default_branch: "main" } },
    labels: [] as { name: string }[],
    ...overrides,
  };
}

/** An issue event as `issues.listEvents` returns it, reduced to what `lastLabeled` reads. */
function labeled(label: string, actor: { login: string; type?: string }) {
  return {
    id: 1,
    event: "labeled",
    created_at: "2026-01-02T03:04:05Z",
    label: { name: label },
    actor,
  };
}

/** What one mocked `loadPullRequest` call answers with; see `mockGithub()`. */
interface Mocked {
  /** Overrides for the pull request `pulls.get` returns (`pullRequest()`). */
  pr: Record<string, unknown>;
  /** The head commit's message, as `repos.getCommit` returns it. */
  message: string;
  /** The pull request's label events, as `issues.listEvents` returns them. */
  events: unknown[];
  /** Its commits, as `pulls.listCommits` returns them (the App's own pull requests). */
  commits: unknown[];
  /** Its files, as `pulls.listFiles` returns them. */
  files: unknown[];
  /** Who can push: `hasWriteAccess` answers "write" for these logins, "read" for everyone else. */
  writers: string[];
  /** The comments `issues.getComment` answers, by id; any other id is a 404. */
  comments: Record<number, unknown>;
}

/**
 * An Octokit that answers one pull request from `mocked`, for every read `loadPullRequest`
 * makes: the pull request, its head commit, its files, its label events, its commits, and who
 * can push.
 */
function mockGithub(mocked: Partial<Mocked> = {}) {
  const pr = pullRequest(mocked.pr ?? {});
  const message = mocked.message ?? "A change";
  const events = mocked.events ?? [];
  const commits = mocked.commits ?? [];
  const files = mocked.files ?? [
    { filename: "src/a.ts", status: "modified", additions: 1, deletions: 0 },
  ];
  const writers = new Set(mocked.writers ?? ["alice", "bob"]);
  let getCommitCalls = 0;
  const rest = {
    pulls: {
      get: async () => ({ data: pr }),
      listFiles: async () => ({ data: files }),
      listCommits: async () => ({ data: commits }),
    },
    issues: {
      listEvents: async () => ({ data: events }),
      getComment: async ({ comment_id }: { comment_id: number }) => {
        const comment = mocked.comments?.[comment_id];
        if (!comment) throw Object.assign(new Error("Not Found"), { status: 404 });
        return { data: comment };
      },
    },
    repos: {
      getCommit: async () => {
        getCommitCalls++;
        return { data: { sha: pr.head.sha, commit: { message } } };
      },
      getCollaboratorPermissionLevel: async ({ username }: { username: string }) => ({
        data: { permission: writers.has(username) ? "write" : "read" },
      }),
    },
  };
  const github = {
    rest,
    paginate: async (list: unknown) =>
      list === rest.issues.listEvents ? events : list === rest.pulls.listCommits ? commits : files,
  } as unknown as Octokit;
  return { github, getCommitCalls: () => getCommitCalls };
}

/** The rebase-record reader the workflow injects, stubbed: the runs the factory recorded, by head. */
function reader(records: Record<string, string> = {}): RebaseRunReader {
  return async (headSha) => records[headSha] ?? null;
}

/** The rebase queue's hand-over of the pull request it just rebased (`src/rebase/webhook.ts`). */
const handOver: Trigger = {
  pr: 15,
  kind: "rebase",
  deliveryId: `rebase-${HEAD.slice(0, 12)}-actions-48031726752`,
};

/** The queue's hand-over of a pull request a writer's `/merge` comment entered. */
const commandHandOver: Trigger = { ...handOver, mergeCommand: 901 };

/** A `/merge` comment on pull request 15, as `issues.getComment` returns it. */
function mergeComment(login: string, body = "/merge", type = "User") {
  return {
    body,
    issue_url: "https://api.github.com/repos/oxc-project/oxc-factory/issues/15",
    user: { login, type },
  };
}

/** A push to the pull request's branch. */
const push: Trigger = { pr: 15, kind: "synchronize", deliveryId: "72d3162e-cc78-11e3-81ab" };

/** A maintainer's `/review` comment, by who commented. */
function reviewAs(commenter: string): Trigger {
  return { pr: 15, kind: "command", deliveryId: "72d3162e-cc78-11e3-81ab", commenter };
}

/** Loads the pull request from `mocked`, asserting the run did not skip it. */
async function load(
  mocked: Partial<Mocked> = {},
  trigger: Trigger = push,
  records: Record<string, string> = {},
) {
  const mock = mockGithub(mocked);
  const result = await loadPullRequest(mock.github, REPO, trigger, [BOT], reader(records));
  if (!("pr" in result)) throw new Error(result.skip);
  return { pr: result.pr, headCommits: mock.getCommitCalls() };
}

describe("loadPullRequest", () => {
  it("loads the pull request with its author's eligibility, reading the head commit once", async () => {
    const { pr, headCommits } = await load();
    expect(pr.author).toBe("alice");
    expect(pr.headSha).toBe(HEAD);
    expect(pr.files.map((file) => file.path)).toEqual(["src/a.ts"]);
    expect(pr.eligibility).toEqual({ eligible: true, as: "maintainer" });
    expect(headCommits).toBe(1);
  });

  it("refuses the rebased head the queue hands over, however eligible the author is", async () => {
    const { pr } = await load({ message: withRebaseTrailer("A change", RUN) }, handOver, {
      [HEAD]: RUN,
    });
    expect(pr.eligibility).toEqual(REFUSED);
  });

  it("does not refuse a person's commit that carries the trailer", async () => {
    const message = withRebaseTrailer("A change", RUN);
    // No run is recorded for this head at all.
    expect((await load({ message }, push, {})).pr.eligibility).toEqual({
      eligible: true,
      as: "maintainer",
    });
    // The record names another head: someone pushed since, moving the head off the rebase.
    expect((await load({ message }, push, { [OTHER_HEAD]: RUN })).pr.eligibility).toEqual({
      eligible: true,
      as: "maintainer",
    });
    // The record for this head names another run than the trailer does.
    expect((await load({ message }, push, { [HEAD]: OTHER_RUN })).pr.eligibility).toEqual({
      eligible: true,
      as: "maintainer",
    });
  });

  it("does not refuse a head whose message carries no trailer, whatever is recorded for it", async () => {
    const { pr } = await load({ message: "A change" }, push, { [HEAD]: RUN });
    expect(pr.eligibility).toEqual({ eligible: true, as: "maintainer" });
  });

  it("lifts the refusal for a writer's merge label, whose adder the label events name", async () => {
    const { pr } = await load(
      {
        message: withRebaseTrailer("A change", RUN),
        pr: { labels: [{ name: MERGE_LABEL }] },
        events: [labeled(MERGE_LABEL, { login: "bob", type: "User" })],
      },
      handOver,
      { [HEAD]: RUN },
    );
    expect(pr.eligibility).toEqual({ eligible: true, as: "maintainer" });
  });

  it("does not lift it for a label someone who cannot push added, a bot added, or none the events name", async () => {
    const labeledBy = (adder: { login: string; type?: string } | null, writers: string[]) => ({
      message: withRebaseTrailer("A change", RUN),
      pr: { labels: [{ name: MERGE_LABEL }] },
      writers,
      events: adder ? [labeled(MERGE_LABEL, adder)] : [],
    });
    // bob has only triage access: labeling is not a merge instruction of a writer's.
    expect(
      (await load(labeledBy({ login: "bob", type: "User" }, ["alice"]), handOver, { [HEAD]: RUN }))
        .pr.eligibility,
    ).toEqual(REFUSED);
    // A bot's label is not a person's instruction.
    expect(
      (
        await load(labeledBy({ login: "app[bot]", type: "Bot" }, ["alice", "bob"]), handOver, {
          [HEAD]: RUN,
        })
      ).pr.eligibility,
    ).toEqual(REFUSED);
    // The events show no adder (GitHub's events can lag its labels).
    expect(
      (await load(labeledBy(null, ["alice", "bob"]), handOver, { [HEAD]: RUN })).pr.eligibility,
    ).toEqual(REFUSED);
    // A label the pull request no longer has lifts nothing, whoever added it.
    expect(
      (
        await load(
          {
            message: withRebaseTrailer("A change", RUN),
            events: [labeled(MERGE_LABEL, { login: "bob", type: "User" })],
          },
          handOver,
          { [HEAD]: RUN },
        )
      ).pr.eligibility,
    ).toEqual(REFUSED);
  });

  it("lifts the refusal for the writer's /merge comment the queue entry came from", async () => {
    const mocked = (comment: unknown, extra: Partial<Mocked> = {}) => ({
      message: withRebaseTrailer("A change", RUN),
      comments: comment ? { 901: comment } : {},
      ...extra,
    });
    const records = { [HEAD]: RUN };
    const eligibility = async (m: Partial<Mocked>, trigger: Trigger = commandHandOver) =>
      (await load(m, trigger, records)).pr.eligibility;
    expect(await eligibility(mocked(mergeComment("bob")))).toEqual({
      eligible: true,
      as: "maintainer",
    });
    // Deleted, edited, by someone who cannot push, or by a bot: the refusal stands.
    expect(await eligibility(mocked(null))).toEqual(REFUSED);
    expect(await eligibility(mocked(mergeComment("bob", "/merge later")))).toEqual(REFUSED);
    expect(await eligibility(mocked(mergeComment("bob"), { writers: ["alice"] }))).toEqual(REFUSED);
    expect(await eligibility(mocked(mergeComment("app[bot]", "/merge", "Bot")))).toEqual(REFUSED);
    // A hand-over that names no comment reads none, however many `/merge` comments there are.
    expect(await eligibility(mocked(mergeComment("bob")), handOver)).toEqual(REFUSED);
    // The comment is the instruction, whatever labels the pull request has: the merge checks
    // watch it, not the label.
    expect(
      await eligibility(
        mocked(null, {
          pr: { labels: [{ name: MERGE_LABEL }] },
          events: [labeled(MERGE_LABEL, { login: "bob", type: "User" })],
        }),
      ),
    ).toEqual(REFUSED);
  });

  it("lifts the refusal for the author's own /review, and for no one else's", async () => {
    const mocked = { message: withRebaseTrailer("A change", RUN) };
    const records = { [HEAD]: RUN };
    expect((await load(mocked, reviewAs("alice"), records)).pr.eligibility).toEqual({
      eligible: true,
      as: "maintainer",
    });
    expect((await load(mocked, reviewAs("bob"), records)).pr.eligibility).toEqual(REFUSED);
  });

  it("refuses a rebased head of the factory's own pull request too", async () => {
    const { pr } = await load(
      {
        message: withRebaseTrailer("Triage fix", RUN),
        pr: {
          user: { login: BOT, type: "Bot" },
          head: {
            sha: HEAD,
            ref: "factory/triage-7",
            repo: { full_name: "oxc-project/oxc-factory", owner: { login: "oxc-project" } },
          },
        },
        commits: [{ author: { login: BOT } }],
      },
      handOver,
      { [HEAD]: RUN },
    );
    expect(pr.eligibility).toEqual(REFUSED);
  });
});

describe("the App's own pull requests", () => {
  /** A pull request the App opened from `ref` in this repository, all its commits its own. */
  const app = (ref: string): Partial<Mocked> => ({
    pr: {
      user: { login: BOT, type: "Bot" },
      head: {
        sha: HEAD,
        ref,
        repo: { full_name: "oxc-project/oxc-factory", owner: { login: "oxc-project" } },
      },
    },
    commits: [{ author: { login: BOT } }],
  });

  it("refuses triage's old fix branch, which the factory no longer opens", async () => {
    const { pr } = await load(app("factory/triage-42"));
    expect(pr.eligibility).toEqual({
      eligible: false,
      reason: "the factory opened it, but not as a planned task",
    });
  });

  it("takes a build branch's pull request as its planned task", async () => {
    const { pr } = await load(app("factory/build-137-t05"));
    expect(pr.eligibility).toEqual({
      eligible: true,
      as: "planned-task",
      issue: 137,
      task: "t05",
    });
  });

  it("refuses a build branch someone else pushed to", async () => {
    const mocked = { ...app("factory/build-137-t05"), commits: [{ author: { login: "alice" } }] };
    const { pr } = await load(mocked);
    expect(pr.eligibility).toEqual({
      eligible: false,
      reason: "someone else pushed commits to this planned task",
    });
  });

  it("takes bump-deps' pull request as the factory's own, which no review merges yet", async () => {
    // Loaded, not skipped: the review runs on it, and the merge decision refuses it
    // (`mergeDecision()` in `report.ts`).
    const { pr } = await load(app("factory/bump-deps"));
    expect(pr.eligibility).toEqual({ eligible: true, as: "bump-deps" });
  });

  it("refuses a bump-deps pull request someone else pushed commits to, still reviewing it", async () => {
    const mocked = {
      ...app("factory/bump-deps"),
      commits: [{ author: { login: "alice" } }, { author: { login: BOT } }],
    };
    const { pr } = await load(mocked);
    expect(pr.eligibility).toEqual({
      eligible: false,
      reason: "someone else pushed commits to this weekly upgrade's pull request",
    });
  });

  it("leaves a bump-deps branch the App did not open to its author", async () => {
    const own = app("factory/bump-deps");
    const { pr } = await load({
      ...own,
      pr: { ...own.pr, user: { login: "alice", type: "User" } },
    });
    expect(pr.eligibility).toEqual({ eligible: true, as: "maintainer" });
  });
});

describe("the App's own pull requests after a switch of Apps", () => {
  /** The App the deployment acts as after the switch, and the former App. */
  const CURRENT = "oxc-factory[bot]";
  const FORMER = "old-factory[bot]";
  /** A build pull request `opener` opened, with commits by `authors`. */
  const build = (opener: string, authors: string[]): Partial<Mocked> => ({
    pr: {
      user: { login: opener, type: "Bot" },
      head: {
        sha: HEAD,
        ref: "factory/build-137-t05",
        repo: { full_name: "oxc-project/oxc-factory", owner: { login: "oxc-project" } },
      },
    },
    commits: authors.map((login) => ({ author: { login } })),
  });
  /** Loads the pull request with the deployment's own logins `own`. */
  async function loadAs(own: readonly [string, ...string[]], mocked: Partial<Mocked>) {
    const result = await loadPullRequest(mockGithub(mocked).github, REPO, push, own, reader());
    if (!("pr" in result)) throw new Error(result.skip);
    return result.pr;
  }

  it("leaves a former App's build pull request to a person when only the current App counts", async () => {
    // What a switch does today: the former App is any other author, who cannot push.
    const pr = await loadAs([CURRENT], build(FORMER, [FORMER]));
    expect(pr.ownPullRequest).toBe(false);
    expect(pr.eligibility).toEqual({
      eligible: false,
      reason: "its author cannot push to the repository, so a maintainer merges it",
    });
  });

  it("takes a former App's build pull request as its planned task, fixed by either App", async () => {
    const pr = await loadAs([CURRENT, FORMER], build(FORMER, [FORMER, CURRENT]));
    expect(pr.ownPullRequest).toBe(true);
    expect(pr.eligibility).toEqual({
      eligible: true,
      as: "planned-task",
      issue: 137,
      task: "t05",
    });
  });

  it("still refuses a commit of a bot the deployment does not name", async () => {
    const pr = await loadAs([CURRENT, FORMER], build(FORMER, [FORMER, "renovate[bot]"]));
    expect(pr.eligibility).toEqual({
      eligible: false,
      reason: "someone else pushed commits to this planned task",
    });
  });

  it("does not take another bot's pull request as the factory's", async () => {
    const pr = await loadAs([CURRENT, FORMER], build("renovate[bot]", ["renovate[bot]"]));
    expect(pr.ownPullRequest).toBe(false);
  });
});
