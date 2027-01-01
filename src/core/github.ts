/**
 * All GitHub access. `Hub` is one repository through the App's installation, and every write goes
 * through one of its methods, which first checks the repository's level. A write the level does
 * not allow returns null and is recorded instead, so level 0 runs everything and changes nothing.
 */
import { App, Octokit as OctokitCore } from "octokit";
import { mayWrite, unpushable, type Write } from "./policy.ts";
import type { Ci, Finding } from "./types.ts";

/**
 * Throttling is off: its plugin queues calls through state shared by the whole isolate, where a
 * request that ends mid-call leaves every later one waiting. A rate limit fails the step instead.
 */
const Octokit = OctokitCore.defaults({ userAgent: "oxc-factory", throttle: { enabled: false } });
type Octokit = InstanceType<typeof Octokit>;

export interface FileChange {
  path: string;
  mode: "100644" | "100755" | "120000";
  /** Base64, or null for a deleted file. */
  content: string | null;
}

export interface PullInfo {
  number: number;
  title: string;
  body: string;
  author: string;
  authorIsBot: boolean;
  state: "open" | "closed" | "merged";
  draft: boolean;
  fork: boolean;
  head: string;
  branch: string;
  base: string;
  mergeable: boolean | null;
  mergeSha: string | null;
}

const status = (error: unknown): number | undefined => (error as { status?: number }).status;
const missing = (error: unknown): null => {
  if (status(error) === 404) return null;
  throw error;
};

export class Hub {
  readonly #ref: { owner: string; repo: string };
  constructor(
    readonly repo: string,
    readonly octokit: Octokit,
    /** The App's slug, which people mention, and its login, which its comments carry. */
    readonly slug: string,
    readonly level: number,
    readonly record: (skipped: string) => void,
  ) {
    const [owner, name] = repo.split("/");
    this.#ref = { owner: owner!, repo: name! };
  }

  /** Mints a token here, in the caller's request, and never returns it. It lasts an hour. */
  static async connect(
    env: { FACTORY_APP_ID: string; FACTORY_APP_PRIVATE_KEY: string },
    repo: string,
    level: number,
    record: (skipped: string) => void = () => {},
  ): Promise<Hub> {
    const [owner, name] = repo.split("/");
    const app = new App({
      appId: env.FACTORY_APP_ID,
      privateKey: env.FACTORY_APP_PRIVATE_KEY,
      Octokit,
    });
    const { data: installation } = await app.octokit.rest.apps.getRepoInstallation({
      owner: owner!,
      repo: name!,
    });
    const { data } = await app.octokit.rest.apps.createInstallationAccessToken({
      installation_id: installation.id,
      repositories: [name!],
    });
    const octokit = new Octokit({ auth: data.token });
    return new Hub(repo, octokit, installation.app_slug, level, record);
  }

  get login(): string {
    return `${this.slug}[bot]`;
  }

  #may(write: Write, what: string): boolean {
    if (mayWrite(this.level, write)) return true;
    this.record(`Level ${this.level} held back: ${what}`);
    return false;
  }

  // --- Reads ---

  async defaultBranch(): Promise<{ name: string; sha: string }> {
    const { data } = await this.octokit.rest.repos.get(this.#ref);
    const branch = await this.octokit.rest.repos.getBranch({
      ...this.#ref,
      branch: data.default_branch,
    });
    return { name: data.default_branch, sha: branch.data.commit.sha };
  }

  /** A file's text at a commit, or null. */
  async file(path: string, sha: string): Promise<string | null> {
    const response = await this.octokit.rest.repos
      .getContent({ ...this.#ref, path, ref: sha, mediaType: { format: "raw" } })
      .catch(missing);
    return response && typeof response.data === "string" ? response.data : null;
  }

  /** The blob id of each path at a commit, for cache keys. */
  async blobIds(paths: readonly string[], sha: string): Promise<string[]> {
    return Promise.all(
      paths.map(async (path) => {
        const found = await this.octokit.rest.repos
          .getContent({ ...this.#ref, path, ref: sha })
          .catch(missing);
        return found && !Array.isArray(found.data) ? found.data.sha : "";
      }),
    );
  }

  /** Issues and pull requests changed since `since`, oldest first. */
  async changed(since: string) {
    return this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
      ...this.#ref,
      since,
      state: "all",
      sort: "updated",
      direction: "asc",
      per_page: 100,
    });
  }

  async comments(since: string) {
    return this.octokit.paginate(this.octokit.rest.issues.listCommentsForRepo, {
      ...this.#ref,
      since,
      sort: "updated",
      direction: "asc",
      per_page: 100,
    });
  }

  async issue(number: number) {
    return (await this.octokit.rest.issues.get({ ...this.#ref, issue_number: number })).data;
  }

  async pull(number: number): Promise<PullInfo> {
    const { data } = await this.octokit.rest.pulls.get({ ...this.#ref, pull_number: number });
    return {
      number,
      title: data.title,
      body: data.body ?? "",
      author: data.user?.login ?? "ghost",
      authorIsBot: data.user?.type === "Bot",
      state: data.merged ? "merged" : data.state === "open" ? "open" : "closed",
      draft: data.draft ?? false,
      fork: data.head.repo?.full_name !== this.repo,
      head: data.head.sha,
      branch: data.head.ref,
      base: data.base.ref,
      // `blocked` and `unstable` still merge cleanly; only a conflict makes this false.
      mergeable: data.mergeable,
      mergeSha: data.merge_commit_sha,
    };
  }

  /** Whether a person can push. Read live for every command, never from the comment. */
  async canPush(login: string): Promise<boolean> {
    const found = await this.octokit.rest.repos
      .getCollaboratorPermissionLevel({ ...this.#ref, username: login })
      .catch(missing);
    return found !== null && ["admin", "write"].includes(found.data.permission);
  }

  /** A commit's first parent. */
  async parent(sha: string): Promise<string | null> {
    const { data } = await this.octokit.rest.git.getCommit({ ...this.#ref, commit_sha: sha });
    return data.parents[0]?.sha ?? null;
  }

  /** The checks the default branch's rules require, by name. */
  async #required(): Promise<string[]> {
    if (!this.#requiredChecks) {
      const { name: branch } = await this.defaultBranch();
      const { data } = await this.octokit.rest.repos.getBranchRules({ ...this.#ref, branch });
      this.#requiredChecks = data.flatMap((rule) =>
        rule.type === "required_status_checks"
          ? (rule.parameters?.required_status_checks.map((check) => check.context) ?? [])
          : [],
      );
    }
    return this.#requiredChecks;
  }
  #requiredChecks: string[] | null = null;

  /**
   * The combined result of a commit's checks, with the end of each failed log. Where the branch
   * requires checks, only those count, and all must be there. Elsewhere every check counts, and
   * they pass only once none has ended for a minute, since a later one may not have started yet.
   */
  async ci(sha: string): Promise<{ ci: Ci; log: string }> {
    const [required, runs, statuses] = await Promise.all([
      this.#required(),
      this.octokit.paginate(this.octokit.rest.checks.listForRef, {
        ...this.#ref,
        ref: sha,
        filter: "latest",
        per_page: 100,
      }),
      this.octokit.rest.repos.getCombinedStatusForRef({ ...this.#ref, ref: sha, per_page: 100 }),
    ]);
    const counts = (name: string) => required.length === 0 || required.includes(name);
    const checks = [
      ...runs
        .filter((run) => counts(run.name))
        .map((run) => ({
          name: run.name,
          result: run.status === "completed" ? (run.conclusion ?? "") : "pending",
          ended: Date.parse(run.completed_at ?? "") || 0,
          run,
        })),
      ...statuses.data.statuses
        .filter((status) => counts(status.context))
        .map((status) => ({
          name: status.context,
          result: status.state as string,
          ended: Date.parse(status.updated_at) || 0,
          run: null,
        })),
    ];
    const is = (...results: string[]) => checks.filter((check) => results.includes(check.result));
    const bad = is("failure", "error", "timed_out", "startup_failure", "action_required");
    if (bad.length > 0) {
      const logs = await Promise.all(
        bad
          .slice(0, 3)
          .map(({ name, run }) => (run ? this.#jobLog(run) : Promise.resolve(`${name} failed.`))),
      );
      return { ci: "failed", log: logs.join("\n\n") };
    }
    // Someone or something stopped it, which says nothing about the change.
    if (checks.length === 0 || is("cancelled", "stale").length > 0) return { ci: "none", log: "" };
    const missing = required.some((name) => !checks.some((check) => check.name === name));
    const settling = Date.now() - Math.max(...checks.map((check) => check.ended)) < 60_000;
    const pending = missing || is("pending").length > 0 || (required.length === 0 && settling);
    return { ci: pending ? "pending" : "passed", log: "" };
  }

  async #jobLog(run: {
    id: number | bigint;
    name: string;
    app: { slug?: string } | null;
  }): Promise<string> {
    if (run.app?.slug !== "github-actions") return `${run.name} failed.`;
    try {
      const { data } = await this.octokit.rest.actions.downloadJobLogsForWorkflowRun({
        ...this.#ref,
        job_id: Number(run.id),
      });
      const text = String(data).replace(/^\S+Z /gm, "");
      return `${run.name} failed:\n${text.slice(-3000)}`;
    } catch {
      return `${run.name} failed. Its log could not be read.`;
    }
  }

  async pullFiles(number: number) {
    return this.octokit.paginate(this.octokit.rest.pulls.listFiles, {
      ...this.#ref,
      pull_number: number,
      per_page: 100,
    });
  }

  /** A read for the agents' `github_get` tool, held to this repository. */
  async get(path: string): Promise<string> {
    const url = new URL(path, "https://api.github.com");
    const search = url.pathname === "/search/issues" || url.pathname === "/search/code";
    if (search) {
      const query = (url.searchParams.get("q") ?? "").replace(/\b(repo|org|user|owner):\S+/gi, "");
      url.searchParams.set("q", `${query} repo:${this.repo}`);
    } else if (!url.pathname.startsWith(`/repos/${this.repo}/`) || url.pathname.includes("..")) {
      throw new Error(`Only /repos/${this.repo}/… and /search/issues can be read`);
    }
    const { data } = await this.octokit.request(`GET ${url.pathname}${url.search}`);
    return typeof data === "string" ? data : JSON.stringify(data);
  }

  // --- Writes ---

  async comment(number: number, body: string): Promise<void> {
    if (!this.#may("comment", `a comment on #${number}`)) return;
    await this.octokit.rest.issues.createComment({ ...this.#ref, issue_number: number, body });
  }

  /** Keeps one comment per `marker`: edits the App's own, or posts the first. */
  async upsertComment(number: number, marker: string, body: string): Promise<void> {
    if (!this.#may("comment", `the status comment on #${number}`)) return;
    const tag = `<!-- oxc-factory:${marker} -->`;
    const text = `${tag}\n${body}`;
    const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      ...this.#ref,
      issue_number: number,
      per_page: 100,
    });
    const own = comments.find((c) => c.user?.login === this.login && c.body?.startsWith(tag));
    if (!own) {
      await this.octokit.rest.issues.createComment({
        ...this.#ref,
        issue_number: number,
        body: text,
      });
    } else if (own.body !== text) {
      await this.octokit.rest.issues.updateComment({
        ...this.#ref,
        comment_id: own.id,
        body: text,
      });
    }
  }

  async addLabels(number: number, labels: string[]): Promise<void> {
    if (labels.length === 0 || !this.#may("label", `labels ${labels.join(", ")} on #${number}`))
      return;
    await this.octokit.rest.issues.addLabels({ ...this.#ref, issue_number: number, labels });
  }

  /** Opens an issue. A repeat with the same `key` returns the one that is already there. */
  async openIssue(title: string, body: string, key: string): Promise<number | null> {
    if (!this.#may("issue", `the issue "${title}"`)) return null;
    const mark = `<!-- oxc-factory:issue ${key} -->`;
    const { data: recent } = await this.octokit.rest.issues.listForRepo({
      ...this.#ref,
      creator: this.login,
      state: "all",
      sort: "created",
      direction: "desc",
      per_page: 100,
    });
    const made = recent.find((issue) => issue.body?.endsWith(mark));
    if (made) return made.number;
    const { data } = await this.octokit.rest.issues.create({
      ...this.#ref,
      title,
      body: `${body}\n\n${mark}`,
    });
    return data.number;
  }

  async closeIssue(number: number, reason: "completed" | "not_planned"): Promise<void> {
    if (!this.#may("issue", `closing #${number}`)) return;
    await this.octokit.rest.issues.update({
      ...this.#ref,
      issue_number: number,
      state: "closed",
      state_reason: reason,
    });
  }

  /** Posts a review. `body` gets a test of which findings will show inline, on a line of the diff. */
  async review(
    number: number,
    head: string,
    findings: readonly Finding[],
    body: (inline: (finding: Finding) => boolean) => string,
    text: (finding: Finding) => string,
  ): Promise<void> {
    if (!this.#may("review", `a review of #${number}`)) return;
    const lines = new Map(
      (await this.pullFiles(number)).map((file) => [file.filename, diffLines(file.patch ?? "")]),
    );
    const inline = (f: Finding) => f.line !== null && lines.get(f.path)?.has(f.line) === true;
    await this.octokit.rest.pulls.createReview({
      ...this.#ref,
      pull_number: number,
      commit_id: head,
      // An App cannot approve or refuse its own pull request, so every review is a comment.
      event: "COMMENT",
      body: body(inline),
      comments: findings.filter(inline).map((f) => ({
        path: f.path,
        line: f.line!,
        side: "RIGHT",
        body: text(f),
      })),
    });
  }

  /**
   * Commits `files` on top of `parents[0]` and moves `branch` to it, creating it if needed. The
   * move is never forced, so it fails if someone else pushed meanwhile. Repeating a commit that
   * went through returns it. `inherited` names files that match the default branch, which a merge
   * brings along.
   */
  async commit(input: {
    branch: string;
    parents: string[];
    files: readonly FileChange[];
    message: string;
    inherited?: ReadonlySet<string>;
  }): Promise<string | null> {
    const own = input.files.map((file) => file.path).filter((path) => !input.inherited?.has(path));
    const [forbidden] = unpushable(own);
    if (forbidden) throw new Error(`The factory never pushes a change to ${forbidden}.`);
    if (!this.#may("push", `a commit to ${input.branch}`)) return null;
    const git = this.octokit.rest.git;
    const tree: { path: string; mode: FileChange["mode"]; type: "blob"; sha: string | null }[] = [];
    for (const file of input.files) {
      const sha =
        file.content === null
          ? null
          : (await git.createBlob({ ...this.#ref, content: file.content, encoding: "base64" })).data
              .sha;
      tree.push({ path: file.path, mode: file.mode, type: "blob", sha });
    }
    const parent = await git.getCommit({ ...this.#ref, commit_sha: input.parents[0]! });
    const created = await git.createTree({ ...this.#ref, base_tree: parent.data.tree.sha, tree });
    const ref = `heads/${input.branch}`;
    const existing = await git.getRef({ ...this.#ref, ref }).catch(missing);
    if (existing && existing.data.object.sha !== input.parents[0]) {
      const { data: last } = await git.getCommit({
        ...this.#ref,
        commit_sha: existing.data.object.sha,
      });
      const same = last.parents.map((parent) => parent.sha).join() === input.parents.join();
      if (same && last.tree.sha === created.data.sha) return existing.data.object.sha;
    }
    const commit = await git.createCommit({
      ...this.#ref,
      message: input.message,
      tree: created.data.sha,
      parents: input.parents,
    });
    if (existing === null) {
      await git.createRef({ ...this.#ref, ref: `refs/${ref}`, sha: commit.data.sha });
    } else {
      await git.updateRef({ ...this.#ref, ref, sha: commit.data.sha, force: false });
    }
    return commit.data.sha;
  }

  /** The head of a branch, or null. */
  async branchHead(branch: string): Promise<string | null> {
    const found = await this.octokit.rest.git
      .getRef({ ...this.#ref, ref: `heads/${branch}` })
      .catch(missing);
    return found?.data.object.sha ?? null;
  }

  async openPull(input: { branch: string; base: string; title: string; body: string }) {
    if (!this.#may("push", `the pull request "${input.title}"`)) return null;
    const { data: open } = await this.octokit.rest.pulls.list({
      ...this.#ref,
      head: `${this.#ref.owner}:${input.branch}`,
      state: "open",
    });
    if (open[0]) return open[0].number;
    const { data } = await this.octokit.rest.pulls.create({
      ...this.#ref,
      head: input.branch,
      base: input.base,
      title: input.title,
      body: input.body,
    });
    return data.number;
  }

  /** Merges exactly `head`, through the merge queue when the branch has one. */
  async merge(number: number, head: string, base: string): Promise<"merged" | "queued" | null> {
    if (!this.#may("merge", `merging #${number}`)) return null;
    // The author can point it at another branch, which leaves the head as it was.
    const now = await this.pull(number);
    if (now.base !== base) throw new Error(`#${number} now targets ${now.base}.`);
    const { data: rules } = await this.octokit.rest.repos.getBranchRules({
      ...this.#ref,
      branch: base,
    });
    if (rules.some((rule) => rule.type === "merge_queue")) {
      await this.octokit.graphql(
        `mutation($id: ID!, $head: GitObjectID!) {
          enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { clientMutationId }
        }`,
        { id: await this.#nodeId(number), head },
      );
      return "queued";
    }
    const { data: repo } = await this.octokit.rest.repos.get(this.#ref);
    await this.octokit.rest.pulls.merge({
      ...this.#ref,
      pull_number: number,
      sha: head,
      merge_method: repo.allow_squash_merge
        ? "squash"
        : repo.allow_merge_commit
          ? "merge"
          : "rebase",
    });
    return "merged";
  }

  /** Takes a pull request out of the merge queue. Never held back: it only undoes a write. */
  async dequeue(number: number): Promise<void> {
    if (!(await this.inQueue(number))) return;
    await this.octokit.graphql(
      `mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { clientMutationId } }`,
      { id: await this.#nodeId(number) },
    );
  }

  /** Whether the pull request is still in the merge queue: a failed build there removes it. */
  async inQueue(number: number): Promise<boolean> {
    const found = await this.octokit.graphql<{ node: { isInMergeQueue: boolean } | null }>(
      `query($id: ID!) { node(id: $id) { ... on PullRequest { isInMergeQueue } } }`,
      { id: await this.#nodeId(number) },
    );
    return found.node?.isInMergeQueue ?? false;
  }

  /** Opens the pull request that undoes a merged one. */
  async revert(
    number: number,
    body: string,
  ): Promise<{ number: number; head: string; branch: string } | null> {
    if (!this.#may("push", `the revert of #${number}`)) return null;
    const result = await this.octokit.graphql<{
      revertPullRequest: {
        revertPullRequest: { number: number; headRefOid: string; headRefName: string };
      };
    }>(
      `mutation($id: ID!, $body: String!) {
        revertPullRequest(input: { pullRequestId: $id, body: $body }) {
          revertPullRequest { number headRefOid headRefName }
        }
      }`,
      { id: await this.#nodeId(number), body },
    );
    const made = result.revertPullRequest.revertPullRequest;
    return { number: made.number, head: made.headRefOid, branch: made.headRefName };
  }

  async #nodeId(number: number): Promise<string> {
    return (await this.octokit.rest.pulls.get({ ...this.#ref, pull_number: number })).data.node_id;
  }
}

/** The new-side line numbers a unified patch shows, which are the only ones a review can mark. */
export function diffLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let next = 0;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) next = Number(hunk[1]);
    else if (text.startsWith("+") || text.startsWith(" ")) lines.add(next++);
  }
  return lines;
}
