/**
 * The captain's read tools, bound to the per-turn read tokens (`docs/design/captain-agent.md` §5).
 *
 * A turn's tokens are one per installation (`createInstallationReadTokens()`), so the repositories
 * it may read can be covered by more than one client. Each read picks the client whose token covers
 * the repository it names, and no client ever leaves the Durable Object: a tool returns text, never
 * a client or its token.
 */
import type { Octokit } from "../github.ts";
import {
  createCaptainReads,
  readCheckRunsSchema,
  readCommitSchema,
  readIssueSchema,
  readJobLogSchema,
  readPullRequestSchema,
  searchCodeSchema,
  searchIssuesSchema,
  type CaptainReads,
} from "./tools.ts";

/** One installation's read client, and the repositories (`owner/repo`) its token may read. */
export interface TurnClient {
  github: Octokit;
  repositories: readonly string[];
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
  "read_check_runs",
  "read_job_log",
] as const;

/**
 * The turn's read tools, each served by the client whose token covers the repository it names, by
 * the name the model calls it. `load` creates the turn's clients on its first read, so a turn that
 * reads nothing makes no token, and the Durable Object drops them both when the turn ends.
 */
export function createTurnReads(load: () => Promise<readonly TurnClient[]>): CaptainReads {
  // Bound per call, never kept: a turn's clients are revoked when it ends, so a later call must
  // ask for the turn's own. `load` is what the Durable Object memoizes, for one turn.
  const boundReads = async (): Promise<TurnReads[]> => turnReads(await load());
  return {
    search_issues: {
      description: searchIssuesSchema.description ?? "",
      parameters: searchIssuesSchema,
      run: async (input) => readsFor(await boundReads(), input.repo).reads.search_issues.run(input),
    },
    search_code: {
      description: searchCodeSchema.description ?? "",
      parameters: searchCodeSchema,
      run: async (input) => readsFor(await boundReads(), input.repo).reads.search_code.run(input),
    },
    read_issue: {
      description: readIssueSchema.description ?? "",
      parameters: readIssueSchema,
      run: async (input) => readsFor(await boundReads(), input.repo).reads.read_issue.run(input),
    },
    read_pull_request: {
      description: readPullRequestSchema.description ?? "",
      parameters: readPullRequestSchema,
      run: async (input) =>
        readsFor(await boundReads(), input.repo).reads.read_pull_request.run(input),
    },
    read_commit: {
      description: readCommitSchema.description ?? "",
      parameters: readCommitSchema,
      run: async (input) => readsFor(await boundReads(), input.repo).reads.read_commit.run(input),
    },
    read_check_runs: {
      description: readCheckRunsSchema.description ?? "",
      parameters: readCheckRunsSchema,
      run: async (input) =>
        readsFor(await boundReads(), input.repo).reads.read_check_runs.run(input),
    },
    read_job_log: {
      description: readJobLogSchema.description ?? "",
      parameters: readJobLogSchema,
      run: async (input) => readsFor(await boundReads(), input.repo).reads.read_job_log.run(input),
    },
  };
}
