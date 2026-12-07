import { join } from "node:path";
import { vi } from "vite-plus/test";
import type { TreeEntry } from "../src/changes.ts";
import { RUN_LABEL, STATES } from "../src/implement/labels.ts";
import { git } from "./workspace.ts";

export const repo = "owner/repo";
export const botLogin = "factory[bot]";
const notFound = () => Object.assign(new Error("Not found"), { status: 404 });
const data = <T>(value: T) => ({ data: value });

/** The GitHub API boundary. Git objects and refs live in the temporary source repository. */
export function localGitHub(source: string, baseSha: string) {
  const labels = new Set([RUN_LABEL, "enhancement"]);
  const comments: { body: string; user: { login: string }; html_url: string }[] = [];
  const issue = {
    number: 12,
    state: "open",
    title: "Add a setting",
    body: "Show the previewMode setting in the feature documentation.",
    user: { login: "maintainer" },
    assignees: [{ login: "maintainer" }],
    created_at: "2026-01-01",
  };
  const text = (...args: string[]) => git(source, args).toString().trimEnd();
  const treeOf = (commit: string) => text("rev-parse", `${commit}^{tree}`);
  const files = (base: string, head: string) =>
    text("diff", "--numstat", base, head, "--")
      .split("\n")
      .filter(Boolean)
      .map((row) => {
        const [additions, deletions, filename] = row.split("\t") as [string, string, string];
        const diff = text("diff", base, head, "--", filename);
        return {
          filename,
          status: diff.includes("\nnew file mode ") ? "added" : "modified",
          additions: Number(additions),
          deletions: Number(deletions),
          patch: diff.slice(diff.indexOf("\n@@") + 1),
        };
      });
  const repository = { full_name: repo, default_branch: "main", node_id: "fixture-repo" };
  const prURL = `https://github.com/${repo}/pull/32`;
  let pull: ReturnType<typeof newPull> | undefined;
  function newPull({
    head,
    base,
    title,
    body,
  }: {
    head: string;
    base: string;
    title: string;
    body: string;
  }) {
    const sha = text("rev-parse", `refs/heads/${head}`);
    return {
      number: 32,
      state: "open",
      user: { login: botLogin },
      head: { ref: head, repo: { ...repository, owner: { login: "owner" } } },
      base: { ref: base, repo: repository },
      title,
      body,
      labels: [],
      draft: false,
      changed_files: files(baseSha, sha).length,
      html_url: prURL,
    };
  }
  const currentPull = () => {
    if (!pull) throw notFound();
    return {
      ...pull,
      head: { ...pull.head, sha: text("rev-parse", `refs/heads/${pull.head.ref}`) },
    };
  };
  const createPull = vi.fn(async (options: Parameters<typeof newPull>[0]) => {
    pull = newPull(options);
    return data(currentPull());
  });
  const createReview = vi.fn(
    async (_review: {
      commit_id: string;
      event: string;
      body: string;
      comments: { path: string; line: number; body: string }[];
    }) => data({ html_url: `${prURL}#fixture-review` }),
  );
  const merge = vi.fn(() => {
    throw new Error("the harness must not merge a feature PR");
  });
  const github = {
    rest: {
      repos: {
        get: async () => data(repository),
        getBranch: async ({ branch }: { branch: string }) => {
          const sha = text("rev-parse", `refs/heads/${branch}`);
          return data({ commit: { sha, commit: { tree: { sha: treeOf(sha) } } } });
        },
        getContent: async ({ path, ref }: { path: string; ref: string }) => {
          const entry = text("ls-tree", ref, "--", path);
          if (!entry) throw notFound();
          const [mode, type] = entry.split(" ");
          if (type === "tree") return data({ type: "dir" });
          if (mode === "120000") return data({ type: "symlink" });
          if (type === "commit") return data({ type: "submodule" });
          return data({
            type: "file",
            encoding: "base64",
            content: git(source, ["show", `${ref}:${path}`]).toString("base64"),
          });
        },
        getCollaboratorPermissionLevel: async () => data({ permission: "write" }),
        compareCommits: async ({ base, head }: { base: string; head: string }) =>
          data({ files: files(base, head) }),
      },
      git: {
        getRef: async ({ ref }: { ref: string }) => {
          const name = `refs/${ref}`;
          const sha = text("for-each-ref", "--format=%(refname) %(objectname)", name)
            .split("\n")
            .find((row) => row.startsWith(`${name} `))
            ?.slice(name.length + 1);
          if (!sha) throw notFound();
          return data({ object: { sha } });
        },
        createBlob: async ({ content }: { content: string }) =>
          data({
            sha: git(source, ["hash-object", "-w", "--stdin"], Buffer.from(content, "base64"))
              .toString()
              .trim(),
          }),
        getCommit: async ({ commit_sha }: { commit_sha: string }) =>
          data({ tree: { sha: treeOf(commit_sha) } }),
        createTree: async ({ base_tree, tree }: { base_tree: string; tree: TreeEntry[] }) => {
          const index = join(source, ".git", "fixture-index");
          git(source, ["read-tree", base_tree], undefined, index);
          const entries = tree
            .map(({ mode, sha, path }) => `${sha ? mode : "0"} ${sha ?? "0".repeat(40)}\t${path}\0`)
            .join("");
          git(source, ["update-index", "-z", "--index-info"], entries, index);
          return data({ sha: git(source, ["write-tree"], undefined, index).toString().trim() });
        },
        createCommit: async ({
          message,
          tree,
          parents,
        }: {
          message: string;
          tree: string;
          parents: string[];
        }) =>
          data({
            sha: text("commit-tree", tree, ...parents.flatMap((sha) => ["-p", sha]), "-m", message),
          }),
      },
      issues: {
        get: async () => data({ ...issue, labels: [...labels] }),
        listEvents: () => [{ event: "labeled", label: { name: RUN_LABEL }, actor: issue.user }],
        listComments: () => comments,
        listLabelsOnIssue: () => [...labels],
        listLabelsForRepo: () => Object.values(STATES),
        addLabels: async ({ labels: added }: { labels: string[] }) =>
          added.forEach((label) => labels.add(label)),
        removeLabel: async ({ name }: { name: string }) => labels.delete(name),
        createComment: async ({ body }: { body: string }) => {
          const comment = {
            body,
            user: { login: botLogin },
            html_url: `https://github.com/${repo}/issues/12#fixture-comment`,
          };
          comments.push(comment);
          return data(comment);
        },
      },
      pulls: {
        list: async () => data(pull ? [currentPull()] : []),
        get: async () => data(currentPull()),
        create: createPull,
        requestReviewers: async () => {},
        listFiles: () => files(baseSha, currentPull().head.sha),
        listReviews: () => [],
        createReview,
        merge,
      },
    },
    graphql: async (
      _query: string,
      { refUpdates }: { refUpdates: { name: string; beforeOid: string; afterOid: string }[] },
    ) => {
      for (const { name, beforeOid, afterOid } of refUpdates) {
        text("update-ref", name, afterOid, beforeOid);
      }
    },
    paginate: async (read: () => unknown) => read(),
  };
  const pushNewHead = () => {
    const {
      head: { ref, sha },
    } = currentPull();
    const next = text("commit-tree", treeOf(sha), "-p", sha, "-m", "New head during review");
    text("update-ref", `refs/heads/${ref}`, next, sha);
  };
  return { github, labels, comments, createPull, currentPull, createReview, pushNewHead, merge };
}
