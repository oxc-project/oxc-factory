/** GitHub's API in memory: the part the factory calls, with every write recorded. */
interface User {
  login: string;
  type: "User" | "Bot";
}
interface Issue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  user: User;
  created_at: string;
  updated_at: string;
  pull_request?: object;
}
interface Pull {
  head: { sha: string; ref: string; repo: { full_name: string } };
  base: { ref: string };
  merged: boolean;
  draft: boolean;
  mergeable: boolean | null;
  merge_commit_sha: string | null;
}
type Ci = "success" | "failure" | "pending" | "cancelled";

export const BOT: User = { login: "factory-app[bot]", type: "Bot" };
const person = (login: string): User => ({ login, type: "User" });

export class FakeGitHub {
  readonly files = new Map<string, string>();
  readonly issues = new Map<number, Issue>();
  readonly pulls = new Map<number, Pull>();
  readonly comments: { id: number; number: number; body: string; user: User; at: string }[] = [];
  readonly reviews: {
    number: number;
    body: string;
    comments: { path: string; line: number; body: string }[];
  }[] = [];
  readonly labels: { number: number; labels: string[] }[] = [];
  readonly commits = new Map<string, { parents: string[]; message: string; tree: unknown[] }>();
  readonly branches = new Map<string, string>([["main", "main-1"]]);
  readonly ci = new Map<string, Ci>([["main-1", "success"]]);
  readonly writers = new Set(["ann"]);
  /** Every request that was not a read. */
  readonly writes: string[] = [];
  changed: { filename: string; changes: number; patch: string }[] = [];
  queue = false;
  /** Checks the branch rules require. */
  required: string[] = [];
  /** Pull requests GitHub refuses to merge. */
  refuse = false;
  dequeued: number[] = [];
  /** The answer to the next new issue is lost on the way. */
  loseNext = false;
  readonly deleted = new Set<number>();
  /** What CI says about a commit nobody set. */
  defaultCi: Ci = "success";
  #next = 1;

  constructor(
    readonly repo: string,
    readonly clock: { ahead: number },
  ) {
    this.commits.set("main-1", { parents: ["main-0"], message: "", tree: [] });
  }

  // --- What people do ---

  issue(title: string, body = "", login = "stranger"): number {
    return this.#open(title, body, person(login));
  }
  comment(number: number, login: string, body: string): void {
    this.#say(number, person(login), body);
  }
  pull(title: string, login: string, head = "their-1", fork = true): number {
    const number = this.#open(title, "", person(login));
    this.#pull(number, "patch-1", head, fork ? "stranger/fork" : this.repo);
    return number;
  }
  push(number: number, sha: string): void {
    this.pulls.get(number)!.head.sha = sha;
    this.#touch(number);
  }
  merge(number: number, sha: string): void {
    const pull = this.pulls.get(number)!;
    Object.assign(pull, { merged: true, merge_commit_sha: sha });
    this.issues.get(number)!.state = "closed";
    this.commits.set(sha, { parents: [this.branches.get("main")!], message: "", tree: [] });
    this.branches.set("main", sha);
    this.#touch(number);
  }

  // --- The API ---

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const response = await this.#respond(input, init);
    // Octokit's pagination reads the address the answer came from.
    return Object.defineProperty(response, "url", { value: new Request(input, init).url });
  };

  async #respond(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body =
      request.method === "GET"
        ? {}
        : ((await request.json().catch(() => ({}))) as Record<string, any>);
    const path = decodeURIComponent(url.pathname).replace(`/repos/${this.repo}`, "") || "/";
    if (request.method !== "GET" && !(path === "/graphql" && body.query.startsWith("query"))) {
      this.writes.push(`${request.method} ${path}`);
    }
    const answer = this.#answer(`${request.method} ${path}`, url.searchParams, body);
    if (answer === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    if (answer instanceof Response) return answer;
    if (typeof answer === "string") {
      return new Response(answer, {
        headers: { "content-type": "application/vnd.github.raw; charset=utf-8" },
      });
    }
    return Response.json(answer);
  }

  /** The time by the clock the test set. */
  #now(): string {
    return new Date(Date.now() + this.clock.ahead).toISOString();
  }

  #answer(route: string, query: URLSearchParams, body: Record<string, any>): unknown {
    const at = (pattern: RegExp) => pattern.exec(route)?.slice(1);
    let m: string[] | undefined;
    if ((m = at(/^\w+ \/issues\/(\d+)/)) && this.deleted.has(Number(m[0]))) return undefined;
    if (route === "GET /") return { default_branch: "main", allow_squash_merge: true };
    if ((m = at(/^GET \/branches\/(.+)$/))) return { commit: { sha: this.branches.get(m[0]!) } };
    if ((m = at(/^GET \/contents\/(.+)$/))) return this.files.get(m[0]!);
    if (route === "GET /issues")
      return [...this.issues.values()].filter(
        (i) =>
          i.updated_at >= (query.get("since") ?? "") &&
          (!query.has("creator") || i.user.login === query.get("creator")),
      );
    if (route === "GET /issues/comments")
      return this.comments.filter((c) => c.at >= query.get("since")!).map((c) => this.#comment(c));
    if ((m = at(/^GET \/issues\/(\d+)$/))) return this.issues.get(Number(m[0]));
    if ((m = at(/^GET \/issues\/(\d+)\/comments$/)))
      return this.comments.filter((c) => c.number === Number(m![0])).map((c) => this.#comment(c));
    if ((m = at(/^POST \/issues\/(\d+)\/comments$/)))
      return this.#say(Number(m[0]), BOT, body.body);
    if ((m = at(/^PATCH \/issues\/comments\/(\d+)$/)))
      return Object.assign(
        this.comments.find((c) => c.id === Number(m![0]))!,
        { body: body.body },
      );
    if ((m = at(/^POST \/issues\/(\d+)\/labels$/)))
      return this.labels.push({ number: Number(m[0]), labels: body.labels }) && [];
    if (route === "POST /issues") {
      const number = this.#open(body.title, body.body, BOT);
      // The issue exists, but the caller never hears of it.
      if (this.loseNext) {
        this.loseNext = false;
        return Response.json({ message: "Bad gateway" }, { status: 502 });
      }
      return { number };
    }
    if ((m = at(/^PATCH \/issues\/(\d+)$/))) {
      this.#touch(Number(m[0]));
      return Object.assign(this.issues.get(Number(m[0]))!, { state: body.state });
    }
    if ((m = at(/^GET \/collaborators\/(.+)\/permission$/)))
      return { permission: this.writers.has(m[0]!) ? "write" : "read" };

    if (route === "GET /pulls")
      return [...this.pulls]
        .filter(
          ([n, p]) =>
            this.issues.get(n)!.state === "open" && query.get("head")?.endsWith(`:${p.head.ref}`),
        )
        .map(([number]) => ({ number }));
    if (route === "POST /pulls") {
      const number = this.#open(body.title, body.body, BOT);
      this.#pull(number, body.head, this.branches.get(body.head)!, this.repo);
      return { number };
    }
    if ((m = at(/^GET \/pulls\/(\d+)$/)))
      return {
        ...this.issues.get(Number(m[0])),
        ...this.pulls.get(Number(m[0])),
        node_id: `PR_${m[0]}`,
      };
    if (at(/^GET \/pulls\/(\d+)\/files$/)) return this.changed;
    if ((m = at(/^POST \/pulls\/(\d+)\/reviews$/)))
      return (
        this.reviews.push({ number: Number(m[0]), body: body.body, comments: body.comments }) && {}
      );
    if ((m = at(/^PUT \/pulls\/(\d+)\/merge$/))) {
      const number = Number(m[0]);
      if (this.refuse) return Response.json({ message: "Approval required" }, { status: 405 });
      if (body.sha !== this.pulls.get(number)!.head.sha)
        return Response.json({ message: "Head changed" }, { status: 409 });
      this.merge(number, `merged-${number}`);
      return {};
    }
    if (at(/^GET \/rules\/branches\/(.+)$/))
      return [
        ...(this.queue ? [{ type: "merge_queue" }] : []),
        {
          type: "required_status_checks",
          parameters: { required_status_checks: this.required.map((context) => ({ context })) },
        },
      ];

    if ((m = at(/^GET \/commits\/(.+)\/check-runs$/))) {
      const ci = this.ci.get(m[0]!) ?? this.defaultCi;
      return {
        total_count: 1,
        check_runs: [
          {
            // Beyond Number.MAX_SAFE_INTEGER, so octokit parses it as a bigint.
            id: 9007199254740992,
            name: "ci",
            app: { slug: "github-actions" },
            status: ci === "pending" ? "in_progress" : "completed",
            conclusion: ci === "pending" ? null : ci,
          },
        ],
      };
    }
    if (at(/^GET \/commits\/(.+)\/status$/)) return { statuses: [] };
    if (at(/^GET \/actions\/jobs\/(.+)\/logs$/)) return "2026-01-01T00:00:00Z test failed: boom";

    if (route === "POST /git/blobs") return { sha: `blob:${atob(body.content)}` };
    if (route === "POST /git/trees") return { sha: JSON.stringify(body.tree) };
    if (route === "POST /git/commits") {
      const sha = `made-${this.commits.size}`;
      this.commits.set(sha, {
        parents: body.parents,
        message: body.message,
        tree: JSON.parse(body.tree),
      });
      return { sha };
    }
    if ((m = at(/^GET \/git\/commits\/(.+)$/)))
      return {
        tree: { sha: "tree" },
        parents: (this.commits.get(m[0]!)?.parents ?? []).map((sha) => ({ sha })),
      };
    if ((m = at(/^GET \/git\/ref\/heads\/(.+)$/)))
      return this.branches.has(m[0]!) ? { object: { sha: this.branches.get(m[0]!) } } : undefined;
    if (route === "POST /git/refs")
      return this.#move(body.ref.replace("refs/heads/", ""), body.sha);
    if ((m = at(/^PATCH \/git\/refs\/heads\/(.+)$/))) return this.#move(m[0]!, body.sha);

    if (route === "POST /graphql") {
      const number = Number(String(body.variables.id).slice(3));
      if (body.query.includes("isInMergeQueue"))
        return { data: { node: { isInMergeQueue: this.issues.get(number)!.state === "open" } } };
      if (body.query.includes("dequeuePullRequest")) {
        this.dequeued.push(number);
        return { data: {} };
      }
      if (body.query.includes("enqueuePullRequest")) return { data: {} };
      const made = this.#open(`Revert #${number}`, body.variables.body, BOT);
      this.#pull(made, `revert-${number}`, `revert-head-${number}`, this.repo);
      return {
        data: {
          revertPullRequest: {
            revertPullRequest: {
              number: made,
              headRefOid: `revert-head-${number}`,
              headRefName: `revert-${number}`,
            },
          },
        },
      };
    }
    throw new Error(`The fake GitHub has no ${route}`);
  }

  #open(title: string, body: string, user: User): number {
    const number = this.#next++;
    const now = this.#now();
    this.issues.set(number, {
      number,
      title,
      body,
      state: "open",
      user,
      created_at: now,
      updated_at: now,
    });
    return number;
  }
  #pull(number: number, ref: string, sha: string, repo: string): void {
    this.issues.get(number)!.pull_request = {};
    this.pulls.set(number, {
      head: { sha, ref, repo: { full_name: repo } },
      base: { ref: "main" },
      merged: false,
      draft: false,
      mergeable: true,
      merge_commit_sha: null,
    });
  }
  #say(number: number, user: User, body: string) {
    const comment = { id: this.comments.length + 1, number, body, user, at: this.#now() };
    this.comments.push(comment);
    this.#touch(number);
    return comment;
  }
  #comment(c: (typeof this.comments)[number]) {
    return {
      id: c.id,
      body: c.body,
      user: c.user,
      created_at: c.at,
      issue_url: `https://api.github.com/repos/${this.repo}/issues/${c.number}`,
    };
  }
  #move(branch: string, sha: string): object {
    this.branches.set(branch, sha);
    for (const [number, pull] of this.pulls) {
      if (pull.head.ref !== branch) continue;
      this.push(number, sha);
      // A merge commit resolves the conflict.
      if (this.commits.get(sha)!.parents.length > 1) pull.mergeable = true;
    }
    return {};
  }
  #touch(number: number): void {
    this.issues.get(number)!.updated_at = this.#now();
  }
}
