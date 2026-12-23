import { describe, expect, it } from "vite-plus/test";
import {
  branchState,
  choosePullRequest,
  describeChanges,
  fileMode,
  baseMergeCandidates,
  factoryPullRequest,
  foreignCommits,
  isContentFreeMerge,
  forceBranch,
  isLinkFileChange,
  isUnsupportedModeError,
  NO_REF,
  openOrUpdatePullRequest,
  policyViolations,
  refUpdate,
  refusedRestoreOutcome,
  restoreBranch,
  restorePlan,
  type RestoreOutcome,
  treeEntries,
  unsupportedPaths,
  withoutMerged,
} from "./changes.ts";
import type { FileChange, Octokit } from "./github.ts";
import { NO_POLICY } from "./policy.ts";
import { bumpDepsForbidden } from "./protected.ts";

const files: FileChange[] = [
  { path: "package.json", contentBase64: "e30K", mode: "100644" },
  { path: "scripts/run.sh", contentBase64: "ZWNobwo=", mode: "100755" },
  { path: "link", contentBase64: "dGFyZ2V0", mode: "120000" },
  { path: ".agents/skills/bump-deps/SKILL.md", contentBase64: null, mode: "100644" },
  { path: "old.sh", contentBase64: null, mode: "100755" },
];

describe("change pipeline", () => {
  it("keeps files, executables and symbolic links, and refuses submodules", () => {
    const entry = { path: "x", oldMode: null, blob: "a".repeat(40) };
    expect(fileMode({ ...entry, newMode: "100755" })).toBe("100755");
    expect(fileMode({ ...entry, newMode: "120000" })).toBe("120000");
    expect(() => fileMode({ ...entry, newMode: "160000" })).toThrow(/mode 160000/);
  });

  it("gives a deleted path the mode it had, and refuses deleting or replacing a submodule", () => {
    const deleted = { path: "x", newMode: null, blob: null };
    expect(fileMode({ ...deleted, oldMode: "100644" })).toBe("100644");
    expect(fileMode({ ...deleted, oldMode: "120000" })).toBe("120000");
    expect(() => fileMode({ ...deleted, oldMode: "160000" })).toThrow(/mode 160000/);
    expect(() =>
      fileMode({ path: "x", oldMode: "160000", newMode: "100644", blob: "a".repeat(40) }),
    ).toThrow(/mode 160000/);
  });

  it("lists the paths fileMode refuses, so verify can discard them first", () => {
    const blob = "a".repeat(40);
    const entries = [
      { path: "src/a.ts", oldMode: "100644", newMode: "100644", blob },
      { path: "vendor/lib", oldMode: null, newMode: "160000", blob },
      { path: "old-sub", oldMode: "160000", newMode: null, blob: null },
      { path: "link", oldMode: "100644", newMode: "120000", blob },
    ];
    expect(unsupportedPaths(entries)).toEqual(["vendor/lib", "old-sub"]);
    for (const entry of entries) {
      const refused = unsupportedPaths([entry]).length > 0;
      if (refused) expect(() => fileMode(entry)).toThrow();
      else expect(() => fileMode(entry)).not.toThrow();
    }
  });

  it("tells its refusal from other errors, after a trip over RPC", () => {
    let refusal: unknown;
    try {
      fileMode({ path: "x", oldMode: null, newMode: "160000", blob: "a".repeat(40) });
    } catch (error) {
      refusal = error;
    }
    expect(isUnsupportedModeError(refusal)).toBe(true);
    expect(isUnsupportedModeError(new Error((refusal as Error).message))).toBe(true);
    expect(isUnsupportedModeError(new Error("Sandbox is not running"))).toBe(false);
  });

  it("writes each file's mode and deletes with a null sha", () => {
    const blobs = new Map([
      ["package.json", "1"],
      ["scripts/run.sh", "2"],
      ["link", "3"],
    ]);
    expect(treeEntries(files, blobs)).toEqual([
      { path: "package.json", mode: "100644", type: "blob", sha: "1" },
      { path: "scripts/run.sh", mode: "100755", type: "blob", sha: "2" },
      { path: "link", mode: "120000", type: "blob", sha: "3" },
      { path: ".agents/skills/bump-deps/SKILL.md", mode: "100644", type: "blob", sha: null },
      { path: "old.sh", mode: "100755", type: "blob", sha: null },
    ]);
    expect(() => treeEntries(files, new Map())).toThrow(/No blob/);
  });

  it("lists the paths a policy rejects, deletions included", () => {
    expect(policyViolations(files, bumpDepsForbidden(NO_POLICY))).toEqual([
      "D .agents/skills/bump-deps/SKILL.md",
    ]);
    expect(policyViolations(files.slice(0, 3), bumpDepsForbidden(NO_POLICY))).toEqual([]);
  });

  it("checks a policy glob's parents only for symbolic links", () => {
    // `link` is a symbolic link, which could stand in for a directory holding `link/src/`.
    const policy = { ...NO_POLICY, bump_deps_forbidden: ["*/src/"] };
    expect(policyViolations(files.slice(0, 3), bumpDepsForbidden(policy))).toEqual(["link"]);
  });

  it("counts a symbolic link replaced by a file as a link change", () => {
    const policy = { ...NO_POLICY, bump_deps_forbidden: ["*/src/"] };
    const replaced: FileChange = { path: "app", contentBase64: "", mode: "100644", wasLink: true };
    expect(isLinkFileChange(replaced)).toBe(true);
    expect(policyViolations([replaced], bumpDepsForbidden(policy))).toEqual(["app"]);
    const { wasLink: _, ...plain } = replaced;
    expect(isLinkFileChange(plain)).toBe(false);
    expect(policyViolations([plain], bumpDepsForbidden(policy))).toEqual([]);
  });

  it("describes changes for the log", () => {
    expect(describeChanges(files)).toEqual([
      "package.json",
      "scripts/run.sh (100755)",
      "link (120000)",
      "D .agents/skills/bump-deps/SKILL.md",
      "D old.sh",
    ]);
  });

  it("finds the commits on a branch that the App did not make", () => {
    const bot = "factory[bot]";
    const signed = { verification: { verified: true } };
    const mine = {
      sha: "a",
      author: { login: bot },
      committer: { login: "web-flow" },
      commit: signed,
    };
    expect(foreignCommits([mine], 1, [bot])).toEqual([]);
    expect(
      foreignCommits(
        [
          mine,
          { ...mine, sha: "b", author: { login: "someone" } },
          { ...mine, sha: "c", author: null },
          // Amended or rebased by someone else, who kept the App as the author.
          { ...mine, sha: "d", committer: { login: "someone" } },
          { ...mine, sha: "e", commit: { verification: { verified: false } } },
          { ...mine, sha: "f", commit: {} },
        ],
        6,
        [bot],
      ),
    ).toEqual(["b", "c", "d", "e", "f"]);
    // Commits GitHub did not list are never assumed to be the App's.
    expect(foreignCommits([mine], 300, [bot])).toEqual(["299 commits not listed"]);
  });

  it("counts a former App's commits as the App's only while the deployment names it", () => {
    const signed = { verification: { verified: true } };
    const commit = (sha: string, login: string) => ({
      sha,
      author: { login },
      committer: { login: "web-flow" },
      commit: signed,
    });
    const branch = [commit("a", "old-factory[bot]"), commit("b", "factory[bot]")];
    // What a switch does today: the former App's commit is someone else's, so the branch is held.
    expect(foreignCommits(branch, 2, ["factory[bot]"])).toEqual(["a"]);
    expect(foreignCommits(branch, 2, ["factory[bot]", "old-factory[bot]"])).toEqual([]);
    const other = [...branch, commit("c", "renovate[bot]")];
    expect(foreignCommits(other, 3, ["factory[bot]", "old-factory[bot]"])).toEqual(["c"]);
  });

  it("tolerates a configured formatter bot's commits, but not a person's", () => {
    const bot = "factory[bot]";
    const formatter = "autofix-ci[bot]";
    const commit = (sha: string, login: string, committer = "web-flow", verified = true) => ({
      sha,
      author: { login },
      committer: { login: committer },
      commit: { verification: { verified } },
    });
    const mine = commit("a", bot);
    const formatted = commit("b", formatter);
    const person = commit("c", "maintainer", "maintainer", false);
    // Forged as the formatter's, but committed by the person: still theirs.
    const forged = commit("d", formatter, "maintainer", false);
    expect(foreignCommits([mine, formatted], 2, [bot], [formatter])).toEqual([]);
    expect(foreignCommits([mine, person], 2, [bot], [formatter])).toEqual(["c"]);
    expect(foreignCommits([mine, forged], 2, [bot], [formatter])).toEqual(["d"]);
    // Without the config, the formatter bot is as foreign as anyone else.
    expect(foreignCommits([mine, formatted], 2, [bot])).toEqual(["b"]);
  });

  it("does not count a merge of the default branch that GitHub made with nothing of its own", () => {
    const bot = "factory[bot]";
    const mine = {
      sha: "a",
      author: { login: bot },
      committer: { login: "web-flow" },
      commit: { verification: { verified: true } },
    };
    // "Update branch": the branch's tip and a commit on the default branch.
    const update = {
      ...mine,
      sha: "m",
      author: { login: "maintainer" },
      parents: [{ sha: "a" }, { sha: "main" }],
    };
    expect(baseMergeCandidates([mine, update])).toEqual([["m", "a", "main"]]);
    expect(foreignCommits([mine, update], 2, [bot], [], new Set(["m"]))).toEqual([]);
    // Not proven content-free: the conflict editor makes the same commit.
    expect(foreignCommits([mine, update], 2, [bot])).toEqual(["m"]);
    // A merge of another branch, one made outside GitHub, or an octopus merge still counts.
    const others = [
      mine,
      { ...mine, sha: "x", author: { login: "someone" } },
      { ...update, sha: "n", parents: [{ sha: "a" }, { sha: "x" }] },
      { ...update, sha: "o", committer: { login: "maintainer" } },
      { ...update, sha: "p", commit: { verification: { verified: false } } },
      { ...update, sha: "q", parents: [{ sha: "a" }, { sha: "main" }, { sha: "dev" }] },
    ];
    expect(baseMergeCandidates(others)).toEqual([]);
    expect(foreignCommits(others, 6, [bot], [], new Set(["n", "o", "p", "q"]))).toEqual([
      "x",
      "n",
      "o",
      "p",
      "q",
    ]);
  });

  it("proves a merge content-free only when it takes each path from the side that changed it", () => {
    const set = (...paths: string[]) => new Set(paths);
    // The branch changed a, the default branch b; the merge differs from ours at b, theirs at a.
    const clean = { ours: set("a"), theirs: set("b"), fromOurs: set("b"), fromTheirs: set("a") };
    expect(isContentFreeMerge(clean)).toBe(true);
    // The default branch had already taken the branch's change: nothing differs from theirs.
    expect(isContentFreeMerge({ ...clean, fromTheirs: set() })).toBe(true);
    // A resolution that edits a path neither side changed, or keeps ours where theirs changed.
    expect(isContentFreeMerge({ ...clean, fromOurs: set("b", "c") })).toBe(false);
    expect(isContentFreeMerge({ ...clean, fromTheirs: set("a", "b") })).toBe(false);
    // Both sides changed a: an automatic merge's content cannot be told from an edit.
    expect(isContentFreeMerge({ ...clean, theirs: set("a", "b") })).toBe(false);
    // A list GitHub may have cut short.
    expect(isContentFreeMerge({ ...clean, fromOurs: null })).toBe(false);
  });

  describe("branchState", () => {
    const repo = { owner: "o", repo: "r" };
    const options = {
      branch: "factory/triage-1",
      base: "main",
      ownLogins: ["factory[bot]"] as const,
    };
    const notFound = () => Promise.reject(Object.assign(new Error("Not Found"), { status: 404 }));
    // Only the calls branchState makes; anything else fails the test.
    const github = (
      getRef: () => Promise<unknown>,
      compare: (args: { basehead: string }) => Promise<unknown>,
      list: () => Promise<unknown> = () => Promise.reject(new Error("pulls.list called")),
    ) =>
      ({
        rest: { git: { getRef }, repos: { compareCommitsWithBasehead: compare }, pulls: { list } },
      }) as unknown as Octokit;

    it("tolerates a configured formatter bot's commit, but not a person's", async () => {
      const formatter = "autofix-ci[bot]";
      const formatted = "e".repeat(40);
      const person = "f".repeat(40);
      const commit = (sha: string, login: string, committer: string, verified: boolean) => ({
        sha,
        author: { login },
        committer: { login: committer },
        commit: { verification: { verified } },
      });
      const getRef = () => Promise.resolve({ data: { object: { sha: formatted } } });
      const compare = (commits: unknown[]) => () =>
        Promise.resolve({ data: { commits, total_commits: commits.length } });
      const none = () => Promise.resolve({ data: [] });
      const withBot = { ...options, formatterBots: [formatter] };
      expect(
        await branchState(
          github(getRef, compare([commit(formatted, formatter, "web-flow", true)]), none),
          repo,
          withBot,
        ),
      ).toEqual({ tip: formatted, foreign: [] });
      expect(
        await branchState(
          github(getRef, compare([commit(person, "maintainer", "maintainer", false)]), none),
          repo,
          withBot,
        ),
      ).toEqual({ tip: formatted, foreign: [person] });
    });

    it("finds no commits on a branch that does not exist", async () => {
      const compare = () => Promise.reject(new Error("compare called"));
      expect(await branchState(github(notFound, compare), repo, options)).toEqual({
        tip: null,
        foreign: [],
      });
    });

    it("counts a branch with no history in common with the base as foreign", async () => {
      const tip = "c".repeat(40);
      const getRef = () => Promise.resolve({ data: { object: { sha: tip } } });
      expect(await branchState(github(getRef, notFound), repo, options)).toEqual({
        tip,
        foreign: [`${tip} (no history in common with main)`],
      });
    });

    it("counts an Update branch merge only when its compares prove it content-free", async () => {
      const [mine, merge] = ["a", "m"].map((c) => c.repeat(40));
      const getRef = () => Promise.resolve({ data: { object: { sha: merge } } });
      const commits = [
        {
          sha: mine,
          author: { login: options.ownLogins[0] },
          committer: { login: "web-flow" },
          commit: { verification: { verified: true } },
        },
        {
          sha: merge,
          author: { login: "maintainer" },
          committer: { login: "web-flow" },
          commit: { verification: { verified: true } },
          parents: [{ sha: mine }, { sha: "main" }],
        },
      ];
      // What each compare changed; `main...merge` also lists the branch's commits.
      const files = (resolution: string[]): Record<string, string[]> => ({
        [`main...${mine}`]: ["package.json"],
        [`${mine}...main`]: ["README.md"],
        [`${mine}...${merge}`]: ["README.md"],
        [`main...${merge}`]: resolution,
      });
      const compare =
        (paths: Record<string, string[]>) =>
        ({ basehead }: { basehead: string }) =>
          Promise.resolve({
            data: {
              commits,
              total_commits: 2,
              files: (paths[basehead] ?? []).map((filename) => ({ filename })),
            },
          });
      expect(
        await branchState(github(getRef, compare(files(["package.json"]))), repo, options),
      ).toEqual({ tip: merge, foreign: [] });
      // The resolution also changed src/index.ts, which neither side did.
      const none = () => Promise.resolve({ data: [] });
      expect(
        await branchState(
          github(getRef, compare(files(["package.json", "src/index.ts"])), none),
          repo,
          options,
        ),
      ).toEqual({ tip: merge, foreign: [merge] });
    });

    describe("after a squash merge, branch kept", () => {
      const [merged, fixup, later] = ["a", "b", "d"].map((c) => c.repeat(40));
      const person = (sha: string) => ({
        sha,
        author: { login: "maintainer" },
        committer: { login: "maintainer" },
        commit: { verification: { verified: false } },
      });
      const getRef = (tip: string) => () => Promise.resolve({ data: { object: { sha: tip } } });
      // `main...tip` holds every commit of the branch; `merged...tip` only the later ones.
      const compare = ({ basehead }: { basehead: string }) =>
        Promise.resolve({
          data: basehead.startsWith("main...")
            ? { commits: [person(fixup), person(later)], total_commits: 2 }
            : { commits: [person(later)], total_commits: 1 },
        });
      const list = () =>
        Promise.resolve({
          data: [
            { merged_at: null, head: { sha: later } },
            { merged_at: "2026-12-01T00:00:00Z", head: { sha: fixup } },
          ],
        });

      it("drops the commits the merged pull request took", async () => {
        expect(await branchState(github(getRef(fixup), compare, list), repo, options)).toEqual({
          tip: fixup,
          foreign: [],
        });
      });

      it("keeps the commits pushed after the merge", async () => {
        expect(await branchState(github(getRef(later), compare, list), repo, options)).toEqual({
          tip: later,
          foreign: [later],
        });
      });

      it("keeps every commit when the merged head is gone", async () => {
        const gone = ({ basehead }: { basehead: string }) =>
          basehead.startsWith("main...") ? compare({ basehead }) : notFound();
        expect(await branchState(github(getRef(later), gone, list), repo, options)).toEqual({
          tip: later,
          foreign: [fixup, later],
        });
      });

      it("drops unlisted commits when the branch is the merged head", async () => {
        const long = () =>
          Promise.resolve({ data: { commits: [person(fixup)], total_commits: 150 } });
        expect(await branchState(github(getRef(fixup), long, list), repo, options)).toEqual({
          tip: fixup,
          foreign: [],
        });
      });

      it("keeps every commit when nothing from the branch merged", async () => {
        const none = () => Promise.resolve({ data: [{ merged_at: null, head: { sha: fixup } }] });
        expect(await branchState(github(getRef(later), compare, none), repo, options)).toEqual({
          tip: later,
          foreign: [fixup, later],
        });
      });
    });
  });

  it("drops only merged commits, and nothing when the list since the merge is partial", () => {
    const bot = "factory[bot]";
    const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40));
    const person = (sha: string) => ({
      sha,
      author: { login: "maintainer" },
      committer: { login: "maintainer" },
      commit: {},
    });
    const app = {
      sha: c,
      author: { login: bot },
      committer: { login: "web-flow" },
      commit: { verification: { verified: true } },
    };
    expect(withoutMerged([a, b], [person(b)], 1, [bot])).toEqual([b]);
    expect(withoutMerged([a, b], [person(b)], 2, [bot])).toEqual([a, b]);
    // Commits beyond the first listing: those since the merge stay unless the App made them,
    // and the rest went in with the merge.
    const unlisted = [a, "3 commits not listed"];
    expect(withoutMerged(unlisted, [person(b), app], 2, [bot])).toEqual([b]);
    expect(withoutMerged(unlisted, [], 0, [bot])).toEqual([]);
  });
});

describe("choosePullRequest", () => {
  const bot = "oxc-factory[bot]";
  const pull = (number: number, login: string | null) => ({
    number,
    user: login === null ? null : { login },
  });

  it("picks the App's own open pull request", () => {
    expect(choosePullRequest([pull(1, bot)], [bot])).toEqual({ kind: "ours", pull: pull(1, bot) });
  });

  it("finds none when nothing is open", () => {
    expect(choosePullRequest([], [bot])).toEqual({ kind: "none" });
  });

  it("refuses someone else's pull request", () => {
    expect(choosePullRequest([pull(2, "octocat")], [bot])).toEqual({
      kind: "theirs",
      pull: pull(2, "octocat"),
    });
  });

  it("refuses when someone else's is open beside the App's, in either order", () => {
    // pulls.list sorts newest first, so a person's pull request can come before the App's.
    for (const open of [
      [pull(3, "octocat"), pull(1, bot)],
      [pull(1, bot), pull(3, "octocat")],
    ]) {
      expect(choosePullRequest(open, [bot])).toEqual({ kind: "theirs", pull: pull(3, "octocat") });
    }
  });

  it("counts a pull request from a deleted account as someone else's", () => {
    expect(choosePullRequest([pull(4, null)], [bot]).kind).toBe("theirs");
  });

  it("takes a former App's pull request as the App's only while the deployment names it", () => {
    const former = pull(7, "old-factory[bot]");
    expect(choosePullRequest([former], [bot]).kind).toBe("theirs");
    expect(choosePullRequest([former], [bot, "old-factory[bot]"])).toEqual({
      kind: "ours",
      pull: former,
    });
    expect(choosePullRequest([pull(8, "renovate[bot]")], [bot, "old-factory[bot]"]).kind).toBe(
      "theirs",
    );
  });

  it("does not match the App's login by prefix or case", () => {
    expect(choosePullRequest([pull(5, "oxc-factory")], [bot]).kind).toBe("theirs");
    expect(choosePullRequest([pull(6, "OXC-factory[bot]")], [bot]).kind).toBe("theirs");
  });

  it("tells the factory's own pull requests from people's, as a status comment needs", () => {
    // The same check `choosePullRequest()` makes, for one pull request: only the App's get a
    // status comment (Q9 a), a former App's included, and a deleted account's never does.
    expect(factoryPullRequest(pull(1, bot), [bot])).toBe(true);
    expect(factoryPullRequest(pull(7, "old-factory[bot]"), [bot, "old-factory[bot]"])).toBe(true);
    expect(factoryPullRequest(pull(2, "octocat"), [bot])).toBe(false);
    expect(factoryPullRequest(pull(3, null), [bot])).toBe(false);
  });
});

describe("restorePlan", () => {
  const app = "a".repeat(40);
  const prior = "b".repeat(40);
  const pushed = "c".repeat(40);

  it("moves the branch back to the tip it had", () => {
    expect(restorePlan(app, { from: prior, to: app })).toEqual({ kind: "update", sha: prior });
  });

  it("deletes a branch the move created", () => {
    expect(restorePlan(app, { from: null, to: app })).toEqual({ kind: "delete" });
  });

  it("leaves a branch someone pushed to since, whether or not the move created it", () => {
    for (const from of [prior, null]) {
      expect(restorePlan(pushed, { from, to: app })).toEqual({ kind: "leave", reason: "moved" });
    }
  });

  it("leaves a branch someone deleted since", () => {
    expect(restorePlan(null, { from: prior, to: app })).toEqual({ kind: "leave", reason: "gone" });
  });

  it("leaves a branch the move did not change", () => {
    expect(restorePlan(app, { from: app, to: app })).toEqual({
      kind: "leave",
      reason: "unchanged",
    });
  });
});

describe("openOrUpdatePullRequest", () => {
  const bot = "oxc-factory[bot]";
  const ref = { owner: "o", repo: "r" };
  const move = { from: "b".repeat(40), to: "a".repeat(40) };
  const theirs = { number: 7, user: { login: "octocat" }, html_url: "https://x/7" };
  /** A GitHub whose `pulls.list` answers each call with the next list; other calls fail. */
  const github = (...lists: unknown[][]) =>
    ({
      rest: { pulls: { list: async () => ({ data: lists.shift() ?? [] }) } },
    }) as unknown as Octokit;
  const run = (gh: Octokit, restoreHead: () => Promise<RestoreOutcome>) => {
    const calls: string[] = [];
    const outcome = openOrUpdatePullRequest(gh, ref, {
      head: "factory/bump-deps",
      base: "main",
      title: "t",
      body: "b",
      ownLogins: [bot],
      moveHead: async () => (calls.push("move"), move),
      restoreHead: async (m) => (calls.push(`restore ${m.from}`), restoreHead()),
    });
    return { calls, outcome };
  };

  it("refuses before moving when someone else's pull request is open", async () => {
    const { calls, outcome } = run(github([theirs]), async () => "restored");
    expect(await outcome).toEqual({ status: "human-pr", url: theirs.html_url });
    expect(calls).toEqual([]);
  });

  it("moves the branch back when someone else's pull request appears during the move", async () => {
    const { calls, outcome } = run(github([], [theirs]), async () => "restored");
    expect(await outcome).toEqual({
      status: "human-pr",
      url: theirs.html_url,
      restore: "restored",
    });
    expect(calls).toEqual(["move", `restore ${move.from}`]);
  });

  it("reports a failed restore instead of throwing", async () => {
    const { outcome } = run(github([], [theirs]), async () => {
      throw new Error("boom");
    });
    expect(await outcome).toEqual({
      status: "human-pr",
      url: theirs.html_url,
      restore: "failed: boom",
    });
  });

  it("moves the branch back before rethrowing an error after the move", async () => {
    // The second pulls.list fails, as a transient error would.
    const gh = {
      rest: {
        pulls: {
          list: async () => {
            if (listed++ > 0) throw new Error("502");
            return { data: [] };
          },
        },
      },
    } as unknown as Octokit;
    let listed = 0;
    const { calls, outcome } = run(gh, async () => {
      throw new Error("restore failed too");
    });
    await expect(outcome).rejects.toThrow("502");
    expect(calls).toEqual(["move", `restore ${move.from}`]);
  });
});

describe("branch compare-and-swap", () => {
  const ref = { owner: "o", repo: "r" };
  const app = "a".repeat(40);
  const prior = "b".repeat(40);
  const pushed = "c".repeat(40);
  const repositoryId = "R_1";
  const branch = "factory/bump-deps";

  it("uses the all-zero id for a missing branch, before and after", () => {
    expect(refUpdate(branch, null, app)).toEqual({
      name: `refs/heads/${branch}`,
      beforeOid: NO_REF,
      afterOid: app,
      force: true,
    });
    expect(refUpdate(branch, app, null)).toMatchObject({ beforeOid: app, afterOid: NO_REF });
  });

  /**
   * A GitHub whose branch points at `tips[0]` (null: missing), then `tips[1]`, and so on, and
   * whose updateRefs fails with `refuse` when given; it records each ref update.
   */
  const github = (tips: (string | null)[], refuse?: Error) => {
    const updates: unknown[] = [];
    const gh = {
      graphql: async (_query: string, variables: { refUpdates: unknown[] }) => {
        if (refuse) throw refuse;
        updates.push(...variables.refUpdates);
        return {};
      },
      rest: {
        git: {
          getRef: async () => {
            const sha = tips.length > 1 ? tips.shift() : tips[0];
            if (sha === null || sha === undefined)
              throw Object.assign(new Error("Not Found"), { status: 404 });
            return { data: { object: { sha } } };
          },
        },
      },
    } as unknown as Octokit;
    return { gh, updates };
  };

  it("moves the branch from the tip it read, or creates it", async () => {
    for (const tip of [prior, null]) {
      const { gh, updates } = github([tip]);
      expect(await forceBranch(gh, { repositoryId, branch, from: tip, sha: app })).toEqual({
        from: tip,
        to: app,
      });
      expect(updates).toEqual([refUpdate(branch, tip, app)]);
    }
  });

  it("does not write a branch already at the commit", async () => {
    const { gh, updates } = github([app]);
    expect(await forceBranch(gh, { repositoryId, branch, from: app, sha: app })).toEqual({
      from: app,
      to: app,
    });
    expect(updates).toEqual([]);
  });

  it("throws when the branch moves between the read and the swap", async () => {
    const { gh } = github([prior], new Error("stale"));
    await expect(forceBranch(gh, { repositoryId, branch, from: prior, sha: app })).rejects.toThrow(
      "stale",
    );
  });

  it("restores from the App's commit to the prior tip, or deletes a branch the move created", async () => {
    for (const [from, outcome] of [
      [prior, "restored"],
      [null, "deleted"],
    ] as const) {
      const { gh, updates } = github([app]);
      const move = { from, to: app };
      expect(await restoreBranch(gh, ref, { repositoryId, branch, move })).toBe(outcome);
      expect(updates).toEqual([refUpdate(branch, app, from)]);
    }
  });

  it("does nothing for a move that changed nothing", async () => {
    const { gh, updates } = github([app]);
    const move = { from: app, to: app };
    expect(await restoreBranch(gh, ref, { repositoryId, branch, move })).toBe("left-unchanged");
    expect(updates).toEqual([]);
  });

  it("reports a refused swap from the branch as it is after the refusal", async () => {
    const move = { from: prior, to: app };
    for (const [tip, outcome] of [
      [pushed, "left-moved"],
      [null, "left-gone"],
      [prior, "restored"],
    ] as const) {
      const { gh } = github([tip], new Error("stale"));
      expect(await restoreBranch(gh, ref, { repositoryId, branch, move })).toBe(outcome);
    }
  });

  it("throws a refusal while the branch still points at the App's commit", async () => {
    const { gh } = github([app], new Error("forbidden"));
    const move = { from: prior, to: app };
    await expect(restoreBranch(gh, ref, { repositoryId, branch, move })).rejects.toThrow(
      "forbidden",
    );
  });
});

describe("refusedRestoreOutcome", () => {
  const app = "a".repeat(40);
  const prior = "b".repeat(40);
  const pushed = "c".repeat(40);

  it("counts a branch already back where it was as restored or deleted", () => {
    expect(refusedRestoreOutcome(prior, { from: prior, to: app })).toBe("restored");
    expect(refusedRestoreOutcome(null, { from: null, to: app })).toBe("deleted");
  });

  it("leaves a branch someone moved or deleted", () => {
    expect(refusedRestoreOutcome(pushed, { from: prior, to: app })).toBe("left-moved");
    expect(refusedRestoreOutcome(pushed, { from: null, to: app })).toBe("left-moved");
    expect(refusedRestoreOutcome(null, { from: prior, to: app })).toBe("left-gone");
  });

  it("treats a refusal at the App's commit as real", () => {
    expect(refusedRestoreOutcome(app, { from: prior, to: app })).toBeNull();
    expect(refusedRestoreOutcome(app, { from: null, to: app })).toBeNull();
  });
});
