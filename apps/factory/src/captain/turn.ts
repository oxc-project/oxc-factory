/**
 * The captain's read tools, bound to the per-turn read tokens (`docs/design/captain-agent.md` §5).
 *
 * A turn's tokens are one per installation (`createInstallationReadTokens()`), so the repositories
 * it may read can be covered by more than one client. Each read picks the client whose token covers
 * the repository it names, and no client ever leaves the Durable Object: a tool returns text, never
 * a client or its token.
 */
import type { Octokit, ReadPermissions } from "../github.ts";
import {
  createCaptainReads,
  readCheckRunsSchema,
  readCommitSchema,
  readFileSchema,
  readIssueSchema,
  readJobLogSchema,
  readPullRequestSchema,
  searchCodeSchema,
  searchIssuesSchema,
  type CaptainReads,
} from "./tools.ts";

/**
 * One installation's read client, the repositories (`owner/repo`) its token may read, and the
 * permissions its token got: those the captain asks for that the installation holds.
 */
export interface TurnClient {
  github: Octokit;
  repositories: readonly string[];
  permissions: ReadPermissions;
}

/** One installation's client with the read tools its token may run. */
export interface TurnReads {
  client: TurnClient;
  reads: CaptainReads;
}

/** Binds each of `clients` to the read tools its own repositories allow. */
export function turnReads(clients: readonly TurnClient[]): TurnReads[] {
  return clients.map((client) => ({
    client,
    reads: createCaptainReads(client.github, client.repositories),
  }));
}

/**
 * The reads that may serve `name`, a repository a tool named or undefined for the turn's own
 * repository (the first the turn may read). Throws when no token covers it, so a tool can never
 * read a repository the allowlist left out.
 */
export function readsFor<One extends { client: { repositories: readonly string[] } }>(
  all: readonly One[],
  name: string | undefined,
): One {
  const first = all[0];
  if (first === undefined) throw new Error("The captain has no repository it may read.");
  if (name === undefined || name.trim() === "") return first;
  const full = name.trim();
  const found = all.find((one) =>
    one.client.repositories.some((repository) => repository.toLowerCase() === full.toLowerCase()),
  );
  if (found === undefined) {
    const readable = all.flatMap((one) => one.client.repositories);
    throw new Error(
      `The captain may not read ${full}; it may read ${readable.join(", ") || "none"}`,
    );
  }
  return found;
}

/** The names of the read tools, as the prompt lists them. */
export const READ_TOOL_NAMES = [
  "search_issues",
  "search_code",
  "read_issue",
  "read_pull_request",
  "read_commit",
  "read_file",
  "read_check_runs",
  "read_job_log",
] as const;

/** The permission each read tool's token needs, at read level. */
export const READ_TOOL_PERMISSIONS = {
  search_issues: "issues",
  search_code: "contents",
  read_issue: "issues",
  read_pull_request: "pull_requests",
  read_commit: "contents",
  read_file: "contents",
  read_check_runs: "checks",
  read_job_log: "actions",
} as const satisfies Record<(typeof READ_TOOL_NAMES)[number], keyof ReadPermissions>;

/**
 * Why `client`'s token cannot run the read tool `name`, or null if it can: the installation does
 * not hold the permission the tool needs, so the token was made without it. The tool answers with
 * this instead of a GitHub error, and the turn's other reads still run.
 */
export function missingPermission(
  name: (typeof READ_TOOL_NAMES)[number],
  client: Pick<TurnClient, "repositories" | "permissions">,
): string | null {
  const needed = READ_TOOL_PERMISSIONS[name];
  if (client.permissions[needed] !== undefined) return null;
  const where = client.repositories.join(", ");
  return `${name} cannot run on ${where}: the factory's GitHub App is not granted the ${needed} permission there.`;
}

/**
 * The turn's read tools, each served by the client whose token covers the repository it names, by
 * the name the model calls it. `load` creates the turn's clients on its first read, so a turn that
 * reads nothing makes no token, and the Durable Object drops them both when the turn ends.
 */
export function createTurnReads(load: () => Promise<readonly TurnClient[]>): CaptainReads {
  // Bound per call, never kept: a turn's clients are revoked when it ends, so a later call must
  // ask for the turn's own. `load` is what the Durable Object memoizes, for one turn.
  const boundReads = async (): Promise<TurnReads[]> => turnReads(await load());
  /** The reads for `repo` when their token may run `name`, or the reason it may not. */
  const serving = async (
    name: (typeof READ_TOOL_NAMES)[number],
    repo: string | undefined,
  ): Promise<CaptainReads | string> => {
    const one = readsFor(await boundReads(), repo);
    return missingPermission(name, one.client) ?? one.reads;
  };
  return {
    search_issues: {
      description: searchIssuesSchema.description ?? "",
      parameters: searchIssuesSchema,
      run: async (input) => {
        const reads = await serving("search_issues", input.repo);
        return typeof reads === "string" ? reads : reads.search_issues.run(input);
      },
    },
    search_code: {
      description: searchCodeSchema.description ?? "",
      parameters: searchCodeSchema,
      run: async (input) => {
        const reads = await serving("search_code", input.repo);
        return typeof reads === "string" ? reads : reads.search_code.run(input);
      },
    },
    read_issue: {
      description: readIssueSchema.description ?? "",
      parameters: readIssueSchema,
      run: async (input) => {
        const reads = await serving("read_issue", input.repo);
        return typeof reads === "string" ? reads : reads.read_issue.run(input);
      },
    },
    read_pull_request: {
      description: readPullRequestSchema.description ?? "",
      parameters: readPullRequestSchema,
      run: async (input) => {
        const reads = await serving("read_pull_request", input.repo);
        return typeof reads === "string" ? reads : reads.read_pull_request.run(input);
      },
    },
    read_commit: {
      description: readCommitSchema.description ?? "",
      parameters: readCommitSchema,
      run: async (input) => {
        const reads = await serving("read_commit", input.repo);
        return typeof reads === "string" ? reads : reads.read_commit.run(input);
      },
    },
    read_file: {
      description: readFileSchema.description ?? "",
      parameters: readFileSchema,
      run: async (input) => {
        const reads = await serving("read_file", input.repo);
        return typeof reads === "string" ? reads : reads.read_file.run(input);
      },
    },
    read_check_runs: {
      description: readCheckRunsSchema.description ?? "",
      parameters: readCheckRunsSchema,
      run: async (input) => {
        const reads = await serving("read_check_runs", input.repo);
        return typeof reads === "string" ? reads : reads.read_check_runs.run(input);
      },
    },
    read_job_log: {
      description: readJobLogSchema.description ?? "",
      parameters: readJobLogSchema,
      run: async (input) => {
        const reads = await serving("read_job_log", input.repo);
        return typeof reads === "string" ? reads : reads.read_job_log.run(input);
      },
    },
  };
}
