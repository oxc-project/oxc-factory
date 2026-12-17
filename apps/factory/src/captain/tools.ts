/**
 * The captain's read tools: typed GitHub reads the agent's Durable Object runs for one turn, on a
 * read-only token it creates and revokes itself (`docs/design/captain-agent.md` §5).
 *
 * Every function takes the authenticated Octokit and the repositories the turn may read — this
 * repository first, then the allowlist's — and returns text for the model: each piece of what it
 * read is escaped, so it cannot close a wrapper tag (`escapeWrapperTags()`), and the text is
 * truncated, so one long issue cannot fill the context. A search names one readable repository,
 * and a `repo:`, `user:`, `org:` or `ent:` qualifier in the model's query is stripped, because
 * GitHub unions several of them: one inside a query would read past the allowlist. None of them
 * holds or returns a credential: the token lives in the Octokit the Durable Object made, nothing
 * here reads `github.auth`, and no output carries it.
 */
import { z } from "zod";
import { type Octokit, type RepoRef, entryAt, parseRepo } from "../github.ts";
import { MAX_FETCH_CHARS, MAX_OUTPUT_CHARS, truncateHead, truncateTail } from "../tools.ts";
import { escapeWrapperTags, renderThread, type CaptainComment } from "./prompt.ts";

/**
 * The repositories a turn may read, as `owner/repo` full names: the one the request is on first,
 * then the ones the factory's allowlist names. A tool that names no repository reads the first.
 */
export type ReadableRepositories = readonly string[];

/** Most search results, comments, files, review comments and check runs one read shows. */
export const MAX_SEARCH_RESULTS = 20;
export const DEFAULT_SEARCH_RESULTS = 10;
export const MAX_COMMENTS = 50;
export const MAX_FILES = 100;
export const MAX_REVIEW_COMMENTS = 50;
export const MAX_CHECK_RUNS = 50;

/**
 * The repository `name` names, as a `RepoRef`, or the turn's own repository when it names none.
 * Throws for a repository the turn may not read, so a tool can never read outside the allowlist.
 */
function readable(repositories: ReadableRepositories, name: string | undefined): RepoRef {
  const full = (name ?? repositories[0] ?? "").trim();
  const match = repositories.find((one) => one.toLowerCase() === full.toLowerCase());
  if (match === undefined) {
    throw new Error(
      `The captain may not read ${full === "" ? "that repository" : full}; it may read ${repositories.join(", ") || "none"}`,
    );
  }
  return parseRepo(match);
}

/**
 * `text` on one line, with its whitespace collapsed, and escaped, so a title, a path or a name a
 * tool shows cannot close the wrapper tag it sits in.
 */
function oneLine(text: string): string {
  return escapeWrapperTags(text.replaceAll(/\s+/g, " ").trim());
}

/** A tool's output, truncated to its head. Its text is escaped where it is rendered. */
function out(text: string, max = MAX_OUTPUT_CHARS): string {
  return truncateHead(text, max);
}

/** A log's output, truncated to its tail, which is where a failure is. */
function outTail(text: string, max = MAX_OUTPUT_CHARS): string {
  return truncateTail(text, max);
}

/**
 * A changed file's patch, escaped and indented under the file's own line, so a patch line that
 * starts with `-` or `+` stays part of the patch. GitHub leaves the patch out for a binary file
 * and for a diff it will not send, and the line says so instead of showing nothing.
 */
function patchLines(patch: string | undefined): string[] {
  if (patch === undefined || patch.trim() === "") return ["  (no patch shown)"];
  return escapeWrapperTags(patch)
    .split("\n")
    .map((line) => `  ${line}`);
}

/** A GitHub comment, reduced to what the tools show. */
function commentOf(comment: {
  user?: { login?: string } | null;
  created_at?: string | null;
  body?: string | null;
}): CaptainComment {
  return {
    author: comment.user?.login ?? "unknown",
    createdAt: comment.created_at ?? "",
    body: comment.body ?? "",
  };
}

/** `owner/repo` of a repository the tools read, for a line that says where something is. */
function fullName(ref: RepoRef): string {
  return `${ref.owner}/${ref.repo}`;
}

/**
 * The search qualifiers that name repositories rather than words: `repo:`, `user:`, `org:` and
 * `ent:`, with a quoted value when the value holds a space. GitHub unions several of them, so one
 * inside the model's query would make a search read repositories the turn may not read.
 *
 * Any character that is not a letter or digit may stand before one, because GitHub reads a
 * qualifier after a quote (`"repo:o/r`) as a qualifier too: only one glued to a word (`repos:`,
 * `repository:`) is a word.
 */
const SCOPE_QUALIFIER = /(^|[^\w])-?(?:repo|user|org|ent):(?:"[^"]*"|[^\s"]*)/gi;

/**
 * `query` without its repository qualifiers, and the qualifiers it named, so the output can say
 * what it ignored. A qualifier and its negation (`-repo:`) both go: neither may widen the search.
 */
export function stripScopeQualifiers(query: string): { query: string; removed: string[] } {
  const removed: string[] = [];
  const stripped = query.replaceAll(SCOPE_QUALIFIER, (match: string, lead: string) => {
    removed.push(match.slice(lead.length).trim());
    return lead;
  });
  return { query: stripped.replaceAll(/\s+/g, " ").trim(), removed };
}

/**
 * The `q` a search sends: the caller's words without repository qualifiers, then the one
 * repository the search reads. Refuses a query that names nothing else, so a search is never an
 * empty `q` that reads whatever GitHub picks.
 */
function searchQuery(
  query: string,
  ref: RepoRef,
  filters: readonly string[] = [],
): { q: string; removed: string[] } {
  const words = stripScopeQualifiers(query);
  if (words.query === "") {
    throw new Error(
      `The captain's search reads only ${fullName(ref)}: name what to search for, without repo:, user:, org: or ent:`,
    );
  }
  return {
    q: [oneLine(words.query), `repo:${fullName(ref)}`, ...filters].join(" "),
    removed: words.removed,
  };
}

/** A line that says which repository qualifiers a search ignored, or nothing when it ignored none. */
function ignoredNote(removed: readonly string[]): string[] {
  if (removed.length === 0) return [];
  const names = removed.map((qualifier) => oneLine(qualifier)).join(", ");
  return [`Ignored ${names}: a search reads only one repository the turn may read.`, ""];
}

export const searchIssuesSchema = z
  .object({
    query: z
      .string()
      .describe(
        "Words to search issues and pull requests for, in GitHub's search syntax. repo:, user:, org: and ent: are ignored: a search reads one repository",
      ),
    repo: z
      .string()
      .optional()
      .describe("The repository as owner/repo; default: the one the request is on"),
    state: z.enum(["open", "closed", "all"]).optional().describe("Default all"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_SEARCH_RESULTS)
      .optional()
      .describe(`Most results to show, default ${DEFAULT_SEARCH_RESULTS}`),
  })
  .describe(
    "Search a repository's issues and pull requests, open and closed, newest first. Returns numbers, kinds, states and titles",
  );

export type SearchIssuesInput = z.infer<typeof searchIssuesSchema>;

/** Searches issues and pull requests, closed ones included: the usual answer is a merged fix. */
export async function searchIssues(
  github: Octokit,
  repositories: ReadableRepositories,
  input: SearchIssuesInput,
): Promise<string> {
  const ref = readable(repositories, input.repo);
  const state = input.state ?? "all";
  const { q, removed } = searchQuery(input.query, ref, state === "all" ? [] : [`is:${state}`]);
  const { data } = await github.rest.search.issuesAndPullRequests({
    q,
    per_page: input.limit ?? DEFAULT_SEARCH_RESULTS,
    sort: "updated",
    order: "desc",
  });
  const lines = [
    `Search: ${q}`,
    ...ignoredNote(removed),
    `${data.total_count} results${data.total_count > data.items.length ? `, the ${data.items.length} newest shown` : ""}:`,
    "",
  ];
  if (data.items.length === 0) lines.push("(none)");
  for (const item of data.items) {
    const kind = item.pull_request ? "pull request" : "issue";
    lines.push(
      `#${item.number} (${kind}, ${oneLine(item.state)}): ${oneLine(item.title)} — ${oneLine(item.html_url)}`,
    );
  }
  return out(lines.join("\n"));
}

export const searchCodeSchema = z
  .object({
    query: z
      .string()
      .describe(
        "Words or symbols to search the code for, in GitHub's code search syntax. repo:, user:, org: and ent: are ignored: a search reads one repository",
      ),
    repo: z
      .string()
      .optional()
      .describe("The repository as owner/repo; default: the one the request is on"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_SEARCH_RESULTS)
      .optional()
      .describe(`Most paths to show, default ${DEFAULT_SEARCH_RESULTS}`),
  })
  .describe(
    "Search a repository's code on its default branch. Returns paths and commits, which read_commit or read_pull_request can follow",
  );

export type SearchCodeInput = z.infer<typeof searchCodeSchema>;

/** Searches the code, to find the file a symbol, error string or config lives in. */
export async function searchCode(
  github: Octokit,
  repositories: ReadableRepositories,
  input: SearchCodeInput,
): Promise<string> {
  const ref = readable(repositories, input.repo);
  const { q, removed } = searchQuery(input.query, ref);
  const { data } = await github.rest.search.code({
    q,
    per_page: input.limit ?? DEFAULT_SEARCH_RESULTS,
  });
  const lines = [
    `Search: ${q}`,
    ...ignoredNote(removed),
    `${data.total_count} results${data.total_count > data.items.length ? `, the ${data.items.length} first shown` : ""}:`,
    "",
  ];
  if (data.items.length === 0) lines.push("(none)");
  for (const item of data.items) {
    lines.push(`${oneLine(item.path)} (${item.sha.slice(0, 7)}) — ${oneLine(item.html_url)}`);
  }
  return out(lines.join("\n"));
}

export const readIssueSchema = z
  .object({
    number: z.number().int().positive().describe("The issue's number"),
    repo: z
      .string()
      .optional()
      .describe("The repository as owner/repo; default: the one the request is on"),
    comments: z
      .number()
      .int()
      .min(0)
      .max(MAX_COMMENTS)
      .optional()
      .describe(
        `Most comments to show, the newest ones first, in order, default ${MAX_COMMENTS}. 0 shows none`,
      ),
  })
  .describe(
    "Read one issue: its title, state, body and comments. A pull request's number reads it as an issue; read_pull_request adds its files and review comments",
  );

export type ReadIssueInput = z.infer<typeof readIssueSchema>;

/** Reads one issue with its comments; a pull request's number reads the pull request as an issue. */
export async function readIssue(
  github: Octokit,
  repositories: ReadableRepositories,
  input: ReadIssueInput,
): Promise<string> {
  const ref = readable(repositories, input.repo);
  const { data } = await github.rest.issues.get({ ...ref, issue_number: input.number });
  const count = input.comments ?? MAX_COMMENTS;
  // GitHub pages comments oldest first, so the newest ones — where an answer usually is — are on
  // the last pages: read them all, then keep the newest `count`, as triage does.
  const all =
    count === 0
      ? []
      : await github.paginate(github.rest.issues.listComments, {
          ...ref,
          issue_number: input.number,
          per_page: 100,
        });
  const comments = all.slice(-count);
  const omitted = all.length - comments.length;
  const kind = data.pull_request ? "pull_request" : "issue";
  const thread = renderThread({
    kind,
    number: data.number,
    title: data.title,
    author: data.user?.login ?? "unknown",
    state: data.state,
    body: data.body ?? "",
    comments: comments.map(commentOf),
  });
  const notes = [
    omitted > 0
      ? `(${omitted} older comments not shown: these are the newest ${comments.length} of ${all.length}.)`
      : "",
    kind === "pull_request"
      ? "(This is a pull request: read_pull_request shows its files and review comments.)"
      : "",
  ].filter((note) => note !== "");
  return out([thread, ...notes].join("\n\n"), MAX_FETCH_CHARS);
}

export const readPullRequestSchema = z
  .object({
    number: z.number().int().positive().describe("The pull request's number"),
    repo: z
      .string()
      .optional()
      .describe("The repository as owner/repo; default: the one the request is on"),
  })
  .describe(
    "Read one pull request: its title, state, body, comments, changed files and review comments",
  );

export type ReadPullRequestInput = z.infer<typeof readPullRequestSchema>;

/** Reads one pull request with its files and its review comments. */
export async function readPullRequest(
  github: Octokit,
  repositories: ReadableRepositories,
  input: ReadPullRequestInput,
): Promise<string> {
  const ref = readable(repositories, input.repo);
  const { data } = await github.rest.pulls.get({ ...ref, pull_number: input.number });
  const [comments, files, reviewComments] = await Promise.all([
    github.rest.issues.listComments({
      ...ref,
      issue_number: input.number,
      per_page: MAX_COMMENTS,
    }),
    github.rest.pulls.listFiles({ ...ref, pull_number: input.number, per_page: MAX_FILES }),
    github.rest.pulls.listReviewComments({
      ...ref,
      pull_number: input.number,
      per_page: MAX_REVIEW_COMMENTS,
    }),
  ]);
  return out(
    renderThread({
      kind: "pull_request",
      number: data.number,
      title: data.title,
      author: data.user?.login ?? "unknown",
      state: data.merged ? "merged" : data.state,
      body: data.body ?? "",
      comments: comments.data.map(commentOf),
      files: files.data.map((file) => ({
        path: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
      })),
      reviewComments: reviewComments.data.map((comment) => ({
        author: comment.user?.login ?? "unknown",
        path: comment.path,
        line: comment.line ?? comment.original_line ?? 0,
        createdAt: comment.created_at,
        body: comment.body,
      })),
    }),
    MAX_FETCH_CHARS,
  );
}

export const readCommitSchema = z
  .object({
    sha: z.string().describe("The commit's sha, or a branch or tag name"),
    repo: z
      .string()
      .optional()
      .describe("The repository as owner/repo; default: the one the request is on"),
  })
  .describe("Read one commit: its message, author, parents, and each changed file with its patch");

export type ReadCommitInput = z.infer<typeof readCommitSchema>;

/** Reads one commit: its message, who wrote it, its parents, and each file with its patch. */
export async function readCommit(
  github: Octokit,
  repositories: ReadableRepositories,
  input: ReadCommitInput,
): Promise<string> {
  const ref = readable(repositories, input.repo);
  const { data } = await github.rest.repos.getCommit({ ...ref, ref: input.sha.trim() });
  const author = data.commit.author;
  const lines = [
    `Commit ${data.sha} in ${fullName(ref)}`,
    `Author: ${oneLine(author?.name ?? "unknown")} <${oneLine(author?.email ?? "")}> at ${oneLine(author?.date ?? "")}`,
  ];
  if (data.parents.length > 0) {
    lines.push(`Parents: ${data.parents.map((parent) => parent.sha.slice(0, 7)).join(", ")}`);
  }
  if (data.stats) {
    lines.push(
      `Changes: +${data.stats.additions} -${data.stats.deletions} in ${data.files?.length ?? 0} files`,
    );
  }
  lines.push("", "Message:", escapeWrapperTags(data.commit.message.trim()), "");
  const files = data.files ?? [];
  lines.push(files.length === 0 ? "Files: (none reported)" : "Files:");
  for (const file of files.slice(0, MAX_FILES)) {
    lines.push(
      `- ${oneLine(file.filename)} (${oneLine(file.status)}, +${file.additions} -${file.deletions})`,
      ...patchLines(file.patch),
    );
  }
  if (files.length > MAX_FILES) lines.push(`- (${files.length - MAX_FILES} more files)`);
  return out(lines.join("\n"), MAX_FETCH_CHARS);
}

export const readFileSchema = z
  .object({
    path: z.string().describe("The file's path from the repository root, such as src/index.ts"),
    ref: z.string().describe("The commit sha, branch or tag to read the file at"),
    repo: z
      .string()
      .optional()
      .describe("The repository as owner/repo; default: the one the request is on"),
  })
  .describe(
    "Read one file at a commit, branch or tag: its content, truncated. Use it for a file that read_commit or search_code only names",
  );

export type ReadFileInput = z.infer<typeof readFileSchema>;

/** Reads one file at a ref: its text, escaped and truncated, or why there is none to show. */
export async function readFile(
  github: Octokit,
  repositories: ReadableRepositories,
  input: ReadFileInput,
): Promise<string> {
  const ref = readable(repositories, input.repo);
  const path = input.path.trim();
  const at = input.ref.trim();
  if (path === "") throw new Error("read_file needs a path: name the file to read.");
  if (at === "") throw new Error("read_file needs a ref: a commit sha, a branch or a tag.");
  const entry = await entryAt(github, ref, path, at);
  if (entry.kind === "missing") {
    return `No file at ${oneLine(path)} in ${fullName(ref)} at ${oneLine(at)}.`;
  }
  if (entry.kind === "other") {
    return `${oneLine(path)} in ${fullName(ref)} at ${oneLine(at)} is a ${oneLine(entry.type)}, not a file: name a file's path, or search_code for one.`;
  }
  return out(
    `File ${oneLine(path)} at ${oneLine(at)} in ${fullName(ref)}, ${entry.text.length} characters:\n\n${escapeWrapperTags(entry.text)}`,
    MAX_FETCH_CHARS,
  );
}

export const readCheckRunsSchema = z
  .object({
    ref: z.string().describe("The commit sha, branch or tag the checks ran on"),
    repo: z
      .string()
      .optional()
      .describe("The repository as owner/repo; default: the one the request is on"),
  })
  .describe("Read the check runs of a commit, branch or tag: each name, status and conclusion");

export type ReadCheckRunsInput = z.infer<typeof readCheckRunsSchema>;

/** Reads the check runs of one ref: what passed, what failed and what is still running. */
export async function readCheckRuns(
  github: Octokit,
  repositories: ReadableRepositories,
  input: ReadCheckRunsInput,
): Promise<string> {
  const ref = readable(repositories, input.repo);
  const { data } = await github.rest.checks.listForRef({
    ...ref,
    ref: input.ref.trim(),
    per_page: MAX_CHECK_RUNS,
  });
  const lines = [
    `Check runs for ${oneLine(input.ref)} in ${fullName(ref)}: ${data.total_count}`,
    "",
  ];
  if (data.check_runs.length === 0) lines.push("(none)");
  for (const run of data.check_runs) {
    const state = run.conclusion ? `${run.status} (${run.conclusion})` : run.status;
    const url = run.html_url ? ` — ${oneLine(run.html_url)}` : "";
    lines.push(`- ${oneLine(run.name)}: ${oneLine(state)}${url}`);
  }
  return out(lines.join("\n"));
}

export const readJobLogSchema = z
  .object({
    job_id: z
      .number()
      .int()
      .positive()
      .describe("The job's id, from read_check_runs or a run's URL"),
    repo: z
      .string()
      .optional()
      .describe("The repository as owner/repo; default: the one the request is on"),
  })
  .describe("Read the tail of one workflow job's log, truncated, which is where a failure shows");

export type ReadJobLogInput = z.infer<typeof readJobLogSchema>;

/** Reads one job's log, its tail, truncated: a whole log would fill the context. */
export async function readJobLog(
  github: Octokit,
  repositories: ReadableRepositories,
  input: ReadJobLogInput,
): Promise<string> {
  const ref = readable(repositories, input.repo);
  const response = await github.rest.actions.downloadJobLogsForWorkflowRun({
    ...ref,
    job_id: input.job_id,
  });
  // The endpoint answers with a redirect to a text file, which Octokit follows; a response that
  // carries no text is reported as such, never guessed at.
  const log: unknown = response.data;
  const text = typeof log === "string" ? log : "";
  if (text.trim() === "") return `Job ${input.job_id} returned no log.`;
  return `Job ${input.job_id} in ${fullName(ref)}, the tail of ${text.length} characters:\n\n${outTail(escapeWrapperTags(text))}`;
}

/** One read tool as the turn's tool list needs it: a name, its parameters, and what it does. */
export interface CaptainReadTool<Schema extends z.ZodType> {
  description: string;
  parameters: Schema;
  run(input: z.infer<Schema>): Promise<string>;
}

/**
 * The read tools one turn runs, bound to its token's Octokit and the repositories it may read, by
 * the name the model calls each one. The Durable Object creates this per turn and drops it when
 * the turn ends, with the token it was made from.
 */
export function createCaptainReads(github: Octokit, repositories: ReadableRepositories) {
  return {
    search_issues: {
      description: searchIssuesSchema.description ?? "",
      parameters: searchIssuesSchema,
      run: (input: SearchIssuesInput) => searchIssues(github, repositories, input),
    },
    search_code: {
      description: searchCodeSchema.description ?? "",
      parameters: searchCodeSchema,
      run: (input: SearchCodeInput) => searchCode(github, repositories, input),
    },
    read_issue: {
      description: readIssueSchema.description ?? "",
      parameters: readIssueSchema,
      run: (input: ReadIssueInput) => readIssue(github, repositories, input),
    },
    read_pull_request: {
      description: readPullRequestSchema.description ?? "",
      parameters: readPullRequestSchema,
      run: (input: ReadPullRequestInput) => readPullRequest(github, repositories, input),
    },
    read_commit: {
      description: readCommitSchema.description ?? "",
      parameters: readCommitSchema,
      run: (input: ReadCommitInput) => readCommit(github, repositories, input),
    },
    read_file: {
      description: readFileSchema.description ?? "",
      parameters: readFileSchema,
      run: (input: ReadFileInput) => readFile(github, repositories, input),
    },
    read_check_runs: {
      description: readCheckRunsSchema.description ?? "",
      parameters: readCheckRunsSchema,
      run: (input: ReadCheckRunsInput) => readCheckRuns(github, repositories, input),
    },
    read_job_log: {
      description: readJobLogSchema.description ?? "",
      parameters: readJobLogSchema,
      run: (input: ReadJobLogInput) => readJobLog(github, repositories, input),
    },
  };
}

/** The reads one turn runs, as `createCaptainReads()` binds them. */
export type CaptainReads = ReturnType<typeof createCaptainReads>;
