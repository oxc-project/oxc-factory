/**
 * The fake GitHub's self-check: production code (`src/github.ts`) mints an installation token and
 * reads the repository through it from inside a Durable Object, and the factory's writes land in
 * the fake for the next step to read.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  appCredentials,
  connectApp,
  createReadToken,
  ensureLabels,
  fileAt,
  hasWriteAccess,
  parseRepo,
  removeLabels,
  upsertMarkedComment,
} from "../../github.ts";
import { blobShasInTree } from "../../environment.ts";
import type { PlanAgent } from "../../plan/agent.ts";
import { planBranch, readBoardBranch, writeRevision } from "../../plan/branch.ts";
import { readLabeled } from "../../plan/direction.ts";
import { fakeGitHub } from "./github.ts";
import { reset, setupFakes, teardownFakes } from "./runs.ts";

const REPO = "oxc-project/oxc-factory";
const POLICY = '{"paths": []}';
let head = "";

/** The plan agent's Durable Object: a real one, whose `env` is the Worker's. */
function planAgent(name: string): DurableObjectStub<PlanAgent> {
  const namespace = env.PLAN_AGENT as DurableObjectNamespace<PlanAgent>;
  return namespace.getByName(name);
}

describe("the fake GitHub", () => {
  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    github.seedPermission("maintainer", "admin");
    head = await github.seedCommit({
      message: "Seed the repository",
      files: { ".agents/policy.json": POLICY, "AGENTS.md": "# Agents\n" },
    });
    github.seedBranch("main", head);
  });

  it("mints an App installation token and reads the repository from a Durable Object", async () => {
    const read = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const creds = appCredentials(env);
      const token = await createReadToken(creds, ref);
      const { github, botLogin } = await connectApp(creds, ref);
      const policy = await fileAt(github, ref, ".agents/policy.json", head);
      const missing = await fileAt(github, ref, "nope.txt", head);
      const writable = await hasWriteAccess(github, ref, "maintainer");
      const anonymous = await hasWriteAccess(github, ref, "stranger");
      await token.revoke();
      return {
        token: token.token,
        appSlug: token.appSlug,
        botLogin,
        policy,
        missing,
        writable,
        anonymous,
      };
    });

    expect(read.policy).toBe(POLICY);
    expect(read.missing).toBeNull();
    expect(read.appSlug).toBe("oxc-factory");
    expect(read.botLogin).toBe("oxc-factory[bot]");
    expect(read.writable).toBe(true);
    expect(read.anonymous).toBe(false);
    expect(read.token.startsWith("ghs_")).toBe(true);
    expect(fakeGitHub().tokens).toHaveLength(0);
    // Every call the Durable Object made is recorded, oldest first.
    const requests = fakeGitHub().requests;
    expect(
      requests.some(
        (request) => request.method === "POST" && request.url.endsWith("/access_tokens"),
      ),
    ).toBe(true);
    expect(
      requests.some((request) => request.method === "GET" && request.url.includes("/contents/")),
    ).toBe(true);
    expect(
      requests.some(
        (request) => request.method === "DELETE" && request.url.endsWith("/installation/token"),
      ),
    ).toBe(true);
  });

  it("keeps the factory's writes: labels and a marked comment it updates", async () => {
    fakeGitHub().seedIssue({
      number: 7,
      title: "A direction",
      body: "Plan this",
      labels: ["plan: run"],
    });
    const result = await runInDurableObject(planAgent("fake-github"), async () => {
      const { github } = await connectApp(appCredentials(env), parseRepo(REPO));
      const ref = parseRepo(REPO);
      await ensureLabels(
        github,
        ref,
        [],
        [{ name: "plan: ready", color: "c5def5", description: "ready" }],
      );
      const first = await upsertMarkedComment(
        github,
        ref,
        7,
        "oxc-factory[bot]",
        "<!-- mark -->",
        "<!-- mark --> one",
      );
      const second = await upsertMarkedComment(
        github,
        ref,
        7,
        "oxc-factory[bot]",
        "<!-- mark -->",
        "<!-- mark --> two",
      );
      return { first, second };
    });

    const issue = fakeGitHub().issue(7);
    expect(result.first).toBe(result.second);
    expect(issue?.comments).toHaveLength(1);
    expect(issue?.comments[0]?.body).toBe("<!-- mark --> two");
  });

  it("lists who added a label, from seeded events and the App's own label writes", async () => {
    fakeGitHub().seedIssue({
      number: 7,
      title: "A direction",
      labels: ["plan: run"],
      events: [{ event: "labeled", label: "plan: run", actor: "maintainer" }],
    });
    const read = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const seeded = await readLabeled(github, ref, 7, "plan: run");
      await github.rest.issues.addLabels({ ...ref, issue_number: 7, labels: ["plan: ready"] });
      await removeLabels(github, ref, 7, ["plan: run"]);
      const added = await readLabeled(github, ref, 7, "plan: ready");
      return { seeded, added };
    });

    expect(read.seeded).toMatchObject({ actor: "maintainer", bot: false });
    expect(read.seeded?.eventId).toEqual(expect.any(Number));
    expect(read.added).toMatchObject({ actor: "oxc-factory[bot]", bot: true });
    expect(
      fakeGitHub()
        .issue(7)
        ?.events.map((event) => [event.event, event.label]),
    ).toEqual([
      ["labeled", "plan: run"],
      ["labeled", "plan: ready"],
      ["unlabeled", "plan: run"],
    ]);
  });

  it("adds a label a person set mid-run, with the event that shows who did", () => {
    fakeGitHub().seedIssue({ number: 7, title: "A direction", createdAt: "2026-01-01T00:00:00Z" });
    fakeGitHub().labelIssue(7, "plan: run", { actor: "maintainer", at: "2026-01-01T00:01:00Z" });

    const issue = fakeGitHub().issue(7);
    expect(issue?.labels.map((label) => label.name)).toEqual(["plan: run"]);
    expect(issue?.events).toEqual([
      expect.objectContaining({
        event: "labeled",
        label: "plan: run",
        createdAt: "2026-01-01T00:01:00Z",
        actor: expect.objectContaining({ login: "maintainer", type: "User" }),
      }),
    ]);
  });

  it("lists a commit's tree with its directories, which can be walked down", async () => {
    const github = fakeGitHub();
    const commit = await github.seedCommit({
      files: { "README.md": "# Readme\n", "docs/guide/intro.md": "Intro\n" },
    });
    const read = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github: octokit } = await connectApp(appCredentials(env), ref);
      // A commit's sha names its tree, as GitHub accepts it.
      const { data: root } = await octokit.rest.git.getTree({ ...ref, tree_sha: commit });
      const shas = await blobShasInTree(
        commit,
        ["docs/guide/intro.md", "docs/nope.md"],
        async (sha) => {
          const { data } = await octokit.rest.git.getTree({ ...ref, tree_sha: sha });
          return new Map(
            data.tree.map((entry) => [entry.path!, { type: entry.type!, sha: entry.sha! }]),
          );
        },
      );
      const { data: all } = await octokit.rest.git.getTree({
        ...ref,
        tree_sha: commit,
        recursive: "1",
      });
      return {
        root: root.tree.map((entry) => [entry.path, entry.type]),
        all: all.tree.map((entry) => entry.path),
        shas,
      };
    });

    expect(read.root).toEqual([
      ["README.md", "blob"],
      ["docs", "tree"],
    ]);
    expect(read.all).toEqual(["README.md", "docs", "docs/guide", "docs/guide/intro.md"]);
    expect(read.shas["docs/guide/intro.md"]).toBe(await github.seedBlob("Intro\n"));
    expect(read.shas["docs/nope.md"]).toBeNull();
  });

  it("writes a board revision the App's own history check accepts", async () => {
    const read = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github, botLogin } = await connectApp(appCredentials(env), ref);
      const repositoryId = (await github.rest.repos.get(ref)).data.node_id;
      const write = (from: string | null, board: string) =>
        writeRevision(github, ref, {
          repositoryId,
          issue: 7,
          from,
          parent: from,
          // Inline content, as the board's files are written.
          files: { "board.json": board },
          message: "Plan",
        });
      const first = await write(null, '{"revision":1}');
      const second = await write(first, '{"revision":2}');
      return { first, second, branch: await readBoardBranch(github, ref, 7, [botLogin]) };
    });

    expect(read.branch).toMatchObject({
      tip: read.second,
      problem: null,
      board: '{"revision":2}',
    });
    expect(fakeGitHub().branchTip(planBranch(7))).toBe(read.second);
    expect(fakeGitHub().commit(read.second)?.parents).toEqual([read.first]);
  });

  it("names a pull request's repository and label events as review and rebase read them", async () => {
    fakeGitHub().seedPullRequest({
      number: 9,
      title: "A change",
      head: "feature",
      headSha: head,
      labels: ["merge: run"],
      events: [{ event: "labeled", label: "merge: run", actor: "maintainer" }],
    });
    const { pull, labeled } = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const labeled = await readLabeled(github, ref, 9, "merge: run");
      await removeLabels(github, ref, 9, ["merge: run"]);
      return { pull: (await github.rest.pulls.get({ ...ref, pull_number: 9 })).data, labeled };
    });

    expect(labeled).toMatchObject({ actor: "maintainer" });
    // The pull request shares its issue's labels, so the removal shows on both.
    expect(pull.labels).toEqual([]);

    expect(pull.head.repo?.owner.login).toBe("oxc-project");
    expect(pull.head.repo?.full_name).toBe(REPO);
    expect(pull.base.repo.default_branch).toBe("main");
  });

  it("creates an issue as the App, and lists by creator and label", async () => {
    fakeGitHub().seedIssue({ number: 5, title: "A person's", user: "maintainer" });
    const result = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github, botLogin } = await connectApp(appCredentials(env), ref);
      const { data } = await github.rest.issues.create({
        ...ref,
        title: "Factory: the default branch is red",
        body: "<!-- oxc-factory:self-filed key-hash=0000000000000000 -->",
        labels: ["factory: self-filed"],
      });
      const appIssues = await github.paginate(github.rest.issues.listForRepo, {
        ...ref,
        state: "all",
        labels: "factory: self-filed",
        creator: botLogin,
      });
      const personIssues = await github.paginate(github.rest.issues.listForRepo, {
        ...ref,
        state: "all",
        creator: "maintainer",
      });
      return { created: data, appIssues, personIssues };
    });

    expect(result.created.user?.login).toBe("oxc-factory[bot]");
    expect(
      result.created.labels.map((label) => (typeof label === "string" ? label : label.name)),
    ).toEqual(["factory: self-filed"]);
    expect(result.appIssues.map((issue) => issue.number)).toEqual([result.created.number]);
    expect(result.personIssues.map((issue) => issue.number)).toEqual([5]);
    expect(fakeGitHub().issue(result.created.number)?.body).toContain("key-hash=");
  });

  it("fails one request when a test asks it to, and answers the retry as usual", async () => {
    fakeGitHub().seedIssue({ number: 7, title: "The factory's", user: "oxc-factory[bot]" });
    fakeGitHub().failNext("POST", `/${REPO}/issues/7/comments`);
    const result = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const failed = await github.rest.issues
        .createComment({ ...ref, issue_number: 7, body: "the first" })
        .then(
          () => null,
          (error: { status?: number }) => error.status ?? 0,
        );
      const { data } = await github.rest.issues.createComment({
        ...ref,
        issue_number: 7,
        body: "the retry",
      });
      return { failed, retry: data.body };
    });

    expect(result.failed).toBe(422);
    expect(result.retry).toBe("the retry");
    expect(
      fakeGitHub()
        .issue(7)
        ?.comments.map((comment) => comment.body),
    ).toEqual(["the retry"]);
  });

  it("answers a null mergeable while it computes it, then the computed one", async () => {
    fakeGitHub().seedPullRequest({
      number: 9,
      title: "A change",
      head: "feature",
      headSha: head,
      mergeable: false,
      mergeableNullReads: 2,
    });
    const mergeable = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const reads: (boolean | null)[] = [];
      for (let read = 0; read < 3; read++) {
        const { data } = await github.rest.pulls.get({ ...ref, pull_number: 9 });
        reads.push(data.mergeable ?? null);
      }
      return reads;
    });

    // GitHub computes a pull request's mergeable right after a merge: the first reads answer null,
    // then the computed one.
    expect(mergeable).toEqual([null, null, false]);
  });

  it("lists a pull request the App opens as the files its head changes, and its mergeable_state", async () => {
    const github = fakeGitHub();
    const branch = await github.seedCommit({
      message: "Move a version",
      parents: [head],
      files: { ".agents/policy.json": POLICY, "AGENTS.md": "# Agents\n", "package.json": "{}\n" },
    });
    github.seedBranch("factory/build-7-t01", branch);
    const read = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const { data: created } = await github.rest.pulls.create({
        ...ref,
        head: "factory/build-7-t01",
        base: "main",
        title: "Move a version",
        body: "",
      });
      const { data: pull } = await github.rest.pulls.get({ ...ref, pull_number: created.number });
      const { data: files } = await github.rest.pulls.listFiles({
        ...ref,
        pull_number: created.number,
      });
      return {
        changed: pull.changed_files,
        mergeableState: pull.mergeable_state,
        files: files.map((file) => file.filename),
      };
    });

    // GitHub lists the head's change against the base, which the review's merge decision reads.
    expect(read.files).toEqual(["package.json"]);
    expect(read.changed).toBe(1);
    // A mergeable pull request whose checks passed is `clean`, which the review's merge waits on.
    expect(read.mergeableState).toBe("clean");
    // A test seeds another state, as GitHub answers a pull request with conflicts.
    github.seedPullRequest({
      number: 11,
      title: "Conflicts",
      head: "conflicts",
      headSha: head,
      mergeableState: "dirty",
    });
    expect(github.pullRequest(11)?.mergeableState).toBe("dirty");
  });

  it("lists the refs whose names start with the prefix, as the plan agent's fan-out reads them", async () => {
    const github = fakeGitHub();
    const seventhBoard = await github.seedCommit({
      message: "Plan the seventh board",
      parents: [head],
      files: { "AGENTS.md": "# Agents\n" },
    });
    const eighthBoard = await github.seedCommit({
      message: "Plan the eighth board",
      parents: [head],
      files: { ".agents/policy.json": POLICY },
    });
    github.seedBranch(planBranch(7), seventhBoard);
    github.seedBranch(planBranch(8), eighthBoard);
    // A branch outside the prefix is not listed, as GitHub's matching-refs leaves it out.
    github.seedBranch("feature", eighthBoard);
    const listed = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const { data } = await github.rest.git.listMatchingRefs({
        ...ref,
        ref: "heads/factory/plan-",
      });
      return data.map((entry) => ({
        ref: entry.ref,
        sha: entry.object.sha,
        type: entry.object.type,
      }));
    });

    // `boardTips()` reads each open board branch's tip from this list, by its issue.
    expect(listed).toEqual([
      { ref: `refs/heads/${planBranch(7)}`, sha: seventhBoard, type: "commit" },
      { ref: `refs/heads/${planBranch(8)}`, sha: eighthBoard, type: "commit" },
    ]);
  });

  it("lists a pull request's commits with the logins a test seeds, as the review reads them", async () => {
    const github = fakeGitHub();
    const sha = await github.seedCommit({
      message: "Build the task",
      parents: [head],
      files: { "AGENTS.md": "# Agents\n" },
      authorLogin: "oxc-factory[bot]",
      committerLogin: "web-flow",
    });
    github.seedBranch("factory/build-7-t01", sha);
    github.seedPullRequest({
      number: 12,
      title: "Build the task",
      head: "factory/build-7-t01",
      headSha: sha,
      commits: [sha],
    });
    const listed = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const { data } = await github.rest.pulls.listCommits({ ...ref, pull_number: 12 });
      return data.map((commit) => ({
        author: commit.author?.login,
        committer: commit.committer?.login,
      }));
    });

    // `isAppCommit()` reads both logins to tell the App's own work from someone else's.
    expect(listed).toEqual([{ author: "oxc-factory[bot]", committer: "web-flow" }]);
  });

  it("answers the seeded branch protection and rulesets", async () => {
    fakeGitHub()
      .seedBranchProtection("main", {
        required_status_checks: { enforcement_level: "everyone", contexts: ["ci"] },
      })
      .seedBranchRules("main", [
        { type: "merge_queue" },
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "docs" }] },
        },
      ]);
    const read = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const { data: branch } = await github.rest.repos.getBranch({ ...ref, branch: "main" });
      const rules = await github.paginate(github.rest.repos.getBranchRules, {
        ...ref,
        branch: "main",
        per_page: 100,
      });
      return {
        protected: branch.protected,
        contexts: branch.protection?.required_status_checks?.contexts ?? null,
        rules: rules.map((rule) => rule.type),
      };
    });

    expect(read).toEqual({
      protected: true,
      contexts: ["ci"],
      rules: ["merge_queue", "required_status_checks"],
    });
  });

  it("answers the seeded check runs, the newest of each name, and the seeded commit statuses", async () => {
    const github = fakeGitHub();
    github
      .seedCheckRun({ sha: head, name: "ci", status: "in_progress", conclusion: null })
      .seedCheckRun({ sha: head, name: "ci", conclusion: "failure" })
      .seedCheckRun({ sha: head, name: "docs", conclusion: "neutral" })
      .seedCommitStatus({ sha: head, context: "deploy", state: "pending" })
      .seedCommitStatus({ sha: head, context: "deploy", state: "failure" });
    const read = await runInDurableObject(planAgent("fake-github"), async () => {
      const ref = parseRepo(REPO);
      const { github } = await connectApp(appCredentials(env), ref);
      const runs = await github.paginate(github.rest.checks.listForRef, {
        ...ref,
        ref: head,
        filter: "latest",
        per_page: 100,
      });
      const { data: status } = await github.rest.repos.getCombinedStatusForRef({
        ...ref,
        ref: head,
      });
      return {
        runs: runs.map((run) => `${run.name}:${run.status}:${run.conclusion}`),
        statuses: status.statuses.map((one) => `${one.context}:${one.state}`),
        total: status.total_count,
      };
    });

    // The checks API's latest filter answers one run per name, the newest.
    expect(read.runs).toEqual(["ci:completed:failure", "docs:completed:neutral"]);
    // The combined status holds the latest status of each context.
    expect(read.statuses).toEqual(["deploy:failure"]);
    expect(read.total).toBe(1);
  });
});
